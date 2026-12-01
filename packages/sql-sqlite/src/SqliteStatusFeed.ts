import { StatusFeed, StorageError, type StatusRow } from "@letterchute/core";
import { DateTime, Effect, Layer } from "effect";
import { SqlClient } from "effect/sql";

const storageError = (cause: unknown) => new StorageError({ operation: "statusFeed", cause });

export const makeSqliteStatusFeedLayer = (token?: string) =>
  Layer.effect(
    StatusFeed,
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;

      return {
        token,
        record: (counts) =>
          Effect.gen(function* () {
            const now = yield* DateTime.now;
            const timestamp = DateTime.formatIso(now);
            const day = DateTime.formatIsoDateUtc(now);
            const rows = Object.entries(counts).map(([metric, count]) => ({
              day,
              metric,
              count,
              updatedAt: timestamp,
            }));
            const [first, ...rest] = rows;
            if (!first) return;
            yield* sql`
          INSERT INTO statusDailyCounters ${sql.insert([first, ...rest])}
          ON CONFLICT (day, metric) DO UPDATE SET
            count = statusDailyCounters.count + excluded.count,
            updatedAt = max(statusDailyCounters.updatedAt, excluded.updatedAt)
        `;
          }).pipe(Effect.mapError(storageError)),
        read: (sinceDay) =>
          Effect.gen(function* () {
            const [coverage] = yield* sql<{ firstDay: string | null }>`
          SELECT MIN(day) AS firstDay FROM statusDailyCounters
        `;
            const rows = yield* sql<StatusRow>`
          SELECT day, metric, count, updatedAt FROM statusDailyCounters WHERE day >= ${sinceDay}
        `;
            return { firstDay: coverage?.firstDay ?? null, rows };
          }).pipe(Effect.mapError(storageError)),
      };
    }),
  );
