import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import {
  LetterchuteConfigService,
  defaultLetterchuteConfig,
  EnclosureStorage,
  FeedNotFoundError,
  FeedRepository,
  InMemoryEnclosureStorageLive,
  renderAtomFeed,
  runRetentionOnce,
  StorageError,
} from "@letterchute/core";
import { SqliteClient } from "@effect/sql-sqlite-node";
import { Effect, Layer, Option } from "effect";
import { SqlClient } from "effect/sql";
import { afterEach, describe, expect, it } from "vitest";
import {
  makeLocalFsEnclosureStorageLayer,
  makeSqliteLayer,
  runMigrations,
} from "../src/index.js";

import { upgradeKtnSchema } from "../src/KtnMigrations.js";

const runWithSqlite = <A, E>(
  effect: Effect.Effect<A, E, FeedRepository>,
): Promise<A> =>
  Effect.runPromise(effect.pipe(Effect.provide(makeSqliteLayer(":memory:"))));

describe("SqliteFeedRepository", () => {
  it("supports feed CRUD and keeps feedId and inboxId separate", async () => {
    await runWithSqlite(
      Effect.gen(function* () {
        const repo = yield* FeedRepository;

        const created = yield* repo.createFeed({
          title: "Daily Digest",
          feedId: "feed12345678",
          inboxId: "inbox87654321",
          createdAt: "2026-01-01T00:00:00.000Z",
        });

        expect(created.id).toBeGreaterThan(0);
        expect(created.feedId).toBe("feed12345678");
        expect(created.inboxId).toBe("inbox87654321");
        expect(created.title).toBe("Daily Digest");
        expect(created.icon).toBeNull();
        expect(created.emailIcon).toBeNull();

        const byFeedId = yield* repo.getFeedByFeedId("feed12345678");
        expect(Option.isSome(byFeedId)).toBe(true);
        expect(Option.getOrThrow(byFeedId)).toEqual(created);

        // inboxId should not match getFeedByFeedId and vice versa
        expect(Option.isNone(yield* repo.getFeedByFeedId("inbox87654321"))).toBe(
          true,
        );
        expect(Option.isNone(yield* repo.getFeedByInboxId("feed12345678"))).toBe(
          true,
        );

        const byInboxId = yield* repo.getFeedByInboxId("inbox87654321");
        expect(Option.getOrThrow(byInboxId)).toEqual(created);

        const byDbId = yield* repo.getFeedByDbId(created.id);
        expect(Option.getOrThrow(byDbId)).toEqual(created);

        const updated = yield* repo.updateFeed("feed12345678", {
          title: "Weekly Digest",
          icon: "https://example.com/icon.png",
        });
        expect(updated.title).toBe("Weekly Digest");
        expect(updated.icon).toBe("https://example.com/icon.png");

        yield* repo.updateFeedEmailIcon(
          created.id,
          "https://example.com/email.png",
        );
        const withEmailIcon = Option.getOrThrow(
          yield* repo.getFeedByDbId(created.id),
        );
        expect(withEmailIcon.emailIcon).toBe("https://example.com/email.png");

        // Updating a non-existent feed fails with FeedNotFoundError
        const missingUpdate = yield* Effect.flip(
          repo.updateFeed("doesnotexist1", { title: "Nope", icon: null }),
        );
        expect(missingUpdate).toBeInstanceOf(FeedNotFoundError);

        yield* repo.deleteFeed("feed12345678");
        expect(Option.isNone(yield* repo.getFeedByFeedId("feed12345678"))).toBe(
          true,
        );

        // Deleting again fails with FeedNotFoundError
        const missingDelete = yield* Effect.flip(
          repo.deleteFeed("feed12345678"),
        );
        expect(missingDelete).toBeInstanceOf(FeedNotFoundError);
      }),
    );
  });

  it("creates entries with enclosures, lists newest first, and gets by publicId", async () => {
    await runWithSqlite(
      Effect.gen(function* () {
        const repo = yield* FeedRepository;

        const feed = yield* repo.createFeed({
          title: "Newsletter",
          feedId: "feedaaaaaaaa",
          inboxId: "inboxaaaaaaa",
          createdAt: "2026-01-01T00:00:00.000Z",
        });

        const e1 = yield* repo.createEntryWithEnclosures({
          feedDbId: feed.id,
          publicId: "entry1",
          createdAt: "2026-01-01T01:00:00.000Z",
          author: "Alice",
          title: "First Issue",
          content: "<p>Hello</p>",
          alternateFeedUrl: null,
          enclosures: [
            {
              publicId: "enc1",
              mimeType: "image/png",
              length: 123,
              filename: "a.png",
            },
            {
              publicId: "enc2",
              mimeType: "application/pdf",
              length: 456,
              filename: "doc.pdf",
            },
          ],
        });

        const e2 = yield* repo.createEntryWithEnclosures({
          feedDbId: feed.id,
          publicId: "entry2",
          createdAt: "2026-01-01T02:00:00.000Z",
          author: null,
          title: "Second Issue",
          content: "<p>World</p>",
          alternateFeedUrl: "https://example.com/feed.xml",
          enclosures: [],
        });

        expect(e1.enclosures).toHaveLength(2);
        expect(e1.enclosures[0]?.publicId).toBe("enc1");
        expect(e1.enclosures[1]?.publicId).toBe("enc2");

        const listed = yield* repo.listEntries(feed.id);
        expect(listed.map((e) => e.publicId)).toEqual(["entry2", "entry1"]);
        expect(listed[0]).toEqual(e2);
        expect(listed[1]).toEqual(e1);

        const fetched = yield* repo.getEntry(feed.id, "entry1");
        expect(Option.getOrThrow(fetched)).toEqual(e1);

        expect(Option.isNone(yield* repo.getEntry(feed.id, "missing"))).toBe(
          true,
        );
      }),
    );
  });

  it("prunes oldest entries by size while always keeping at least the newest entry", async () => {
    await runWithSqlite(
      Effect.gen(function* () {
        const repo = yield* FeedRepository;

        const feed = yield* repo.createFeed({
          title: "Prune Feed",
          feedId: "feedbbbbbbbb",
          inboxId: "inboxbbbbbbb",
          createdAt: "2026-01-01T00:00:00.000Z",
        });

        // Each entry has title.length + content.length = 10
        yield* repo.createEntryWithEnclosures({
          feedDbId: feed.id,
          publicId: "old1",
          createdAt: "2026-01-01T01:00:00.000Z",
          author: null,
          title: "12345",
          content: "67890",
          alternateFeedUrl: null,
          enclosures: [],
        });
        yield* repo.createEntryWithEnclosures({
          feedDbId: feed.id,
          publicId: "mid2",
          createdAt: "2026-01-01T02:00:00.000Z",
          author: null,
          title: "12345",
          content: "67890",
          alternateFeedUrl: null,
          enclosures: [],
        });
        yield* repo.createEntryWithEnclosures({
          feedDbId: feed.id,
          publicId: "new3",
          createdAt: "2026-01-01T03:00:00.000Z",
          author: null,
          title: "12345",
          content: "67890",
          alternateFeedUrl: null,
          enclosures: [],
        });

        // maxBytes = 20 keeps new3 (10) + mid2 (10) and deletes old1
        const pruned1 = yield* repo.pruneFeedBySize(feed.id, 20);
        expect(pruned1).toEqual(["old1"]);

        const after1 = yield* repo.listEntries(feed.id);
        expect(after1.map((e) => e.publicId)).toEqual(["new3", "mid2"]);

        // maxBytes = 5 is smaller than even the newest entry, still keeps new3
        const pruned2 = yield* repo.pruneFeedBySize(feed.id, 5);
        expect(pruned2).toEqual(["mid2"]);

        const after2 = yield* repo.listEntries(feed.id);
        expect(after2.map((e) => e.publicId)).toEqual(["new3"]);
      }),
    );
  });

  it("deletes expired entries and cleans up orphan enclosures", async () => {
    await runWithSqlite(
      Effect.gen(function* () {
        const repo = yield* FeedRepository;

        const feed = yield* repo.createFeed({
          title: "Retention Feed",
          feedId: "feedcccccccc",
          inboxId: "inboxccccccc",
          createdAt: "2026-01-01T00:00:00.000Z",
        });

        yield* repo.createEntryWithEnclosures({
          feedDbId: feed.id,
          publicId: "expiredEntry",
          createdAt: "2026-01-01T00:00:00.000Z",
          author: null,
          title: "Old",
          content: "Old content",
          alternateFeedUrl: null,
          enclosures: [
            {
              publicId: "orphanEnc",
              mimeType: "image/jpeg",
              length: 50,
              filename: "old.jpg",
            },
          ],
        });

        yield* repo.createEntryWithEnclosures({
          feedDbId: feed.id,
          publicId: "freshEntry",
          createdAt: "2026-02-01T00:00:00.000Z",
          author: null,
          title: "Fresh",
          content: "Fresh content",
          alternateFeedUrl: null,
          enclosures: [
            {
              publicId: "keptEnc",
              mimeType: "image/jpeg",
              length: 60,
              filename: "new.jpg",
            },
          ],
        });

        // No orphans yet
        expect(yield* repo.findAndDeleteOrphanEnclosures()).toEqual([]);

        const deletedCount = yield* repo.deleteExpiredEntries(
          "2026-01-15T00:00:00.000Z",
        );
        expect(deletedCount).toBe(1);

        const orphans = yield* repo.findAndDeleteOrphanEnclosures();
        expect(orphans.map((o) => o.publicId)).toEqual(["orphanEnc"]);

        // Second call finds nothing
        expect(yield* repo.findAndDeleteOrphanEnclosures()).toEqual([]);

        // Fresh entry and its enclosure remain intact
        const remaining = yield* repo.listEntries(feed.id);
        expect(remaining).toHaveLength(1);
        expect(remaining[0]?.enclosures.map((e) => e.publicId)).toEqual([
          "keptEnc",
        ]);
      }),
    );
  });

  it("supports Duration, Quantity, and All retention policies via runRetentionOnce", async () => {
    const runWithPolicy = (
      policy:
        | { readonly _tag: "Duration"; readonly days: number }
        | { readonly _tag: "Quantity"; readonly maxEntries: number }
        | { readonly _tag: "All" },
    ) => {
      const configLayer = Layer.succeed(
        LetterchuteConfigService,
        defaultLetterchuteConfig({ retentionPolicy: policy }),
      );
      const layer = Layer.mergeAll(
        configLayer,
        makeSqliteLayer(":memory:"),
        InMemoryEnclosureStorageLive,
      );

      return Effect.runPromise(
        Effect.gen(function* () {
          const repo = yield* FeedRepository;
          const f1 = yield* repo.createFeed({
            title: "Feed 1",
            feedId: "retfeed11111",
            inboxId: "retinbox1111",
            createdAt: "2020-01-01T00:00:00.000Z",
          });
          const f2 = yield* repo.createFeed({
            title: "Feed 2",
            feedId: "retfeed22222",
            inboxId: "retinbox2222",
            createdAt: "2020-01-01T00:00:00.000Z",
          });

          const now = Date.now();
          const daysAgo = (d: number) =>
            new Date(now - d * 24 * 60 * 60 * 1000).toISOString();

          for (const [feedDbId, prefix, ages] of [
            [f1.id, "f1", [90, 45, 5, 1]],
            [f2.id, "f2", [60, 2]],
          ] as const) {
            for (let i = 0; i < ages.length; i++) {
              yield* repo.createEntryWithEnclosures({
                feedDbId,
                publicId: `${prefix}_e${i}`,
                createdAt: daysAgo(ages[i]!),
                author: null,
                title: `Entry ${i}`,
                content: "Body",
                alternateFeedUrl: null,
                enclosures: [],
              });
            }
          }

          const report = yield* runRetentionOnce;
          const f1Remaining = (yield* repo.listEntries(f1.id)).map(
            (e) => e.publicId,
          );
          const f2Remaining = (yield* repo.listEntries(f2.id)).map(
            (e) => e.publicId,
          );
          return { report, f1Remaining, f2Remaining };
        }).pipe(Effect.provide(layer)),
      );
    };

    // Duration: 30 days keeps only entries < 30 days old
    const dur = await runWithPolicy({ _tag: "Duration", days: 30 });
    expect(dur.report.deletedEntries).toBe(3);
    expect(dur.f1Remaining).toEqual(["f1_e3", "f1_e2"]);
    expect(dur.f2Remaining).toEqual(["f2_e1"]);

    // Quantity: 2 keeps newest 2 per feed regardless of age
    const qty = await runWithPolicy({ _tag: "Quantity", maxEntries: 2 });
    expect(qty.report.deletedEntries).toBe(2);
    expect(qty.f1Remaining).toEqual(["f1_e3", "f1_e2"]);
    expect(qty.f2Remaining).toEqual(["f2_e1", "f2_e0"]);

    // All: deletes nothing regardless of age or count
    const all = await runWithPolicy({ _tag: "All" });
    expect(all.report.deletedEntries).toBe(0);
    expect(all.f1Remaining).toHaveLength(4);
    expect(all.f2Remaining).toHaveLength(2);
  });

  it("supports WebSub subscription upsert, listing, counting, deletion, and expiration", async () => {
    await runWithSqlite(
      Effect.gen(function* () {
        const repo = yield* FeedRepository;

        const feed = yield* repo.createFeed({
          title: "WebSub Feed",
          feedId: "feeddddddddd",
          inboxId: "inboxddddddd",
          createdAt: "2026-01-01T00:00:00.000Z",
        });

        const sub1 = yield* repo.upsertWebSubSubscription({
          feedDbId: feed.id,
          callback: "https://sub1.example/hook",
          secret: "secret1",
          createdAt: "2026-01-01T00:00:00.000Z",
        });
        expect(sub1.secret).toBe("secret1");

        // Upsert same callback updates createdAt and secret
        const sub1Updated = yield* repo.upsertWebSubSubscription({
          feedDbId: feed.id,
          callback: "https://sub1.example/hook",
          secret: "secret1-renewed",
          createdAt: "2026-01-02T00:00:00.000Z",
        });
        expect(sub1Updated.id).toBe(sub1.id);
        expect(sub1Updated.secret).toBe("secret1-renewed");
        expect(sub1Updated.createdAt).toBe("2026-01-02T00:00:00.000Z");

        const sub2 = yield* repo.upsertWebSubSubscription({
          feedDbId: feed.id,
          callback: "https://sub2.example/hook",
          secret: null,
          createdAt: "2026-01-05T00:00:00.000Z",
        });

        const sub3 = yield* repo.upsertWebSubSubscription({
          feedDbId: feed.id,
          callback: "https://sub3.example/hook",
          secret: "s3",
          createdAt: "2026-01-10T00:00:00.000Z",
        });

        const all = yield* repo.listWebSubSubscriptions(feed.id);
        expect(all).toHaveLength(3);

        const otherCount = yield* repo.countOtherWebSubSubscriptions(
          feed.id,
          "https://sub1.example/hook",
        );
        expect(otherCount).toBe(2);

        const expired = yield* repo.deleteExpiredWebSubSubscriptions(
          "2026-01-03T00:00:00.000Z",
        );
        expect(expired).toBe(1);

        yield* repo.deleteWebSubSubscription(
          feed.id,
          "https://sub2.example/hook",
        );
        expect(yield* repo.listWebSubSubscriptions(feed.id)).toEqual([sub3]);

        yield* repo.deleteWebSubSubscriptionById(sub3.id);
        expect(yield* repo.listWebSubSubscriptions(feed.id)).toEqual([]);
        expect(sub2.secret).toBeNull();
      }),
    );
  });

  it("cascades deleteFeed to entries, enclosure links, and WebSub subscriptions", async () => {
    await runWithSqlite(
      Effect.gen(function* () {
        const repo = yield* FeedRepository;

        const feed = yield* repo.createFeed({
          title: "Cascade Feed",
          feedId: "feedeeeeeeee",
          inboxId: "inboxeeeeeee",
          createdAt: "2026-01-01T00:00:00.000Z",
        });

        yield* repo.createEntryWithEnclosures({
          feedDbId: feed.id,
          publicId: "cascadeEntry",
          createdAt: "2026-01-01T01:00:00.000Z",
          author: null,
          title: "Cascade",
          content: "Body",
          alternateFeedUrl: null,
          enclosures: [
            {
              publicId: "cascadeEnc",
              mimeType: "text/plain",
              length: 4,
              filename: "note.txt",
            },
          ],
        });

        yield* repo.upsertWebSubSubscription({
          feedDbId: feed.id,
          callback: "https://cascade.example/hook",
          secret: null,
          createdAt: "2026-01-01T01:00:00.000Z",
        });

        yield* repo.deleteFeed(feed.feedId);

        expect(yield* repo.listEntries(feed.id)).toEqual([]);
        expect(yield* repo.listWebSubSubscriptions(feed.id)).toEqual([]);

        // Deleting the feed cascaded the link row, so the enclosure is now orphaned
        const orphans = yield* repo.findAndDeleteOrphanEnclosures();
        expect(orphans.map((o) => o.publicId)).toEqual(["cascadeEnc"]);
      }),
    );
  });

  it.each([1, 2, 3, 4, 5, 6, 7, 8, 9])("imports KTN SQLite schema version %i", async (version) => {
    const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), "letterchute-ktn-mig-"));
    const dbPath = path.join(tmpDir, "letterchute.db");

    try {
      const idColumn = version === 1 ? "reference" : version < 8 ? "externalId" : "publicId";
      const entriesTable = version === 1 ? "entries" : "feedEntries";
      await Effect.runPromise(
        Effect.gen(function* () {
          const sql = yield* SqlClient.SqlClient;
          yield* upgradeKtnSchema(sql, 0, version);
          yield* sql`
            CREATE TABLE "_backgroundJobs" (
              "id" INTEGER PRIMARY KEY AUTOINCREMENT,
              "type" TEXT NOT NULL,
              "startAt" TEXT NOT NULL,
              "parameters" TEXT NOT NULL,
              "startedAt" TEXT NULL,
              "retries" INTEGER NULL
            ) STRICT
          `;

          yield* sql`
            INSERT INTO feeds (id, ${sql(idColumn)}, title)
            VALUES
              (4, 'legacyfeed000000001', 'Example Maritime News'),
              (9, 'emptyfeed00000000000', 'Empty Feed')
          `;
          yield* sql`
            INSERT INTO ${sql(entriesTable)} (id, ${sql(idColumn)}, feed, createdAt, title, content)
            VALUES
              (101, 'entryolder0000000001', 4, '2025-05-10T17:25:34.132Z', 'Older Issue', '<p>Old</p>'),
              (102, 'entrynewer0000000002', 4, '2026-11-28T14:00:18.125Z', 'Newer Issue', '<p>New</p>')
          `;
          if (version >= 6) {
            const senderIconColumn = version === 6 ? "icon" : "emailIcon";
            yield* sql`
              UPDATE feeds SET ${sql(senderIconColumn)} = 'https://mail.example/favicon.ico' WHERE id = 4
            `;
            yield* sql`UPDATE ${sql(entriesTable)} SET author = 'editor@maritime.example' WHERE id = 101`;
          }
          if (version >= 7) {
            yield* sql`UPDATE feeds SET icon = 'https://maritime.example/icon.png' WHERE id = 4`;
          }
          if (version >= 5) {
            yield* sql`
              INSERT INTO feedEntryEnclosures (id, ${sql(idColumn)}, type, length, name)
              VALUES (55, 'encpublicid000000001', 'application/pdf', 2048, 'brief.pdf')
            `;
            yield* sql`
              INSERT INTO feedEntryEnclosureLinks (id, feedEntry, feedEntryEnclosure)
              VALUES (77, 102, 55)
            `;
          }
          if (version >= 4) {
            yield* sql`
              INSERT INTO feedWebSubSubscriptions (id, feed, createdAt, callback, secret)
              VALUES (12, 4, '2026-11-28T10:00:00.000Z', 'https://reader.example/websub', 'topsecret')
            `;
          }
        }).pipe(Effect.provide(SqliteClient.layer({ filename: dbPath }))),
      );

      // Opening via makeSqliteLayer should automatically migrate and expose all data
      await Effect.runPromise(
        Effect.gen(function* () {
          const repo = yield* FeedRepository;
          const sql = yield* SqlClient.SqlClient;

          // Legacy feed is reachable by both feedId and inboxId using the original KTN identifier
          const byFeedId = Option.getOrThrow(
            yield* repo.getFeedByFeedId("legacyfeed000000001"),
          );
          const byInboxId = Option.getOrThrow(
            yield* repo.getFeedByInboxId("legacyfeed000000001"),
          );
          expect(byFeedId).toEqual(byInboxId);
          expect(byFeedId.id).toBe(4);
          expect(byFeedId.title).toBe("Example Maritime News");
          expect(byFeedId.icon).toBe(version >= 7 ? "https://maritime.example/icon.png" : null);
          expect(byFeedId.emailIcon).toBe(version >= 6 ? "https://mail.example/favicon.ico" : null);
          expect(byFeedId.createdAt).toBe("2025-05-10T17:25:34.132Z");

          // Empty feed gets a valid ISO createdAt fallback
          const emptyFeed = Option.getOrThrow(
            yield* repo.getFeedByFeedId("emptyfeed00000000000"),
          );
          expect(emptyFeed.id).toBe(9);
          expect(Number.isNaN(Date.parse(emptyFeed.createdAt))).toBe(false);

          // Entries & enclosures migrated with IDs preserved
          const entries = yield* repo.listEntries(4);
          expect(entries.map((e) => e.publicId)).toEqual([
            "entrynewer0000000002",
            "entryolder0000000001",
          ]);
          expect(entries[0]?.enclosures).toEqual(version >= 5 ? [
            {
              id: 55,
              publicId: "encpublicid000000001",
              mimeType: "application/pdf",
              length: 2048,
              filename: "brief.pdf",
            },
          ] : []);
          expect(entries[1]?.author).toBe(version >= 6 ? "editor@maritime.example" : null);
          expect(entries[1]?.alternateFeedUrl).toBeNull();

          // WebSub subscriptions migrated
          const subs = yield* repo.listWebSubSubscriptions(4);
          expect(subs).toEqual(version >= 4 ? [
            {
              id: 12,
              feedDbId: 4,
              createdAt: "2026-11-28T10:00:00.000Z",
              callback: "https://reader.example/websub",
              secret: "topsecret",
            },
          ] : []);

          // KTN-only tables were dropped
          const legacyTables = yield* sql<{ readonly name: string }>`
            SELECT name FROM sqlite_master
            WHERE type = 'table' AND name IN ('feedVisualizations', '_backgroundJobs')
          `;
          expect(legacyTables).toEqual([]);

          // New inserts advance autoincrement cleanly past migrated IDs
          const created = yield* repo.createFeed({
            title: "Post-Migration Feed",
            feedId: "newfeed123456789",
            inboxId: "newinbox987654321",
            createdAt: "2026-11-28T17:00:00.000Z",
          });
          expect(created.id).toBeGreaterThan(9);

          // Re-running migrations is idempotent
          yield* runMigrations;

          // A new delivery on an imported feed gets the normal entry namespace.
          yield* repo.createEntryWithEnclosures({
            feedDbId: byFeedId.id,
            publicId: "newentry00000000000",
            createdAt: "2026-11-29T00:00:00.000Z",
            title: "First Letterchute Issue",
            author: null,
            content: "<p>New delivery</p>",
            alternateFeedUrl: null,
            enclosures: [],
          });
          const migratedFeed = Option.getOrThrow(
            yield* repo.getFeedByFeedId(byFeedId.feedId),
          );
          const xml = renderAtomFeed({
            feed: migratedFeed,
            entries: yield* repo.listEntries(byFeedId.id),
            config: defaultLetterchuteConfig(),
          });
          expect(Array.from(xml.matchAll(/<id>([^<]+)<\/id>/g), ([, id]) => id)).toEqual([
            "urn:kill-the-newsletter:legacyfeed000000001",
            "urn:atomize:entry:newentry00000000000",
            "urn:kill-the-newsletter:entrynewer0000000002",
            "urn:kill-the-newsletter:entryolder0000000001",
          ]);

          // ON DELETE CASCADE works on migrated tables
          yield* repo.deleteFeed("legacyfeed000000001");
          expect(yield* repo.listEntries(4)).toEqual([]);
          expect(yield* repo.listWebSubSubscriptions(4)).toEqual([]);
          const orphans = yield* repo.findAndDeleteOrphanEnclosures();
          expect(orphans.map((o) => o.publicId)).toEqual(version >= 5 ? [
            "encpublicid000000001",
          ] : []);
        }).pipe(Effect.provide(makeSqliteLayer(dbPath))),
      );
    } finally {
      await fs.rm(tmpDir, { recursive: true, force: true });
    }
  });

  it.each([false, true])(
    "leaves KTN schema intact when conversion fails (future schema: %s)",
    async (futureSchema) => {
      await Effect.runPromise(
        Effect.gen(function* () {
          const sql = yield* SqlClient.SqlClient;
          yield* upgradeKtnSchema(sql, 0, 7);
          yield* sql`INSERT INTO feeds (externalId, title) VALUES ('legacy', 'Legacy')`;
          if (futureSchema) {
            yield* sql`PRAGMA user_version = 10`;
          } else {
            // Force a failure in the Letterchute conversion, after the KTN upgrade.
            yield* sql`CREATE TABLE _letterchute_feeds (id INTEGER PRIMARY KEY)`;
          }

          const result = yield* Effect.result(runMigrations);
          expect(result._tag).toBe("Failure");
          const [version] = yield* sql`PRAGMA user_version`;
          expect(version?.user_version).toBe(futureSchema ? 10 : 7);
          expect(yield* sql`SELECT externalId FROM feeds`).toEqual([
            { externalId: "legacy" },
          ]);
          const [foreignKeys] = yield* sql`PRAGMA foreign_keys`;
          expect(foreignKeys?.foreign_keys).toBe(1);
        }).pipe(Effect.provide(SqliteClient.layer({ filename: ":memory:" }))),
      );
    },
  );
});

