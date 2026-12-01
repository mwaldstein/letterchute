import { Context, DateTime, Duration, Effect, Layer, Option, Ref } from "effect";

export interface SmtpErrorMetadata {
  readonly protocol?: string | undefined;
  readonly stage?: string | undefined;
  readonly remoteAddress?: string | undefined;
  readonly message?: string | undefined;
  readonly tlsProtocol?: string | null | undefined;
}

export interface SmtpServerErrorLike extends Error {
  readonly code?: string | undefined;
  readonly reason?: string | undefined;
  readonly remoteAddress?: string | undefined;
  readonly meta?: SmtpErrorMetadata | undefined;
}

export type SmtpErrorCategory = "tls-client-incompatible" | "tls-handshake" | "smtp-server";

export interface ClassifiedSmtpError {
  readonly category: SmtpErrorCategory;
  readonly remoteAddress: string | undefined;
  readonly code: string | undefined;
  readonly detail: string;
}

export interface TlsCertificateValidity {
  readonly validFrom: DateTime.Utc;
  readonly validTo: DateTime.Utc;
}

export const parseTlsCertificateValidity = (
  validFrom: DateTime.DateTime.Input,
  validTo: DateTime.DateTime.Input,
): Option.Option<TlsCertificateValidity> =>
  Option.all({
    validFrom: Option.map(DateTime.make(validFrom), DateTime.toUtc),
    validTo: Option.map(DateTime.make(validTo), DateTime.toUtc),
  });

export interface SmtpGuardConfig {
  /** Maximum concurrent SMTP connections from one IP. Set to 0 to disable. */
  readonly maxConnectionsPerIp?: number | undefined;
  /** Incompatible ClientHello failures per IP within `tlsProbeWindow` before cooldown. Set to 0 to disable. */
  readonly tlsProbeThreshold?: number | undefined;
  /** Sliding window for counting incompatible ClientHello failures per IP. */
  readonly tlsProbeWindow?: Duration.Input | undefined;
  /** Temporary cooldown duration applied after an IP hits `tlsProbeThreshold`. */
  readonly tlsProbeCooldown?: Duration.Input | undefined;
  /** Suspend TLS probe throttling this long before certificate expiry to guard against clock skew. */
  readonly certExpirySafetyMargin?: Duration.Input | undefined;
  /** Upper bound on distinct IPs tracked in memory. */
  readonly maxTrackedIps?: number | undefined;
}

export interface ResolvedSmtpGuardConfig {
  readonly maxConnectionsPerIp: number;
  readonly tlsProbeThreshold: number;
  readonly tlsProbeWindow: Duration.Duration;
  readonly tlsProbeCooldown: Duration.Duration;
  readonly certExpirySafetyMargin: Duration.Duration;
  readonly maxTrackedIps: number;
}

export const defaultSmtpGuardConfig: ResolvedSmtpGuardConfig = {
  maxConnectionsPerIp: 10,
  tlsProbeThreshold: 5,
  tlsProbeWindow: Duration.minutes(1),
  tlsProbeCooldown: Duration.minutes(10),
  certExpirySafetyMargin: Duration.hours(1),
  maxTrackedIps: 4_096,
};

const clampDuration = (
  input: Duration.Input | undefined,
  fallback: Duration.Duration,
  min: Duration.Duration,
): Duration.Duration => {
  const resolved =
    input !== undefined ? Option.getOrElse(Duration.fromInput(input), () => fallback) : fallback;
  return Duration.max(resolved, min);
};

export const resolveSmtpGuardConfig = (config?: SmtpGuardConfig): ResolvedSmtpGuardConfig => ({
  maxConnectionsPerIp: Math.max(
    0,
    Math.floor(config?.maxConnectionsPerIp ?? defaultSmtpGuardConfig.maxConnectionsPerIp),
  ),
  tlsProbeThreshold: Math.max(
    0,
    Math.floor(config?.tlsProbeThreshold ?? defaultSmtpGuardConfig.tlsProbeThreshold),
  ),
  tlsProbeWindow: clampDuration(
    config?.tlsProbeWindow,
    defaultSmtpGuardConfig.tlsProbeWindow,
    Duration.seconds(1),
  ),
  tlsProbeCooldown: clampDuration(
    config?.tlsProbeCooldown,
    defaultSmtpGuardConfig.tlsProbeCooldown,
    Duration.millis(1),
  ),
  certExpirySafetyMargin: clampDuration(
    config?.certExpirySafetyMargin,
    defaultSmtpGuardConfig.certExpirySafetyMargin,
    Duration.zero,
  ),
  maxTrackedIps: Math.max(
    16,
    Math.floor(config?.maxTrackedIps ?? defaultSmtpGuardConfig.maxTrackedIps),
  ),
});

