import { recordStatus } from "./StatusFeed.js";
import { DateTime, Duration, Effect, Schedule } from "effect";
import { LetterchuteConfigService, EnclosureStorage, FeedRepository } from "./Services.js";

export interface RetentionReport {
  readonly deletedEntries: number;
  readonly deletedOrphanEnclosures: number;
  readonly deletedExpiredWebSubSubscriptions: number;
}

export const runRetentionOnce = Effect.gen(function* () {
  const config = yield* LetterchuteConfigService;
  const repo = yield* FeedRepository;
  const storage = yield* EnclosureStorage;
  const now = yield* DateTime.now;

  const webSubCutoffIso = DateTime.formatIso(
    DateTime.subtractDuration(now, Duration.seconds(config.webSubLeaseSeconds)),
  );

  let deletedEntries = 0;
  switch (config.retentionPolicy._tag) {
    case "Duration": {
      const entryCutoffIso = DateTime.formatIso(
        DateTime.subtractDuration(now, Duration.days(config.retentionPolicy.days)),
      );
      deletedEntries = yield* repo.deleteExpiredEntries(entryCutoffIso);
      break;
    }
    case "Quantity": {
      deletedEntries = yield* repo.pruneEntriesByQuantity(config.retentionPolicy.maxEntries);
      break;
    }
    case "All": {
      deletedEntries = 0;
      break;
    }
  }
  const orphanEnclosures = yield* repo.findAndDeleteOrphanEnclosures();

  for (const orphan of orphanEnclosures) {
    yield* storage.remove(orphan.publicId).pipe(
      Effect.catchCause((cause) =>
        Effect.logWarning("Failed deleting orphan enclosure file").pipe(
          Effect.andThen(recordStatus({ maintenance: 1 })),
          Effect.annotateLogs({
            publicId: orphan.publicId,
            cause: String(cause),
          }),
        ),
      ),
    );
  }

  const deletedExpiredWebSubSubscriptions =
    yield* repo.deleteExpiredWebSubSubscriptions(webSubCutoffIso);

  const report: RetentionReport = {
    deletedEntries,
    deletedOrphanEnclosures: orphanEnclosures.length,
    deletedExpiredWebSubSubscriptions,
  };

  yield* Effect.logInfo("Retention cleanup completed").pipe(
    Effect.annotateLogs({
      deletedEntries: report.deletedEntries,
      deletedOrphanEnclosures: report.deletedOrphanEnclosures,
      deletedExpiredWebSubSubscriptions: report.deletedExpiredWebSubSubscriptions,
    }),
  );

  return report;
});

export const makeRetentionLoop = (interval: Duration.Input = "1 hour") =>
  runRetentionOnce.pipe(
    Effect.catchCause((cause) =>
      Effect.logError("Retention cleanup failed").pipe(
        Effect.andThen(recordStatus({ retention: 1 })),
        Effect.annotateLogs({ cause: String(cause) }),
      ),
    ),
    Effect.repeat(Schedule.spaced(interval)),
  );
