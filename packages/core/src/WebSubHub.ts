import { recordStatus } from "./StatusFeed.js";
import crypto from "node:crypto";
import dns from "node:dns/promises";
import net from "node:net";
import { Context, Effect, Layer, Schedule } from "effect";
import { HttpBody, HttpClient, HttpClientRequest } from "effect/http";
import { renderAtomFeed } from "./AtomRenderer.js";
import {
  feedAtomUrl,
  feedWebSubUrl,
  generatePublicId,
  type Feed,
  type FeedEntryWithEnclosures,
} from "./Domain.js";
import { ValidationError, WebSubError, type StorageError } from "./Errors.js";
import { LetterchuteConfigService, FeedRepository } from "./Services.js";

const isPrivateIpv4 = (ip: string): boolean => {
  const parts = ip.split(".").map(Number);
  if (parts.length !== 4 || parts.some((n) => Number.isNaN(n))) return true;
  const [a, b] = parts as [number, number, number, number];
  if (a === 0) return true; // 0.0.0.0/8
  if (a === 10) return true; // 10.0.0.0/8
  if (a === 127) return true; // 127.0.0.0/8
  if (a === 169 && b === 254) return true; // 169.254.0.0/16 (link-local / cloud metadata)
  if (a === 172 && b >= 16 && b <= 31) return true; // 172.16.0.0/12
  if (a === 192 && b === 168) return true; // 192.168.0.0/16
  if (a === 100 && b >= 64 && b <= 127) return true; // 100.64.0.0/10 (CGNAT)
  if (a >= 224) return true; // multicast/reserved
  return false;
};

const isPrivateIpv6 = (ip: string): boolean => {
  const normalized = ip.toLowerCase();
  if (normalized === "::1" || normalized === "::") return true;
  if (normalized.startsWith("::ffff:")) {
    return isPrivateIpv4(normalized.slice("::ffff:".length));
  }
  if (normalized.startsWith("fc") || normalized.startsWith("fd")) return true; // fc00::/7
  if (
    normalized.startsWith("fe8") ||
    normalized.startsWith("fe9") ||
    normalized.startsWith("fea") ||
    normalized.startsWith("feb")
  )
    return true; // fe80::/10
  return false;
};

export const isPrivateIp = (ip: string): boolean => {
  const version = net.isIP(ip);
  if (version === 4) return isPrivateIpv4(ip);
  if (version === 6) return isPrivateIpv6(ip);
  return true;
};

export interface WebSubVerifyParams {
  readonly feed: Feed;
  readonly mode: "subscribe" | "unsubscribe";
  readonly topic: string;
  readonly callback: string;
  readonly secret?: string | undefined;
}

export interface WebSubHubShape {
  readonly validateCallbackUrl: (
    callback: string,
  ) => Effect.Effect<URL, ValidationError | WebSubError>;
  readonly verifyAndApplySubscription: (
    params: WebSubVerifyParams,
  ) => Effect.Effect<boolean, WebSubError | StorageError>;
  readonly dispatchEntry: (
    feed: Feed,
    entry: FeedEntryWithEnclosures,
  ) => Effect.Effect<void, never>;
}

export class WebSubHub extends Context.Service<WebSubHub, WebSubHubShape>()(
  "@letterchute/core/WebSubHub",
) {}

export const signWebSubPayload = (secret: string, body: string): string =>
  `sha256=${crypto.createHmac("sha256", secret).update(body).digest("hex")}`;

export const WebSubHubLive: Layer.Layer<
  WebSubHub,
  never,
  LetterchuteConfigService | FeedRepository | HttpClient.HttpClient
