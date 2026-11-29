import { StatusFeed, StorageError, type StatusRow } from "@letterchute/core";
import { Clock, Effect, Layer } from "effect";
import { SqlClient } from "effect/sql";

export const makeSqliteStatusFeedLayer = (token?: string) =>
  Layer.effect(StatusFeed, Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    const storageError = (cause: unknown) => new StorageError({ operation: "statusFeed", cause });

    return {
      token,
      record: (counts) => Effect.gen(function* () {
        const timestamp = new Date(yield* Clock.currentTimeMillis).toISOString();
        const day = timestamp.slice(0, 10);
        const rows = Object.entries(counts).map(([metric, count]) => ({
          day, metric, count, updatedAt: timestamp,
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
      read: (sinceDay) => Effect.gen(function* () {
        const [coverage] = yield* sql<{ firstDay: string | null }>`
          SELECT MIN(day) AS firstDay FROM statusDailyCounters
        `;
        const rows = yield* sql<StatusRow>`
          SELECT day, metric, count, updatedAt FROM statusDailyCounters WHERE day >= ${sinceDay}
        `;
        return { firstDay: coverage?.firstDay ?? null, rows };
      }).pipe(Effect.mapError(storageError)),
    };
  }));
