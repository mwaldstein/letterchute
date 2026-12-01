import { StorageError, stripEmailWrapperFormatting } from "@letterchute/core";
import { DateTime, Effect } from "effect";
import { SqlClient } from "effect/sql";
import { ktnMigrations, upgradeKtnSchema } from "./KtnMigrations.js";

interface TableInfoRow {
  readonly name: string;
}

interface CountRow {
  readonly count: number;
}

const getTableColumns = (sql: SqlClient.SqlClient, tableName: "feeds" | "feedEntries") =>
  sql
    .unsafe<TableInfoRow>(`PRAGMA table_info("${tableName}")`)
    .pipe(Effect.map((rows) => new Set(rows.map((row) => String(row.name)))));

const checkForeignKeys = (sql: SqlClient.SqlClient) =>
  Effect.gen(function* () {
    const violations = yield* sql`PRAGMA foreign_key_check`;
    if (violations.length > 0) {
      return yield* new StorageError({
        operation: "runMigrations",
        cause: new Error(`KTN import encountered ${violations.length} foreign key violations`),
      });
    }
  });

const migrateFromKillTheNewsletter = (sql: SqlClient.SqlClient) =>
  Effect.gen(function* () {
    const nowIso = DateTime.formatIso(yield* DateTime.now);

    // SQLite ignores foreign_keys changes inside a transaction.
    yield* sql`PRAGMA foreign_keys = OFF`;
    const counts = yield* sql
      .withTransaction(
        Effect.gen(function* () {
          const [version] = yield* sql<{ readonly user_version: number }>`PRAGMA user_version`;
          const fromVersion = version?.user_version ?? 0;
          const expectedIdColumn =
            fromVersion === 1 ? "reference" : fromVersion < 8 ? "externalId" : "publicId";
          const columns = yield* getTableColumns(sql, "feeds");
          if (
            fromVersion < 1 ||
            fromVersion > ktnMigrations.length ||
            !columns.has(expectedIdColumn)
          ) {
            return yield* new StorageError({
              operation: "runMigrations",
              cause: new Error(`Unsupported KTN schema (SQLite user_version ${fromVersion})`),
            });
          }
          yield* checkForeignKeys(sql);
          yield* upgradeKtnSchema(sql, fromVersion);

          yield* sql`
          CREATE TABLE _letterchute_feeds (
            id INTEGER PRIMARY KEY AUTOINCREMENT,
            feedId TEXT NOT NULL UNIQUE,
            legacyAtomId TEXT,
            inboxId TEXT NOT NULL UNIQUE,
            title TEXT NOT NULL,
            icon TEXT,
            emailIcon TEXT,
            stripWrapperFormatting INTEGER NOT NULL DEFAULT 1,
            fetchTrackingPixels INTEGER NOT NULL DEFAULT 1,
            createdAt TEXT NOT NULL
          )
        `;

          yield* sql`
          CREATE TABLE _letterchute_feedEntries (
            id INTEGER PRIMARY KEY AUTOINCREMENT,
            publicId TEXT NOT NULL UNIQUE,
            legacyAtomId TEXT,
            feedDbId INTEGER NOT NULL REFERENCES _letterchute_feeds(id) ON DELETE CASCADE,
            createdAt TEXT NOT NULL,
            author TEXT,
            title TEXT NOT NULL,
            content TEXT NOT NULL,
            rawContent TEXT,
            alternateFeedUrl TEXT
          )
        `;

          yield* sql`
          CREATE TABLE _letterchute_feedEntryEnclosures (
            id INTEGER PRIMARY KEY AUTOINCREMENT,
            publicId TEXT NOT NULL UNIQUE,
            mimeType TEXT NOT NULL,
            length INTEGER NOT NULL,
            filename TEXT NOT NULL
          )
        `;

          yield* sql`
          CREATE TABLE _letterchute_feedEntryEnclosureLinks (
            id INTEGER PRIMARY KEY AUTOINCREMENT,
            feedEntryId INTEGER NOT NULL REFERENCES _letterchute_feedEntries(id) ON DELETE CASCADE,
            enclosureId INTEGER NOT NULL REFERENCES _letterchute_feedEntryEnclosures(id) ON DELETE CASCADE
          )
        `;

          yield* sql`
          CREATE TABLE _letterchute_feedWebSubSubscriptions (
            id INTEGER PRIMARY KEY AUTOINCREMENT,
            feedDbId INTEGER NOT NULL REFERENCES _letterchute_feeds(id) ON DELETE CASCADE,
            createdAt TEXT NOT NULL,
            callback TEXT NOT NULL,
            secret TEXT,
            UNIQUE(feedDbId, callback)
          )
        `;

          yield* sql`
          INSERT INTO _letterchute_feeds (id, feedId, legacyAtomId, inboxId, title, icon, emailIcon, stripWrapperFormatting, fetchTrackingPixels, createdAt)
          SELECT f.id, f.publicId, 'urn:kill-the-newsletter:' || f.publicId, f.publicId, f.title, f.icon, f.emailIcon, 1, 1,
            COALESCE((SELECT MIN(e.createdAt) FROM feedEntries e WHERE e.feed = f.id), ${nowIso})
          FROM feeds f
        `;

          const legacyEntries = yield* sql<{
            readonly id: number;
            readonly publicId: string;
            readonly feed: number;
            readonly createdAt: string;
            readonly author: string | null;
            readonly title: string;
            readonly content: string;
          }>`
          SELECT id, publicId, feed, createdAt, author, title, content FROM feedEntries
        `;
          for (const entry of legacyEntries) {
            const cleanedHtml = stripEmailWrapperFormatting(entry.content);
            yield* sql`
            INSERT INTO _letterchute_feedEntries (id, publicId, legacyAtomId, feedDbId, createdAt, author, title, content, rawContent)
            VALUES (${entry.id}, ${entry.publicId}, ${`urn:kill-the-newsletter:${entry.publicId}`}, ${entry.feed}, ${entry.createdAt}, ${entry.author}, ${entry.title}, ${cleanedHtml}, ${entry.content})
          `;
          }

          yield* sql`
          INSERT INTO _letterchute_feedEntryEnclosures (id, publicId, mimeType, length, filename)
          SELECT id, publicId, type, length, name FROM feedEntryEnclosures
        `;

          yield* sql`
          INSERT INTO _letterchute_feedEntryEnclosureLinks (id, feedEntryId, enclosureId)
          SELECT id, feedEntry, feedEntryEnclosure FROM feedEntryEnclosureLinks
        `;

          yield* sql`
          INSERT INTO _letterchute_feedWebSubSubscriptions (id, feedDbId, createdAt, callback, secret)
          SELECT id, feed, createdAt, callback, secret FROM feedWebSubSubscriptions
        `;

          const feedCountRows =
            yield* sql<CountRow>`SELECT COUNT(*) AS count FROM _letterchute_feeds`;
          const entryCountRows =
            yield* sql<CountRow>`SELECT COUNT(*) AS count FROM _letterchute_feedEntries`;
          const enclosureCountRows =
            yield* sql<CountRow>`SELECT COUNT(*) AS count FROM _letterchute_feedEntryEnclosures`;
          const webSubCountRows =
            yield* sql<CountRow>`SELECT COUNT(*) AS count FROM _letterchute_feedWebSubSubscriptions`;

          yield* sql`DROP TABLE IF EXISTS feedEntryEnclosureLinks`;
          yield* sql`DROP TABLE IF EXISTS feedEntryEnclosures`;
          yield* sql`DROP TABLE IF EXISTS feedWebSubSubscriptions`;
          yield* sql`DROP TABLE IF EXISTS feedEntries`;
          yield* sql`DROP TABLE IF EXISTS _backgroundJobs`;
          yield* sql`DROP TABLE IF EXISTS feeds`;

          yield* sql`ALTER TABLE _letterchute_feeds RENAME TO feeds`;
          yield* sql`ALTER TABLE _letterchute_feedEntries RENAME TO feedEntries`;
          yield* sql`ALTER TABLE _letterchute_feedEntryEnclosures RENAME TO feedEntryEnclosures`;
          yield* sql`ALTER TABLE _letterchute_feedEntryEnclosureLinks RENAME TO feedEntryEnclosureLinks`;
          yield* sql`ALTER TABLE _letterchute_feedWebSubSubscriptions RENAME TO feedWebSubSubscriptions`;

          yield* checkForeignKeys(sql);

          return {
            feeds: Number(feedCountRows[0]?.count ?? 0),
            entries: Number(entryCountRows[0]?.count ?? 0),
            enclosures: Number(enclosureCountRows[0]?.count ?? 0),
            webSubSubscriptions: Number(webSubCountRows[0]?.count ?? 0),
          };
        }),
      )
      .pipe(Effect.ensuring(sql`PRAGMA foreign_keys = ON`.pipe(Effect.orDie)));

    yield* Effect.logInfo("Migrated Kill the Newsletter database to Letterchute schema").pipe(
      Effect.annotateLogs(counts),
    );
  });