> = Layer.effect(
  WebSubHub,
  Effect.gen(function* () {
    const config = yield* LetterchuteConfigService;
    const repo = yield* FeedRepository;
    const httpClient = yield* HttpClient.HttpClient;

    const validateCallbackUrl = (
      callback: string,
    ): Effect.Effect<URL, ValidationError | WebSubError> =>
      Effect.gen(function* () {
        let parsed: URL;
        try {
          parsed = new URL(callback);
        } catch {
          return yield* new ValidationError({
            field: "hub.callback",
            message: "Invalid callback URL",
          });
        }
        if (parsed.href !== callback) {
          return yield* new ValidationError({
            field: "hub.callback",
            message: "Callback URL must be canonical",
          });
        }
        if (parsed.protocol !== "https:" && parsed.protocol !== "http:") {
          return yield* new ValidationError({
            field: "hub.callback",
            message: "Callback URL must use http or https",
          });
        }

        const rawHost = parsed.hostname.toLowerCase();
        const host =
          rawHost.startsWith("[") && rawHost.endsWith("]")
            ? rawHost.slice(1, -1)
            : rawHost;
        if (
          host === config.hostname.toLowerCase() ||
          host === "localhost" ||
          host.endsWith(".localhost") ||
          host.endsWith(".local")
        ) {
          return yield* new WebSubError({
            reason: `Callback host '${host}' is not allowed`,
          });
        }

        if (net.isIP(host) !== 0) {
          if (isPrivateIp(host)) {
            return yield* new WebSubError({
              reason: `Private IP callback '${host}' is not allowed`,
            });
          }
          return parsed;
        }

        const resolved = yield* Effect.tryPromise({
          try: () => dns.lookup(host, { all: true }),
          catch: (cause) =>
            new WebSubError({
              reason: `Failed to resolve callback host '${host}'`,
              cause,
            }),
        });
        if (resolved.length === 0 || resolved.some((r) => isPrivateIp(r.address))) {
          return yield* new WebSubError({
            reason: `Callback host '${host}' resolved to a private or disallowed IP`,
          });
        }

        return parsed;
      });

    const verifyAndApplySubscription = (
      params: WebSubVerifyParams,
    ): Effect.Effect<boolean, WebSubError | StorageError> =>
      Effect.gen(function* () {
        const challenge = generatePublicId(64);
        const verificationUrl = new URL(params.callback);
        verificationUrl.searchParams.append("hub.mode", params.mode);
        verificationUrl.searchParams.append("hub.topic", params.topic);
        verificationUrl.searchParams.append("hub.challenge", challenge);
        if (params.mode === "subscribe") {
          verificationUrl.searchParams.append(
            "hub.lease_seconds",
            String(config.webSubLeaseSeconds),
          );
        }

        const req = HttpClientRequest.get(verificationUrl.toString());
        const response = yield* httpClient.execute(req).pipe(
          Effect.timeout("5 seconds"),
          Effect.mapError(
            (cause) =>
              new WebSubError({
                reason: "WebSub verification request failed",
                cause,
              }),
          ),
        );

        if (response.status < 200 || response.status >= 300) {
          return false;
        }

        const bodyText = yield* response.text.pipe(
          Effect.mapError(
            (cause) =>
              new WebSubError({
                reason: "Failed reading verification response body",
                cause,
              }),
          ),
        );

        if (bodyText !== challenge) {
          return false;
        }

        if (params.mode === "subscribe") {
          yield* repo.upsertWebSubSubscription({
            feedDbId: params.feed.id,
            callback: params.callback,
            secret: params.secret ?? null,
            createdAt: new Date().toISOString(),
          });
        } else {
          yield* repo.deleteWebSubSubscription(params.feed.id, params.callback);
        }

        return true;
      });

    const dispatchEntry = (
      feed: Feed,
      entry: FeedEntryWithEnclosures,
    ): Effect.Effect<void, never> =>
      Effect.gen(function* () {
        const subs = yield* repo.listWebSubSubscriptions(feed.id);
        if (subs.length === 0) return;

        const body = renderAtomFeed({ feed, entries: [entry], config });
        const linkHeader = `<${feedAtomUrl(feed, config)}>; rel="self", <${feedWebSubUrl(feed, config)}>; rel="hub"`;

        yield* Effect.forEach(
          subs,
          (sub) =>
            Effect.gen(function* () {
              let req = HttpClientRequest.post(sub.callback).pipe(
                HttpClientRequest.setHeader(
                  "content-type",
                  "application/atom+xml; charset=utf-8",
                ),
                HttpClientRequest.setHeader("link", linkHeader),
                HttpClientRequest.setBody(
                  HttpBody.text(body, "application/atom+xml; charset=utf-8"),
                ),
              );
              if (sub.secret !== null) {
                req = HttpClientRequest.setHeader(
                  req,
                  "x-hub-signature",
                  signWebSubPayload(sub.secret, body),
                );
              }

              const res = yield* httpClient.execute(req).pipe(
                Effect.timeout("5 seconds"),
                Effect.retry({
                  schedule: Schedule.exponential("500 millis"),
                  times: 1,
                }),
              );

              if (res.status === 410) {
                yield* repo.deleteWebSubSubscriptionById(sub.id);
                yield* Effect.logInfo("Removed WebSub subscription after 410").pipe(
                  Effect.annotateLogs({
                    feedId: feed.feedId,
                    callback: sub.callback,
                  }),
                );
              } else if (res.status >= 400) {
                yield* Effect.logWarning("WebSub dispatch received error status").pipe(
                  Effect.andThen(recordStatus({ webSub: 1 })),
                  Effect.annotateLogs({
                    feedId: feed.feedId,
                    callback: sub.callback,
                    status: res.status,
                  }),
                );
              }
            }).pipe(
              Effect.catchCause((cause) =>
                Effect.logWarning("WebSub dispatch failed").pipe(
                  Effect.andThen(recordStatus({ webSub: 1 })),
                  Effect.annotateLogs({
                    feedId: feed.feedId,
                    callback: sub.callback,
                    cause: String(cause),
                  }),
                ),
              ),
            ),
          { concurrency: 8 },
        );
      }).pipe(
        Effect.catchCause((cause) =>
          Effect.logWarning("Failed listing WebSub subscriptions").pipe(
            Effect.andThen(recordStatus({ webSub: 1 })),
            Effect.annotateLogs({ feedId: feed.feedId, cause: String(cause) }),
          ),
        ),
      );

    return {
      validateCallbackUrl,
      verifyAndApplySubscription,
      dispatchEntry,
    };
  }),
);
