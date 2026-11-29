import { Effect, Exit, Layer, Option } from "effect";
import { HttpClient, HttpClientResponse } from "effect/http";
import { describe, expect, it, vi } from "vitest";
import {
  LetterchuteConfigService,
  EMAIL_CLIENT_USER_AGENT,
  EmailIngestor,
  EmailIngestorLive,
  EnclosureStorage,
  FeedRepository,
  InMemoryEnclosureStorageLive,
  WebSubHub,
  defaultLetterchuteConfig,
  type LetterchuteConfig,
  type CreateEntryParams,
  type Feed,
  type FeedEntryWithEnclosures,
  type FeedRepositoryShape,
} from "@letterchute/core";

const prodConfig = defaultLetterchuteConfig({
  hostname: "feeds.example.com",
  baseUrl: "https://feeds.example.com",
  environment: "production",
});

const devConfig = defaultLetterchuteConfig({
  hostname: "localhost",
  baseUrl: "http://localhost:3000",
  environment: "development",
});

const sampleFeed: Feed = {
  id: 3,
  feedId: "feed33333333",
  inboxId: "inbox33333333",
  title: "My Newsletter",
  icon: null,
  emailIcon: null,
  stripWrapperFormatting: true,
  fetchTrackingPixels: true,
  createdAt: "2026-01-01T00:00:00.000Z",
};

const makeStubRepo = (
  overrides?: Partial<FeedRepositoryShape>,
): FeedRepositoryShape => ({
  createFeed: () => Effect.die("unused"),
  getFeedByFeedId: () => Effect.succeed(Option.none()),
  getFeedByInboxId: (inboxId) =>
    Effect.succeed(
      inboxId === sampleFeed.inboxId ? Option.some(sampleFeed) : Option.none(),
    ),
  getFeedByDbId: () => Effect.succeed(Option.none()),
  updateFeed: () => Effect.die("unused"),
  updateFeedEmailIcon: () => Effect.void,
  deleteFeed: () => Effect.void,
  listEntries: () => Effect.succeed([]),
  getEntry: () => Effect.succeed(Option.none()),
  createEntryWithEnclosures: (params: CreateEntryParams) =>
    Effect.succeed({
      id: 100,
      publicId: params.publicId,
      feedDbId: params.feedDbId,
      createdAt: params.createdAt,
      author: params.author,
      title: params.title,
      content: params.content,
      rawContent: params.rawContent ?? null,
      alternateFeedUrl: params.alternateFeedUrl,
      enclosures: params.enclosures.map((enc, idx) => ({
        id: idx + 1,
        ...enc,
      })),
    } satisfies FeedEntryWithEnclosures),
  createEntriesWithSharedEnclosures: () => Effect.die("unused"),
  pruneFeedBySize: () => Effect.succeed([]),
  pruneFeedByQuantity: () => Effect.succeed([]),
  pruneEntriesByQuantity: () => Effect.succeed(0),
  deleteExpiredEntries: () => Effect.succeed(0),
  findAndDeleteOrphanEnclosures: () => Effect.succeed([]),
  upsertWebSubSubscription: () => Effect.die("unused"),
  deleteWebSubSubscription: () => Effect.void,
  deleteWebSubSubscriptionById: () => Effect.void,
  listWebSubSubscriptions: () => Effect.succeed([]),
  countOtherWebSubSubscriptions: () => Effect.succeed(0),
  deleteExpiredWebSubSubscriptions: () => Effect.succeed(0),
  ...overrides,
});