describe("LocalFsEnclosureStorage", () => {
  const tempDirs: Array<string> = [];

  afterEach(async () => {
    while (tempDirs.length > 0) {
      const dir = tempDirs.pop()!;
      await fs.rm(dir, { recursive: true, force: true });
    }
  });

  const makeTempDir = async (): Promise<string> => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), "letterchute-fs-test-"));
    tempDirs.push(dir);
    return dir;
  };

  it("puts, gets, and removes files under <dataDirectory>/files/<publicId>/<filename>", async () => {
    const dir = await makeTempDir();
    const layer = makeLocalFsEnclosureStorageLayer(dir);

    await Effect.runPromise(
      Effect.gen(function* () {
        const storage = yield* EnclosureStorage;
        const payload = new Uint8Array([1, 2, 3, 4, 5]);

        expect(Option.isNone(yield* storage.get("pub123", "file.bin"))).toBe(
          true,
        );

        yield* storage.put("pub123", "file.bin", payload);

        const loaded = yield* storage.get("pub123", "file.bin");
        expect(Option.isSome(loaded)).toBe(true);
        expect(Array.from(Option.getOrThrow(loaded))).toEqual([1, 2, 3, 4, 5]);

        const onDisk = yield* Effect.promise(() =>
          fs.readFile(path.join(dir, "files", "pub123", "file.bin")),
        );
        expect(Array.from(onDisk)).toEqual([1, 2, 3, 4, 5]);

        yield* storage.remove("pub123");
        expect(Option.isNone(yield* storage.get("pub123", "file.bin"))).toBe(
          true,
        );

        // Removing a missing bucket succeeds idempotently
        yield* storage.remove("pub123");
      }).pipe(Effect.provide(layer)),
    );
  });

  it("rejects path traversal in publicId and filename", async () => {
    const dir = await makeTempDir();
    const layer = makeLocalFsEnclosureStorageLayer(dir);

    await Effect.runPromise(
      Effect.gen(function* () {
        const storage = yield* EnclosureStorage;
        const data = new Uint8Array([9]);

        const badSegments = [
          "../escape",
          "a/b",
          "a\\b",
          "..",
          ".",
          "bad\0name",
          "",
        ];

        for (const bad of badSegments) {
          const putPublicIdErr = yield* Effect.flip(
            storage.put(bad, "ok.txt", data),
          );
          expect(putPublicIdErr).toBeInstanceOf(StorageError);

          const putFilenameErr = yield* Effect.flip(
            storage.put("okid", bad, data),
          );
          expect(putFilenameErr).toBeInstanceOf(StorageError);

          const getErr = yield* Effect.flip(storage.get(bad, "ok.txt"));
          expect(getErr).toBeInstanceOf(StorageError);

          const removeErr = yield* Effect.flip(storage.remove(bad));
          expect(removeErr).toBeInstanceOf(StorageError);
        }
      }).pipe(Effect.provide(layer)),
    );
  });
});
