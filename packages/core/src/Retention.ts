import { Clock, Duration, Effect, Schedule } from "effect";
import {
  AtomizeConfigService,
  EnclosureStorage,
  FeedRepository,
} from "./Services.js";

export interface RetentionReport {
  readonly deletedEntries: number;
  readonly deletedOrphanEnclosures: number;
  readonly deletedExpiredWebSubSubscriptions: number;
}

export const runRetentionOnce = Effect.gen(function* () {
  const config = yield* AtomizeConfigService;
  const repo = yield* FeedRepository;
  const storage = yield* EnclosureStorage;
  const nowMs = yield* Clock.currentTimeMillis;

  const entryCutoffIso = new Date(
    nowMs - config.entryRetentionDays * 24 * 60 * 60 * 1000,
  ).toISOString();
  const webSubCutoffIso = new Date(
    nowMs - config.webSubLeaseSeconds * 1000,
  ).toISOString();

  const deletedEntries = yield* repo.deleteExpiredEntries(entryCutoffIso);
  const orphanEnclosures = yield* repo.findAndDeleteOrphanEnclosures();

  for (const orphan of orphanEnclosures) {
    yield* storage.remove(orphan.publicId).pipe(
      Effect.catchCause((cause) =>
        Effect.logWarning("Failed deleting orphan enclosure file").pipe(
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
      deletedExpiredWebSubSubscriptions:
        report.deletedExpiredWebSubSubscriptions,
    }),
  );

  return report;
});

export const makeRetentionLoop = (
  interval: Duration.Input = "1 hour",
) =>
  runRetentionOnce.pipe(
    Effect.catchCause((cause) =>
      Effect.logError("Retention cleanup failed").pipe(
        Effect.annotateLogs({ cause: String(cause) }),
      ),
    ),
    Effect.repeat(Schedule.spaced(interval)),
  );
