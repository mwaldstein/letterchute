import { Context, Effect, Layer, Option } from "effect";
import { HttpClient } from "effect/http";
import { DOMParser } from "linkedom";
import PostalMime from "postal-mime";
import { escapeXml } from "./AtomRenderer.js";
import {
  generatePublicId,
  sanitizeFilename,
  type Feed,
  type FeedEntryWithEnclosures,
} from "./Domain.js";
import {
  EmailParseError,
  EmailRejectedError,
  type StorageError,
} from "./Errors.js";
import {
  extractTrackingPixelUrls,
  fetchTrackingPixels,
  stripEmailWrapperFormatting,
} from "./HtmlCleaner.js";
import {
  LetterchuteConfigService,
  EnclosureStorage,
  FeedRepository,
  type CreateEntryEnclosureInput,
} from "./Services.js";
import { WebSubHub } from "./WebSubHub.js";

const EMAIL_REGEX = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
const DEV_LOCALHOST_EMAIL_REGEX = /^[a-z0-9._%+-=]+@localhost$/i;

export interface IngestedEntryResult {
  readonly feed: Feed;
  readonly entry: FeedEntryWithEnclosures;
  readonly deletedEntryIds: ReadonlyArray<string>;
}

export interface IngestRawEmailInput {
  readonly from: string;
  readonly recipients: ReadonlyArray<Feed>;
  readonly raw: Uint8Array | ArrayBuffer | string;
}

export interface EmailIngestorShape {
  readonly validateSender: (
    fromAddress: string,
  ) => Effect.Effect<void, EmailRejectedError>;
  readonly resolveRecipient: (
    toAddress: string,
  ) => Effect.Effect<Feed, EmailRejectedError | StorageError>;
  readonly ingestRawEmail: (
    input: IngestRawEmailInput,
  ) => Effect.Effect<
    ReadonlyArray<IngestedEntryResult>,
    EmailParseError | StorageError
  >;
}

export class EmailIngestor extends Context.Service<
  EmailIngestor,
  EmailIngestorShape
>()("@letterchute/core/EmailIngestor") {}

const extractAlternateFeedUrl = (
  document: { querySelector: (selector: string) => { getAttribute: (name: string) => string | null } | null },
): string | null => {
  const link = document.querySelector(
    'link[rel="alternate"][type="application/atom+xml"], link[rel="alternate"][type="application/rss+xml"]',
  );
  const href = link?.getAttribute("href");
  if (!href) return null;
  try {
    const url = new URL(href);
    if (url.protocol === "http:" || url.protocol === "https:") {
      return url.href;
    }
  } catch {
    // Ignore relative or invalid URLs
  }
  return null;
};

export const EmailIngestorLive: Layer.Layer<
  EmailIngestor,
  never,
  | LetterchuteConfigService
  | FeedRepository
  | EnclosureStorage
  | WebSubHub
  | HttpClient.HttpClient