const makeTestLayers = (options?: {
  readonly config?: LetterchuteConfig;
  readonly repo?: Partial<FeedRepositoryShape>;
  readonly dispatchEntry?: (
    feed: Feed,
    entry: FeedEntryWithEnclosures,
  ) => Effect.Effect<void, never>;
  readonly httpClient?: HttpClient.HttpClient;
}) => {
  const configLayer = Layer.succeed(
    LetterchuteConfigService,
    options?.config ?? prodConfig,
  );
  const repo = makeStubRepo(options?.repo);
  const repoLayer = Layer.succeed(FeedRepository, {
    ...repo,
    createEntriesWithSharedEnclosures: options?.repo?.createEntriesWithSharedEnclosures ??
      ((entries, enclosures) =>
        Effect.forEach(entries, (entry) => repo.createEntryWithEnclosures({ ...entry, enclosures }))),
  });
  const webSubLayer = Layer.succeed(WebSubHub, {
    validateCallbackUrl: () => Effect.die("unused"),
    verifyAndApplySubscription: () => Effect.die("unused"),
    dispatchEntry: options?.dispatchEntry ?? (() => Effect.void),
  });
  const httpClientLayer = Layer.succeed(
    HttpClient.HttpClient,
    options?.httpClient ??
      HttpClient.make((request) =>
        Effect.succeed(
          HttpClientResponse.fromWeb(request, new Response("", { status: 200 })),
        ),
      ),
  );
  const baseDeps = Layer.mergeAll(
    configLayer,
    repoLayer,
    InMemoryEnclosureStorageLive,
    webSubLayer,
    httpClientLayer,
  );
  const ingestorLayer = EmailIngestorLive.pipe(Layer.provide(baseDeps));
  return Layer.mergeAll(baseDeps, ingestorLayer);
};

