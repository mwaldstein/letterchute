import { StorageError, stripEmailWrapperFormatting } from "@atomize/core";
import { Effect } from "effect";
import { SqlClient } from "effect/sql";

interface TableInfoRow {
  readonly name: string;
}

interface CountRow {
  readonly count: number;
}

const getTableColumns = (
  sql: SqlClient.SqlClient,
  tableName:
    | "feeds"
    | "feedEntries"
    | "feedEntryEnclosures"
    | "feedEntryEnclosureLinks"
    | "feedWebSubSubscriptions",
) =>
  sql
    .unsafe<TableInfoRow>(`PRAGMA table_info("${tableName}")`)
    .pipe(Effect.map((rows) => new Set(rows.map((row) => String(row.name)))));

const migrateFromKillTheNewsletter = (
  sql: SqlClient.SqlClient,
  feedColumns: ReadonlySet<string>,
) =>
  Effect.gen(function* () {
    const entryColumns = yield* getTableColumns(sql, "feedEntries");
    const enclosureColumns = yield* getTableColumns(sql, "feedEntryEnclosures");
    const linkColumns = yield* getTableColumns(sql, "feedEntryEnclosureLinks");
    const webSubColumns = yield* getTableColumns(
      sql,
      "feedWebSubSubscriptions",
    );

    const hasFeedEntries = entryColumns.size > 0;
    const hasEnclosures = enclosureColumns.size > 0;
    const hasEnclosureLinks = linkColumns.size > 0;
    const hasWebSubSubscriptions = webSubColumns.size > 0;

    const nowIso = new Date().toISOString();

    // SQLite ignores PRAGMA foreign_keys changes inside a transaction,
    // so toggle it around the table-rebuild transaction.
    yield* sql`PRAGMA foreign_keys = OFF`;

    const counts = yield* sql.withTransaction(
      Effect.gen(function* () {
        yield* sql`
          CREATE TABLE _atomize_feeds (
            id INTEGER PRIMARY KEY AUTOINCREMENT,
            feedId TEXT NOT NULL UNIQUE,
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
          CREATE TABLE _atomize_feedEntries (
            id INTEGER PRIMARY KEY AUTOINCREMENT,
            publicId TEXT NOT NULL UNIQUE,
            feedDbId INTEGER NOT NULL REFERENCES _atomize_feeds(id) ON DELETE CASCADE,
            createdAt TEXT NOT NULL,
            author TEXT,
            title TEXT NOT NULL,
            content TEXT NOT NULL,
            rawContent TEXT,
            alternateFeedUrl TEXT
          )
        `;

        yield* sql`
          CREATE TABLE _atomize_feedEntryEnclosures (
            id INTEGER PRIMARY KEY AUTOINCREMENT,
            publicId TEXT NOT NULL UNIQUE,
            mimeType TEXT NOT NULL,
            length INTEGER NOT NULL,
            filename TEXT NOT NULL
          )
        `;

        yield* sql`
          CREATE TABLE _atomize_feedEntryEnclosureLinks (
            id INTEGER PRIMARY KEY AUTOINCREMENT,
            feedEntryId INTEGER NOT NULL REFERENCES _atomize_feedEntries(id) ON DELETE CASCADE,
            enclosureId INTEGER NOT NULL REFERENCES _atomize_feedEntryEnclosures(id) ON DELETE CASCADE
          )
        `;

        yield* sql`
          CREATE TABLE _atomize_feedWebSubSubscriptions (
            id INTEGER PRIMARY KEY AUTOINCREMENT,
            feedDbId INTEGER NOT NULL REFERENCES _atomize_feeds(id) ON DELETE CASCADE,
            createdAt TEXT NOT NULL,
            callback TEXT NOT NULL,
            secret TEXT,
            UNIQUE(feedDbId, callback)
          )
        `;

        const iconExpr = feedColumns.has("icon") ? "f.icon" : "NULL";
        const emailIconExpr = feedColumns.has("emailIcon")
          ? "f.emailIcon"
          : "NULL";
        const createdAtExpr = hasFeedEntries
          ? "COALESCE((SELECT MIN(e.createdAt) FROM feedEntries e WHERE e.feed = f.id), ?)"
          : "?";

        yield* sql.unsafe(
          `INSERT INTO _atomize_feeds (id, feedId, inboxId, title, icon, emailIcon, stripWrapperFormatting, fetchTrackingPixels, createdAt)
           SELECT f.id, f.externalId, f.externalId, f.title, ${iconExpr}, ${emailIconExpr}, 1, 1, ${createdAtExpr}
           FROM feeds f`,
          [nowIso],
        );

        if (hasFeedEntries) {
          const authorExpr = entryColumns.has("author") ? "e.author" : "NULL";
          const legacyEntries = yield* sql.unsafe<{
            readonly id: number;
            readonly externalId: string;
            readonly feed: number;
            readonly createdAt: string;
            readonly author: string | null;
            readonly title: string;
            readonly content: string;
          }>(
            `SELECT e.id, e.externalId, e.feed, e.createdAt, ${authorExpr} AS author, e.title, e.content
             FROM feedEntries e
             WHERE EXISTS (SELECT 1 FROM _atomize_feeds f WHERE f.id = e.feed)`,
          );
          for (const entry of legacyEntries) {
            const rawHtml = String(entry.content);
            const cleanedHtml = stripEmailWrapperFormatting(rawHtml);
            yield* sql`
              INSERT INTO _atomize_feedEntries (id, publicId, feedDbId, createdAt, author, title, content, rawContent, alternateFeedUrl)
              VALUES (${Number(entry.id)}, ${String(entry.externalId)}, ${Number(entry.feed)}, ${String(entry.createdAt)}, ${entry.author === null || entry.author === undefined ? null : String(entry.author)}, ${String(entry.title)}, ${cleanedHtml}, ${rawHtml}, ${null})
            `;
          }
        }

        if (hasEnclosures) {
          yield* sql`
            INSERT INTO _atomize_feedEntryEnclosures (id, publicId, mimeType, length, filename)
            SELECT id, externalId, type, length, name
            FROM feedEntryEnclosures
          `;
        }

        if (hasEnclosureLinks && hasFeedEntries && hasEnclosures) {
          yield* sql`
            INSERT INTO _atomize_feedEntryEnclosureLinks (id, feedEntryId, enclosureId)
            SELECT l.id, l.feedEntry, l.feedEntryEnclosure
            FROM feedEntryEnclosureLinks l
            WHERE EXISTS (SELECT 1 FROM _atomize_feedEntries e WHERE e.id = l.feedEntry)
              AND EXISTS (SELECT 1 FROM _atomize_feedEntryEnclosures enc WHERE enc.id = l.feedEntryEnclosure)
          `;
        }

        if (hasWebSubSubscriptions) {
          yield* sql`
            INSERT INTO _atomize_feedWebSubSubscriptions (id, feedDbId, createdAt, callback, secret)
            SELECT s.id, s.feed, s.createdAt, s.callback, s.secret
            FROM feedWebSubSubscriptions s
            WHERE EXISTS (SELECT 1 FROM _atomize_feeds f WHERE f.id = s.feed)
          `;
        }

        const feedCountRows = yield* sql<CountRow>`SELECT COUNT(*) AS count FROM _atomize_feeds`;
        const entryCountRows = yield* sql<CountRow>`SELECT COUNT(*) AS count FROM _atomize_feedEntries`;
        const enclosureCountRows = yield* sql<CountRow>`SELECT COUNT(*) AS count FROM _atomize_feedEntryEnclosures`;
        const webSubCountRows = yield* sql<CountRow>`SELECT COUNT(*) AS count FROM _atomize_feedWebSubSubscriptions`;

        yield* sql`DROP TABLE IF EXISTS feedEntryEnclosureLinks`;
        yield* sql`DROP TABLE IF EXISTS feedEntryEnclosures`;
        yield* sql`DROP TABLE IF EXISTS feedWebSubSubscriptions`;
        yield* sql`DROP TABLE IF EXISTS feedEntries`;
        yield* sql`DROP TABLE IF EXISTS feedVisualizations`;
        yield* sql`DROP TABLE IF EXISTS _backgroundJobs`;
        yield* sql`DROP TABLE IF EXISTS feeds`;

        yield* sql`ALTER TABLE _atomize_feeds RENAME TO feeds`;
        yield* sql`ALTER TABLE _atomize_feedEntries RENAME TO feedEntries`;
        yield* sql`ALTER TABLE _atomize_feedEntryEnclosures RENAME TO feedEntryEnclosures`;
        yield* sql`ALTER TABLE _atomize_feedEntryEnclosureLinks RENAME TO feedEntryEnclosureLinks`;
        yield* sql`ALTER TABLE _atomize_feedWebSubSubscriptions RENAME TO feedWebSubSubscriptions`;

        return {
          feeds: Number(feedCountRows[0]?.count ?? 0),
          entries: Number(entryCountRows[0]?.count ?? 0),
          enclosures: Number(enclosureCountRows[0]?.count ?? 0),
          webSubSubscriptions: Number(webSubCountRows[0]?.count ?? 0),
        };
      }),
    );

    yield* sql`PRAGMA foreign_keys = ON`;

    const fkErrors = yield* sql.unsafe<Record<string, unknown>>(
      "PRAGMA foreign_key_check",
    );
    if (fkErrors.length > 0) {
      return yield* Effect.fail(
        new StorageError({
          operation: "runMigrations",
          cause: new Error(
            `Foreign key integrity check failed after KTN migration (${fkErrors.length} violations)`,
          ),
        }),
      );
    }

    yield* Effect.logInfo(
      "Migrated Kill the Newsletter database to Atomize schema",
    ).pipe(Effect.annotateLogs(counts));
  });