/**
 * OpenSSL error codes emitted strictly while processing a client's ClientHello
 * before the server presents its certificate. None of these can be caused by
 * an expired or untrusted server certificate.
 */
const CLIENT_HELLO_INCOMPATIBLE_CODES = new Set([
  "ERR_SSL_UNSUPPORTED_PROTOCOL",
  "ERR_SSL_VERSION_TOO_LOW",
  "ERR_SSL_NO_SHARED_CIPHER",
  "ERR_SSL_NO_SUITABLE_KEY_SHARE",
  "ERR_SSL_UNKNOWN_PROTOCOL",
  "ERR_SSL_WRONG_VERSION_NUMBER",
  "ERR_SSL_HTTP_REQUEST",
  "ERR_SSL_INAPPROPRIATE_FALLBACK",
  "ERR_SSL_UNSUPPORTED_COMPRESSION_ALGORITHM",
  "ERR_SSL_NO_SUITABLE_SIGNATURE_ALGORITHM",
  "ERR_SSL_NO_PROTOCOLS_AVAILABLE",
]);

const CLIENT_HELLO_INCOMPATIBLE_PATTERNS: ReadonlyArray<RegExp> = [
  /\bunsupported protocol\b/i,
  /\bversion too low\b/i,
  /\bno shared cipher\b/i,
  /\bno suitable key share\b/i,
  /\bunknown protocol\b/i,
  /\bwrong version number\b/i,
  /\bhttp request\b/i,
  /\binappropriate fallback\b/i,
  /\bunsupported compression algorithm\b/i,
  /\bno suitable signature algorithm\b/i,
  /\bno protocols available\b/i,
];

const CERTIFICATE_OR_ALERT_PATTERN = /\b(alert|certificate|unknown ca|revoked|expired)\b/i;

export const normalizeRemoteAddress = (address: string | undefined): string | undefined => {
  if (!address) return undefined;
  const trimmed = address.trim().toLowerCase();
  if (trimmed === "") return undefined;
  if (trimmed.startsWith("::ffff:")) {
    return trimmed.slice("::ffff:".length);
  }
  return trimmed;
};

export const isClientHelloIncompatibleError = (err: SmtpServerErrorLike): boolean => {
  const code = err.code?.toUpperCase();
  const reason = err.reason ?? "";
  const rawMessage = err.meta?.message ?? err.message ?? "";
  const combined = `${reason} ${rawMessage}`;

  if (
    (code && (code.includes("ALERT") || code.includes("CERTIFICATE"))) ||
    CERTIFICATE_OR_ALERT_PATTERN.test(combined)
  ) {
    return false;
  }

  if (code && CLIENT_HELLO_INCOMPATIBLE_CODES.has(code)) {
    return true;
  }

  return CLIENT_HELLO_INCOMPATIBLE_PATTERNS.some((pattern) => pattern.test(combined));
};

export const classifySmtpError = (err: SmtpServerErrorLike): ClassifiedSmtpError => {
  const remoteAddress = normalizeRemoteAddress(err.meta?.remoteAddress ?? err.remoteAddress);
  const code = err.code;
  const detail = (err.meta?.message ?? err.message ?? "Unknown SMTP error").trim();
  const isTlsHandshake = err.meta?.protocol === "smtp" && err.meta?.stage === "connect";

  if (!isTlsHandshake) {
    return {
      category: "smtp-server",
      remoteAddress,
      code,
      detail,
    };
  }

  return {
    category: isClientHelloIncompatibleError(err) ? "tls-client-incompatible" : "tls-handshake",
    remoteAddress,
    code,
    detail,
  };
};

export const isTlsCertificateHealthy = (
  validity: Option.Option<TlsCertificateValidity>,
  now: DateTime.Utc,
  safetyMargin: Duration.Duration,
): boolean => {
  if (Option.isNone(validity)) return false;
  const { validFrom, validTo } = validity.value;
  const cutoff = DateTime.subtractDuration(validTo, safetyMargin);
  return DateTime.isGreaterThanOrEqualTo(now, validFrom) && DateTime.isLessThan(now, cutoff);
};

interface IpTracker {
  readonly activeConnections: number;
  readonly probeFailures: ReadonlyArray<DateTime.Utc>;
  readonly cooldownUntil: Option.Option<DateTime.Utc>;
}

interface SmtpGuardState {
  readonly trackers: ReadonlyMap<string, IpTracker>;
  readonly sessionIps: ReadonlyMap<string, string>;
}

