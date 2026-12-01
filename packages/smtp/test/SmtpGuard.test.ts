import { describe, expect, it } from "@effect/vitest";
import { DateTime, Duration, Effect, Option } from "effect";
import { TestClock } from "effect/testing";
import {
  classifySmtpError,
  isTlsCertificateHealthy,
  makeSmtpConnectionGuard,
  normalizeRemoteAddress,
  parseTlsCertificateValidity,
  SmtpConnectionGuard,
  type SmtpServerErrorLike,
} from "@letterchute/smtp";

const makeTlsError = (
  message: string,
  extra?: Partial<SmtpServerErrorLike>,
): SmtpServerErrorLike => {
  const err = new Error(message) as SmtpServerErrorLike & {
    code?: string;
    reason?: string;
    remoteAddress?: string;
    meta?: SmtpServerErrorLike["meta"];
  };
  err.meta = {
    protocol: "smtp",
    stage: "connect",
    remoteAddress: "::ffff:198.51.100.42",
    ...extra?.meta,
  };
  if (extra?.code !== undefined) err.code = extra.code;
  if (extra?.reason !== undefined) err.reason = extra.reason;
  if (extra?.remoteAddress !== undefined) err.remoteAddress = extra.remoteAddress;
  return err;
};

describe("SmtpGuard", () => {
  it("normalizes IPv4-mapped IPv6 addresses", () => {
    expect(normalizeRemoteAddress("::ffff:203.0.113.7")).toBe("203.0.113.7");
    expect(normalizeRemoteAddress("  2001:DB8::1 ")).toBe("2001:db8::1");
    expect(normalizeRemoteAddress("")).toBeUndefined();
    expect(normalizeRemoteAddress(undefined)).toBeUndefined();
  });

  it("classifies pre-certificate ClientHello scanner rejections as tls-client-incompatible", () => {
    const samples: ReadonlyArray<SmtpServerErrorLike> = [
      makeTlsError(
        "40EDD24DE67F0000:error:0A000102:SSL routines:tls_early_post_process_client_hello:unsupported protocol:../deps/openssl/openssl/ssl/statem/statem_srvr.c:1780:\n",
        { code: "ERR_SSL_UNSUPPORTED_PROTOCOL", reason: "unsupported protocol" },
      ),
      makeTlsError(
        "40EDD24DE67F0000:error:0A00018C:SSL routines:tls_early_post_process_client_hello:version too low:../deps/openssl/openssl/ssl/statem/statem_srvr.c:1780:\n",
        { code: "ERR_SSL_VERSION_TOO_LOW", reason: "version too low" },
      ),
      makeTlsError(
        "40EDD24DE67F0000:error:0A0000C1:SSL routines:tls_post_process_client_hello:no shared cipher:../deps/openssl/openssl/ssl/statem/statem_srvr.c:2361:\n",
        { code: "ERR_SSL_NO_SHARED_CIPHER", reason: "no shared cipher" },
      ),
      makeTlsError(
        "40EDD24DE67F0000:error:0A000065:SSL routines:final_key_share:no suitable key share:../deps/openssl/openssl/ssl/statem/extensions.c:1411:\n",
        { code: "ERR_SSL_NO_SUITABLE_KEY_SHARE", reason: "no suitable key share" },
      ),
      makeTlsError(
        "40EDD24DE67F0000:error:0A0000FC:SSL routines:tls_early_post_process_client_hello:unknown protocol:../deps/openssl/openssl/ssl/statem/statem_srvr.c:1765:\n",
        { code: "ERR_SSL_UNKNOWN_PROTOCOL", reason: "unknown protocol" },
      ),
      makeTlsError("Failed to establish TLS session", {
        code: "TLSError",
        meta: {
          protocol: "smtp",
          stage: "connect",
          remoteAddress: "198.51.100.9",
          message: "SSL23_GET_CLIENT_HELLO:unsupported protocol",
        },
      }),
    ];

    for (const err of samples) {
      const classified = classifySmtpError(err);
      expect(classified.category).toBe("tls-client-incompatible");
      expect(classified.remoteAddress).toMatch(/^198\.51\.100\.(42|9)$/);
      expect(classified.detail.endsWith("\n")).toBe(false);
    }
  });

  it("keeps certificate alerts, socket closes, and unknown TLS failures as tls-handshake", () => {
    const samples: ReadonlyArray<SmtpServerErrorLike> = [
      makeTlsError("error:0A000415:SSL routines::sslv3 alert certificate expired", {
        code: "ERR_SSL_SSLV3_ALERT_CERTIFICATE_EXPIRED",
        reason: "sslv3 alert certificate expired",
      }),
      makeTlsError("error:0A000412:SSL routines::sslv3 alert bad certificate", {
        code: "ERR_SSL_SSLV3_ALERT_BAD_CERTIFICATE",
        reason: "sslv3 alert bad certificate",
      }),
      makeTlsError("error:0A000418:SSL routines::tlsv1 alert unknown ca", {
        code: "ERR_SSL_TLSV1_ALERT_UNKNOWN_CA",
        reason: "tlsv1 alert unknown ca",
      }),
      makeTlsError("Socket closed while initiating TLS", { code: "SocketError" }),
      makeTlsError("Unexpected TLS internal failure", { code: "ERR_SSL_INTERNAL_ERROR" }),
    ];

    for (const err of samples) {
      const classified = classifySmtpError(err);
      expect(classified.category).toBe("tls-handshake");
    }
  });

  it("classifies non-TLS errors as smtp-server", () => {
    const err = new Error("Socket write failed") as SmtpServerErrorLike & {
      remoteAddress?: string;
    };
    err.remoteAddress = "203.0.113.10";

    const classified = classifySmtpError(err);
    expect(classified).toEqual({
      category: "smtp-server",
      remoteAddress: "203.0.113.10",
      code: undefined,
      detail: "Socket write failed",
    });
  });

  it("evaluates TLS certificate health with DateTime and Duration expiry safety margin", () => {
    const now = DateTime.makeUnsafe("2026-12-01T12:00:00.000Z");
    const safetyMargin = Duration.hours(1);

    expect(
      isTlsCertificateHealthy(
        parseTlsCertificateValidity(
          DateTime.subtractDuration(now, Duration.days(1)),
          DateTime.addDuration(now, Duration.days(10)),
        ),
        now,
        safetyMargin,
      ),
    ).toBe(true);

    // Within safety margin before expiry
    expect(
      isTlsCertificateHealthy(
        parseTlsCertificateValidity(
          DateTime.subtractDuration(now, Duration.days(1)),
          DateTime.addDuration(now, Duration.minutes(30)),
        ),
        now,
        safetyMargin,
      ),
    ).toBe(false);

    // Already expired
    expect(
      isTlsCertificateHealthy(
        parseTlsCertificateValidity(
          DateTime.subtractDuration(now, Duration.days(2)),
          DateTime.subtractDuration(now, Duration.seconds(1)),
        ),
        now,
        safetyMargin,
      ),
    ).toBe(false);

    // Not yet valid
    expect(
      isTlsCertificateHealthy(
        parseTlsCertificateValidity(
          DateTime.addDuration(now, Duration.minutes(1)),
          DateTime.addDuration(now, Duration.days(1)),
        ),
        now,
        safetyMargin,
      ),
    ).toBe(false);

    expect(isTlsCertificateHealthy(Option.none(), now, safetyMargin)).toBe(false);
    expect(
      isTlsCertificateHealthy(
        parseTlsCertificateValidity("not-a-date", "also-invalid"),
        now,
        safetyMargin,
      ),
    ).toBe(false);
  });

  it.effect(
    "throttles bursty incompatible TLS probes using Effect DateTime/Duration and lifts after cooldown",
    () =>
      Effect.gen(function* () {
        const guard = yield* SmtpConnectionGuard;
        const ip = "::ffff:198.51.100.50";

        yield* TestClock.setTime(1_000);
        expect((yield* guard.recordIncompatibleTlsHandshake(ip, true)).throttled).toBe(false);
        yield* TestClock.adjust("1 second");
        expect((yield* guard.recordIncompatibleTlsHandshake(ip, true)).throttled).toBe(false);
        yield* TestClock.adjust("1 second");

        const third = yield* guard.recordIncompatibleTlsHandshake(ip, true);
        expect(third).toEqual({
          throttled: true,
          newlyThrottled: true,
          failuresInWindow: 3,
          cooldown: Duration.seconds(30),
        });

        yield* TestClock.adjust("1 second");
        const blocked = yield* guard.tryConnect("s1", "198.51.100.50", true);
        expect(blocked).toEqual({
          allowed: false,
          reason: "tls-probe-cooldown",
          retryAfter: Duration.seconds(29),
        });

        // Different IP is unaffected
        expect(yield* guard.tryConnect("s2", "198.51.100.51", true)).toEqual({ allowed: true });
        yield* guard.releaseConnection("s2");

        // Once TestClock advances past cooldown, the original IP is allowed again
        yield* TestClock.adjust("29 seconds");
        expect(yield* guard.tryConnect("s3", ip, true)).toEqual({ allowed: true });
        yield* guard.releaseConnection("s3");
      }).pipe(
        Effect.provide(
          SmtpConnectionGuard.layer({
            tlsProbeThreshold: 3,
            tlsProbeWindow: "10 seconds",
            tlsProbeCooldown: "30 seconds",
          }),
        ),
      ),
  );

  it.effect(
    "suspends TLS probe strikes and active cooldowns when the certificate is not healthy",
    () =>
      Effect.gen(function* () {
        const guard = yield* makeSmtpConnectionGuard({
          tlsProbeThreshold: 2,
          tlsProbeWindow: "10 seconds",
          tlsProbeCooldown: "1 minute",
        });
        const ip = "203.0.113.20";

        yield* TestClock.setTime(1_000);
        // Unhealthy cert prevents accumulating strikes
        expect((yield* guard.recordIncompatibleTlsHandshake(ip, false)).throttled).toBe(false);
        yield* TestClock.adjust("1 second");
        expect((yield* guard.recordIncompatibleTlsHandshake(ip, false)).throttled).toBe(false);
        yield* TestClock.adjust("1 second");
        expect((yield* guard.recordIncompatibleTlsHandshake(ip, false)).throttled).toBe(false);
        expect(yield* guard.tryConnect("s1", ip, true)).toEqual({ allowed: true });
        yield* guard.releaseConnection("s1");

        // Trigger cooldown while healthy, then simulate cert becoming expired
        yield* TestClock.adjust("1 second");
        yield* guard.recordIncompatibleTlsHandshake(ip, true);
        yield* TestClock.adjust("1 second");
        expect((yield* guard.recordIncompatibleTlsHandshake(ip, true)).throttled).toBe(true);
        expect((yield* guard.tryConnect("s2", ip, true)).allowed).toBe(false);

        // Bypass cooldown immediately if cert health drops
        expect(yield* guard.tryConnect("s3", ip, false)).toEqual({ allowed: true });
        yield* guard.releaseConnection("s3");
      }),
  );

  it.effect(
    "tracks concurrent connections safely even if onClose fires after refused connections",
    () =>
      Effect.gen(function* () {
        const guard = yield* makeSmtpConnectionGuard({ maxConnectionsPerIp: 2 });
        const ip = "198.51.100.77";

        expect(yield* guard.tryConnect("s1", ip, true)).toEqual({ allowed: true });
        expect(yield* guard.tryConnect("s2", ip, true)).toEqual({ allowed: true });
        expect(yield* guard.tryConnect("s3", ip, true)).toEqual({
          allowed: false,
          reason: "too-many-connections",
        });

        // Releasing an unaccepted session must not decrement active connections
        yield* guard.releaseConnection("s3");
        expect(yield* guard.tryConnect("s4", ip, true)).toEqual({
          allowed: false,
          reason: "too-many-connections",
        });

        // Releasing one accepted session frees a slot
        yield* guard.releaseConnection("s1");
        expect(yield* guard.tryConnect("s5", ip, true)).toEqual({ allowed: true });
        yield* guard.releaseConnection("s2");
        yield* guard.releaseConnection("s5");
        yield* guard.prune;
      }),
  );
});
