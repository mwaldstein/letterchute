import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { createServer } from "node:http";
import { DatabaseSync } from "node:sqlite";
import {
  LetterchuteConfigService,
  defaultLetterchuteConfig,
  EmailIngestorLive,
  runRetentionOnce,
  WebSubHubLive,
} from "@letterchute/core";
import { LetterchuteHttpRoutesLive } from "@letterchute/http";
import { makeSmtpServerLayer, SmtpServerService } from "@letterchute/smtp";
import {
  makeLocalFsEnclosureStorageLayer,
  makeSqliteLayer,
  makeSqliteStatusFeedLayer,
} from "@letterchute/sql-sqlite";
import { NodeHttpServer } from "@effect/platform-node";
import { ConfigProvider, Context, Effect, Exit, Layer, Scope } from "effect";
import { FetchHttpClient, HttpRouter, HttpServer } from "effect/http";
import nodemailer from "nodemailer";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { adoptLegacyKtnDatabase, loadAppConfig } from "../src/Config.js";
import { makeLetterchuteServicesLayer } from "../src/Runtime.js";

const statusToken = "synthetic-status-token-for-testing-only";

describe("Letterchute full-stack end-to-end", () => {
  let tmpDir: string;
  let scope: Scope.Closeable;
  let baseUrl: string;
  let smtpPort: number;
  let servicesLayer: ReturnType<typeof buildTestServices>;

  const buildTestServices = (dir: string, httpBaseUrl: string) => {
    const config = defaultLetterchuteConfig({
      hostname: "localhost",
      baseUrl: httpBaseUrl,
      environment: "development",
    });
    const base = Layer.mergeAll(
      Layer.succeed(LetterchuteConfigService, config),
      makeSqliteStatusFeedLayer(statusToken).pipe(
        Layer.provideMerge(makeSqliteLayer(path.join(dir, "letterchute.db"))),
      ),
      makeLocalFsEnclosureStorageLayer(dir),
      FetchHttpClient.layer,
    );
    const webSub = WebSubHubLive.pipe(Layer.provide(base));
    const ingestor = EmailIngestorLive.pipe(Layer.provide(Layer.merge(base, webSub)));
    return Layer.mergeAll(base, webSub, ingestor);
  };

  beforeAll(async () => {
    tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), "letterchute-e2e-"));
    scope = Effect.runSync(Scope.make());

    // Start HTTP server on ephemeral port first so we know baseUrl, or bind port 0 via NodeHttpServer
    const httpServerLayer = NodeHttpServer.layer(createServer, {
      host: "127.0.0.1",
      port: 0,
    });

    const httpCtx = await Effect.runPromise(Layer.buildWithScope(httpServerLayer, scope));
    const server = Context.get(httpCtx, HttpServer.HttpServer);
    baseUrl = HttpServer.formatAddress(server.address);
    servicesLayer = buildTestServices(tmpDir, baseUrl);

    const fullLayer = Layer.mergeAll(
      HttpRouter.serve(LetterchuteHttpRoutesLive, {
        disableLogger: true,
        disableListenLog: true,
      }).pipe(Layer.provide(Layer.succeedContext(httpCtx))),
      makeSmtpServerLayer({ host: "127.0.0.1", port: 0 }),
    ).pipe(Layer.provideMerge(servicesLayer));

    const ctx = await Effect.runPromise(Layer.buildWithScope(fullLayer, scope));
    const smtpHandle = Context.get(ctx, SmtpServerService);
    smtpPort = smtpHandle.port;
    expect(smtpPort).toBeGreaterThan(0);
  });

  afterAll(async () => {
    await Effect.runPromise(Scope.close(scope, Exit.void));
    await fs.rm(tmpDir, { recursive: true, force: true });
  });

  it("creates a feed, ingests a real SMTP newsletter with inline image & attachment, serves Atom XML + HTML + files, and deletes cleanly", async () => {
    // 1. Create feed via JSON API
    const createRes = await fetch(`${baseUrl}/feeds`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        accept: "application/json",
      },
      body: JSON.stringify({ title: "Weekly Effect Digest" }),
    });
    expect(createRes.status).toBe(201);
    const created = (await createRes.json()) as {
      feedId: string;
      inboxId: string;
      email: string;
      feed: string;
    };
    expect(created.feedId).toBeTruthy();
    expect(created.inboxId).toBeTruthy();
    expect(created.feedId).not.toBe(created.inboxId);
    expect(created.email).toBe(`${created.inboxId}@localhost`);

    // 2. Send a real multipart MIME email over SMTP via nodemailer
    const pngBytes = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10, 1, 2, 3]);
    const pdfBytes = Buffer.from("%PDF-1.4\n%Letterchute test\n");

    const transporter = nodemailer.createTransport({
      host: "127.0.0.1",
      port: smtpPort,
      secure: false,
      tls: { rejectUnauthorized: false },
    });

    await transporter.sendMail({
      from: '"Effect Weekly" <editor@effectweekly.example>',
      to: created.email,
      subject: "Issue #42: Effect v4 & @effect/ui",
      html: `<!doctype html>
        <html>
          <head><link rel="alternate" type="application/atom+xml" href="https://effectweekly.example/feed.xml" /></head>
          <body>
            <h1>Hello Effect!</h1>
            <img src="cid:hero@effectweekly.example" alt="Hero" />
          </body>
        </html>`,
      attachments: [
        {
          filename: "hero.png",
          content: pngBytes,
          contentType: "image/png",
          cid: "hero@effectweekly.example",
        },
        {
          filename: "issue 42.pdf",
          content: pdfBytes,
          contentType: "application/pdf",
        },
      ],
    });

    // 3. Fetch Atom XML feed and verify contents + ETag caching
    const atomRes = await fetch(`${baseUrl}/feeds/${created.feedId}.xml`);
    expect(atomRes.status).toBe(200);
    expect(atomRes.headers.get("content-type")).toContain("application/atom+xml");
    expect(atomRes.headers.get("x-robots-tag")).toBe("none");
    const etag = atomRes.headers.get("etag");
    expect(etag).toBeTruthy();

    const atomXml = await atomRes.text();
    expect(atomXml).toContain("<title>Weekly Effect Digest</title>");
    expect(atomXml).toContain("<title>Issue #42: Effect v4 &amp; @effect/ui</title>");
    expect(atomXml).toContain("https://effectweekly.example/feed.xml");
    expect(atomXml).toContain('rel="enclosure"');
    expect(atomXml).toContain("issue-42.pdf");
    expect(atomXml).not.toContain("cid:hero@effectweekly.example");

    // Verify 304 Not Modified on If-None-Match
    const notModifiedRes = await fetch(`${baseUrl}/feeds/${created.feedId}.xml`, {
      headers: { "if-none-match": etag! },
    });
    expect(notModifiedRes.status).toBe(304);

    // 4. Verify alternate HTML entry has strict CSP and rewritten inline image
    const altMatch = atomXml.match(
      /href="http:\/\/127\.0\.0\.1:\d+(\/feeds\/[^"]+\/entries\/[^"]+\.html)"/,
    );
    expect(altMatch?.[1]).toBeTruthy();
    const entryRes = await fetch(`${baseUrl}${altMatch![1]}`);
    expect(entryRes.status).toBe(200);
    expect(entryRes.headers.get("content-security-policy")).toContain("frame-ancestors 'none'");
    const entryHtml = await entryRes.text();
    expect(entryHtml).toContain("Hello Effect!");
    const imgMatch = entryHtml.match(/src="(\/files\/[^"]+\/hero\.png)"/);
    expect(imgMatch?.[1]).toBeTruthy();

    // 5. Download inline image enclosure and verify exact bytes + security headers
    const fileRes = await fetch(`${baseUrl}${imgMatch![1]}`);
    expect(fileRes.status).toBe(200);
    expect(fileRes.headers.get("x-content-type-options")).toBe("nosniff");
    expect(fileRes.headers.get("content-security-policy")).toContain("sandbox");
    const downloadedBytes = Buffer.from(await fileRes.arrayBuffer());
    expect(downloadedBytes.equals(pngBytes)).toBe(true);

    // 6. Verify Web UI dashboard renders feed & recent entry
    const dashboardRes = await fetch(`${baseUrl}/feeds/${created.feedId}`);
    expect(dashboardRes.status).toBe(200);
    const dashboardHtml = await dashboardRes.text();
    expect(dashboardHtml).toContain("Weekly Effect Digest");
    expect(dashboardHtml).toContain(created.email);
    expect(dashboardHtml).toContain("Issue #42: Effect v4");

    // 7. Run retention once (no-op for fresh entries)
    const retentionReport = await Effect.runPromise(
      runRetentionOnce.pipe(Effect.provide(servicesLayer)),
    );
    expect(retentionReport.deletedEntries).toBe(0);

    // 8. Delete feed via API & verify 404 afterwards
    const delRes = await fetch(`${baseUrl}/feeds/${created.feedId}`, {
      method: "DELETE",
      headers: { accept: "application/json" },
    });
    expect(delRes.status).toBe(200);
    const afterDel = await fetch(`${baseUrl}/feeds/${created.feedId}.xml`);
    expect(afterDel.status).toBe(404);
  });

  it("rolls back a failed multi-recipient SMTP delivery and shares the attachment on retry", async () => {
    const createFeed = async (title: string): Promise<{ feedId: string; email: string }> => {
      const response = await fetch(`${baseUrl}/feeds`, {
        method: "POST",
        headers: { "content-type": "application/json", accept: "application/json" },
        body: JSON.stringify({ title }),
      });
      expect(response.status).toBe(201);
      return (await response.json()) as { feedId: string; email: string };
    };
    const first = await createFeed("First inbox");
    const second = await createFeed("Second inbox");
    const filesDir = path.join(tmpDir, "files");
    await fs.mkdir(filesDir, { recursive: true });
    const database = new DatabaseSync(path.join(tmpDir, "letterchute.db"));
    const mail = nodemailer.createTransport({
      host: "127.0.0.1",
      port: smtpPort,
      ignoreTLS: true,
    });
    const message = {
      from: "sender@example.com",
      to: [first.email, second.email],
      subject: "Shared attachment",
      text: "Test issue",
      attachments: [{ filename: "report..final.pdf", content: "attachment bytes" }],
    };

    try {
      const count = (table: string) =>
        database.prepare(`SELECT COUNT(*) AS count FROM ${table}`).get()?.count;
      const before = {
        entries: count("feedEntries"),
        enclosures: count("feedEntryEnclosures"),
        links: count("feedEntryEnclosureLinks"),
        files: (await fs.readdir(filesDir)).toSorted(),
      };

      database.exec(`
        CREATE TRIGGER fail_second_delivery BEFORE INSERT ON feedEntries
        WHEN NEW.feedDbId = (SELECT id FROM feeds WHERE title = 'Second inbox')
        BEGIN
          SELECT RAISE(ABORT, 'synthetic delivery failure');
        END
      `);
      await expect(mail.sendMail(message)).rejects.toMatchObject({
        responseCode: 451,
        command: "DATA",
      });
      expect(count("feedEntries")).toBe(before.entries);
      expect(count("feedEntryEnclosures")).toBe(before.enclosures);
      expect(count("feedEntryEnclosureLinks")).toBe(before.links);
      expect((await fs.readdir(filesDir)).toSorted()).toEqual(before.files);

      database.exec(`
        DROP TRIGGER fail_second_delivery;
        CREATE TRIGGER fail_icon_update BEFORE UPDATE OF emailIcon ON feeds
        BEGIN
          SELECT RAISE(ABORT, 'synthetic post-commit failure');
        END
      `);
      expect((await mail.sendMail(message)).response).toMatch(/^250\b/);
      expect(count("feedEntries")).toBe(Number(before.entries) + 2);
      expect(count("feedEntryEnclosures")).toBe(Number(before.enclosures) + 1);
      expect(count("feedEntryEnclosureLinks")).toBe(Number(before.links) + 2);

      const fileUrls = [];
      for (const { feedId } of [first, second]) {
        const response = await fetch(`${baseUrl}/feeds/${feedId}.xml`);
        expect(response.status).toBe(200);
        const xml = await response.text();
        expect(xml.match(/<entry>/g)).toHaveLength(1);
        const fileUrl = xml.match(/href="([^"]+\/report\.\.final\.pdf)"/)?.[1];
        expect(fileUrl).toBeDefined();
        fileUrls.push(fileUrl);
      }
      expect(fileUrls[0]).toBe(fileUrls[1]);
      expect(await (await fetch(fileUrls[0]!)).text()).toBe("attachment bytes");
    } finally {
      database.exec(
        "DROP TRIGGER IF EXISTS fail_second_delivery; DROP TRIGGER IF EXISTS fail_icon_update",
      );
      database.close();
      mail.close();
    }
  });

  it("serves private daily status and incident entries from durable SMTP counters", async () => {
    const statusUrl = `${baseUrl}/status.xml`;
    const authorization = "Basic " + Buffer.from(`status:${statusToken}`).toString("base64");
    const unauthenticated = await fetch(statusUrl);
    expect(unauthenticated.status).toBe(401);
    expect(unauthenticated.headers.get("www-authenticate")).toContain("Basic");
    expect(
      (
        await fetch(statusUrl, {
          headers: { authorization: "Basic " + Buffer.from("status:incorrect").toString("base64") },
        })
      ).status,
    ).toBe(401);

    const db = new DatabaseSync(path.join(tmpDir, "letterchute.db"));
    const smtp = nodemailer.createTransport({ host: "127.0.0.1", port: smtpPort, ignoreTLS: true });
    const yesterday = new Date(Date.now() - 86_400_000).toISOString().slice(0, 10);
    const today = new Date().toISOString().slice(0, 10);
    const count = (metric: string) =>
      Number(
        db.prepare("SELECT SUM(count) AS n FROM statusDailyCounters WHERE metric = ?").get(metric)
          ?.n ?? 0,
      );
    let feedId: string | undefined;

    try {
      const before = {
        messages: count("messages"),
        deliveries: count("deliveries"),
        rejected: count("rejected"),
      };
      const response = await fetch(`${baseUrl}/feeds`, {
        method: "POST",
        headers: { "content-type": "application/json", accept: "application/json" },
        body: JSON.stringify({ title: "Private title outside the status feed" }),
      });
      const feed = (await response.json()) as { feedId: string; email: string };
      feedId = feed.feedId;
      await smtp.sendMail({
        from: "writer@example.com",
        to: feed.email,
        text: "Private message body",
      });
      await expect(
        smtp.sendMail({
          from: "writer@example.com",
          to: "missing-status-probe@localhost",
          text: "Rejected mail",
        }),
      ).rejects.toMatchObject({ responseCode: 550 });
      await expect(
        smtp.sendMail({
          from: "writer@example.com",
          to: feed.email,
          text: "a".repeat(600_000),
        }),
      ).rejects.toMatchObject({ responseCode: 552 });
      await expect.poll(() => count("rejected")).toBe(before.rejected + 2);
      expect(count("messages")).toBe(before.messages + 1);
      expect(count("deliveries")).toBe(before.deliveries + 1);

      // Seed the prior UTC day so the test does not depend on the wall clock rolling over.
      const seed = db.prepare(`
        INSERT INTO statusDailyCounters (day, metric, count, updatedAt) VALUES (?, ?, ?, ?)
      `);
      seed.run(yesterday, "messages", 7, yesterday + "T23:30:00.000Z");
      seed.run(yesterday, "rejected", 3, yesterday + "T23:30:00.000Z");
      seed.run(today, "tlsCertificate", 2, today + "T00:00:00.000Z");

      const result = await fetch(statusUrl, { headers: { authorization } });
      expect(result.status).toBe(200);
      expect(result.headers.get("cache-control")).toBe("private, no-store");
      const xml = await result.text();
      expect(xml).toContain(`daily:${yesterday}`);
      expect(xml).toContain('<content type="html">');
      expect(xml).toMatch(
        /SMTP messages ingested&lt;\/td&gt;&lt;td[\s\S]*?&gt;&lt;strong&gt;7&lt;\/strong&gt;&lt;\/td&gt;/,
      );
      expect(xml).toMatch(
        /Permanent SMTP rejection responses \(5xx\)&lt;\/td&gt;&lt;td[\s\S]*?&gt;&lt;strong&gt;3&lt;\/strong&gt;&lt;\/td&gt;/,
      );
      expect(xml).toContain(`incident:${today}:tlsCertificate`);
      expect(xml).toContain("2 occurrences recorded");
      expect(xml).not.toContain(statusToken);
      expect(xml).not.toContain(feed.email);
      expect(xml).not.toContain("writer@example.com");
      expect(xml).not.toContain("Private message body");
      const conditional = await fetch(statusUrl, {
        headers: { authorization, "if-none-match": result.headers.get("etag")! },
      });
      expect(conditional.status).toBe(304);
    } finally {
      db.close();
      smtp.close();
      if (feedId) await fetch(`${baseUrl}/feeds/${feedId}`, { method: "DELETE" });
    }
  });

  it("serves status without its own authentication when no token is configured", async () => {
    const dataDirectory = await fs.mkdtemp(path.join(tmpDir, "status-no-token-"));
    const config = await Effect.runPromise(
      loadAppConfig.pipe(
        Effect.provide(
          ConfigProvider.layer(
            ConfigProvider.fromUnknown({
              LETTERCHUTE_DATA_DIR: dataDirectory,
            }),
          ),
        ),
      ),
    );
    const httpLayer = HttpRouter.serve(LetterchuteHttpRoutesLive, {
      disableLogger: true,
      disableListenLog: true,
    }).pipe(
      Layer.provideMerge(
        Layer.mergeAll(
          NodeHttpServer.layer(createServer, { host: "127.0.0.1", port: 0 }),
          makeLetterchuteServicesLayer(config),
        ),
      ),
    );

    await Effect.runPromise(
      Effect.scoped(
        Effect.gen(function* () {
          const server = Context.get(yield* Layer.build(httpLayer), HttpServer.HttpServer);
          const statusUrl = `${HttpServer.formatAddress(server.address)}/status.xml`;
          yield* Effect.promise(async () => {
            const publicResponse = await fetch(statusUrl);
            expect(publicResponse.status).toBe(200);
            expect(publicResponse.headers.get("content-type")).toContain("application/atom+xml");
            expect(publicResponse.headers.get("www-authenticate")).toBeNull();
            const xml = await publicResponse.text();
            expect(xml).toContain("<title>Letterchute status</title>");

            const proxiedResponse = await fetch(statusUrl, {
              headers: {
                authorization:
                  "Basic " + Buffer.from("proxy-user:proxy-password").toString("base64"),
              },
            });
            expect(proxiedResponse.status).toBe(200);
            expect(await proxiedResponse.text()).toBe(xml);
          });
        }),
      ),
    );
  });

  it("uses existing Atomize data and lets Letterchute variables override legacy settings", async () => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), "letterchute-config-"));
    try {
      const previousDb = path.join(dir, "atomize.db");
      await fs.writeFile(previousDb, "existing-data");
      await fs.writeFile(path.join(dir, "kill-the-newsletter.db"), "ktn-data");
      const config = await Effect.runPromise(
        loadAppConfig.pipe(
          Effect.provide(
            ConfigProvider.layer(
              ConfigProvider.fromUnknown({
                ATOMIZE_DATA_DIR: dir,
                ATOMIZE_HOSTNAME: "legacy.example",
                ATOMIZE_HTTP_PORT: "3001",
                LETTERCHUTE_HTTP_PORT: "3002",
              }),
            ),
          ),
        ),
      );

      expect(config.sqlitePath).toBe(previousDb);
      expect(config.letterchute.hostname).toBe("legacy.example");
      expect(config.http.port).toBe(3002);
      expect(await Effect.runPromise(adoptLegacyKtnDatabase(dir))).toBe(false);
      expect(await fs.readFile(previousDb, "utf8")).toBe("existing-data");
    } finally {
      await fs.rm(dir, { recursive: true, force: true });
    }
  });

  it("adopts a consistent KTN snapshot including committed WAL data and preserves the source", async () => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), "letterchute-adopt-"));
    const sourcePath = path.join(dir, "kill-the-newsletter.db");
    const source = new DatabaseSync(sourcePath);
    try {
      source.exec(`
        PRAGMA journal_mode = WAL;
        PRAGMA wal_autocheckpoint = 0;
        CREATE TABLE fixture (value TEXT NOT NULL);
        INSERT INTO fixture VALUES ('checkpointed');
        PRAGMA wal_checkpoint(TRUNCATE);
        INSERT INTO fixture VALUES ('wal-only');
      `);
      expect((await fs.stat(`${sourcePath}-wal`)).size).toBeGreaterThan(0);
      expect(await Effect.runPromise(adoptLegacyKtnDatabase(dir))).toBe(true);
      expect(await Effect.runPromise(adoptLegacyKtnDatabase(dir))).toBe(false);
      const snapshot = new DatabaseSync(path.join(dir, "letterchute.db"), { readOnly: true });
      try {
        expect(snapshot.prepare("SELECT value FROM fixture ORDER BY rowid").all()).toEqual([
          { value: "checkpointed" },
          { value: "wal-only" },
        ]);
      } finally {
        snapshot.close();
      }
      expect(await fs.stat(sourcePath)).toBeDefined();
      expect((await fs.stat(`${sourcePath}-wal`)).size).toBeGreaterThan(0);
      expect(source.prepare("SELECT COUNT(*) AS count FROM fixture").get()?.count).toBe(2);
    } finally {
      source.close();
      await fs.rm(dir, { recursive: true, force: true });
    }
  });
});
