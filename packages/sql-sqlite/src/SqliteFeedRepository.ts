import {
  type CreateEntryEnclosureInput,
  type CreateEntryParams,
  type Enclosure,
  type Feed,
  type FeedEntry,
  type FeedEntryWithEnclosures,
  FeedNotFoundError,
  FeedRepository,
  type FeedRepositoryShape,
  StorageError,
  type WebSubSubscription,
} from "@letterchute/core";
import { SqliteClient } from "@effect/sql-sqlite-node";
import { Effect, Layer, Option } from "effect";
import { SqlClient, type SqlError } from "effect/sql";
import { runMigrations } from "./Migrations.js";

interface FeedRow {
  readonly id: number;
  readonly feedId: string;
  readonly legacyAtomId: string | null;
  readonly inboxId: string;
  readonly title: string;
  readonly icon: string | null;
  readonly emailIcon: string | null;
  readonly stripWrapperFormatting: number;
  readonly fetchTrackingPixels: number;
  readonly createdAt: string;
}

interface FeedEntryRow {
  readonly id: number;
  readonly publicId: string;
  readonly legacyAtomId: string | null;
  readonly feedDbId: number;
  readonly createdAt: string;
  readonly author: string | null;
  readonly title: string;
  readonly content: string;
  readonly rawContent: string | null;
  readonly alternateFeedUrl: string | null;
}

interface EnclosureRow {
  readonly id: number;
  readonly publicId: string;
  readonly mimeType: string;
  readonly length: number;
  readonly filename: string;
}

interface LinkedEnclosureRow extends EnclosureRow {
  readonly feedEntryId: number;
}

interface WebSubSubscriptionRow {
  readonly id: number;
  readonly feedDbId: number;
  readonly createdAt: string;
  readonly callback: string;
  readonly secret: string | null;
}

const rowToFeed = (row: FeedRow): Feed => ({
  id: Number(row.id),
  feedId: String(row.feedId),
  ...(row.legacyAtomId === null ? {} : { legacyAtomId: row.legacyAtomId }),
  inboxId: String(row.inboxId),
  title: String(row.title),
  icon: row.icon === null || row.icon === undefined ? null : String(row.icon),
  emailIcon:
    row.emailIcon === null || row.emailIcon === undefined
      ? null
      : String(row.emailIcon),
  stripWrapperFormatting: Number(row.stripWrapperFormatting ?? 1) !== 0,
  fetchTrackingPixels: Number(row.fetchTrackingPixels ?? 1) !== 0,
  createdAt: String(row.createdAt),
});

const rowToFeedEntry = (row: FeedEntryRow): FeedEntry => ({
  id: Number(row.id),
  publicId: String(row.publicId),
  ...(row.legacyAtomId === null ? {} : { legacyAtomId: row.legacyAtomId }),
  feedDbId: Number(row.feedDbId),
  createdAt: String(row.createdAt),
  author:
    row.author === null || row.author === undefined ? null : String(row.author),
  title: String(row.title),
  content: String(row.content),
  rawContent:
    row.rawContent === null || row.rawContent === undefined
      ? null
      : String(row.rawContent),
  alternateFeedUrl:
    row.alternateFeedUrl === null || row.alternateFeedUrl === undefined
      ? null
      : String(row.alternateFeedUrl),
});

const rowToEnclosure = (row: EnclosureRow): Enclosure => ({
  id: Number(row.id),
  publicId: String(row.publicId),
  mimeType: String(row.mimeType),
  length: Number(row.length),
  filename: String(row.filename),
});

const rowToWebSubSubscription = (
  row: WebSubSubscriptionRow,
): WebSubSubscription => ({
  id: Number(row.id),
  feedDbId: Number(row.feedDbId),
  createdAt: String(row.createdAt),
  callback: String(row.callback),
  secret:
    row.secret === null || row.secret === undefined ? null : String(row.secret),
});

const mapSqlError =
  (operation: string) =>
  (cause: unknown): StorageError =>
    cause instanceof StorageError
      ? cause
      : new StorageError({ operation, cause });

export const SqliteFeedRepositoryLive: Layer.Layer<
  FeedRepository,
  StorageError,
  SqlClient.SqlClient
