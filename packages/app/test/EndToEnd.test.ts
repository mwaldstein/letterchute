import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { createServer } from "node:http";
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
} from "@letterchute/sql-sqlite";
import { NodeHttpServer } from "@effect/platform-node";
import { ConfigProvider, Context, Effect, Exit, Layer, Scope } from "effect";
import { FetchHttpClient, HttpRouter, HttpServer } from "effect/http";
import nodemailer from "nodemailer";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { adoptLegacyKtnDatabase, loadAppConfig } from "../src/Config.js";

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
      makeSqliteLayer(path.join(dir, "letterchute.db")),
      makeLocalFsEnclosureStorageLayer(dir),
      FetchHttpClient.layer,
    );
    const webSub = WebSubHubLive.pipe(Layer.provide(base));
    const ingestor = EmailIngestorLive.pipe(
      Layer.provide(Layer.merge(base, webSub)),
    );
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

    const httpCtx = await Effect.runPromise(
      Layer.buildWithScope(httpServerLayer, scope),
    );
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

    const ctx = await Effect.runPromise(
      Layer.buildWithScope(fullLayer, scope),
    );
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
    expect(entryRes.headers.get("content-security-policy")).toContain(
      "frame-ancestors 'none'",
    );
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

  it("uses existing Atomize data and lets Letterchute variables override legacy settings", async () => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), "letterchute-config-"));
    try {
      const previousDb = path.join(dir, "atomize.db");
      await fs.writeFile(previousDb, "existing-data");
      await fs.writeFile(path.join(dir, "kill-the-newsletter.db"), "ktn-data");
      const config = await Effect.runPromise(
        loadAppConfig.pipe(
          Effect.provide(
            ConfigProvider.layer(ConfigProvider.fromUnknown({
              ATOMIZE_DATA_DIR: dir,
              ATOMIZE_HOSTNAME: "legacy.example",
              ATOMIZE_HTTP_PORT: "3001",
              LETTERCHUTE_HTTP_PORT: "3002",
            })),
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

  it("adopts legacy kill-the-newsletter.db (+ WAL/SHM) into letterchute.db when letterchute.db does not exist", async () => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), "letterchute-adopt-"));
    try {
      await fs.writeFile(path.join(dir, "kill-the-newsletter.db"), "db-bytes");
      await fs.writeFile(
        path.join(dir, "kill-the-newsletter.db-wal"),
        "wal-bytes",
      );
      await fs.writeFile(
        path.join(dir, "kill-the-newsletter.db-shm"),
        "shm-bytes",
      );

      const adopted = await Effect.runPromise(adoptLegacyKtnDatabase(dir));
      expect(adopted).toBe(true);
      expect(await fs.readFile(path.join(dir, "letterchute.db"), "utf8")).toBe(
        "db-bytes",
      );
      expect(await fs.readFile(path.join(dir, "letterchute.db-wal"), "utf8")).toBe(
        "wal-bytes",
      );
      expect(await fs.readFile(path.join(dir, "letterchute.db-shm"), "utf8")).toBe(
        "shm-bytes",
      );

      // Running again when letterchute.db already exists is a no-op even if a legacy file reappears
      await fs.writeFile(
        path.join(dir, "kill-the-newsletter.db"),
        "newer-legacy",
      );
      const adoptedAgain = await Effect.runPromise(adoptLegacyKtnDatabase(dir));
      expect(adoptedAgain).toBe(false);
      expect(await fs.readFile(path.join(dir, "letterchute.db"), "utf8")).toBe(
        "db-bytes",
      );
    } finally {
      await fs.rm(dir, { recursive: true, force: true });
    }
  });
});