export type ConnectDecision =
  | { readonly allowed: true }
  | {
      readonly allowed: false;
      readonly reason: "tls-probe-cooldown" | "too-many-connections";
      readonly retryAfter?: Duration.Duration | undefined;
    };

export interface ProbeRecordResult {
  readonly throttled: boolean;
  readonly newlyThrottled: boolean;
  readonly failuresInWindow: number;
  readonly cooldown: Duration.Duration;
}

export interface SmtpConnectionGuardShape {
  readonly config: ResolvedSmtpGuardConfig;
  readonly tryConnect: (
    sessionId: string,
    remoteAddress: string | undefined,
    tlsCertificateHealthy: boolean,
  ) => Effect.Effect<ConnectDecision>;
  readonly releaseConnection: (sessionId: string) => Effect.Effect<void>;
  readonly recordIncompatibleTlsHandshake: (
    remoteAddress: string | undefined,
    tlsCertificateHealthy: boolean,
  ) => Effect.Effect<ProbeRecordResult>;
  readonly prune: Effect.Effect<void>;
}

const isCooldownActive = (
  cooldownUntil: Option.Option<DateTime.Utc>,
  now: DateTime.Utc,
): cooldownUntil is Option.Some<DateTime.Utc> =>
  Option.isSome(cooldownUntil) && DateTime.isGreaterThan(cooldownUntil.value, now);

const isTrackerIdle = (tracker: IpTracker, now: DateTime.Utc): boolean =>
  tracker.activeConnections === 0 &&
  !isCooldownActive(tracker.cooldownUntil, now) &&
  tracker.probeFailures.length === 0;

const pruneTrackers = (
  trackers: Map<string, IpTracker>,
  now: DateTime.Utc,
  window: Duration.Duration,
): void => {
  const windowStart = DateTime.subtractDuration(now, window);
  for (const [ip, tracker] of trackers) {
    const probeFailures =
      tracker.probeFailures.length > 0
        ? tracker.probeFailures.filter((ts) => DateTime.isGreaterThan(ts, windowStart))
        : tracker.probeFailures;
    const cooldownUntil = isCooldownActive(tracker.cooldownUntil, now)
      ? tracker.cooldownUntil
      : Option.none();
    const next: IpTracker =
      probeFailures.length === tracker.probeFailures.length &&
      cooldownUntil === tracker.cooldownUntil
        ? tracker
        : { ...tracker, probeFailures, cooldownUntil };
    if (isTrackerIdle(next, now)) {
      trackers.delete(ip);
    } else if (next !== tracker) {
      trackers.set(ip, next);
    }
  }
};

const ensureCapacity = (
  trackers: Map<string, IpTracker>,
  ip: string,
  now: DateTime.Utc,
  window: Duration.Duration,
  maxTrackedIps: number,
): void => {
  if (trackers.has(ip) || trackers.size < maxTrackedIps) return;
  pruneTrackers(trackers, now, window);
  if (trackers.size < maxTrackedIps) return;
  for (const [candidateIp, candidate] of trackers) {
    if (candidate.activeConnections === 0) {
      trackers.delete(candidateIp);
      break;
    }
  }
};

const emptyTracker: IpTracker = {
  activeConnections: 0,
  probeFailures: [],
  cooldownUntil: Option.none(),
};

