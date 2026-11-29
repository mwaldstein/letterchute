import { Context, Effect, Layer, Option, Ref } from "effect";
import type {
  LetterchuteConfig,
  Enclosure,
  Feed,
  FeedEntryWithEnclosures,
  WebSubSubscription,
} from "./Domain.js";
import type { FeedNotFoundError, StorageError } from "./Errors.js";

export class LetterchuteConfigService extends Context.Service<
  LetterchuteConfigService,
  LetterchuteConfig
>()("@letterchute/core/LetterchuteConfigService") {}

export interface CreateFeedParams {
  readonly title: string;
  readonly feedId: string;
  readonly inboxId: string;
  readonly createdAt: string;
  readonly stripWrapperFormatting?: boolean | undefined;
  readonly fetchTrackingPixels?: boolean | undefined;
}

export interface CreateEntryEnclosureInput {
  readonly publicId: string;
  readonly mimeType: string;
  readonly length: number;
  readonly filename: string;
}

export interface CreateEntryParams {
  readonly feedDbId: number;
  readonly publicId: string;
  readonly createdAt: string;
  readonly author: string | null;
  readonly title: string;
  readonly content: string;
  readonly rawContent?: string | null | undefined;
  readonly alternateFeedUrl: string | null;
  readonly enclosures: ReadonlyArray<CreateEntryEnclosureInput>;
}

export interface UpdateFeedPatch {
  readonly title: string;
  readonly icon: string | null;
  readonly stripWrapperFormatting?: boolean | undefined;
  readonly fetchTrackingPixels?: boolean | undefined;
}

export interface FeedRepositoryShape {
  readonly createFeed: (
    params: CreateFeedParams,
  ) => Effect.Effect<Feed, StorageError>;
  readonly getFeedByFeedId: (
    feedId: string,
  ) => Effect.Effect<Option.Option<Feed>, StorageError>;
  readonly getFeedByInboxId: (
    inboxId: string,
  ) => Effect.Effect<Option.Option<Feed>, StorageError>;
  readonly getFeedByDbId: (
    id: number,
  ) => Effect.Effect<Option.Option<Feed>, StorageError>;
  readonly updateFeed: (
    feedId: string,
    patch: UpdateFeedPatch,
  ) => Effect.Effect<Feed, FeedNotFoundError | StorageError>;
  readonly updateFeedEmailIcon: (
    feedDbId: number,
    emailIcon: string,
  ) => Effect.Effect<void, StorageError>;
  readonly deleteFeed: (
    feedId: string,
  ) => Effect.Effect<void, FeedNotFoundError | StorageError>;
  readonly listEntries: (
    feedDbId: number,
  ) => Effect.Effect<ReadonlyArray<FeedEntryWithEnclosures>, StorageError>;
  readonly getEntry: (
    feedDbId: number,
    entryPublicId: string,
  ) => Effect.Effect<Option.Option<FeedEntryWithEnclosures>, StorageError>;
  readonly createEntryWithEnclosures: (
    params: CreateEntryParams,
  ) => Effect.Effect<FeedEntryWithEnclosures, StorageError>;
  readonly createEntriesWithSharedEnclosures: (
    entries: ReadonlyArray<Omit<CreateEntryParams, "enclosures">>,
    enclosures: ReadonlyArray<CreateEntryEnclosureInput>,
  ) => Effect.Effect<ReadonlyArray<FeedEntryWithEnclosures>, StorageError>;
  readonly pruneFeedBySize: (
    feedDbId: number,
    maxBytes: number,
  ) => Effect.Effect<ReadonlyArray<string>, StorageError>;
  readonly pruneFeedByQuantity: (
    feedDbId: number,
    maxEntries: number,
  ) => Effect.Effect<ReadonlyArray<string>, StorageError>;
  readonly pruneEntriesByQuantity: (
    maxEntriesPerFeed: number,
  ) => Effect.Effect<number, StorageError>;
  readonly deleteExpiredEntries: (
    olderThanIso: string,
  ) => Effect.Effect<number, StorageError>;
  readonly findAndDeleteOrphanEnclosures: () => Effect.Effect<
    ReadonlyArray<Pick<Enclosure, "id" | "publicId">>,
    StorageError
  >;
  readonly upsertWebSubSubscription: (params: {
    readonly feedDbId: number;
    readonly callback: string;
    readonly secret: string | null;
    readonly createdAt: string;
  }) => Effect.Effect<WebSubSubscription, StorageError>;
  readonly deleteWebSubSubscription: (
    feedDbId: number,
    callback: string,
  ) => Effect.Effect<void, StorageError>;
  readonly deleteWebSubSubscriptionById: (
    id: number,
  ) => Effect.Effect<void, StorageError>;
  readonly listWebSubSubscriptions: (
    feedDbId: number,
  ) => Effect.Effect<ReadonlyArray<WebSubSubscription>, StorageError>;
  readonly countOtherWebSubSubscriptions: (
    feedDbId: number,
    excludeCallback: string,
  ) => Effect.Effect<number, StorageError>;
  readonly deleteExpiredWebSubSubscriptions: (
    olderThanIso: string,
  ) => Effect.Effect<number, StorageError>;
}

export class FeedRepository extends Context.Service<
  FeedRepository,
  FeedRepositoryShape
>()("@letterchute/core/FeedRepository") {}

export interface EnclosureStorageShape {
  readonly put: (
    publicId: string,
    filename: string,
    content: Uint8Array,
  ) => Effect.Effect<void, StorageError>;
  readonly get: (
    publicId: string,
    filename: string,
  ) => Effect.Effect<Option.Option<Uint8Array>, StorageError>;
  readonly remove: (publicId: string) => Effect.Effect<void, StorageError>;
}

export class EnclosureStorage extends Context.Service<
  EnclosureStorage,
  EnclosureStorageShape
>()("@letterchute/core/EnclosureStorage") {}

export const InMemoryEnclosureStorageLive: Layer.Layer<EnclosureStorage> =
  Layer.effect(
    EnclosureStorage,
    Effect.gen(function* () {
      const store = yield* Ref.make(
        new Map<string, Map<string, Uint8Array>>(),
      );
      return {
        put: (publicId, filename, content) =>
          Ref.update(store, (map) => {
            const next = new Map(map);
            const bucket = new Map(next.get(publicId) ?? []);
            bucket.set(filename, new Uint8Array(content));
            next.set(publicId, bucket);
            return next;
          }),
        get: (publicId, filename) =>
          Ref.get(store).pipe(
            Effect.map((map) => Option.fromUndefinedOr(map.get(publicId)?.get(filename))),
          ),
        remove: (publicId) =>
          Ref.update(store, (map) => {
            const next = new Map(map);
            next.delete(publicId);
            return next;
          }),
      };
    }),
  );