> = Layer.effect(
  EmailIngestor,
  Effect.gen(function* () {
    const config = yield* LetterchuteConfigService;
    const repo = yield* FeedRepository;
    const storage = yield* EnclosureStorage;
    const webSub = yield* WebSubHub;
    const httpClient = yield* HttpClient.HttpClient;

    const validateSender = (
      fromAddress: string,
    ): Effect.Effect<void, EmailRejectedError> =>
      Effect.gen(function* () {
        const lower = fromAddress.trim().toLowerCase();
        const valid =
          EMAIL_REGEX.test(lower) ||
          (config.environment === "development" &&
            DEV_LOCALHOST_EMAIL_REGEX.test(lower));
        if (!valid) {
          return yield* new EmailRejectedError({
            reason: "Invalid sender email address",
            code: 550,
          });
        }
        if (
          config.blockedSenderDomains.some((domain) =>
            lower.endsWith(`@${domain.toLowerCase()}`),
          )
        ) {
          return yield* new EmailRejectedError({
            reason: "Sender domain is blocked to prevent feed loops",
            code: 550,
          });
        }
      });

    const resolveRecipient = (
      toAddress: string,
    ): Effect.Effect<Feed, EmailRejectedError | StorageError> =>
      Effect.gen(function* () {
        const trimmed = toAddress.trim();
        const valid =
          EMAIL_REGEX.test(trimmed) ||
          (config.environment === "development" &&
            DEV_LOCALHOST_EMAIL_REGEX.test(trimmed));
        if (!valid) {
          return yield* new EmailRejectedError({
            reason: "Invalid recipient email address",
            code: 550,
          });
        }
        const atIdx = trimmed.lastIndexOf("@");
        const localPart = trimmed.slice(0, atIdx);
        const domain = trimmed.slice(atIdx + 1).toLowerCase();
        if (domain !== config.hostname.toLowerCase()) {
          return yield* new EmailRejectedError({
            reason: `Recipient domain '${domain}' does not match '${config.hostname}'`,
            code: 550,
          });
        }

        const feedOpt = yield* repo.getFeedByInboxId(localPart);
        if (Option.isNone(feedOpt)) {
          return yield* new EmailRejectedError({
            reason: "Unknown feed inbox",
            code: 550,
          });
        }
        return feedOpt.value;
      });

    const ingestRawEmail = (
      input: IngestRawEmailInput,
    ): Effect.Effect<
      ReadonlyArray<IngestedEntryResult>,
      EmailParseError | StorageError
    > =>
      Effect.gen(function* () {
        const parsed = yield* Effect.tryPromise({
          try: () => PostalMime.parse(input.raw),
          catch: (cause) =>
            new EmailParseError({
              message: "Failed to parse MIME message",
              cause,
            }),
        });

        const rawBody =
          typeof parsed.html === "string" && parsed.html.trim().length > 0
            ? parsed.html
            : `<pre>${escapeXml(parsed.text ?? "")}</pre>`;

        const wrappedHtml = rawBody.trim().toLowerCase().startsWith("<!doctype")
          ? rawBody
          : `<!doctype html><html><body>${rawBody}</body></html>`;

        const doc = new DOMParser().parseFromString(wrappedHtml, "text/html");
        const htmlEl = doc.querySelector("html");
        const alternateFeedUrl = extractAlternateFeedUrl(doc);

        const enclosureInputs: Array<CreateEntryEnclosureInput> = [];

        for (const attachment of parsed.attachments) {
          const contentBytes =
            attachment.content instanceof Uint8Array
              ? attachment.content
              : typeof attachment.content === "string"
                ? new TextEncoder().encode(attachment.content)
                : new Uint8Array(attachment.content);

          const publicId = generatePublicId(32);
          const filename = sanitizeFilename(attachment.filename);

          yield* storage.put(publicId, filename, contentBytes);

          enclosureInputs.push({
            publicId,
            mimeType: attachment.mimeType || "application/octet-stream",
            length: contentBytes.byteLength,
            filename,
          });

          if (typeof attachment.contentId === "string" && htmlEl) {
            const normalizedCid = attachment.contentId.replaceAll(/^<|>$/g, "");
            for (const img of htmlEl.querySelectorAll('img[src^="cid:"]')) {
              const src = img.getAttribute("src");
              if (!src) continue;
              const imgCid = src.replace(/^cid:/i, "").replaceAll(/^<|>$/g, "");
              if (imgCid === normalizedCid) {
                img.setAttribute("src", `/files/${publicId}/${filename}`);
              }
            }
          }
        }

        const rawContent = htmlEl
          ? `<!doctype html>\n${htmlEl.outerHTML}`
          : wrappedHtml;

        const needsCleanHtml = input.recipients.some(
          (feed) => feed.stripWrapperFormatting,
        );
        const cleanedContent = needsCleanHtml
          ? stripEmailWrapperFormatting(rawContent)
          : rawContent;

        const shouldFetchPixels = input.recipients.some(
          (feed) => feed.fetchTrackingPixels,
        );
        if (shouldFetchPixels) {
          const pixelUrls = extractTrackingPixelUrls(rawContent);
          if (pixelUrls.length > 0) {
            yield* Effect.forkDetach(
              fetchTrackingPixels({
                urls: pixelUrls,
                ownHostname: config.hostname,
                httpClient,
              }),
            );
          }
        }

        const senderDomain = input.from.includes("@")
          ? input.from.split("@")[1]?.trim()
          : undefined;
        const emailIcon =
          senderDomain && senderDomain.length > 0
            ? `https://${senderDomain}/favicon.ico`
            : null;

        const nowIso = new Date().toISOString();
        const title = parsed.subject?.trim() || "Untitled";
        const results: Array<IngestedEntryResult> = [];

        for (const feed of input.recipients) {
          if (emailIcon !== null) {
            yield* repo.updateFeedEmailIcon(feed.id, emailIcon);
          }

          const entryContent = feed.stripWrapperFormatting
            ? cleanedContent
            : rawContent;

          const entry = yield* repo.createEntryWithEnclosures({
            feedDbId: feed.id,
            publicId: generatePublicId(32),
            createdAt: nowIso,
            author: input.from,
            title,
            content: entryContent,
            rawContent,
            alternateFeedUrl,
            enclosures: enclosureInputs,
          });

          const deletedEntryIds: ReadonlyArray<string> =
            config.retentionPolicy._tag === "All"
              ? []
              : config.retentionPolicy._tag === "Quantity"
                ? yield* repo.pruneFeedByQuantity(
                    feed.id,
                    config.retentionPolicy.maxEntries,
                  )
                : yield* repo.pruneFeedBySize(feed.id, config.maxFeedBytes);

          yield* Effect.logInfo("Ingested newsletter email").pipe(
            Effect.annotateLogs({
              feedId: feed.feedId,
              entryId: entry.publicId,
              from: input.from,
              enclosures: enclosureInputs.length,
              prunedEntries: deletedEntryIds.length,
            }),
          );

          // Fork WebSub dispatch so SMTP ingestion stays fast
          yield* Effect.forkDetach(webSub.dispatchEntry(feed, entry));

          results.push({ feed, entry, deletedEntryIds });
        }

        return results;
      });

    return {
      validateSender,
      resolveRecipient,
      ingestRawEmail,
    };
  }),
);
