import { createServer } from "node:http";
import { Context, Effect, Exit, Layer, Option, Ref, Scope } from "effect";
import {
  HttpClient,
  HttpClientResponse,
  HttpRouter,
  HttpServer,
} from "effect/http";
import { NodeHttpServer } from "@effect/platform-node";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  LetterchuteConfigService,
  EnclosureStorage,
  FeedNotFoundError,
  FeedRepository,
  InMemoryEnclosureStorageLive,
  WebSubHubLive,
  defaultLetterchuteConfig,
  type Feed,
  type FeedEntryWithEnclosures,
  type FeedRepositoryShape,
  type WebSubSubscription,
} from "@letterchute/core";
import { LetterchuteHttpRoutesLive } from "../src/index.js";

const makeInMemoryFeedRepository = (): Layer.Layer<FeedRepository> =>
  Layer.effect(
    FeedRepository,
    Effect.gen(function* () {
      const nextIdRef = yield* Ref.make(1);
      const feedsRef = yield* Ref.make(new Map<string, Feed>());
      const entriesRef = yield* Ref.make(
        new Map<number, Array<FeedEntryWithEnclosures>>(),
      );
      const subsRef = yield* Ref.make(new Map<number, Array<WebSubSubscription>>());

      const nextId = () => Ref.getAndUpdate(nextIdRef, (n) => n + 1);

      const repo: FeedRepositoryShape = {
        createFeed: (params) =>
          Effect.gen(function* () {
            const id = yield* nextId();
            const feed: Feed = {
              id,
              feedId: params.feedId,
              inboxId: params.inboxId,
              title: params.title,
              icon: null,
              emailIcon: null,
              stripWrapperFormatting: params.stripWrapperFormatting ?? true,
              fetchTrackingPixels: params.fetchTrackingPixels ?? true,
              createdAt: params.createdAt,
            };
            yield* Ref.update(feedsRef, (map) => {
              const next = new Map(map);
              next.set(feed.feedId, feed);
              return next;
            });
            return feed;
          }),
        getFeedByFeedId: (feedId) =>
          Ref.get(feedsRef).pipe(
            Effect.map((map) => Option.fromUndefinedOr(map.get(feedId))),
          ),
        getFeedByInboxId: (inboxId) =>
          Ref.get(feedsRef).pipe(
            Effect.map((map) => {
              for (const feed of map.values()) {
                if (feed.inboxId === inboxId) return Option.some(feed);
              }
              return Option.none();
            }),
          ),
        getFeedByDbId: (dbId) =>
          Ref.get(feedsRef).pipe(
            Effect.map((map) => {
              for (const feed of map.values()) {
                if (feed.id === dbId) return Option.some(feed);
              }
              return Option.none();
            }),
          ),
        updateFeed: (feedId, patch) =>
          Effect.gen(function* () {
            const existing = (yield* Ref.get(feedsRef)).get(feedId);
            if (!existing) {
              return yield* new FeedNotFoundError({ feedId });
            }
            const updated: Feed = {
              ...existing,
              title: patch.title,
              icon: patch.icon,
              stripWrapperFormatting:
                patch.stripWrapperFormatting ?? existing.stripWrapperFormatting,
              fetchTrackingPixels:
                patch.fetchTrackingPixels ?? existing.fetchTrackingPixels,
            };
            yield* Ref.update(feedsRef, (map) => {
              const next = new Map(map);
              next.set(feedId, updated);
              return next;
            });
            return updated;
          }),
        updateFeedEmailIcon: (feedDbId, emailIcon) =>
          Ref.update(feedsRef, (map) => {
            const next = new Map(map);
            for (const [k, f] of next) {
              if (f.id === feedDbId) {
                next.set(k, { ...f, emailIcon });
              }
            }
            return next;
          }),
        deleteFeed: (feedId) =>
          Effect.gen(function* () {
            const existing = (yield* Ref.get(feedsRef)).get(feedId);
            if (!existing) {
              return yield* new FeedNotFoundError({ feedId });
            }
            yield* Ref.update(feedsRef, (map) => {
              const next = new Map(map);
              next.delete(feedId);
              return next;
            });
            yield* Ref.update(entriesRef, (map) => {
              const next = new Map(map);
              next.delete(existing.id);
              return next;
            });
          }),
        listEntries: (feedDbId) =>
          Ref.get(entriesRef).pipe(
            Effect.map((map) => [...(map.get(feedDbId) ?? [])]),
          ),
        getEntry: (feedDbId, entryPublicId) =>
          Ref.get(entriesRef).pipe(
            Effect.map((map) =>
              Option.fromUndefinedOr(
                (map.get(feedDbId) ?? []).find(
                  (e) => e.publicId === entryPublicId,
                ),
              ),
            ),
          ),
        createEntryWithEnclosures: (params) =>
          Effect.gen(function* () {
            const id = yield* nextId();
            const entry: FeedEntryWithEnclosures = {
              id,
              publicId: params.publicId,
              feedDbId: params.feedDbId,
              createdAt: params.createdAt,
              author: params.author,
              title: params.title,
              content: params.content,
              rawContent: params.rawContent ?? null,
              alternateFeedUrl: params.alternateFeedUrl,
              enclosures: params.enclosures.map((enc, idx) => ({
                id: id * 100 + idx,
                publicId: enc.publicId,
                mimeType: enc.mimeType,
                length: enc.length,
                filename: enc.filename,
              })),
            };
            yield* Ref.update(entriesRef, (map) => {
              const next = new Map(map);
              const existing = next.get(params.feedDbId) ?? [];
              next.set(params.feedDbId, [entry, ...existing]);
              return next;
            });
            return entry;
          }),
        createEntriesWithSharedEnclosures: () => Effect.die("unused"),
        pruneFeedBySize: () => Effect.succeed([]),
        pruneFeedByQuantity: () => Effect.succeed([]),
        pruneEntriesByQuantity: () => Effect.succeed(0),
        deleteExpiredEntries: () => Effect.succeed(0),
        findAndDeleteOrphanEnclosures: () => Effect.succeed([]),
        upsertWebSubSubscription: (params) =>
          Effect.gen(function* () {
            const id = yield* nextId();
            const sub: WebSubSubscription = {
              id,
              feedDbId: params.feedDbId,
              createdAt: params.createdAt,
              callback: params.callback,
              secret: params.secret,
            };
            yield* Ref.update(subsRef, (map) => {
              const next = new Map(map);
              const existing = (next.get(params.feedDbId) ?? []).filter(
                (s) => s.callback !== params.callback,
              );
              next.set(params.feedDbId, [...existing, sub]);
              return next;
            });
            return sub;
          }),
        deleteWebSubSubscription: (feedDbId, callback) =>
          Ref.update(subsRef, (map) => {
            const next = new Map(map);
            next.set(
              feedDbId,
              (next.get(feedDbId) ?? []).filter((s) => s.callback !== callback),
            );
            return next;
          }),
        deleteWebSubSubscriptionById: (id) =>
          Ref.update(subsRef, (map) => {
            const next = new Map(map);
            for (const [k, list] of next) {
              next.set(
                k,
                list.filter((s) => s.id !== id),
              );
            }
            return next;
          }),
        listWebSubSubscriptions: (feedDbId) =>
          Ref.get(subsRef).pipe(
            Effect.map((map) => [...(map.get(feedDbId) ?? [])]),
          ),
        countOtherWebSubSubscriptions: (feedDbId, excludeCallback) =>
          Ref.get(subsRef).pipe(
            Effect.map(
              (map) =>
                (map.get(feedDbId) ?? []).filter(
                  (s) => s.callback !== excludeCallback,
                ).length,
            ),
          ),
        deleteExpiredWebSubSubscriptions: () => Effect.succeed(0),
      };

      return repo;
    }),
  );

