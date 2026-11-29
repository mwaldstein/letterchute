import crypto from "node:crypto";
import { Effect, Exit, Layer, Option } from "effect";
import {
  HttpClient,
  HttpClientRequest,
  HttpClientResponse,
} from "effect/http";
import { describe, expect, it, vi } from "vitest";
import {
  LetterchuteConfigService,
  FeedRepository,
  WebSubHub,
  WebSubHubLive,
  defaultLetterchuteConfig,
  isPrivateIp,
  signWebSubPayload,
  type Feed,
  type FeedEntryWithEnclosures,
  type FeedRepositoryShape,
  type WebSubSubscription,
} from "@letterchute/core";

const testConfig = defaultLetterchuteConfig({
  hostname: "letterchute.example.com",
  baseUrl: "https://letterchute.example.com",
  environment: "production",
  webSubLeaseSeconds: 86400,
});

const sampleFeed: Feed = {
  id: 7,
  feedId: "feedabcd1234",
  inboxId: "inboxabcd1234",
  title: "Sample Feed",
  icon: null,
  emailIcon: null,
  stripWrapperFormatting: true,
  fetchTrackingPixels: true,
  createdAt: "2026-01-01T00:00:00.000Z",
};

const sampleEntry: FeedEntryWithEnclosures = {
  id: 99,
  publicId: "entry99999999",
  feedDbId: 7,
  createdAt: "2026-02-01T08:00:00.000Z",
  author: "writer@example.org",
  title: "Hello WebSub",
  content: "<p>Body content</p>",
  rawContent: null,
  alternateFeedUrl: null,
  enclosures: [],
};

const makeStubRepo = (
  overrides?: Partial<FeedRepositoryShape>,
): FeedRepositoryShape => ({
  createFeed: () => Effect.die("unused"),
  getFeedByFeedId: () => Effect.succeed(Option.none()),
  getFeedByInboxId: () => Effect.succeed(Option.none()),
  getFeedByDbId: () => Effect.succeed(Option.none()),
  updateFeed: () => Effect.die("unused"),
  updateFeedEmailIcon: () => Effect.void,
  deleteFeed: () => Effect.void,
  listEntries: () => Effect.succeed([]),
  getEntry: () => Effect.succeed(Option.none()),
  createEntryWithEnclosures: () => Effect.die("unused"),
  createEntriesWithSharedEnclosures: () => Effect.die("unused"),
  pruneFeedBySize: () => Effect.succeed([]),
  pruneFeedByQuantity: () => Effect.succeed([]),
  pruneEntriesByQuantity: () => Effect.succeed(0),
  deleteExpiredEntries: () => Effect.succeed(0),
  findAndDeleteOrphanEnclosures: () => Effect.succeed([]),
  upsertWebSubSubscription: (params) =>
    Effect.succeed({
      id: 1,
      feedDbId: params.feedDbId,
      callback: params.callback,
      secret: params.secret,
      createdAt: params.createdAt,
    }),
  deleteWebSubSubscription: () => Effect.void,
  deleteWebSubSubscriptionById: () => Effect.void,
  listWebSubSubscriptions: () => Effect.succeed([]),
  countOtherWebSubSubscriptions: () => Effect.succeed(0),
  deleteExpiredWebSubSubscriptions: () => Effect.succeed(0),
  ...overrides,
});

const makeHubLayer = (params: {
  readonly repo?: Partial<FeedRepositoryShape>;
  readonly httpHandler?: (
    request: HttpClientRequest.HttpClientRequest,
    url: URL,
  ) => Effect.Effect<HttpClientResponse.HttpClientResponse>;
}) => {
  const repoLayer = Layer.succeed(FeedRepository, makeStubRepo(params.repo));
  const configLayer = Layer.succeed(LetterchuteConfigService, testConfig);
  const httpClientLayer = Layer.succeed(
    HttpClient.HttpClient,
    HttpClient.make((request, url) =>
      params.httpHandler
        ? params.httpHandler(request, url)
        : Effect.succeed(
            HttpClientResponse.fromWeb(request, new Response("", { status: 200 })),
          ),
    ),
  );

  return WebSubHubLive.pipe(
    Layer.provide(Layer.mergeAll(configLayer, repoLayer, httpClientLayer)),
  );
};