describe("EmailIngestor", () => {
  describe("validateSender", () => {
    const runValidate = (from: string, config: LetterchuteConfig = prodConfig) =>
      Effect.gen(function* () {
        const ingestor = yield* EmailIngestor;
        return yield* ingestor.validateSender(from);
      }).pipe(Effect.provide(makeTestLayers({ config })), Effect.runPromiseExit);

    it("allows valid sender addresses", async () => {
      for (const addr of [
        "newsletter@example.com",
        "User.Name+tag@sub.example.org",
        "  trimmed@domain.co  ",
      ]) {
        const exit = await runValidate(addr);
        expect(Exit.isSuccess(exit)).toBe(true);
      }
    });

    it("blocks blogtrottr.com and feedrabbit.com (case-insensitive)", async () => {
      for (const addr of [
        "digest@blogtrottr.com",
        "alerts@BLOGTROTTR.COM",
        "updates@feedrabbit.com",
        "News@FeedRabbit.com",
      ]) {
        const exit = await runValidate(addr);
        expect(Exit.isFailure(exit)).toBe(true);
      }
    });

    it("rejects malformed email addresses", async () => {
      for (const addr of [
        "",
        "not-an-email",
        "missing-domain@",
        "@missing-local.com",
        "no-tld@example",
        "space in@example.com",
      ]) {
        const exit = await runValidate(addr);
        expect(Exit.isFailure(exit)).toBe(true);
      }
    });

    it("allows @localhost senders only in development mode", async () => {
      expect(Exit.isFailure(await runValidate("tester@localhost", prodConfig))).toBe(
        true,
      );
      expect(Exit.isSuccess(await runValidate("tester@localhost", devConfig))).toBe(
        true,
      );
    });
  });

  describe("resolveRecipient", () => {
    const runResolve = (to: string, config: LetterchuteConfig = prodConfig) =>
      Effect.gen(function* () {
        const ingestor = yield* EmailIngestor;
        return yield* ingestor.resolveRecipient(to);
      }).pipe(Effect.provide(makeTestLayers({ config })), Effect.runPromiseExit);

    it("resolves a matching <inboxId>@<hostname>", async () => {
      const exit = await runResolve("inbox33333333@feeds.example.com");
      expect(Exit.isSuccess(exit)).toBe(true);
      if (Exit.isSuccess(exit)) {
        expect(exit.value.feedId).toBe(sampleFeed.feedId);
      }
    });

    it("rejects wrong domain", async () => {
      const exit = await runResolve("inbox33333333@other.example.com");
      expect(Exit.isFailure(exit)).toBe(true);
    });

    it("rejects unknown inbox", async () => {
      const exit = await runResolve("unknown999999@feeds.example.com");
      expect(Exit.isFailure(exit)).toBe(true);
    });

    it("rejects malformed recipient address", async () => {
      const exit = await runResolve("invalid-recipient");
      expect(Exit.isFailure(exit)).toBe(true);
    });
  });

  describe("ingestRawEmail", () => {
    it("parses multipart MIME email, stores attachments, rewrites cid:, detects alternateFeedUrl, and updates emailIcon", async () => {
      const logoBytes = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
      const pdfBytes = new TextEncoder().encode("%PDF-1.4 sample attachment");

      const logoBase64 = Buffer.from(logoBytes).toString("base64");
      const pdfBase64 = Buffer.from(pdfBytes).toString("base64");

      const boundary = "----=_Part_Letterchute_12345";
      const rawEmail = [
        "From: Editor <editor@news.example.com>",
        "To: inbox33333333@feeds.example.com",
        "Subject: Weekly Issue #1",
        "MIME-Version: 1.0",
        `Content-Type: multipart/mixed; boundary="${boundary}"`,
        "",
        `--${boundary}`,
        'Content-Type: text/html; charset="utf-8"',
        "",
        "<!doctype html>",
        "<html>",
        "<head>",
        '  <link rel="alternate" type="application/atom+xml" href="https://news.example.com/feed.xml">',
        "</head>",
        "<body>",
        '  <h1>Welcome</h1><img src="cid:logo@example.com" alt="Logo">',
        "</body>",
        "</html>",
        "",
        `--${boundary}`,
        'Content-Type: image/png; name="logo.png"',
        'Content-Disposition: inline; filename="logo.png"',
        "Content-ID: <logo@example.com>",
        "Content-Transfer-Encoding: base64",
        "",
        logoBase64,
        "",
        `--${boundary}`,
        'Content-Type: application/pdf; name="report 2026.pdf"',
        'Content-Disposition: attachment; filename="report 2026.pdf"',
        "Content-Transfer-Encoding: base64",
        "",
        pdfBase64,
        "",
        `--${boundary}--`,
        "",
      ].join("\r\n");

      const updateIconSpy = vi.fn(() => Effect.void);
      const layers = makeTestLayers({
        repo: {
          updateFeedEmailIcon: updateIconSpy,
        },
      });

      const { results, storedLogo, storedPdf } = await Effect.gen(function* () {
        const ingestor = yield* EmailIngestor;
        const storage = yield* EnclosureStorage;

        const results = yield* ingestor.ingestRawEmail({
          from: "editor@news.example.com",
          recipients: [sampleFeed],
          raw: rawEmail,
        });

        const entry = results[0]!.entry;
        const logoEnc = entry.enclosures.find((e) => e.filename === "logo.png")!;
        const pdfEnc = entry.enclosures.find((e) => e.filename === "report-2026.pdf")!;

        const storedLogo = yield* storage.get(logoEnc.publicId, logoEnc.filename);
        const storedPdf = yield* storage.get(pdfEnc.publicId, pdfEnc.filename);

        return { results, storedLogo, storedPdf };
      }).pipe(Effect.provide(layers), Effect.runPromise);

      expect(results).toHaveLength(1);
      const { entry } = results[0]!;

      expect(entry.title).toBe("Weekly Issue #1");
      expect(entry.author).toBe("editor@news.example.com");
      expect(entry.alternateFeedUrl).toBe("https://news.example.com/feed.xml");
      expect(entry.enclosures).toHaveLength(2);

      const logoEnc = entry.enclosures.find((e) => e.filename === "logo.png")!;
      const pdfEnc = entry.enclosures.find((e) => e.filename === "report-2026.pdf")!;
      expect(logoEnc.mimeType).toBe("image/png");
      expect(logoEnc.length).toBe(logoBytes.byteLength);
      expect(pdfEnc.mimeType).toBe("application/pdf");
      expect(pdfEnc.length).toBe(pdfBytes.byteLength);

      // Verify both attachments stored in InMemoryEnclosureStorageLive
      expect(Option.isSome(storedLogo)).toBe(true);
      if (Option.isSome(storedLogo)) {
        expect(Array.from(storedLogo.value)).toEqual(Array.from(logoBytes));
      }
      expect(Option.isSome(storedPdf)).toBe(true);
      if (Option.isSome(storedPdf)) {
        expect(Array.from(storedPdf.value)).toEqual(Array.from(pdfBytes));
      }

      // Verify cid: rewritten to /files/<publicId>/<filename>
      expect(entry.content).toContain(
        `src="/files/${logoEnc.publicId}/${logoEnc.filename}"`,
      );
      expect(entry.content).not.toContain("cid:logo@example.com");

      // Verify emailIcon updated on repository
      expect(updateIconSpy).toHaveBeenCalledTimes(1);
      expect(updateIconSpy).toHaveBeenCalledWith(
        sampleFeed.id,
        "https://news.example.com/favicon.ico",
      );
    });

    it("wraps plain-text-only emails in <pre> with HTML escaping and defaults missing subject to Untitled", async () => {
      const rawPlainText = [
        "From: plain@example.org",
        "To: inbox33333333@feeds.example.com",
        'Content-Type: text/plain; charset="utf-8"',
        "",
        'Hello <world> & "friends"!',
      ].join("\r\n");

      const results = await Effect.gen(function* () {
        const ingestor = yield* EmailIngestor;
        return yield* ingestor.ingestRawEmail({
          from: "plain@example.org",
          recipients: [sampleFeed],
          raw: rawPlainText,
        });
      }).pipe(Effect.provide(makeTestLayers()), Effect.runPromise);

      expect(results).toHaveLength(1);
      const { entry } = results[0]!;
      expect(entry.title).toBe("Untitled");
      expect(entry.alternateFeedUrl).toBeNull();
      expect(entry.enclosures).toHaveLength(0);
      expect(entry.content).toContain(
        '<pre>Hello &lt;world&gt; &amp; "friends"!',
      );
      expect(entry.content).toContain("</pre>");
      expect(entry.content).not.toContain("<world>");
    });

    it("respects per-feed stripWrapperFormatting and fetchTrackingPixels toggles while preserving rawContent", async () => {
      const rawHtmlEmail = [
        "From: writer@newsletter.example.com",
        "To: inbox33333333@feeds.example.com",
        "Subject: Wrapped Newsletter",
        'Content-Type: text/html; charset="utf-8"',
        "",
        '<!doctype html><html><head><style>body{width:580px}</style></head><body><table width="580"><tr><td><p>Article body</p><img src="https://93.184.216.34/open.gif" width="1" height="1" /></td></tr></table></body></html>',
      ].join("\r\n");

      const fetchedPixels: Array<{ url: string; ua: string | undefined }> = [];
      const mockHttp = HttpClient.make((req) => {
        fetchedPixels.push({ url: req.url, ua: req.headers["user-agent"] });
        return Effect.succeed(
          HttpClientResponse.fromWeb(req, new Response("", { status: 200 })),
        );
      });

      const cleanedFeed: Feed = {
        ...sampleFeed,
        stripWrapperFormatting: true,
        fetchTrackingPixels: true,
      };
      const rawFeed: Feed = {
        ...sampleFeed,
        id: 4,
        feedId: "feed44444444",
        inboxId: "inbox44444444",
        stripWrapperFormatting: false,
        fetchTrackingPixels: false,
      };

      const cleanedResults = await Effect.gen(function* () {
        const ingestor = yield* EmailIngestor;
        const res = yield* ingestor.ingestRawEmail({
          from: "writer@newsletter.example.com",
          recipients: [cleanedFeed],
          raw: rawHtmlEmail,
        });
        yield* Effect.sleep("20 millis");
        return res;
      }).pipe(Effect.provide(makeTestLayers({ httpClient: mockHttp })), Effect.runPromise);

      const cleanedEntry = cleanedResults[0]!.entry;
      expect(cleanedEntry.content).not.toContain("<table");
      expect(cleanedEntry.content).not.toContain("<style>");
      expect(cleanedEntry.content).toContain("<p>Article body</p>");
      expect(cleanedEntry.rawContent).toContain('width="580"');
      expect(fetchedPixels).toEqual([
        { url: "https://93.184.216.34/open.gif", ua: EMAIL_CLIENT_USER_AGENT },
      ]);

      fetchedPixels.length = 0;

      const rawResults = await Effect.gen(function* () {
        const ingestor = yield* EmailIngestor;
        const res = yield* ingestor.ingestRawEmail({
          from: "writer@newsletter.example.com",
          recipients: [rawFeed],
          raw: rawHtmlEmail,
        });
        yield* Effect.sleep("20 millis");
        return res;
      }).pipe(Effect.provide(makeTestLayers({ httpClient: mockHttp })), Effect.runPromise);

      const rawEntry = rawResults[0]!.entry;
      expect(rawEntry.content).toContain('width="580"');
      expect(rawEntry.content).toBe(rawEntry.rawContent);
      expect(fetchedPixels).toEqual([]);
    });
  });
});
