import { Schema } from "effect";

export const RetentionPolicySchema = Schema.Union([
  Schema.Struct({
    _tag: Schema.Literal("Duration"),
    days: Schema.Number,
  }),
  Schema.Struct({
    _tag: Schema.Literal("Quantity"),
    maxEntries: Schema.Number,
  }),
  Schema.Struct({
    _tag: Schema.Literal("All"),
  }),
]);

export const LetterchuteConfigSchema = Schema.Struct({
  hostname: Schema.String,
  baseUrl: Schema.String,
  environment: Schema.Literals(["production", "development"]),
  maxFeedBytes: Schema.Number,
  maxEmailBytes: Schema.Number,
  entryRetentionDays: Schema.Number,
  retentionPolicy: RetentionPolicySchema,
  webSubLeaseSeconds: Schema.Number,
  webSubMaxSubscriptionsPerFeed: Schema.Number,
  blockedSenderDomains: Schema.Array(Schema.String),
});

export const FeedSchema = Schema.Struct({
  id: Schema.Number,
  feedId: Schema.String,
  inboxId: Schema.String,
  title: Schema.String,
  icon: Schema.NullOr(Schema.String),
  emailIcon: Schema.NullOr(Schema.String),
  stripWrapperFormatting: Schema.Boolean,
  fetchTrackingPixels: Schema.Boolean,
  createdAt: Schema.String,
});

export const EnclosureSchema = Schema.Struct({
  id: Schema.Number,
  publicId: Schema.String,
  mimeType: Schema.String,
  length: Schema.Number,
  filename: Schema.String,
});

export const FeedEntryWithEnclosuresSchema = Schema.Struct({
  id: Schema.Number,
  publicId: Schema.String,
  feedDbId: Schema.Number,
  createdAt: Schema.String,
  author: Schema.NullOr(Schema.String),
  title: Schema.String,
  content: Schema.String,
  rawContent: Schema.NullOr(Schema.String),
  alternateFeedUrl: Schema.NullOr(Schema.String),
  enclosures: Schema.Array(EnclosureSchema),
});