describe("WebSubHub", () => {
  describe("isPrivateIp", () => {
    it("identifies private and reserved IPv4 addresses", () => {
      // Loopback
      expect(isPrivateIp("127.0.0.1")).toBe(true);
      expect(isPrivateIp("127.255.255.254")).toBe(true);
      // RFC 1918
      expect(isPrivateIp("10.0.0.1")).toBe(true);
      expect(isPrivateIp("172.16.0.1")).toBe(true);
      expect(isPrivateIp("172.31.255.255")).toBe(true);
      expect(isPrivateIp("192.168.1.1")).toBe(true);
      // Link-local / cloud metadata
      expect(isPrivateIp("169.254.169.254")).toBe(true);
      // CGNAT
      expect(isPrivateIp("100.64.0.1")).toBe(true);
      expect(isPrivateIp("100.127.255.254")).toBe(true);
      // 0.0.0.0/8 and multicast
      expect(isPrivateIp("0.0.0.0")).toBe(true);
      expect(isPrivateIp("224.0.0.1")).toBe(true);
    });

    it("identifies private and reserved IPv6 addresses", () => {
      expect(isPrivateIp("::1")).toBe(true);
      expect(isPrivateIp("::")).toBe(true);
      expect(isPrivateIp("fc00::1")).toBe(true);
      expect(isPrivateIp("fd12:3456:789a::1")).toBe(true);
      expect(isPrivateIp("fe80::1")).toBe(true);
      expect(isPrivateIp("::ffff:127.0.0.1")).toBe(true);
      expect(isPrivateIp("::ffff:10.0.0.1")).toBe(true);
      expect(isPrivateIp("::ffff:169.254.169.254")).toBe(true);
    });

    it("allows public IPv4 and IPv6 addresses", () => {
      expect(isPrivateIp("93.184.216.34")).toBe(false);
      expect(isPrivateIp("8.8.8.8")).toBe(false);
      expect(isPrivateIp("172.15.255.255")).toBe(false);
      expect(isPrivateIp("172.32.0.1")).toBe(false);
      expect(isPrivateIp("100.63.255.255")).toBe(false);
      expect(isPrivateIp("100.128.0.1")).toBe(false);
      expect(isPrivateIp("2606:2800:220:1:248:1893:25c8:1946")).toBe(false);
      expect(isPrivateIp("::ffff:93.184.216.34")).toBe(false);
    });

    it("fails closed for non-IP strings", () => {
      expect(isPrivateIp("not-an-ip")).toBe(true);
      expect(isPrivateIp("")).toBe(true);
    });
  });

  describe("signWebSubPayload", () => {
    it("produces the expected sha256 HMAC digest", () => {
      const secret = "super-secret-key";
      const body = "<feed><title>Hello</title></feed>";
      const expected = `sha256=${crypto
        .createHmac("sha256", secret)
        .update(body)
        .digest("hex")}`;

      expect(signWebSubPayload(secret, body)).toBe(expected);
      expect(signWebSubPayload(secret, body)).toMatch(/^sha256=[0-9a-f]{64}$/);
    });
  });

  describe("validateCallbackUrl", () => {
    const runValidate = (callback: string) =>
      Effect.gen(function* () {
        const hub = yield* WebSubHub;
        return yield* hub.validateCallbackUrl(callback);
      }).pipe(Effect.provide(makeHubLayer({})), Effect.runPromiseExit);

    it("accepts a canonical public IP URL", async () => {
      const exit = await runValidate("https://93.184.216.34/callback");
      expect(Exit.isSuccess(exit)).toBe(true);
      if (Exit.isSuccess(exit)) {
        expect(exit.value.href).toBe("https://93.184.216.34/callback");
      }
    });

    it("rejects localhost and .local hosts", async () => {
      for (const url of [
        "http://localhost/cb",
        "https://sub.localhost/cb",
        "https://printer.local/cb",
      ]) {
        const exit = await runValidate(url);
        expect(Exit.isFailure(exit)).toBe(true);
      }
    });

    it("rejects own configured hostname", async () => {
      const exit = await runValidate("https://letterchute.example.com/webhook");
      expect(Exit.isFailure(exit)).toBe(true);
    });

    it("rejects private IP literals", async () => {
      for (const url of [
        "http://127.0.0.1/cb",
        "http://10.0.0.1/cb",
        "http://172.16.0.1/cb",
        "http://192.168.1.1/cb",
        "http://169.254.169.254/latest/meta-data/",
        "http://100.64.0.1/cb",
        "http://[::1]/cb",
      ]) {
        const exit = await runValidate(url);
        expect(Exit.isFailure(exit)).toBe(true);
      }
    });

    it("rejects non-http/https protocols", async () => {
      for (const url of [
        "ftp://93.184.216.34/cb",
        "file:///etc/passwd",
        "javascript:alert(1)",
      ]) {
        const exit = await runValidate(url);
        expect(Exit.isFailure(exit)).toBe(true);
      }
    });

    it("rejects non-canonical and malformed URLs", async () => {
      for (const url of [
        "not-a-url",
        "https://93.184.216.34", // missing trailing slash compared to parsed.href
        "https://93.184.216.34:443/cb", // default port stripped in parsed.href
        "https://EXAMPLE.COM/cb", // uppercase host normalized in parsed.href
      ]) {
        const exit = await runValidate(url);
        expect(Exit.isFailure(exit)).toBe(true);
      }
    });
  });

  describe("verifyAndApplySubscription", () => {
    it("echoes challenge and upserts subscription on subscribe", async () => {
      const upsertSpy = vi.fn(
        (params: {
          readonly feedDbId: number;
          readonly callback: string;
          readonly secret: string | null;
          readonly createdAt: string;
        }) =>
          Effect.succeed({
            id: 42,
            ...params,
          }),
      );

      let capturedUrl: URL | undefined;
      const layer = makeHubLayer({
        repo: { upsertWebSubSubscription: upsertSpy },
        httpHandler: (request, url) => {
          capturedUrl = url;
          const challenge = url.searchParams.get("hub.challenge") ?? "";
          return Effect.succeed(
            HttpClientResponse.fromWeb(request, new Response(challenge, { status: 200 })),
          );
        },
      });

      const ok = await Effect.gen(function* () {
        const hub = yield* WebSubHub;
        return yield* hub.verifyAndApplySubscription({
          feed: sampleFeed,
          mode: "subscribe",
          topic: "https://letterchute.example.com/feeds/feedabcd1234.xml",
          callback: "https://93.184.216.34/hook",
          secret: "my-secret",
        });
      }).pipe(Effect.provide(layer), Effect.runPromise);

      expect(ok).toBe(true);
      expect(capturedUrl?.searchParams.get("hub.mode")).toBe("subscribe");
      expect(capturedUrl?.searchParams.get("hub.topic")).toBe(
        "https://letterchute.example.com/feeds/feedabcd1234.xml",
      );
      expect(capturedUrl?.searchParams.get("hub.lease_seconds")).toBe("86400");
      expect(capturedUrl?.searchParams.get("hub.challenge")).toMatch(/^[a-z0-9]{64}$/);
      expect(upsertSpy).toHaveBeenCalledTimes(1);
      expect(upsertSpy).toHaveBeenCalledWith(
        expect.objectContaining({
          feedDbId: sampleFeed.id,
          callback: "https://93.184.216.34/hook",
          secret: "my-secret",
        }),
      );
    });

    it("rejects wrong challenge and does not upsert subscription", async () => {
      const upsertSpy = vi.fn(() => Effect.die("should not be called"));
      const layer = makeHubLayer({
        repo: { upsertWebSubSubscription: upsertSpy },
        httpHandler: (request) =>
          Effect.succeed(
            HttpClientResponse.fromWeb(
              request,
              new Response("wrong-challenge-value", { status: 200 }),
            ),
          ),
      });

      const ok = await Effect.gen(function* () {
        const hub = yield* WebSubHub;
        return yield* hub.verifyAndApplySubscription({
          feed: sampleFeed,
          mode: "subscribe",
          topic: "https://letterchute.example.com/feeds/feedabcd1234.xml",
          callback: "https://93.184.216.34/hook",
        });
      }).pipe(Effect.provide(layer), Effect.runPromise);

      expect(ok).toBe(false);
      expect(upsertSpy).not.toHaveBeenCalled();
    });

    it("returns false on non-2xx verification status", async () => {
      const upsertSpy = vi.fn(() => Effect.die("should not be called"));
      const layer = makeHubLayer({
        repo: { upsertWebSubSubscription: upsertSpy },
        httpHandler: (request, url) =>
          Effect.succeed(
            HttpClientResponse.fromWeb(
              request,
              new Response(url.searchParams.get("hub.challenge") ?? "", {
                status: 404,
              }),
            ),
          ),
      });

      const ok = await Effect.gen(function* () {
        const hub = yield* WebSubHub;
        return yield* hub.verifyAndApplySubscription({
          feed: sampleFeed,
          mode: "subscribe",
          topic: "https://letterchute.example.com/feeds/feedabcd1234.xml",
          callback: "https://93.184.216.34/hook",
        });
      }).pipe(Effect.provide(layer), Effect.runPromise);

      expect(ok).toBe(false);
      expect(upsertSpy).not.toHaveBeenCalled();
    });

    it("deletes subscription on mode: unsubscribe when challenge matches", async () => {
      const deleteSpy = vi.fn(() => Effect.void);
      let capturedUrl: URL | undefined;
      const layer = makeHubLayer({
        repo: { deleteWebSubSubscription: deleteSpy },
        httpHandler: (request, url) => {
          capturedUrl = url;
          return Effect.succeed(
            HttpClientResponse.fromWeb(
              request,
              new Response(url.searchParams.get("hub.challenge") ?? "", {
                status: 200,
              }),
            ),
          );
        },
      });

      const ok = await Effect.gen(function* () {
        const hub = yield* WebSubHub;
        return yield* hub.verifyAndApplySubscription({
          feed: sampleFeed,
          mode: "unsubscribe",
          topic: "https://letterchute.example.com/feeds/feedabcd1234.xml",
          callback: "https://93.184.216.34/hook",
        });
      }).pipe(Effect.provide(layer), Effect.runPromise);

      expect(ok).toBe(true);
      expect(capturedUrl?.searchParams.get("hub.mode")).toBe("unsubscribe");
      expect(capturedUrl?.searchParams.get("hub.lease_seconds")).toBeNull();
      expect(deleteSpy).toHaveBeenCalledWith(
        sampleFeed.id,
        "https://93.184.216.34/hook",
      );
    });
  });

  describe("dispatchEntry", () => {
    it("sends Atom XML with X-Hub-Signature and Link headers", async () => {
      const sub: WebSubSubscription = {
        id: 11,
        feedDbId: sampleFeed.id,
        createdAt: "2026-01-10T00:00:00.000Z",
        callback: "https://93.184.216.34/sub-1",
        secret: "signing-secret",
      };

      const captured: Array<{
        url: string;
        method: string;
        headers: Record<string, string>;
        body: string;
      }> = [];

      const layer = makeHubLayer({
        repo: {
          listWebSubSubscriptions: () => Effect.succeed([sub]),
        },
        httpHandler: (request, url) => {
          const bodyBytes =
            request.body._tag === "Uint8Array"
              ? new TextDecoder().decode(request.body.body)
              : "";
          captured.push({
            url: url.toString(),
            method: request.method,
            headers: { ...request.headers },
            body: bodyBytes,
          });
          return Effect.succeed(
            HttpClientResponse.fromWeb(request, new Response("ok", { status: 202 })),
          );
        },
      });

      await Effect.gen(function* () {
        const hub = yield* WebSubHub;
        yield* hub.dispatchEntry(sampleFeed, sampleEntry);
      }).pipe(Effect.provide(layer), Effect.runPromise);

      expect(captured).toHaveLength(1);
      const req = captured[0]!;
      expect(req.method).toBe("POST");
      expect(req.url).toBe("https://93.184.216.34/sub-1");
      expect(req.headers["content-type"]).toBe("application/atom+xml; charset=utf-8");
      expect(req.headers["link"]).toBe(
        '<https://letterchute.example.com/feeds/feedabcd1234.xml>; rel="self", <https://letterchute.example.com/feeds/feedabcd1234/websub>; rel="hub"',
      );
      expect(req.body).toContain('<feed xmlns="http://www.w3.org/2005/Atom">');
      expect(req.body).toContain("<title>Hello WebSub</title>");
      expect(req.headers["x-hub-signature"]).toBe(
        signWebSubPayload("signing-secret", req.body),
      );
    });

    it("omits X-Hub-Signature when subscription has no secret", async () => {
      const sub: WebSubSubscription = {
        id: 12,
        feedDbId: sampleFeed.id,
        createdAt: "2026-01-10T00:00:00.000Z",
        callback: "https://93.184.216.34/sub-no-secret",
        secret: null,
      };

      let receivedHeaders: Record<string, string> = {};
      const layer = makeHubLayer({
        repo: { listWebSubSubscriptions: () => Effect.succeed([sub]) },
        httpHandler: (request) => {
          receivedHeaders = { ...request.headers };
          return Effect.succeed(
            HttpClientResponse.fromWeb(request, new Response("ok", { status: 200 })),
          );
        },
      });

      await Effect.gen(function* () {
        const hub = yield* WebSubHub;
        yield* hub.dispatchEntry(sampleFeed, sampleEntry);
      }).pipe(Effect.provide(layer), Effect.runPromise);

      expect(receivedHeaders["x-hub-signature"]).toBeUndefined();
    });

    it("auto-deletes subscription on HTTP 410 Gone", async () => {
      const sub410: WebSubSubscription = {
        id: 21,
        feedDbId: sampleFeed.id,
        createdAt: "2026-01-10T00:00:00.000Z",
        callback: "https://93.184.216.34/gone",
        secret: null,
      };
      const sub200: WebSubSubscription = {
        id: 22,
        feedDbId: sampleFeed.id,
        createdAt: "2026-01-10T00:00:00.000Z",
        callback: "https://93.184.216.34/alive",
        secret: null,
      };

      const deleteByIdSpy = vi.fn(() => Effect.void);

      const layer = makeHubLayer({
        repo: {
          listWebSubSubscriptions: () => Effect.succeed([sub410, sub200]),
          deleteWebSubSubscriptionById: deleteByIdSpy,
        },
        httpHandler: (request, url) => {
          const status = url.pathname === "/gone" ? 410 : 200;
          return Effect.succeed(
            HttpClientResponse.fromWeb(request, new Response("", { status })),
          );
        },
      });

      await Effect.gen(function* () {
        const hub = yield* WebSubHub;
        yield* hub.dispatchEntry(sampleFeed, sampleEntry);
      }).pipe(Effect.provide(layer), Effect.runPromise);

      expect(deleteByIdSpy).toHaveBeenCalledTimes(1);
      expect(deleteByIdSpy).toHaveBeenCalledWith(21);
    });
  });
});
