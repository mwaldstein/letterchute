import { Effect } from "effect";
import type { SqlClient } from "effect/sql";

/*
MIT License

Copyright (c) 2024 Leandro Facchinetti <license@leafac.com> (https://leafac.com)

Permission is hereby granted, free of charge, to any person obtaining a copy
of this software and associated documentation files (the "Software"), to deal
in the Software without restriction, including without limitation the rights
to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
copies of the Software, and to permit persons to whom the Software is
furnished to do so, subject to the following conditions:

The above copyright notice and this permission notice shall be included in all
copies or substantial portions of the Software.

THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE
SOFTWARE.
*/

// KTN v2.1.3 (c2d7cf8f), source/application.mts, initialize migrations.
// https://github.com/leafac/kill-the-newsletter/blob/c2d7cf8f7d9927fd19a36ea9beaf0ced67afcefc/source/application.mts#L1812-L1990
// Array positions match upstream PRAGMA user_version. Keep the SQL in upstream
// order and omit the development-only demo rows from migration 2.
export const ktnMigrations = [
  `
    CREATE TABLE "feeds" (
      "id" INTEGER PRIMARY KEY AUTOINCREMENT,
      "reference" TEXT NOT NULL UNIQUE,
      "title" TEXT NOT NULL
    ) STRICT;
    CREATE INDEX "feedsReference" ON "feeds" ("reference");
    CREATE TABLE "entries" (
      "id" INTEGER PRIMARY KEY AUTOINCREMENT,
      "reference" TEXT NOT NULL UNIQUE,
      "createdAt" TEXT NOT NULL,
      "feed" INTEGER NOT NULL REFERENCES "feeds" ON DELETE CASCADE,
      "title" TEXT NOT NULL,
      "content" TEXT NOT NULL
    ) STRICT;
    CREATE INDEX "entriesReference" ON "entries" ("reference");
    CREATE INDEX "entriesFeed" ON "entries" ("feed");
  `,
  `
    alter table "feeds" rename to "old_feeds";
    alter table "entries" rename to "old_entries";

    create table "feeds" (
      "id" integer primary key autoincrement,
      "externalId" text not null unique,
      "title" text not null
    ) strict;
    create index "feeds_externalId" on "feeds" ("externalId");
    create table "feedEntries" (
      "id" integer primary key autoincrement,
      "externalId" text not null unique,
      "feed" integer not null references "feeds",
      "createdAt" text not null,
      "title" text not null,
      "content" text not null
    ) strict;
    create index "feedEntries_externalId" on "feedEntries" ("externalId");
    create index "feedEntries_feed" on "feedEntries" ("feed");

    insert into "feeds" ("id", "externalId", "title")
    select "id", "reference", "title" from "old_feeds" order by "id" asc;
    insert into "feedEntries" ("id", "externalId", "feed", "createdAt", "title", "content")
    select "id", "reference", "feed", "createdAt", "title", "content" from "old_entries" order by "id" asc;

    drop table "old_feeds";
    drop table "old_entries";
  `,
  `
    create table "feedVisualizations" (
      "id" integer primary key autoincrement,
      "feed" integer not null references "feeds",
      "createdAt" text not null
    ) strict;
    create index "feedVisualizations_feed" on "feedVisualizations" ("feed");
    create index "feedVisualizations_createdAt" on "feedVisualizations" ("createdAt");
  `,
  `
    create table "feedWebSubSubscriptions" (
      "id" integer primary key autoincrement,
      "feed" integer not null references "feeds",
      "createdAt" text not null,
      "callback" text not null,
      "secret" text null,
      unique ("feed", "callback")
    ) strict;
    create index "feedWebSubSubscriptions_feed" on "feedWebSubSubscriptions" ("feed");
    create index "feedWebSubSubscriptions_createdAt" on "feedWebSubSubscriptions" ("createdAt");
    create index "feedWebSubSubscriptions_callback" on "feedWebSubSubscriptions" ("callback");
  `,
  `
    create table "feedEntryEnclosures" (
      "id" integer primary key autoincrement,
      "externalId" text not null unique,
      "type" text not null,
      "length" integer not null,
      "name" text not null
    ) strict;

    create table "feedEntryEnclosureLinks" (
      "id" integer primary key autoincrement,
      "feedEntry" integer not null references "feedEntries",
      "feedEntryEnclosure" integer not null references "feedEntryEnclosures"
    ) strict;
    create index "feedEntryEnclosureLinks_feedEntry" on "feedEntryEnclosureLinks" ("feedEntry");
    create index "feedEntryEnclosureLinks_feedEntryEnclosure" on "feedEntryEnclosureLinks" ("feedEntryEnclosure");
  `,
  `
    alter table "feeds" add column "icon" text null;
    alter table "feedEntries" add column "author" text null;
  `,
  `
    alter table "feeds" rename column "icon" to "emailIcon";
    alter table "feeds" add column "icon" text null;
  `,
  `
    alter table "feeds" rename column "externalId" to "publicId";
    alter table "feedEntries" rename column "externalId" to "publicId";
    alter table "feedEntryEnclosures" rename column "externalId" to "publicId";

    drop index "feeds_externalId";
    drop index "feedEntries_externalId";
    drop index "feedEntries_feed";
    drop index "feedVisualizations_feed";
    drop index "feedVisualizations_createdAt";
    drop index "feedWebSubSubscriptions_feed";
    drop index "feedWebSubSubscriptions_createdAt";
    drop index "feedWebSubSubscriptions_callback";
    drop index "feedEntryEnclosureLinks_feedEntry";
    drop index "feedEntryEnclosureLinks_feedEntryEnclosure";

    create index "index_feeds_publicId" on "feeds" ("publicId");
    create index "index_feedEntries_publicId" on "feedEntries" ("publicId");
    create index "index_feedEntries_feed" on "feedEntries" ("feed");
    create index "index_feedVisualizations_feed" on "feedVisualizations" ("feed");
    create index "index_feedVisualizations_createdAt" on "feedVisualizations" ("createdAt");
    create index "index_feedWebSubSubscriptions_feed" on "feedWebSubSubscriptions" ("feed");
    create index "index_feedWebSubSubscriptions_createdAt" on "feedWebSubSubscriptions" ("createdAt");
    create index "index_feedWebSubSubscriptions_callback" on "feedWebSubSubscriptions" ("callback");
    create index "index_feedEntryEnclosureLinks_feedEntry" on "feedEntryEnclosureLinks" ("feedEntry");
    create index "index_feedEntryEnclosureLinks_feedEntryEnclosure" on "feedEntryEnclosureLinks" ("feedEntryEnclosure");
  `,
  `
    drop table "feedVisualizations";
    create index "index_feedEntries_createdAt" on "feedEntries" ("createdAt");
  `,
] as const;

// The Effect SQLite client prepares one statement per call. These vendored
// batches contain only static statements with semicolons as delimiters.
export const upgradeKtnSchema = (
  sql: SqlClient.SqlClient,
  fromVersion: number,
  toVersion: number = ktnMigrations.length,
) =>
  Effect.gen(function* () {
    for (const [index, batch] of ktnMigrations.slice(fromVersion, toVersion).entries()) {
      for (const statement of batch
        .split(";")
        .map((s) => s.trim())
        .filter(Boolean)) {
        yield* sql.unsafe(statement);
      }
      yield* sql.unsafe(`PRAGMA user_version = ${fromVersion + index + 1}`);
    }
  });