export const runMigrations: Effect.Effect<void, StorageError, SqlClient.SqlClient> = Effect.gen(
  function* () {
    const sql = yield* SqlClient.SqlClient;

    yield* sql`PRAGMA journal_mode = WAL`;

    const existingFeedColumns = yield* getTableColumns(sql, "feeds");
    if (existingFeedColumns.size > 0 && !existingFeedColumns.has("feedId")) {
      yield* migrateFromKillTheNewsletter(sql);
    } else {
      yield* sql`PRAGMA foreign_keys = ON`;
    }

    yield* sql`
    CREATE TABLE IF NOT EXISTS feeds (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      feedId TEXT NOT NULL UNIQUE,
      legacyAtomId TEXT,
      inboxId TEXT NOT NULL UNIQUE,
      title TEXT NOT NULL,
      icon TEXT,
      emailIcon TEXT,
      stripWrapperFormatting INTEGER NOT NULL DEFAULT 1,
      fetchTrackingPixels INTEGER NOT NULL DEFAULT 1,
      createdAt TEXT NOT NULL
    )
  `;
    yield* sql`CREATE INDEX IF NOT EXISTS idx_feeds_feedId ON feeds(feedId)`;
    yield* sql`CREATE INDEX IF NOT EXISTS idx_feeds_inboxId ON feeds(inboxId)`;

    yield* sql`
    CREATE TABLE IF NOT EXISTS feedEntries (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      publicId TEXT NOT NULL UNIQUE,
      legacyAtomId TEXT,
      feedDbId INTEGER NOT NULL REFERENCES feeds(id) ON DELETE CASCADE,
      createdAt TEXT NOT NULL,
      author TEXT,
      title TEXT NOT NULL,
      content TEXT NOT NULL,
      rawContent TEXT,
      alternateFeedUrl TEXT
    )
  `;
    yield* sql`CREATE INDEX IF NOT EXISTS idx_feedEntries_feedDbId ON feedEntries(feedDbId)`;
    yield* sql`CREATE INDEX IF NOT EXISTS idx_feedEntries_publicId ON feedEntries(publicId)`;
    yield* sql`CREATE INDEX IF NOT EXISTS idx_feedEntries_createdAt ON feedEntries(createdAt)`;

    // Idempotent forward column additions for existing Letterchute databases
    const currentFeedColumns = yield* getTableColumns(sql, "feeds");
    if (!currentFeedColumns.has("stripWrapperFormatting")) {
      yield* sql`ALTER TABLE feeds ADD COLUMN stripWrapperFormatting INTEGER NOT NULL DEFAULT 1`;
    }
    if (!currentFeedColumns.has("fetchTrackingPixels")) {
      yield* sql`ALTER TABLE feeds ADD COLUMN fetchTrackingPixels INTEGER NOT NULL DEFAULT 1`;
    }
    if (!currentFeedColumns.has("legacyAtomId")) {
      yield* sql`ALTER TABLE feeds ADD COLUMN legacyAtomId TEXT`;
    }
    const currentEntryColumns = yield* getTableColumns(sql, "feedEntries");
    if (!currentEntryColumns.has("legacyAtomId")) {
      yield* sql`ALTER TABLE feedEntries ADD COLUMN legacyAtomId TEXT`;
    }
    if (!currentEntryColumns.has("rawContent")) {
      yield* sql`ALTER TABLE feedEntries ADD COLUMN rawContent TEXT`;
    }

    yield* sql`
    CREATE TABLE IF NOT EXISTS feedEntryEnclosures (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      publicId TEXT NOT NULL UNIQUE,
      mimeType TEXT NOT NULL,
      length INTEGER NOT NULL,
      filename TEXT NOT NULL
    )
  `;

    yield* sql`
    CREATE TABLE IF NOT EXISTS feedEntryEnclosureLinks (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      feedEntryId INTEGER NOT NULL REFERENCES feedEntries(id) ON DELETE CASCADE,
      enclosureId INTEGER NOT NULL REFERENCES feedEntryEnclosures(id) ON DELETE CASCADE
    )
  `;
    yield* sql`CREATE INDEX IF NOT EXISTS idx_feedEntryEnclosureLinks_feedEntryId ON feedEntryEnclosureLinks(feedEntryId)`;
    yield* sql`CREATE INDEX IF NOT EXISTS idx_feedEntryEnclosureLinks_enclosureId ON feedEntryEnclosureLinks(enclosureId)`;

    yield* sql`
    CREATE TABLE IF NOT EXISTS feedWebSubSubscriptions (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      feedDbId INTEGER NOT NULL REFERENCES feeds(id) ON DELETE CASCADE,
      createdAt TEXT NOT NULL,
      callback TEXT NOT NULL,
      secret TEXT,
      UNIQUE(feedDbId, callback)
    )
  `;
    yield* sql`CREATE INDEX IF NOT EXISTS idx_feedWebSubSubscriptions_feedDbId ON feedWebSubSubscriptions(feedDbId)`;
    yield* sql`CREATE INDEX IF NOT EXISTS idx_feedWebSubSubscriptions_createdAt ON feedWebSubSubscriptions(createdAt)`;
    yield* sql`
    CREATE TABLE IF NOT EXISTS statusDailyCounters (
      day TEXT NOT NULL,
      metric TEXT NOT NULL,
      count INTEGER NOT NULL,
      updatedAt TEXT NOT NULL,
      PRIMARY KEY (day, metric)
    )
  `;
  },
).pipe(
  Effect.mapError((cause) =>
    cause instanceof StorageError ? cause : new StorageError({ operation: "runMigrations", cause }),
  ),
);
