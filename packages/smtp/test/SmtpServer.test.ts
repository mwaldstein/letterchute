import { execFile, execFileSync } from "node:child_process";
import fs from "node:fs/promises";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import tls from "node:tls";
import {
  LetterchuteConfigService,
  defaultLetterchuteConfig,
  EmailIngestorLive,
  EnclosureStorage,
  FeedRepository,
  StatusFeed,
  type StatusCounts,
  InMemoryEnclosureStorageLive,
  WebSubHub,
  type CreateEntryParams,
  type Feed,
  type FeedEntryWithEnclosures,
  type FeedRepositoryShape,
  type WebSubHubShape,
} from "@letterchute/core";
import { Context, Data, Effect, Exit, Layer, Option, Scope } from "effect";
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
      Effect.sync(() => state.entries.filter((entry) => entry.feedDbId === feedDbId)),
    getEntry: (feedDbId, entryPublicId) =>
      Effect.sync(() =>
        Option.fromUndefinedOr(
          state.entries.find(
            (entry) => entry.feedDbId === feedDbId && entry.publicId === entryPublicId,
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
    createEntriesWithSharedEnclosures: (entries, enclosures) =>
      Effect.forEach(entries, (entry) => repo.createEntryWithEnclosures({ ...entry, enclosures })),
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
    LetterchuteConfigService,
    defaultLetterchuteConfig({
      hostname: "localhost",
      environment: "development",
    }),
  );
  const repoLayer = makeInMemoryFeedRepositoryLayer(state);
  const httpClientLayer = Layer.succeed(
    HttpClient.HttpClient,
    HttpClient.make((request) =>
      Effect.succeed(HttpClientResponse.fromWeb(request, new Response("", { status: 200 }))),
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
  Effect.runPromise(
    Effect.callback<boolean>((resume) => {
      const socket = net.createConnection({ host, port });
      socket.once("connect", () => {
        socket.destroy();
        resume(Effect.succeed(true));
      });
      socket.once("error", () => {
        socket.destroy();
        resume(Effect.succeed(false));
      });
    }),
  );

class TestSmtpClientError extends Data.TaggedError("TestSmtpClientError")<{
  readonly message: string;
  readonly cause?: unknown;
}> {}

const readSmtpGreeting = (host: string, port: number): Promise<string> =>
  Effect.runPromise(
    Effect.callback<string, TestSmtpClientError>((resume) => {
      const socket = net.createConnection({ host, port });
      let buf = "";
      socket.on("error", (cause) =>
        resume(Effect.fail(new TestSmtpClientError({ message: cause.message, cause }))),
      );
      socket.on("data", (chunk) => {
        buf += chunk.toString("utf8");
        if (buf.includes("\r\n")) {
          const line = buf.split("\r\n")[0] ?? "";
          socket.end();
          resume(Effect.succeed(line));
        }
      });
    }),
  );

const openSmtpAndHold = (host: string, port: number): Promise<net.Socket> =>
  Effect.runPromise(
    Effect.callback<net.Socket, TestSmtpClientError>((resume) => {
      const sock = net.createConnection({ host, port });
      sock.on("error", (cause) =>
        resume(Effect.fail(new TestSmtpClientError({ message: cause.message, cause }))),
      );
      sock.once("data", (chunk) => {
        if (chunk.toString("utf8").startsWith("220")) {
          resume(Effect.succeed(sock));
        } else {
          sock.destroy();
          resume(
            Effect.fail(
              new TestSmtpClientError({
                message: `Unexpected greeting: ${chunk.toString("utf8")}`,
              }),
            ),
          );
        }
      });
    }),
  );

const attemptStartTlsCn = (
  host: string,
  port: number,
  tlsOptions?: tls.ConnectionOptions,
): Promise<string> =>
  Effect.runPromise(
    Effect.callback<string, TestSmtpClientError>((resume) => {
      const socket = net.createConnection({ host, port });
      let step = 0;
      let buf = "";
      socket.on("error", (cause) =>
        resume(Effect.fail(new TestSmtpClientError({ message: cause.message, cause }))),
      );
      socket.on("data", (chunk) => {
        buf += chunk.toString("utf8");
        if (!buf.includes("\r\n")) return;
        const lines = buf.split("\r\n");
        buf = lines.pop() ?? "";
        for (const line of lines) {
          if (step === 0) {
            if (!line.startsWith("220")) {
              socket.end();
              resume(
                Effect.fail(new TestSmtpClientError({ message: `Rejected greeting: ${line}` })),
              );
              return;
            }
            step = 1;
            socket.write("EHLO test.local\r\n");
          } else if (step === 1 && line.startsWith("250 ")) {
            step = 2;
            socket.write("STARTTLS\r\n");
          } else if (step === 2 && line.startsWith("220")) {
            step = 3;
            socket.removeAllListeners("data");
            const tlsSock = tls.connect(
              { socket, rejectUnauthorized: false, ...tlsOptions },
              () => {
                const peer = tlsSock.getPeerCertificate();
                tlsSock.end();
                resume(Effect.succeed(String(peer.subject?.CN ?? "")));
              },
            );
            tlsSock.on("error", (cause) =>
              resume(Effect.fail(new TestSmtpClientError({ message: cause.message, cause }))),
            );
          }
        }
      });
    }),
  );

const rejectSelfSignedWithOpenSsl = (host: string, port: number): Promise<void> =>
  Effect.runPromise(
    Effect.callback<void>((resume) => {
      const child = execFile(
        "openssl",
        [
          "s_client",
          "-tls1_2",
          "-starttls",
          "smtp",
          "-connect",
          `${host}:${port}`,
          "-verify_return_error",
        ],
        () => resume(Effect.void),
      );
      child.stdin?.end();
    }),
  );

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
      expect(state.emailIcons.get(TEST_FEED.id)).toBe("https://newsletter.example.com/favicon.ico");

      const logoEnclosure = entry.enclosures.find((enc) => enc.filename === "logo.png");
      const pdfEnclosure = entry.enclosures.find((enc) => enc.filename === "issue-42.pdf");
      expect(logoEnclosure).toBeDefined();
      expect(pdfEnclosure).toBeDefined();

      expect(entry.content).toContain(`/files/${logoEnclosure!.publicId}/logo.png`);
      expect(entry.content).not.toContain("cid:logo@example.com");

      const storedLogo = yield* storage.get(logoEnclosure!.publicId, logoEnclosure!.filename);
      expect(Option.isSome(storedLogo)).toBe(true);
      expect(Buffer.from(Option.getOrThrow(storedLogo))).toEqual(inlinePng);

      const storedPdf = yield* storage.get(pdfEnclosure!.publicId, pdfEnclosure!.filename);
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
      const context = await Effect.runPromise(Layer.buildWithScope(makeTestLayer(state), scope));
      const server = Context.get(context, SmtpServerService);
      host = server.host;
      port = server.port;

      expect(port).toBeGreaterThan(0);
      expect(await canConnect(host, port)).toBe(true);
    } finally {
      await Effect.runPromise(Scope.close(scope, Exit.void));
    }

    expect(await canConnect(host, port)).toBe(false);
  });

  it("serves STARTTLS from TLS key/cert files and hot-reloads renewed certificates", async () => {
    const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), "letterchute-tls-"));
    try {
      const certPath = path.join(tmpDir, "server.crt");
      const keyPath = path.join(tmpDir, "server.key");

      const generateSelfSigned = (cn: string) => {
        execFileSync(
          "openssl",
          [
            "req",
            "-x509",
            "-newkey",
            "rsa:2048",
            "-nodes",
            "-keyout",
            keyPath,
            "-out",
            certPath,
            "-days",
            "1",
            "-subj",
            `/CN=${cn}`,
          ],
          { stdio: "ignore" },
        );
      };

      generateSelfSigned("cert-v1.example.com");

      const state: TestHarnessState = {
        feeds: new Map([[TEST_FEED.inboxId, TEST_FEED]]),
        entries: [],
        emailIcons: new Map(),
      };
      const configLayer = Layer.succeed(
        LetterchuteConfigService,
        defaultLetterchuteConfig({
          hostname: "localhost",
          environment: "development",
        }),
      );
      const repoLayer = makeInMemoryFeedRepositoryLayer(state);
      const httpClientLayer = Layer.succeed(
        HttpClient.HttpClient,
        HttpClient.make((request) =>
          Effect.succeed(HttpClientResponse.fromWeb(request, new Response("", { status: 200 }))),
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
      const observations: StatusCounts[] = [];
      const statusLayer = Layer.succeed(StatusFeed, {
        token: "synthetic-tls-observation-token",
        record: (counts) =>
          Effect.sync(() => {
            observations.push(counts);
          }),
        read: () => Effect.succeed({ firstDay: null, rows: [] }),
      });
      const smtpLayer = makeSmtpServerLayer({
        host: "127.0.0.1",
        port: 0,
        tls: { keyPath, certPath },
        tlsReloadInterval: "50 millis",
      }).pipe(Layer.provide(Layer.mergeAll(configLayer, ingestorLayer, statusLayer)));

      await Effect.runPromise(
        Effect.gen(function* () {
          const server = yield* SmtpServerService;
          const cn1 = yield* Effect.promise(() => attemptStartTlsCn(server.host, server.port));
          expect(cn1).toBe("cert-v1.example.com");

          yield* Effect.promise(async () => {
            await expect(
              attemptStartTlsCn(server.host, server.port, {
                // A TLS 1.2 client offering only an ECDSA cipher cannot negotiate
                // with the test server's RSA certificate.
                minVersion: "TLSv1.2",
                maxVersion: "TLSv1.2",
                ciphers: "ECDHE-ECDSA-AES128-GCM-SHA256",
              }),
            ).rejects.toThrow();
            await expect
              .poll(() => observations.filter((row) => row.tlsClientIncompatible === 1).length)
              .toBe(1);
            expect(observations.some((row) => row.tlsHandshake === 1)).toBe(false);

            // A client rejecting the server's self-signed certificate sends a
            // post-ClientHello TLS alert (unknown ca), which must surface as tlsHandshake.
            await rejectSelfSignedWithOpenSsl(server.host, server.port);
            await expect
              .poll(() => observations.filter((row) => row.tlsHandshake === 1).length)
              .toBe(1);
          });
          yield* Effect.promise(() => fs.writeFile(certPath, "invalid certificate"));
          yield* Effect.promise(async () => {
            await expect
              .poll(() => observations.some((row) => row.tlsCertificate === 1))
              .toBe(true);
            expect(await attemptStartTlsCn(server.host, server.port)).toBe("cert-v1.example.com");
          });

          // Simulate external certificate renewal on disk
          generateSelfSigned("cert-v2.example.com");
          yield* Effect.sleep("150 millis");

          const cn2 = yield* Effect.promise(() => attemptStartTlsCn(server.host, server.port));
          expect(cn2).toBe("cert-v2.example.com");
          expect(observations.some((row) => row.tlsExpiring === 1)).toBe(true);
          expect(observations.some((row) => row.tlsReloads === 1)).toBe(true);
        }).pipe(Effect.provide(Layer.mergeAll(baseLayer, ingestorLayer, smtpLayer))),
      );
    } finally {
      await fs.rm(tmpDir, { recursive: true, force: true });
    }
  });

  it("throttles repeated incompatible TLS probes, enforces per-IP concurrency, and never bans on cert issues", async () => {
    const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), "letterchute-guard-"));
    try {
      const certPath = path.join(tmpDir, "server.crt");
      const keyPath = path.join(tmpDir, "server.key");
      execFileSync(
        "openssl",
        [
          "req",
          "-x509",
          "-newkey",
          "rsa:2048",
          "-nodes",
          "-keyout",
          keyPath,
          "-out",
          certPath,
          "-days",
          "2",
          "-subj",
          "/CN=guard.example.com",
        ],
        { stdio: "ignore" },
      );

      const makeHarness = (guardConfig: Parameters<typeof makeSmtpServerLayer>[0]["guard"]) => {
        const state: TestHarnessState = {
          feeds: new Map([[TEST_FEED.inboxId, TEST_FEED]]),
          entries: [],
          emailIcons: new Map(),
        };
        const configLayer = Layer.succeed(
          LetterchuteConfigService,
          defaultLetterchuteConfig({ hostname: "localhost", environment: "development" }),
        );
        const repoLayer = makeInMemoryFeedRepositoryLayer(state);
        const httpClientLayer = Layer.succeed(
          HttpClient.HttpClient,
          HttpClient.make((request) =>
            Effect.succeed(HttpClientResponse.fromWeb(request, new Response("", { status: 200 }))),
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
        const observations: StatusCounts[] = [];
        const statusLayer = Layer.succeed(StatusFeed, {
          token: "synthetic-guard-token",
          record: (counts) =>
            Effect.sync(() => {
              observations.push(counts);
            }),
          read: () => Effect.succeed({ firstDay: null, rows: [] }),
        });
        const smtpLayer = makeSmtpServerLayer({
          host: "127.0.0.1",
          port: 0,
          tls: { keyPath, certPath },
          tlsReloadInterval: "1 hour",
          guard: guardConfig,
        }).pipe(Layer.provide(Layer.mergeAll(configLayer, ingestorLayer, statusLayer)));

        return {
          observations,
          layer: Layer.mergeAll(baseLayer, ingestorLayer, smtpLayer),
        };
      };

      // 1. Incompatible TLS probe burst -> 421 cooldown -> recovers after cooldown,
      //    while client-side cert alerts never trigger a ban.
      const healthyHarness = makeHarness({
        maxConnectionsPerIp: 2,
        tlsProbeThreshold: 3,
        tlsProbeWindow: "10 seconds",
        tlsProbeCooldown: "250 millis",
        certExpirySafetyMargin: "1 minute",
      });

      await Effect.runPromise(
        Effect.gen(function* () {
          const server = yield* SmtpServerService;

          // Client rejecting self-signed cert 4 times (unknown ca TLS alert) must NOT trigger a cooldown
          yield* Effect.promise(async () => {
            for (let i = 0; i < 4; i++) {
              await rejectSelfSignedWithOpenSsl(server.host, server.port);
            }
            await expect
              .poll(
                () => healthyHarness.observations.filter((row) => row.tlsHandshake === 1).length,
              )
              .toBe(4);
            expect(await readSmtpGreeting(server.host, server.port)).toMatch(/^220 /);
          });

          // 3 incompatible ClientHello probes trigger temporary 421 cooldown
          yield* Effect.promise(async () => {
            for (let i = 0; i < 3; i++) {
              await expect(
                attemptStartTlsCn(server.host, server.port, {
                  minVersion: "TLSv1.2",
                  maxVersion: "TLSv1.2",
                  ciphers: "ECDHE-ECDSA-AES128-GCM-SHA256",
                }),
              ).rejects.toThrow();
            }
            await expect
              .poll(
                () =>
                  healthyHarness.observations.filter((row) => row.tlsClientIncompatible === 1)
                    .length,
              )
              .toBe(3);

            const throttledGreeting = await readSmtpGreeting(server.host, server.port);
            expect(throttledGreeting).toMatch(/^421 /);
            await expect
              .poll(() => healthyHarness.observations.some((row) => row.smtpThrottled === 1))
              .toBe(true);
          });

          // Cooldown expires automatically
          yield* Effect.sleep("300 millis");
          const recoveredCn = yield* Effect.promise(() =>
            attemptStartTlsCn(server.host, server.port),
          );
          expect(recoveredCn).toBe("guard.example.com");

          // Per-IP concurrent connection limit rejects 3rd simultaneous socket with 421
          yield* Effect.promise(async () => {
            const s1 = await openSmtpAndHold(server.host, server.port);
            const s2 = await openSmtpAndHold(server.host, server.port);
            try {
              const thirdGreeting = await readSmtpGreeting(server.host, server.port);
              expect(thirdGreeting).toMatch(/^421 /);
            } finally {
              s1.end();
              s2.end();
            }
            await expect
              .poll(async () =>
                (await readSmtpGreeting(server.host, server.port)).startsWith("220 "),
              )
              .toBe(true);
          });
        }).pipe(Effect.provide(healthyHarness.layer)),
      );

      // 2. When the certificate is inside the expiry safety margin (or expired),
      //    incompatible TLS probes must NEVER trigger throttling.
      const expiringHarness = makeHarness({
        maxConnectionsPerIp: 10,
        tlsProbeThreshold: 2,
        tlsProbeWindow: "10 seconds",
        tlsProbeCooldown: "1 minute",
        // 3-day safety margin exceeds the 2-day test cert's remaining lifetime
        certExpirySafetyMargin: "3 days",
      });

      await Effect.runPromise(
        Effect.gen(function* () {
          const server = yield* SmtpServerService;
          yield* Effect.promise(async () => {
            for (let i = 0; i < 4; i++) {
              await expect(
                attemptStartTlsCn(server.host, server.port, {
                  minVersion: "TLSv1.2",
                  maxVersion: "TLSv1.2",
                  ciphers: "ECDHE-ECDSA-AES128-GCM-SHA256",
                }),
              ).rejects.toThrow();
            }
            await expect
              .poll(
                () =>
                  expiringHarness.observations.filter((row) => row.tlsClientIncompatible === 1)
                    .length,
              )
              .toBe(4);
            // Still accepts new connections without 421 throttling
            expect(await readSmtpGreeting(server.host, server.port)).toMatch(/^220 /);
            expect(expiringHarness.observations.some((row) => row.smtpThrottled === 1)).toBe(false);
          });
        }).pipe(Effect.provide(expiringHarness.layer)),
      );
    } finally {
      await fs.rm(tmpDir, { recursive: true, force: true });
    }
  });
});