export const runMigrations: Effect.Effect<
  void,
  StorageError,
  SqlClient.SqlClient
> = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;

  yield* sql`PRAGMA journal_mode = WAL`;

  const existingFeedColumns = yield* getTableColumns(sql, "feeds");
  if (
    existingFeedColumns.has("externalId") &&
    !existingFeedColumns.has("feedId")
  ) {
    yield* migrateFromKillTheNewsletter(sql, existingFeedColumns);
  } else {
    yield* sql`PRAGMA foreign_keys = ON`;
  }

  yield* sql`
    CREATE TABLE IF NOT EXISTS feeds (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      feedId TEXT NOT NULL UNIQUE,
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

  // Idempotent forward column additions for existing Atomize databases
  const currentFeedColumns = yield* getTableColumns(sql, "feeds");
  if (!currentFeedColumns.has("stripWrapperFormatting")) {
    yield* sql`ALTER TABLE feeds ADD COLUMN stripWrapperFormatting INTEGER NOT NULL DEFAULT 1`;
  }
  if (!currentFeedColumns.has("fetchTrackingPixels")) {
    yield* sql`ALTER TABLE feeds ADD COLUMN fetchTrackingPixels INTEGER NOT NULL DEFAULT 1`;
  }
  const currentEntryColumns = yield* getTableColumns(sql, "feedEntries");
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
}).pipe(
  Effect.mapError((cause) =>
    cause instanceof StorageError
      ? cause
      : new StorageError({ operation: "runMigrations", cause }),
  ),
);
