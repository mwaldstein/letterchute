import crypto from "node:crypto";
import { Schema } from "effect";

export const FeedIdSchema = Schema.String.pipe(
  Schema.check(Schema.isPattern(/^[a-zA-Z0-9]{8,64}$/)),
);
export const InboxIdSchema = Schema.String.pipe(
  Schema.check(Schema.isPattern(/^[a-zA-Z0-9]{8,64}$/)),
);

export const FeedTitleSchema = Schema.String.pipe(
  Schema.check(Schema.isMinLength(1)),
  Schema.check(Schema.isMaxLength(200)),
);

export const CreateFeedInputSchema = Schema.Struct({
  title: FeedTitleSchema,
});

export const UpdateFeedInputSchema = Schema.Struct({
  title: FeedTitleSchema,
  icon: Schema.NullOr(Schema.String),
  stripWrapperFormatting: Schema.optional(Schema.Boolean),
  fetchTrackingPixels: Schema.optional(Schema.Boolean),
});

export interface Feed {
  readonly id: number;
  readonly feedId: string;
  readonly legacyAtomId?: string;
  readonly inboxId: string;
  readonly title: string;
  readonly icon: string | null;
  readonly emailIcon: string | null;
  readonly stripWrapperFormatting: boolean;
  readonly fetchTrackingPixels: boolean;
  readonly createdAt: string;
}

export interface Enclosure {
  readonly id: number;
  readonly publicId: string;
  readonly mimeType: string;
  readonly length: number;
  readonly filename: string;
}

export interface FeedEntry {
  readonly id: number;
  readonly publicId: string;
  readonly legacyAtomId?: string;
  readonly feedDbId: number;
  readonly createdAt: string;
  readonly author: string | null;
  readonly title: string;
  readonly content: string;
  readonly rawContent: string | null;
  readonly alternateFeedUrl: string | null;
}

export interface FeedEntryWithEnclosures extends FeedEntry {
  readonly enclosures: ReadonlyArray<Enclosure>;
}

export interface WebSubSubscription {
  readonly id: number;
  readonly feedDbId: number;
  readonly createdAt: string;
  readonly callback: string;
  readonly secret: string | null;
}

export type RetentionPolicy =
  | { readonly _tag: "Duration"; readonly days: number }
  | { readonly _tag: "Quantity"; readonly maxEntries: number }
  | { readonly _tag: "All" };

export interface LetterchuteConfig {
  readonly hostname: string;
  readonly baseUrl: string;
  readonly environment: "production" | "development";
  readonly maxFeedBytes: number;
  readonly maxEmailBytes: number;
  readonly entryRetentionDays: number;
  readonly retentionPolicy: RetentionPolicy;
  readonly webSubLeaseSeconds: number;
  readonly webSubMaxSubscriptionsPerFeed: number;
  readonly blockedSenderDomains: ReadonlyArray<string>;
}

export const defaultLetterchuteConfig = (
  overrides?: Partial<LetterchuteConfig>,
): LetterchuteConfig => {
  const hostname = overrides?.hostname ?? "localhost";
  const environment = overrides?.environment ?? "development";
  const defaultBaseUrl =
    environment === "development"
      ? `http://${hostname}:3000`
      : `https://${hostname}`;
  const entryRetentionDays =
    overrides?.retentionPolicy?._tag === "Duration"
      ? overrides.retentionPolicy.days
      : (overrides?.entryRetentionDays ?? 30);
  const retentionPolicy: RetentionPolicy = overrides?.retentionPolicy ?? {
    _tag: "Duration",
    days: entryRetentionDays,
  };
  return {
    hostname,
    baseUrl: (overrides?.baseUrl ?? defaultBaseUrl).replace(/\/+$/, ""),
    environment,
    maxFeedBytes: overrides?.maxFeedBytes ?? 512 * 1024,
    maxEmailBytes: overrides?.maxEmailBytes ?? 512 * 1024,
    entryRetentionDays,
    retentionPolicy,
    webSubLeaseSeconds: overrides?.webSubLeaseSeconds ?? 24 * 60 * 60,
    webSubMaxSubscriptionsPerFeed:
      overrides?.webSubMaxSubscriptionsPerFeed ?? 10,
    blockedSenderDomains: overrides?.blockedSenderDomains ?? [
      "blogtrottr.com",
      "feedrabbit.com",
    ],
  };
};

const ALPHABET = "abcdefghijklmnopqrstuvwxyz0123456789";

export const generatePublicId = (length = 32): string => {
  const bytes = crypto.randomBytes(length);
  let out = "";
  for (let i = 0; i < length; i++) {
    out += ALPHABET[bytes[i]! % ALPHABET.length];
  }
  return out;
};

export const sanitizeFilename = (
  filename: string | null | undefined,
): string => {
  if (!filename || filename.trim() === "") return "untitled";
  const cleaned = filename.replaceAll(/[^A-Za-z0-9_.-]/g, "-").slice(0, 128);
  return cleaned === "." || cleaned === ".." ? "untitled" : cleaned;
};

export const feedEmailAddress = (
  feed: Pick<Feed, "inboxId">,
  config: Pick<LetterchuteConfig, "hostname">,
): string => `${feed.inboxId}@${config.hostname}`;

export const feedAtomUrl = (
  feed: Pick<Feed, "feedId">,
  config: Pick<LetterchuteConfig, "baseUrl">,
): string => `${config.baseUrl}/feeds/${feed.feedId}.xml`;

export const feedSettingsUrl = (
  feed: Pick<Feed, "feedId">,
  config: Pick<LetterchuteConfig, "baseUrl">,
): string => `${config.baseUrl}/feeds/${feed.feedId}`;

export const feedWebSubUrl = (
  feed: Pick<Feed, "feedId">,
  config: Pick<LetterchuteConfig, "baseUrl">,
): string => `${config.baseUrl}/feeds/${feed.feedId}/websub`;

export const entryAlternateUrl = (
  feed: Pick<Feed, "feedId">,
  entry: Pick<FeedEntry, "publicId">,
  config: Pick<LetterchuteConfig, "baseUrl">,
): string => `${config.baseUrl}/feeds/${feed.feedId}/entries/${entry.publicId}.html`;

export const enclosureFileUrl = (
  enclosure: Pick<Enclosure, "publicId" | "filename">,
  config: Pick<LetterchuteConfig, "baseUrl">,
): string => `${config.baseUrl}/files/${enclosure.publicId}/${enclosure.filename}`;
