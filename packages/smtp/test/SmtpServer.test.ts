import net from "node:net";
import {
  AtomizeConfigService,
  defaultAtomizeConfig,
  EmailIngestorLive,
  EnclosureStorage,
  FeedRepository,
  InMemoryEnclosureStorageLive,
  WebSubHub,
  type CreateEntryParams,
  type Feed,
  type FeedEntryWithEnclosures,
  type FeedRepositoryShape,
  type WebSubHubShape,
} from "@atomize/core";
import { Effect, Exit, Layer, Option, Scope } from "effect";
import { HttpClient, HttpClientResponse } from "effect/http";
import nodemailer from "nodemailer";
import { describe, expect, it } from "vitest";
import { makeSmtpServerLayer, SmtpServerService } from "../src/SmtpServer.js";

const TEST_FEED: Feed = {
  id: 1,
  feedId: "feed12345678",
  inboxId: "inbox12345678",
  title: "Test Newsletter",
  icon: null,
  emailIcon: null,
  stripWrapperFormatting: true,
  fetchTrackingPixels: true,
  createdAt: "2026-01-01T00:00:00.000Z",
};

interface TestHarnessState {
  readonly feeds: Map<string, Feed>;
  readonly entries: Array<FeedEntryWithEnclosures>;
  readonly emailIcons: Map<number, string>;
}

const makeInMemoryFeedRepositoryLayer = (state: TestHarnessState) => {
  let nextEntryId = 1;
  let nextEnclosureId = 1;

  const repo: FeedRepositoryShape = {
    createFeed: () => Effect.die("not implemented"),
    getFeedByFeedId: (feedId) =>
      Effect.sync(() => {
        for (const feed of state.feeds.values()) {
          if (feed.feedId === feedId) return Option.some(feed);
        }
        return Option.none();
      }),
    getFeedByInboxId: (inboxId) =>
      Effect.sync(() => Option.fromUndefinedOr(state.feeds.get(inboxId))),
    getFeedByDbId: (id) =>
      Effect.sync(() => {
        for (const feed of state.feeds.values()) {
          if (feed.id === id) return Option.some(feed);
        }
        return Option.none();
      }),
    updateFeed: () => Effect.die("not implemented"),
    updateFeedEmailIcon: (feedDbId, emailIcon) =>
      Effect.sync(() => {
        state.emailIcons.set(feedDbId, emailIcon);
      }),
    deleteFeed: () => Effect.die("not implemented"),
    listEntries: (feedDbId) =>
      Effect.sync(() =>
        state.entries.filter((entry) => entry.feedDbId === feedDbId),
      ),
    getEntry: (feedDbId, entryPublicId) =>
      Effect.sync(() =>
        Option.fromUndefinedOr(
          state.entries.find(
            (entry) =>
              entry.feedDbId === feedDbId && entry.publicId === entryPublicId,
          ),
        ),
      ),
    createEntryWithEnclosures: (params: CreateEntryParams) =>
      Effect.sync(() => {
        const entry: FeedEntryWithEnclosures = {
          id: nextEntryId++,
          publicId: params.publicId,
          feedDbId: params.feedDbId,
          createdAt: params.createdAt,
          author: params.author,
          title: params.title,
          content: params.content,
          rawContent: params.rawContent ?? null,
          alternateFeedUrl: params.alternateFeedUrl,
          enclosures: params.enclosures.map((enc) => ({
            id: nextEnclosureId++,
            publicId: enc.publicId,
            mimeType: enc.mimeType,
            length: enc.length,
            filename: enc.filename,
          })),
        };
        state.entries.push(entry);
        return entry;
      }),
    pruneFeedBySize: () => Effect.succeed([]),
    pruneFeedByQuantity: () => Effect.succeed([]),
    pruneEntriesByQuantity: () => Effect.succeed(0),
    deleteExpiredEntries: () => Effect.succeed(0),
    findAndDeleteOrphanEnclosures: () => Effect.succeed([]),
    upsertWebSubSubscription: () => Effect.die("not implemented"),
    deleteWebSubSubscription: () => Effect.void,
    deleteWebSubSubscriptionById: () => Effect.void,
    listWebSubSubscriptions: () => Effect.succeed([]),
    countOtherWebSubSubscriptions: () => Effect.succeed(0),
    deleteExpiredWebSubSubscriptions: () => Effect.succeed(0),
  };

  return Layer.succeed(FeedRepository, repo);
};