describe("Letterchute HTTP Routes", () => {
  const config = defaultLetterchuteConfig({
    hostname: "letterchute.test",
    baseUrl: "http://letterchute.test",
  });

  let baseUrl = "";
  let closeServer: () => Promise<void>;
  let repoService: FeedRepositoryShape;
  let enclosureService: EnclosureStorage["Service"];

  beforeAll(async () => {
    const configLayer = Layer.succeed(LetterchuteConfigService, config);
    const repoLayer = makeInMemoryFeedRepository();
    const enclosureLayer = InMemoryEnclosureStorageLive;
    const mockHttpClient = Layer.succeed(
      HttpClient.HttpClient,
      HttpClient.make((req) =>
        Effect.succeed(
          HttpClientResponse.fromWeb(req, new Response("", { status: 200 })),
        ),
      ),
    );
    const webSubLayer = WebSubHubLive.pipe(
      Layer.provide(Layer.mergeAll(configLayer, repoLayer, mockHttpClient)),
    );

    const serverLayer = NodeHttpServer.layer(createServer, {
      port: 0,
      host: "127.0.0.1",
    });

    const appLayer = HttpRouter.serve(LetterchuteHttpRoutesLive, {
      disableLogger: true,
      disableListenLog: true,
    }).pipe(
      Layer.provideMerge(serverLayer),
      Layer.provideMerge(
        Layer.mergeAll(configLayer, repoLayer, enclosureLayer, webSubLayer),
      ),
    );

    const scope = Effect.runSync(Scope.make());
    const ctx = await Effect.runPromise(Layer.buildWithScope(appLayer, scope));
    const server = Context.get(ctx, HttpServer.HttpServer);
    repoService = Context.get(ctx, FeedRepository);
    enclosureService = Context.get(ctx, EnclosureStorage);

    baseUrl = HttpServer.formatAddress(server.address);
    closeServer = () => Effect.runPromise(Scope.close(scope, Exit.void));
  });

  afterAll(async () => {
    if (closeServer) {
      await closeServer();
    }
  });

  it("GET / renders the Letterchute home page", async () => {
    const res = await fetch(`${baseUrl}/`);
    expect(res.status).toBe(200);
    expect(res.headers.get("content-type")).toContain("text/html");
    const html = await res.text();
    expect(html).toContain("Letterchute");
    expect(html).toContain("Create a feed");
  });

  it("GET /health and /favicon.svg return expected responses", async () => {
    const health = await fetch(`${baseUrl}/health`);
    expect(health.status).toBe(200);
    expect(await health.json()).toEqual({ status: "ok" });

    const favicon = await fetch(`${baseUrl}/favicon.svg`);
    expect(favicon.status).toBe(200);
    expect(favicon.headers.get("content-type")).toContain("image/svg+xml");
    expect(favicon.headers.get("cache-control")).toBe("public, max-age=86400");
  });

  it("POST /feeds (JSON) creates feed with separate feedId and inboxId", async () => {
    const res = await fetch(`${baseUrl}/feeds`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        accept: "application/json",
      },
      body: JSON.stringify({ title: "Weekly Engineering" }),
    });
    expect(res.status).toBe(201);
    const data = (await res.json()) as {
      feedId: string;
      inboxId: string;
      email: string;
      feed: string;
      settingsUrl: string;
    };
    expect(data.feedId).toMatch(/^[a-z0-9]{32}$/);
    expect(data.inboxId).toMatch(/^[a-z0-9]{32}$/);
    expect(data.feedId).not.toBe(data.inboxId);
    expect(data.email).toBe(`${data.inboxId}@letterchute.test`);
    expect(data.feed).toBe(`http://letterchute.test/feeds/${data.feedId}.xml`);
    expect(data.settingsUrl).toBe(`http://letterchute.test/feeds/${data.feedId}`);
  });

  it("GET /feeds/:feedId.xml returns Atom XML with ETag and 304 on If-None-Match", async () => {
    const createRes = await fetch(`${baseUrl}/feeds`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ title: "Atom ETag Test" }),
    });
    const { feedId } = (await createRes.json()) as { feedId: string };

    const xmlRes = await fetch(`${baseUrl}/feeds/${feedId}.xml`);
    expect(xmlRes.status).toBe(200);
    expect(xmlRes.headers.get("content-type")).toBe(
      "application/atom+xml; charset=utf-8",
    );
    expect(xmlRes.headers.get("x-robots-tag")).toBe("none");
    expect(xmlRes.headers.get("cache-control")).toBe("private, max-age=60");
    const etag = xmlRes.headers.get("etag");
    expect(etag).toMatch(/^W\/"[0-9a-f]+"$/);
    const xml = await xmlRes.text();
    expect(xml).toContain('<feed xmlns="http://www.w3.org/2005/Atom">');
    expect(xml).toContain("<title>Atom ETag Test</title>");

    const cachedRes = await fetch(`${baseUrl}/feeds/${feedId}.xml`, {
      headers: { "if-none-match": etag! },
    });
    expect(cachedRes.status).toBe(304);
  });

  it("GET /feeds/:feedId/entries/:entryId.html returns strict CSP and X-Robots-Tag: none", async () => {
    const createRes = await fetch(`${baseUrl}/feeds`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ title: "Entry CSP Test" }),
    });
    const { feedId } = (await createRes.json()) as { feedId: string };
    const feedOpt = await Effect.runPromise(repoService.getFeedByFeedId(feedId));
    const feed = Option.getOrThrow(feedOpt);

    const entry = await Effect.runPromise(
      repoService.createEntryWithEnclosures({
        feedDbId: feed.id,
        publicId: "entryabc12345",
        createdAt: "2026-11-28T12:00:00.000Z",
        author: "newsletter@example.com",
        title: "Issue #1",
        content: "<p>Hello newsletter reader!</p>",
        alternateFeedUrl: null,
        enclosures: [],
      }),
    );

    const res = await fetch(
      `${baseUrl}/feeds/${feedId}/entries/${entry.publicId}.html`,
    );
    expect(res.status).toBe(200);
    expect(res.headers.get("content-type")).toBe("text/html; charset=utf-8");
    expect(res.headers.get("content-security-policy")).toBe(
      "default-src 'self'; img-src *; style-src 'self' 'unsafe-inline'; frame-src 'none'; object-src 'none'; form-action 'self'; frame-ancestors 'none'",
    );
    expect(res.headers.get("cross-origin-embedder-policy")).toBe("unsafe-none");
    expect(res.headers.get("x-robots-tag")).toBe("none");
    expect(res.headers.get("cache-control")).toBe("private, max-age=300");
    expect(await res.text()).toBe("<p>Hello newsletter reader!</p>");
  });

  it("PATCH /feeds/:feedId updates title/icon and DELETE /feeds/:feedId deletes feed", async () => {
    const createRes = await fetch(`${baseUrl}/feeds`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ title: "Original Title" }),
    });
    const { feedId } = (await createRes.json()) as { feedId: string };

    const patchRes = await fetch(`${baseUrl}/feeds/${feedId}`, {
      method: "PATCH",
      headers: {
        "content-type": "application/json",
        accept: "application/json",
      },
      body: JSON.stringify({
        title: "Updated Title",
        icon: "https://example.com/icon.png",
      }),
    });
    expect(patchRes.status).toBe(200);
    const patched = (await patchRes.json()) as { feed: Feed };
    expect(patched.feed.title).toBe("Updated Title");
    expect(patched.feed.icon).toBe("https://example.com/icon.png");

    const deleteRes = await fetch(`${baseUrl}/feeds/${feedId}`, {
      method: "DELETE",
      headers: { accept: "application/json" },
    });
    expect(deleteRes.status).toBe(200);
    expect(await deleteRes.json()).toEqual({ deleted: true });

    const afterDelete = await fetch(`${baseUrl}/feeds/${feedId}`);
    expect(afterDelete.status).toBe(404);
  });

  it("POST /feeds/:feedId/websub rejects localhost and private IP callbacks with 400 (SSRF protection)", async () => {
    const createRes = await fetch(`${baseUrl}/feeds`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ title: "WebSub SSRF Test" }),
    });
    const { feedId, feed: topicUrl } = (await createRes.json()) as {
      feedId: string;
      feed: string;
    };

    const localhostRes = await fetch(`${baseUrl}/feeds/${feedId}/websub`, {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({
        "hub.mode": "subscribe",
        "hub.topic": topicUrl,
        "hub.callback": "http://localhost:8080/hook",
      }).toString(),
    });
    expect(localhostRes.status).toBe(400);

    const privateIpRes = await fetch(`${baseUrl}/feeds/${feedId}/websub`, {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({
        "hub.mode": "subscribe",
        "hub.topic": topicUrl,
        "hub.callback": "http://169.254.169.254/latest/meta-data/",
      }).toString(),
    });
    expect(privateIpRes.status).toBe(400);
  });

  it("GET /files/:publicId/:filename serves enclosure bytes with nosniff and sandbox CSP", async () => {
    const payload = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
    await Effect.runPromise(
      enclosureService.put("encpublic123", "logo.png", payload),
    );

    const res = await fetch(`${baseUrl}/files/encpublic123/logo.png`);
    expect(res.status).toBe(200);
    expect(res.headers.get("content-type")).toBe("image/png");
    expect(res.headers.get("x-content-type-options")).toBe("nosniff");
    expect(res.headers.get("content-security-policy")).toBe(
      "default-src 'none'; sandbox",
    );
    expect(res.headers.get("x-robots-tag")).toBe("none");
    expect(res.headers.get("cache-control")).toBe(
      "public, max-age=2592000, immutable",
    );
    const bytes = new Uint8Array(await res.arrayBuffer());
    expect(Array.from(bytes)).toEqual(Array.from(payload));

    const missing = await fetch(`${baseUrl}/files/encpublic123/missing.png`);
    expect(missing.status).toBe(404);
  });

  it("returns 404 for unknown routes (HTML and JSON)", async () => {
    const htmlRes = await fetch(`${baseUrl}/does-not-exist`);
    expect(htmlRes.status).toBe(404);
    expect(htmlRes.headers.get("content-type")).toContain("text/html");

    const jsonRes = await fetch(`${baseUrl}/does-not-exist`, {
      headers: { accept: "application/json" },
    });
    expect(jsonRes.status).toBe(404);
    expect(await jsonRes.json()).toEqual({ error: "Not found" });
  });
});