export const makeSmtpConnectionGuard = Effect.fnUntraced(function* (
  guardConfig?: SmtpGuardConfig,
): Effect.fn.Return<SmtpConnectionGuardShape> {
  const config = resolveSmtpGuardConfig(guardConfig);
  const stateRef = yield* Ref.make<SmtpGuardState>({
    trackers: new Map(),
    sessionIps: new Map(),
  });

  const tryConnect = Effect.fnUntraced(function* (
    sessionId: string,
    remoteAddress: string | undefined,
    tlsCertificateHealthy: boolean,
  ): Effect.fn.Return<ConnectDecision> {
    const ip = normalizeRemoteAddress(remoteAddress);
    if (!ip) {
      return { allowed: true };
    }
    const now = yield* DateTime.now;
    return yield* Ref.modify(stateRef, (state): [ConnectDecision, SmtpGuardState] => {
      const existing = state.trackers.get(ip);

      if (
        tlsCertificateHealthy &&
        config.tlsProbeThreshold > 0 &&
        existing &&
        isCooldownActive(existing.cooldownUntil, now)
      ) {
        return [
          {
            allowed: false,
            reason: "tls-probe-cooldown",
            retryAfter: DateTime.distance(now, existing.cooldownUntil.value),
          },
          state,
        ];
      }

      if (
        config.maxConnectionsPerIp > 0 &&
        existing &&
        existing.activeConnections >= config.maxConnectionsPerIp
      ) {
        return [
          {
            allowed: false,
            reason: "too-many-connections",
          },
          state,
        ];
      }

      const trackers = new Map(state.trackers);
      ensureCapacity(trackers, ip, now, config.tlsProbeWindow, config.maxTrackedIps);
      const current = trackers.get(ip) ?? emptyTracker;
      trackers.set(ip, {
        ...current,
        activeConnections: current.activeConnections + 1,
      });
      const sessionIps = new Map(state.sessionIps);
      sessionIps.set(sessionId, ip);
      return [{ allowed: true }, { trackers, sessionIps }];
    });
  });

  const releaseConnection = Effect.fnUntraced(function* (
    sessionId: string,
  ): Effect.fn.Return<void> {
    const now = yield* DateTime.now;
    yield* Ref.update(stateRef, (state) => {
      const ip = state.sessionIps.get(sessionId);
      if (!ip) return state;

      const sessionIps = new Map(state.sessionIps);
      sessionIps.delete(sessionId);

      const tracker = state.trackers.get(ip);
      if (!tracker) return { trackers: state.trackers, sessionIps };

      const trackers = new Map(state.trackers);
      const next: IpTracker = {
        ...tracker,
        activeConnections: Math.max(0, tracker.activeConnections - 1),
      };
      if (isTrackerIdle(next, now)) {
        trackers.delete(ip);
      } else {
        trackers.set(ip, next);
      }
      return { trackers, sessionIps };
    });
  });

  const recordIncompatibleTlsHandshake = Effect.fnUntraced(function* (
    remoteAddress: string | undefined,
    tlsCertificateHealthy: boolean,
  ): Effect.fn.Return<ProbeRecordResult> {
    const ip = normalizeRemoteAddress(remoteAddress);
    if (!ip || !tlsCertificateHealthy || config.tlsProbeThreshold <= 0) {
      return {
        throttled: false,
        newlyThrottled: false,
        failuresInWindow: 0,
        cooldown: Duration.zero,
      };
    }
    const now = yield* DateTime.now;
    return yield* Ref.modify(stateRef, (state): [ProbeRecordResult, SmtpGuardState] => {
      const trackers = new Map(state.trackers);
      ensureCapacity(trackers, ip, now, config.tlsProbeWindow, config.maxTrackedIps);
      const current = trackers.get(ip) ?? emptyTracker;
      const windowStart = DateTime.subtractDuration(now, config.tlsProbeWindow);
      const probeFailures = [
        ...current.probeFailures.filter((ts) => DateTime.isGreaterThan(ts, windowStart)),
        now,
      ];
      const failuresInWindow = probeFailures.length;
      const alreadyThrottled = isCooldownActive(current.cooldownUntil, now);

      if (failuresInWindow >= config.tlsProbeThreshold) {
        const cooldownUntil = DateTime.addDuration(now, config.tlsProbeCooldown);
        trackers.set(ip, {
          ...current,
          probeFailures: [],
          cooldownUntil: Option.some(cooldownUntil),
        });
        return [
          {
            throttled: true,
            newlyThrottled: !alreadyThrottled,
            failuresInWindow,
            cooldown: config.tlsProbeCooldown,
          },
          { trackers, sessionIps: state.sessionIps },
        ];
      }

      trackers.set(ip, {
        ...current,
        probeFailures,
      });
      return [
        {
          throttled: alreadyThrottled,
          newlyThrottled: false,
          failuresInWindow,
          cooldown: alreadyThrottled
            ? DateTime.distance(now, current.cooldownUntil.value)
            : Duration.zero,
        },
        { trackers, sessionIps: state.sessionIps },
      ];
    });
  });

  const prune = Effect.gen(function* () {
    const now = yield* DateTime.now;
    yield* Ref.update(stateRef, (state) => {
      if (state.trackers.size === 0) return state;
      const trackers = new Map(state.trackers);
      pruneTrackers(trackers, now, config.tlsProbeWindow);
      return { trackers, sessionIps: state.sessionIps };
    });
  });

  return SmtpConnectionGuard.of({
    config,
    tryConnect,
    releaseConnection,
    recordIncompatibleTlsHandshake,
    prune,
  });
});

export class SmtpConnectionGuard extends Context.Service<
  SmtpConnectionGuard,
  SmtpConnectionGuardShape
>()("@letterchute/smtp/SmtpConnectionGuard") {
  static readonly layer = (config?: SmtpGuardConfig) =>
    Layer.effect(SmtpConnectionGuard, makeSmtpConnectionGuard(config));
}