const NoopWebSubHubLive: Layer.Layer<WebSubHub> = Layer.succeed(WebSubHub, {
  validateCallbackUrl: () => Effect.die("not implemented"),
  verifyAndApplySubscription: () => Effect.succeed(false),
  dispatchEntry: () => Effect.void,
} satisfies WebSubHubShape);

const makeTestLayer = (state: TestHarnessState) => {
  const configLayer = Layer.succeed(
    AtomizeConfigService,
    defaultAtomizeConfig({
      hostname: "localhost",
      environment: "development",
    }),
  );
  const repoLayer = makeInMemoryFeedRepositoryLayer(state);
  const httpClientLayer = Layer.succeed(
    HttpClient.HttpClient,
    HttpClient.make((request) =>
      Effect.succeed(
        HttpClientResponse.fromWeb(request, new Response("", { status: 200 })),
      ),
    ),
  );
  const baseLayer = Layer.mergeAll(
    configLayer,
    repoLayer,
    InMemoryEnclosureStorageLive,
    NoopWebSubHubLive,
    httpClientLayer,
  );
  const ingestorLayer = EmailIngestorLive.pipe(Layer.provide(baseLayer));
  const smtpLayer = makeSmtpServerLayer({ host: "127.0.0.1", port: 0 }).pipe(
    Layer.provide(Layer.mergeAll(configLayer, ingestorLayer)),
  );
  return Layer.mergeAll(baseLayer, ingestorLayer, smtpLayer);
};

const makeTransporter = (host: string, port: number) =>
  nodemailer.createTransport({
    host,
    port,
    secure: false,
    ignoreTLS: true,
  });

const canConnect = (host: string, port: number): Promise<boolean> =>
  new Promise((resolve) => {
    const socket = net.createConnection({ host, port });
    socket.once("connect", () => {
      socket.destroy();
      resolve(true);
    });
    socket.once("error", () => {
      socket.destroy();
      resolve(false);
    });
  });

