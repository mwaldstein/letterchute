import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import {
  EnclosureStorage,
  FeedNotFoundError,
  FeedRepository,
  StorageError,
} from "@atomize/core";
import { Effect, Option } from "effect";
import { afterEach, describe, expect, it } from "vitest";
import {
  makeLocalFsEnclosureStorageLayer,
  makeSqliteLayer,
} from "../src/index.js";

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
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), "atomize-fs-test-"));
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
