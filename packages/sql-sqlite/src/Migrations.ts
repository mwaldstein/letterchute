import { StorageError } from "@atomize/core";
import { Effect } from "effect";
import { SqlClient } from "effect/sql";

export const runMigrations: Effect.Effect<
  void,
  StorageError,
  SqlClient.SqlClient
> = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;

  yield* sql`PRAGMA foreign_keys = ON`;
  yield* sql`PRAGMA journal_mode = WAL`;

  yield* sql`
    CREATE TABLE IF NOT EXISTS feeds (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      feedId TEXT NOT NULL UNIQUE,
      inboxId TEXT NOT NULL UNIQUE,
      title TEXT NOT NULL,
      icon TEXT,
      emailIcon TEXT,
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
      alternateFeedUrl TEXT
    )
  `;
  yield* sql`CREATE INDEX IF NOT EXISTS idx_feedEntries_feedDbId ON feedEntries(feedDbId)`;
  yield* sql`CREATE INDEX IF NOT EXISTS idx_feedEntries_publicId ON feedEntries(publicId)`;
  yield* sql`CREATE INDEX IF NOT EXISTS idx_feedEntries_createdAt ON feedEntries(createdAt)`;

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
  Effect.mapError(
    (cause) => new StorageError({ operation: "runMigrations", cause }),
  ),
);