describe("SmtpServer", () => {
  it("accepts a valid newsletter email with HTML, inline cid image, and attachment", async () => {
    const state: TestHarnessState = {
      feeds: new Map([[TEST_FEED.inboxId, TEST_FEED]]),
      entries: [],
      emailIcons: new Map(),
    };

    const program = Effect.gen(function* () {
      const server = yield* SmtpServerService;
      const storage = yield* EnclosureStorage;

      const inlinePng = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10, 1, 2, 3]);
      const attachmentPdf = Buffer.from("%PDF-1.4\nhello newsletter\n");

      const transporter = makeTransporter(server.host, server.port);
      yield* Effect.promise(() =>
        transporter.sendMail({
          from: "writer@newsletter.example.com",
          to: `${TEST_FEED.inboxId}@localhost`,
          subject: "Weekly Issue #42",
          html: '<h1>Hello!</h1><img src="cid:logo@example.com" alt="Logo" />',
          attachments: [
            {
              filename: "logo.png",
              content: inlinePng,
              contentType: "image/png",
              cid: "logo@example.com",
            },
            {
              filename: "issue-42.pdf",
              content: attachmentPdf,
              contentType: "application/pdf",
            },
          ],
        }),
      );

      expect(state.entries).toHaveLength(1);
      const entry = state.entries[0]!;
      expect(entry.title).toBe("Weekly Issue #42");
      expect(entry.author).toBe("writer@newsletter.example.com");
      expect(entry.enclosures).toHaveLength(2);
      expect(state.emailIcons.get(TEST_FEED.id)).toBe(
        "https://newsletter.example.com/favicon.ico",
      );

      const logoEnclosure = entry.enclosures.find(
        (enc) => enc.filename === "logo.png",
      );
      const pdfEnclosure = entry.enclosures.find(
        (enc) => enc.filename === "issue-42.pdf",
      );
      expect(logoEnclosure).toBeDefined();
      expect(pdfEnclosure).toBeDefined();

      expect(entry.content).toContain(
        `/files/${logoEnclosure!.publicId}/logo.png`,
      );
      expect(entry.content).not.toContain("cid:logo@example.com");

      const storedLogo = yield* storage.get(
        logoEnclosure!.publicId,
        logoEnclosure!.filename,
      );
      expect(Option.isSome(storedLogo)).toBe(true);
      expect(Buffer.from(Option.getOrThrow(storedLogo))).toEqual(inlinePng);

      const storedPdf = yield* storage.get(
        pdfEnclosure!.publicId,
        pdfEnclosure!.filename,
      );
      expect(Option.isSome(storedPdf)).toBe(true);
      expect(Buffer.from(Option.getOrThrow(storedPdf))).toEqual(attachmentPdf);
    }).pipe(Effect.provide(makeTestLayer(state)));

    await Effect.runPromise(program);
  });

  it("rejects blocked sender domains with SMTP 550", async () => {
    const state: TestHarnessState = {
      feeds: new Map([[TEST_FEED.inboxId, TEST_FEED]]),
      entries: [],
      emailIcons: new Map(),
    };

    const program = Effect.gen(function* () {
      const server = yield* SmtpServerService;
      const transporter = makeTransporter(server.host, server.port);

      const caught = yield* Effect.promise(async () => {
        try {
          await transporter.sendMail({
            from: "user@blogtrottr.com",
            to: `${TEST_FEED.inboxId}@localhost`,
            subject: "Should be blocked",
            text: "Loop prevention test",
          });
          return undefined;
        } catch (err) {
          return err as Error & { responseCode?: number };
        }
      });

      expect(caught).toBeDefined();
      expect(caught?.responseCode).toBe(550);
      expect(state.entries).toHaveLength(0);
    }).pipe(Effect.provide(makeTestLayer(state)));

    await Effect.runPromise(program);
  });

  it("rejects unknown recipient inbox with SMTP 550", async () => {
    const state: TestHarnessState = {
      feeds: new Map([[TEST_FEED.inboxId, TEST_FEED]]),
      entries: [],
      emailIcons: new Map(),
    };

    const program = Effect.gen(function* () {
      const server = yield* SmtpServerService;
      const transporter = makeTransporter(server.host, server.port);

      const caught = yield* Effect.promise(async () => {
        try {
          await transporter.sendMail({
            from: "writer@newsletter.example.com",
            to: "unknowninbox999@localhost",
            subject: "Unknown recipient",
            text: "Nobody home",
          });
          return undefined;
        } catch (err) {
          return err as Error & { responseCode?: number };
        }
      });

      expect(caught).toBeDefined();
      expect(caught?.responseCode).toBe(550);
      expect(state.entries).toHaveLength(0);
    }).pipe(Effect.provide(makeTestLayer(state)));

    await Effect.runPromise(program);
  });

  it("shuts down cleanly when the Effect scope closes", async () => {
    const state: TestHarnessState = {
      feeds: new Map([[TEST_FEED.inboxId, TEST_FEED]]),
      entries: [],
      emailIcons: new Map(),
    };

    const scope = await Effect.runPromise(Scope.make());
    let host = "";
    let port = 0;
    try {
      const context = await Effect.runPromise(
        Layer.buildWithScope(makeTestLayer(state), scope),
      );
      const server = await Effect.runPromise(
        Effect.provide(
          Effect.gen(function* () {
            return yield* SmtpServerService;
          }),
          context,
        ),
      );
      host = server.host;
      port = server.port;

      expect(port).toBeGreaterThan(0);
      expect(await canConnect(host, port)).toBe(true);
    } finally {
      await Effect.runPromise(Scope.close(scope, Exit.void));
    }

    expect(await canConnect(host, port)).toBe(false);
  });
});