> = Layer.effect(
  FeedRepository,
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    yield* runMigrations;

    const createEntriesWithSharedEnclosures = (
      entries: ReadonlyArray<Omit<CreateEntryParams, "enclosures">>,
      enclosureInputs: ReadonlyArray<CreateEntryEnclosureInput>,
    ) => {
      if (entries.length === 0) return Effect.succeed([]);

      return sql.withTransaction(
        Effect.gen(function* () {
          const enclosures = yield* Effect.forEach(enclosureInputs, (enc) =>
            Effect.gen(function* () {
              const [row] = yield* sql<EnclosureRow>`
                INSERT INTO feedEntryEnclosures (publicId, mimeType, length, filename)
                VALUES (${enc.publicId}, ${enc.mimeType}, ${enc.length}, ${enc.filename})
                RETURNING id, publicId, mimeType, length, filename
              `;
              if (!row) {
                return yield* Effect.fail(new StorageError({
                  operation: "createEntriesWithSharedEnclosures",
                  cause: new Error("INSERT INTO feedEntryEnclosures returned no rows"),
                }));
              }
              return rowToEnclosure(row);
            }),
          );

          return yield* Effect.forEach(entries, (params) =>
            Effect.gen(function* () {
              const [row] = yield* sql<FeedEntryRow>`
                INSERT INTO feedEntries (publicId, feedDbId, createdAt, author, title, content, rawContent, alternateFeedUrl)
                VALUES (${params.publicId}, ${params.feedDbId}, ${params.createdAt}, ${params.author}, ${params.title}, ${params.content}, ${params.rawContent ?? null}, ${params.alternateFeedUrl})
                RETURNING id, publicId, feedDbId, createdAt, author, title, content, rawContent, alternateFeedUrl, legacyAtomId
              `;
              if (!row) {
                return yield* Effect.fail(new StorageError({
                  operation: "createEntriesWithSharedEnclosures",
                  cause: new Error("INSERT INTO feedEntries returned no rows"),
                }));
              }
              const entry = rowToFeedEntry(row);
              for (const enclosure of enclosures) {
                yield* sql`
                  INSERT INTO feedEntryEnclosureLinks (feedEntryId, enclosureId)
                  VALUES (${entry.id}, ${enclosure.id})
                `;
              }
              return { ...entry, enclosures };
            }),
          );
        }),
      ).pipe(Effect.mapError(mapSqlError("createEntriesWithSharedEnclosures")));
    };

    const repo: FeedRepositoryShape = {
      createFeed: (params) =>
        Effect.gen(function* () {
          const stripWrapper =
            params.stripWrapperFormatting === undefined
              ? 1
              : params.stripWrapperFormatting
                ? 1
                : 0;
          const fetchPixels =
            params.fetchTrackingPixels === undefined
              ? 1
              : params.fetchTrackingPixels
                ? 1
                : 0;
          const rows = yield* sql<FeedRow>`
            INSERT INTO feeds (feedId, inboxId, title, icon, emailIcon, stripWrapperFormatting, fetchTrackingPixels, createdAt)
            VALUES (${params.feedId}, ${params.inboxId}, ${params.title}, ${null}, ${null}, ${stripWrapper}, ${fetchPixels}, ${params.createdAt})
            RETURNING id, feedId, inboxId, title, icon, emailIcon, stripWrapperFormatting, fetchTrackingPixels, createdAt, legacyAtomId
          `;
          const row = rows[0];
          if (!row) {
            return yield* Effect.fail(
              new StorageError({
                operation: "createFeed",
                cause: new Error("INSERT INTO feeds returned no rows"),
              }),
            );
          }
          return rowToFeed(row);
        }).pipe(Effect.mapError(mapSqlError("createFeed"))),

      getFeedByFeedId: (feedId) =>
        sql<FeedRow>`
          SELECT id, feedId, inboxId, title, icon, emailIcon, stripWrapperFormatting, fetchTrackingPixels, createdAt, legacyAtomId
          FROM feeds
          WHERE feedId = ${feedId}
          LIMIT 1
        `.pipe(
          Effect.map((rows) => Option.fromUndefinedOr(rows[0]).pipe(Option.map(rowToFeed))),
          Effect.mapError(mapSqlError("getFeedByFeedId")),
        ),

      getFeedByInboxId: (inboxId) =>
        sql<FeedRow>`
          SELECT id, feedId, inboxId, title, icon, emailIcon, stripWrapperFormatting, fetchTrackingPixels, createdAt, legacyAtomId
          FROM feeds
          WHERE inboxId = ${inboxId}
          LIMIT 1
        `.pipe(
          Effect.map((rows) => Option.fromUndefinedOr(rows[0]).pipe(Option.map(rowToFeed))),
          Effect.mapError(mapSqlError("getFeedByInboxId")),
        ),

      getFeedByDbId: (id) =>
        sql<FeedRow>`
          SELECT id, feedId, inboxId, title, icon, emailIcon, stripWrapperFormatting, fetchTrackingPixels, createdAt, legacyAtomId
          FROM feeds
          WHERE id = ${id}
          LIMIT 1
        `.pipe(
          Effect.map((rows) => Option.fromUndefinedOr(rows[0]).pipe(Option.map(rowToFeed))),
          Effect.mapError(mapSqlError("getFeedByDbId")),
        ),

      updateFeed: (feedId, patch) => {
        const stripVal =
          patch.stripWrapperFormatting === undefined
            ? null
            : patch.stripWrapperFormatting
              ? 1
              : 0;
        const pixelVal =
          patch.fetchTrackingPixels === undefined
            ? null
            : patch.fetchTrackingPixels
              ? 1
              : 0;
        return sql<FeedRow>`
          UPDATE feeds
          SET title = ${patch.title},
              icon = ${patch.icon},
              stripWrapperFormatting = COALESCE(${stripVal}, stripWrapperFormatting),
              fetchTrackingPixels = COALESCE(${pixelVal}, fetchTrackingPixels)
          WHERE feedId = ${feedId}
          RETURNING id, feedId, inboxId, title, icon, emailIcon, stripWrapperFormatting, fetchTrackingPixels, createdAt, legacyAtomId
        `.pipe(
          Effect.mapError(mapSqlError("updateFeed")),
          Effect.flatMap((rows) => {
            const row = rows[0];
            if (!row) {
              return Effect.fail(new FeedNotFoundError({ feedId }));
            }
            return Effect.succeed(rowToFeed(row));
          }),
        );
      },

      updateFeedEmailIcon: (feedDbId, emailIcon) =>
        sql`
          UPDATE feeds
          SET emailIcon = ${emailIcon}
          WHERE id = ${feedDbId}
        `.pipe(
          Effect.asVoid,
          Effect.mapError(mapSqlError("updateFeedEmailIcon")),
        ),

      deleteFeed: (feedId) =>
        sql<{ readonly id: number }>`
          DELETE FROM feeds
          WHERE feedId = ${feedId}
          RETURNING id
        `.pipe(
          Effect.mapError(mapSqlError("deleteFeed")),
          Effect.flatMap((rows) => {
            if (rows.length === 0) {
              return Effect.fail(new FeedNotFoundError({ feedId }));
            }
            return Effect.void;
          }),
        ),

      listEntries: (feedDbId) =>
        Effect.gen(function* () {
          const entryRows = yield* sql<FeedEntryRow>`
            SELECT id, publicId, feedDbId, createdAt, author, title, content, rawContent, alternateFeedUrl, legacyAtomId
            FROM feedEntries
            WHERE feedDbId = ${feedDbId}
            ORDER BY id DESC
          `;
          if (entryRows.length === 0) {
            return [];
          }

          const enclosureRows = yield* sql<LinkedEnclosureRow>`
            SELECT l.feedEntryId, e.id, e.publicId, e.mimeType, e.length, e.filename
            FROM feedEntryEnclosureLinks l
            INNER JOIN feedEntryEnclosures e ON e.id = l.enclosureId
            INNER JOIN feedEntries fe ON fe.id = l.feedEntryId
            WHERE fe.feedDbId = ${feedDbId}
            ORDER BY l.id ASC
          `;

          const enclosuresByEntryId = new Map<number, Array<Enclosure>>();
          for (const row of enclosureRows) {
            const entryId = Number(row.feedEntryId);
            let list = enclosuresByEntryId.get(entryId);
            if (!list) {
              list = [];
              enclosuresByEntryId.set(entryId, list);
            }
            list.push(rowToEnclosure(row));
          }

          return entryRows.map((row): FeedEntryWithEnclosures => {
            const entry = rowToFeedEntry(row);
            return {
              ...entry,
              enclosures: enclosuresByEntryId.get(entry.id) ?? [],
            };
          });
        }).pipe(Effect.mapError(mapSqlError("listEntries"))),

      getEntry: (feedDbId, entryPublicId) =>
        Effect.gen(function* () {
          const entryRows = yield* sql<FeedEntryRow>`
            SELECT id, publicId, feedDbId, createdAt, author, title, content, rawContent, alternateFeedUrl, legacyAtomId
            FROM feedEntries
            WHERE feedDbId = ${feedDbId} AND publicId = ${entryPublicId}
            LIMIT 1
          `;
          const entryRow = entryRows[0];
          if (!entryRow) {
            return Option.none<FeedEntryWithEnclosures>();
          }
          const entry = rowToFeedEntry(entryRow);
          const enclosureRows = yield* sql<EnclosureRow>`
            SELECT e.id, e.publicId, e.mimeType, e.length, e.filename
            FROM feedEntryEnclosureLinks l
            INNER JOIN feedEntryEnclosures e ON e.id = l.enclosureId
            WHERE l.feedEntryId = ${entry.id}
            ORDER BY l.id ASC
          `;
          return Option.some<FeedEntryWithEnclosures>({
            ...entry,
            enclosures: enclosureRows.map(rowToEnclosure),
          });
        }).pipe(Effect.mapError(mapSqlError("getEntry"))),

      createEntryWithEnclosures: ({ enclosures, ...entry }) =>
        createEntriesWithSharedEnclosures([entry], enclosures).pipe(
          Effect.map(([created]) => created!),
        ),

      createEntriesWithSharedEnclosures,

      pruneFeedBySize: (feedDbId, maxBytes) =>
        sql
          .withTransaction(
            Effect.gen(function* () {
              const rows = yield* sql<{
                readonly id: number;
                readonly publicId: string;
                readonly title: string;
                readonly content: string;
              }>`
                SELECT id, publicId, title, content
                FROM feedEntries
                WHERE feedDbId = ${feedDbId}
                ORDER BY id DESC
              `;

              let totalBytes = 0;
              let overflowing = false;
              const toDeleteIds: Array<number> = [];
              const toDeletePublicIds: Array<string> = [];

              for (let i = 0; i < rows.length; i++) {
                const row = rows[i]!;
                const entrySize =
                  String(row.title).length + String(row.content).length;
                if (i === 0) {
                  totalBytes += entrySize;
                  continue;
                }
                if (!overflowing && totalBytes + entrySize <= maxBytes) {
                  totalBytes += entrySize;
                } else {
                  overflowing = true;
                  toDeleteIds.push(Number(row.id));
                  toDeletePublicIds.push(String(row.publicId));
                }
              }

              for (const id of toDeleteIds) {
                yield* sql`DELETE FROM feedEntries WHERE id = ${id}`;
              }

              return toDeletePublicIds;
            }),
          )
          .pipe(Effect.mapError(mapSqlError("pruneFeedBySize"))),

      pruneFeedByQuantity: (feedDbId, maxEntries) => {
        const keep = Math.max(1, Math.floor(maxEntries));
        return sql<{ readonly publicId: string }>`
          DELETE FROM feedEntries
          WHERE feedDbId = ${feedDbId}
            AND id NOT IN (
              SELECT id FROM feedEntries
              WHERE feedDbId = ${feedDbId}
              ORDER BY id DESC
              LIMIT ${keep}
            )
          RETURNING publicId
        `.pipe(
          Effect.map((rows) => rows.map((row) => String(row.publicId))),
          Effect.mapError(mapSqlError("pruneFeedByQuantity")),
        );
      },

      pruneEntriesByQuantity: (maxEntriesPerFeed) => {
        const keep = Math.max(1, Math.floor(maxEntriesPerFeed));
        return sql<{ readonly id: number }>`
          DELETE FROM feedEntries
          WHERE id IN (
            SELECT id FROM (
              SELECT id, ROW_NUMBER() OVER (PARTITION BY feedDbId ORDER BY id DESC) AS rn
              FROM feedEntries
            )
            WHERE rn > ${keep}
          )
          RETURNING id
        `.pipe(
          Effect.map((rows) => rows.length),
          Effect.mapError(mapSqlError("pruneEntriesByQuantity")),
        );
      },

      deleteExpiredEntries: (olderThanIso) =>
        sql<{ readonly id: number }>`
          DELETE FROM feedEntries
          WHERE createdAt < ${olderThanIso}
          RETURNING id
        `.pipe(
          Effect.map((rows) => rows.length),
          Effect.mapError(mapSqlError("deleteExpiredEntries")),
        ),

      findAndDeleteOrphanEnclosures: () =>
        sql
          .withTransaction(
            sql<{ readonly id: number; readonly publicId: string }>`
              DELETE FROM feedEntryEnclosures
              WHERE NOT EXISTS (
                SELECT 1
                FROM feedEntryEnclosureLinks l
                WHERE l.enclosureId = feedEntryEnclosures.id
              )
              RETURNING id, publicId
            `.pipe(
              Effect.map((rows) =>
                rows.map((row) => ({
                  id: Number(row.id),
                  publicId: String(row.publicId),
                })),
              ),
            ),
          )
          .pipe(Effect.mapError(mapSqlError("findAndDeleteOrphanEnclosures"))),

      upsertWebSubSubscription: (params) =>
        Effect.gen(function* () {
          const rows = yield* sql<WebSubSubscriptionRow>`
            INSERT INTO feedWebSubSubscriptions (feedDbId, createdAt, callback, secret)
            VALUES (${params.feedDbId}, ${params.createdAt}, ${params.callback}, ${params.secret})
            ON CONFLICT(feedDbId, callback) DO UPDATE SET
              createdAt = excluded.createdAt,
              secret = excluded.secret
            RETURNING id, feedDbId, createdAt, callback, secret
          `;
          const row = rows[0];
          if (!row) {
            return yield* Effect.fail(
              new StorageError({
                operation: "upsertWebSubSubscription",
                cause: new Error(
                  "INSERT INTO feedWebSubSubscriptions returned no rows",
                ),
              }),
            );
          }
          return rowToWebSubSubscription(row);
        }).pipe(Effect.mapError(mapSqlError("upsertWebSubSubscription"))),

      deleteWebSubSubscription: (feedDbId, callback) =>
        sql`
          DELETE FROM feedWebSubSubscriptions
          WHERE feedDbId = ${feedDbId} AND callback = ${callback}
        `.pipe(
          Effect.asVoid,
          Effect.mapError(mapSqlError("deleteWebSubSubscription")),
        ),

      deleteWebSubSubscriptionById: (id) =>
        sql`
          DELETE FROM feedWebSubSubscriptions
          WHERE id = ${id}
        `.pipe(
          Effect.asVoid,
          Effect.mapError(mapSqlError("deleteWebSubSubscriptionById")),
        ),

      listWebSubSubscriptions: (feedDbId) =>
        sql<WebSubSubscriptionRow>`
          SELECT id, feedDbId, createdAt, callback, secret
          FROM feedWebSubSubscriptions
          WHERE feedDbId = ${feedDbId}
          ORDER BY id ASC
        `.pipe(
          Effect.map((rows) => rows.map(rowToWebSubSubscription)),
          Effect.mapError(mapSqlError("listWebSubSubscriptions")),
        ),

      countOtherWebSubSubscriptions: (feedDbId, excludeCallback) =>
        sql<{ readonly count: number }>`
          SELECT COUNT(*) AS count
          FROM feedWebSubSubscriptions
          WHERE feedDbId = ${feedDbId} AND callback != ${excludeCallback}
        `.pipe(
          Effect.map((rows) => Number(rows[0]?.count ?? 0)),
          Effect.mapError(mapSqlError("countOtherWebSubSubscriptions")),
        ),

      deleteExpiredWebSubSubscriptions: (olderThanIso) =>
        sql<{ readonly id: number }>`
          DELETE FROM feedWebSubSubscriptions
          WHERE createdAt < ${olderThanIso}
          RETURNING id
        `.pipe(
          Effect.map((rows) => rows.length),
          Effect.mapError(mapSqlError("deleteExpiredWebSubSubscriptions")),
        ),
    };

    return repo;
  }),
);

export const makeSqliteLayer = (
  filename: string,
): Layer.Layer<
  FeedRepository | SqlClient.SqlClient | SqliteClient.SqliteClient,
  StorageError | SqlError.SqlError
> =>
  SqliteFeedRepositoryLive.pipe(
    Layer.provideMerge(SqliteClient.layer({ filename })),
  );
