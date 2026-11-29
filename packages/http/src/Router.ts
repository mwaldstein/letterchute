import crypto from "node:crypto";
import path from "node:path";
import { Clock, Effect, Layer, Option } from "effect";
import {
  HttpRouter,
  HttpServerRequest,
  HttpServerResponse,
} from "effect/http";
import {
  LetterchuteConfigService,
  EnclosureStorage,
  FeedRepository,
  WebSubHub,
  StatusFeed,
  recordStatus,
  renderStatusFeed,
  statusFeedWindowStart,
  feedAtomUrl,
  feedEmailAddress,
  feedSettingsUrl,
  generatePublicId,
  renderAtomFeed,
  type LetterchuteConfig,
} from "@letterchute/core";
import {
  renderErrorPage,
  renderFaviconSvg,
  renderFeedPage,
  renderHomePage,
  renderNotFoundPage,
} from "@letterchute/web";

const ENTRY_CSP =
  "default-src 'self'; img-src *; style-src 'self' 'unsafe-inline'; frame-src 'none'; object-src 'none'; form-action 'self'; frame-ancestors 'none'";

const FILE_CSP = "default-src 'none'; sandbox";

const MIME_BY_EXT: Readonly<Record<string, string>> = {
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".gif": "image/gif",
  ".webp": "image/webp",
  ".avif": "image/avif",
  ".svg": "image/svg+xml",
  ".ico": "image/x-icon",
  ".pdf": "application/pdf",
  ".mp3": "audio/mpeg",
  ".m4a": "audio/mp4",
  ".ogg": "audio/ogg",
  ".wav": "audio/wav",
  ".mp4": "video/mp4",
  ".webm": "video/webm",
  ".txt": "text/plain; charset=utf-8",
  ".csv": "text/csv; charset=utf-8",
  ".json": "application/json; charset=utf-8",
  ".xml": "application/xml; charset=utf-8",
  ".html": "text/html; charset=utf-8",
  ".htm": "text/html; charset=utf-8",
  ".zip": "application/zip",
  ".gz": "application/gzip",
  ".ics": "text/calendar; charset=utf-8",
};

const inferContentType = (filename: string): string => {
  const ext = path.extname(filename).toLowerCase();
  return MIME_BY_EXT[ext] ?? "application/octet-stream";
};

const statusCredentialsMatch = (authorization: string | undefined, token: string): boolean => {
  const match = /^Basic ([A-Za-z0-9+/=]+)$/i.exec(authorization ?? "");
  if (!match) return false;
  const actual = Buffer.from(match[1]!, "base64");
  const expected = Buffer.from(`status:${token}`);
  return actual.length === expected.length && crypto.timingSafeEqual(actual, expected);
};

const wantsJson = (request: HttpServerRequest.HttpServerRequest): boolean => {
  const accept = (request.headers["accept"] ?? "").toLowerCase();
  const contentType = (request.headers["content-type"] ?? "").toLowerCase();
  if (accept.includes("application/json")) return true;
  if (contentType.includes("application/json") && !accept.includes("text/html")) {
    return true;
  }
  return false;
};

const getSingleParam = (
  params: Readonly<Record<string, string | ReadonlyArray<string> | undefined>>,
  key: string,
): string | undefined => {
  const value = params[key];
  if (typeof value === "string") return value;
  if (Array.isArray(value)) return value[0];
  return undefined;
};

const htmlResponse = (
  html: string,
  options?: {
    readonly status?: number | undefined;
    readonly headers?: Readonly<Record<string, string>> | undefined;
  },
): HttpServerResponse.HttpServerResponse =>
  HttpServerResponse.text(html, {
    status: options?.status ?? 200,
    contentType: "text/html; charset=utf-8",
    ...(options?.headers !== undefined ? { headers: options.headers } : {}),
  });

const jsonResponse = (
  body: unknown,
  status = 200,
): HttpServerResponse.HttpServerResponse =>
  HttpServerResponse.jsonUnsafe(body, { status });

const notFoundResponse = (
  request: HttpServerRequest.HttpServerRequest,
  config: LetterchuteConfig,
): HttpServerResponse.HttpServerResponse => {
  if (wantsJson(request)) {
    return jsonResponse({ error: "Not found" }, 404);
  }
  return htmlResponse(renderNotFoundPage({ config }), { status: 404 });
};

const internalErrorResponse = (
  request: HttpServerRequest.HttpServerRequest,
  config: LetterchuteConfig,
  message = "An unexpected error occurred.",
): HttpServerResponse.HttpServerResponse => {
  if (wantsJson(request)) {
    return jsonResponse({ error: message }, 500);
  }
  return htmlResponse(renderErrorPage({ config, message }), { status: 500 });
};

const parseFormOrJsonBody = (
  request: HttpServerRequest.HttpServerRequest,
): Effect.Effect<Record<string, unknown>, string> =>
  Effect.gen(function* () {
    const contentType = (request.headers["content-type"] ?? "").toLowerCase();
    if (contentType.includes("application/json")) {
      const parsed = yield* request.json.pipe(
        Effect.mapError(() => "Invalid JSON request body."),
      );
      if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) {
        return yield* Effect.fail("JSON body must be an object.");
      }
      return parsed as Record<string, unknown>;
    }
    const urlParams = yield* request.urlParamsBody.pipe(
      Effect.mapError(() => "Invalid form request body."),
    );
    const out: Record<string, unknown> = {};
    for (const [key, value] of urlParams) {
      if (typeof value === "string") {
        out[key] = value;
      }
    }
    return out;
  });

const parseUrlEncodedBody = (
  request: HttpServerRequest.HttpServerRequest,
): Effect.Effect<Record<string, string>, string> =>
  request.urlParamsBody.pipe(
    Effect.map((urlParams) => {
      const out: Record<string, string> = {};
      for (const [key, value] of urlParams) {
        if (typeof value === "string") {
          out[key] = value;
        }
      }
      return out;
    }),
    Effect.mapError(() => "Invalid URL-encoded request body."),
  );

const validateTitle = (raw: unknown): string | { readonly error: string } => {
  if (typeof raw !== "string") {
    return { error: "Feed title is required." };
  }
  const trimmed = raw.trim();
  if (trimmed.length === 0) {
    return { error: "Feed title cannot be empty." };
  }
  if (trimmed.length > 200) {
    return { error: "Feed title must be 200 characters or fewer." };
  }
  return trimmed;
};

const validateIcon = (
  raw: unknown,
): string | null | { readonly error: string } => {
  if (raw === undefined || raw === null) return null;
  if (typeof raw !== "string") {
    return { error: "Icon must be a valid http or https URL." };
  }
  const trimmed = raw.trim();
  if (trimmed.length === 0) return null;
  if (trimmed.length > 200) {
    return { error: "Icon URL must be 200 characters or fewer." };
  }
  try {
    const parsed = new URL(trimmed);
    if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
      return { error: "Icon URL must use http or https." };
    }
    return trimmed;
  } catch {
    return { error: "Icon must be a valid http or https URL." };
  }
};

const parseOptionalBoolean = (
  raw: unknown,
  fieldName: string,
  treatMissingAsFalse: boolean,
): boolean | undefined | { readonly error: string } => {
  if (raw === undefined || raw === null) {
    return treatMissingAsFalse ? false : undefined;
  }
  if (typeof raw === "boolean") return raw;
  if (typeof raw === "string") {
    const lower = raw.trim().toLowerCase();
    if (lower === "true" || lower === "1" || lower === "on" || lower === "yes") {
      return true;
    }
    if (lower === "false" || lower === "0" || lower === "off" || lower === "no" || lower === "") {
      return false;
    }
  }
  return { error: `${fieldName} must be a boolean.` };
};

const computeWeakEtag = (content: string): string => {
  const hash = crypto.createHash("sha256").update(content).digest("hex").slice(0, 32);
  return `W/"${hash}"`;
};

const stripWeakPrefix = (tag: string): string =>
  tag.startsWith("W/") ? tag.slice(2) : tag;

const etagMatches = (ifNoneMatch: string | undefined, etag: string): boolean => {
  if (!ifNoneMatch) return false;
  const normalizedTarget = stripWeakPrefix(etag.trim());
  return ifNoneMatch.split(",").some((part) => {
    const trimmed = part.trim();
    return trimmed === "*" || stripWeakPrefix(trimmed) === normalizedTarget;
  });
};

export const LetterchuteHttpRoutesLive: Layer.Layer<
  never,
  never,
  | HttpRouter.HttpRouter
  | LetterchuteConfigService
  | FeedRepository
  | EnclosureStorage
  | WebSubHub
> = HttpRouter.use((router) =>
  Effect.gen(function* () {
    const config = yield* LetterchuteConfigService;
    const repo = yield* FeedRepository;
    const enclosureStorage = yield* EnclosureStorage;
    const webSubHub = yield* WebSubHub;
    const statusFeed = yield* Effect.serviceOption(StatusFeed);

    const withStorageErrorHandling = <R>(
      effect: Effect.Effect<
        HttpServerResponse.HttpServerResponse,
        unknown,
        R
      >,
    ): Effect.Effect<
      HttpServerResponse.HttpServerResponse,
      never,
      R | HttpServerRequest.HttpServerRequest
    > =>
      effect.pipe(
        Effect.catch((err) =>
          Effect.gen(function* () {
            const request = yield* HttpServerRequest.HttpServerRequest;
            yield* recordStatus({ http: 1 });
            yield* Effect.logError("HTTP route error").pipe(
              Effect.annotateLogs({
                method: request.method,
                url: request.url,
                error: String(err),
              }),
            );
            return internalErrorResponse(request, config);
          }),
        ),
      );

    // GET /
    yield* router.add(
      "GET",
      "/",
      Effect.gen(function* () {
        const searchParams = yield* HttpServerRequest.ParsedSearchParams;
        const flash = getSingleParam(searchParams, "flash");
        const error = getSingleParam(searchParams, "error");
        return htmlResponse(renderHomePage({ config, flash, error }));
      }),
    );

    // GET /favicon.ico and /favicon.svg
    const faviconResponse = HttpServerResponse.text(renderFaviconSvg(), {
      status: 200,
      contentType: "image/svg+xml",
      headers: {
        "cache-control": "public, max-age=86400",
      },
    });
    yield* router.add("GET", "/favicon.ico", faviconResponse);
    yield* router.add("GET", "/favicon.svg", faviconResponse);

    // GET /health
    yield* router.add("GET", "/health", jsonResponse({ status: "ok" }));

    if (Option.isSome(statusFeed)) {
      const status = statusFeed.value;
      yield* router.add("GET", "/status.xml", withStorageErrorHandling(
        Effect.gen(function* () {
          const request = yield* HttpServerRequest.HttpServerRequest;
          const headers = { "cache-control": "private, no-store", "x-robots-tag": "none" };
          if (
            status.token !== undefined &&
            !statusCredentialsMatch(request.headers.authorization, status.token)
          ) {
            return HttpServerResponse.empty({
              status: 401,
              headers: { ...headers, "www-authenticate": 'Basic realm="Letterchute status"' },
            });
          }
          const now = new Date(yield* Clock.currentTimeMillis);
          const snapshot = yield* status.read(statusFeedWindowStart(now));
          const xml = renderStatusFeed({ baseUrl: config.baseUrl, now, ...snapshot });
          const etag = computeWeakEtag(xml);
          if (etagMatches(request.headers["if-none-match"], etag)) {
            return HttpServerResponse.empty({ status: 304, headers: { ...headers, etag } });
          }
          return HttpServerResponse.text(xml, {
            contentType: "application/atom+xml; charset=utf-8",
            headers: { ...headers, etag },
          });
        }),
      ));
    }

    // POST /feeds (and /api/feeds alias)
    const createFeedHandler = withStorageErrorHandling(
      Effect.gen(function* () {
        const request = yield* HttpServerRequest.HttpServerRequest;
        const bodyResult = yield* Effect.result(parseFormOrJsonBody(request));
        if (bodyResult._tag === "Failure") {
          if (wantsJson(request)) {
            return jsonResponse({ error: bodyResult.failure }, 400);
          }
          return HttpServerResponse.redirect(
            `/?error=${encodeURIComponent(bodyResult.failure)}`,
            { status: 303 },
          );
        }

        const titleResult = validateTitle(bodyResult.success["title"]);
        if (typeof titleResult !== "string") {
          if (wantsJson(request)) {
            return jsonResponse({ error: titleResult.error }, 400);
          }
          return HttpServerResponse.redirect(
            `/?error=${encodeURIComponent(titleResult.error)}`,
            { status: 303 },
          );
        }

        const feed = yield* repo.createFeed({
          title: titleResult,
          feedId: generatePublicId(32),
          inboxId: generatePublicId(32),
          createdAt: new Date().toISOString(),
        });

        if (wantsJson(request)) {
          return jsonResponse(
            {
              feedId: feed.feedId,
              inboxId: feed.inboxId,
              email: feedEmailAddress(feed, config),
              feed: feedAtomUrl(feed, config),
              settingsUrl: feedSettingsUrl(feed, config),
            },
            201,
          );
        }

        return HttpServerResponse.redirect(`/feeds/${feed.feedId}`, {
          status: 303,
        });
      }),
    );

    yield* router.add("POST", "/feeds", createFeedHandler);
    yield* router.add("POST", "/api/feeds", createFeedHandler);

    // GET /feeds/:feedId (handles both :feedId.xml and HTML dashboard)
    yield* router.add(
      "GET",
      "/feeds/:feedId",
      withStorageErrorHandling(
        Effect.gen(function* () {
          const request = yield* HttpServerRequest.HttpServerRequest;
          const params = yield* HttpRouter.params;
          const rawFeedId = params["feedId"] ?? "";

          if (rawFeedId.endsWith(".xml")) {
            const actualFeedId = rawFeedId.slice(0, -4);
            if (actualFeedId.length === 0) {
              return notFoundResponse(request, config);
            }
            const feedOpt = yield* repo.getFeedByFeedId(actualFeedId);
            if (Option.isNone(feedOpt)) {
              return notFoundResponse(request, config);
            }
            const feed = feedOpt.value;
            const entries = yield* repo.listEntries(feed.id);
            const xml = renderAtomFeed({ feed, entries, config });
            const etag = computeWeakEtag(xml);

            const headers = {
              etag,
              "cache-control": "private, max-age=60",
              "x-robots-tag": "none",
            };

            if (etagMatches(request.headers["if-none-match"], etag)) {
              return HttpServerResponse.empty({ status: 304, headers });
            }

            return HttpServerResponse.text(xml, {
              status: 200,
              contentType: "application/atom+xml; charset=utf-8",
              headers,
            });
          }

          if (rawFeedId.length === 0) {
            return notFoundResponse(request, config);
          }

          const feedOpt = yield* repo.getFeedByFeedId(rawFeedId);
          if (Option.isNone(feedOpt)) {
            return notFoundResponse(request, config);
          }
          const feed = feedOpt.value;
          const entries = yield* repo.listEntries(feed.id);
          const searchParams = yield* HttpServerRequest.ParsedSearchParams;
          const flash = getSingleParam(searchParams, "flash");
          const error = getSingleParam(searchParams, "error");

          return htmlResponse(
            renderFeedPage({ config, feed, entries, flash, error }),
            {
              status: 200,
              headers: { "x-robots-tag": "none" },
            },
          );
        }),
      ),
    );

    // PATCH /feeds/:feedId and POST /feeds/:feedId/settings
    const makeUpdateFeedHandler = (preferJson: boolean) =>
      withStorageErrorHandling(
        Effect.gen(function* () {
          const request = yield* HttpServerRequest.HttpServerRequest;
          const params = yield* HttpRouter.params;
          const feedId = params["feedId"] ?? "";
          const respondJson =
            wantsJson(request) ||
            (preferJson &&
              !(request.headers["accept"] ?? "")
                .toLowerCase()
                .includes("text/html"));

          const bodyResult = yield* Effect.result(parseFormOrJsonBody(request));
          if (bodyResult._tag === "Failure") {
            if (respondJson) {
              return jsonResponse({ error: bodyResult.failure }, 400);
            }
            return HttpServerResponse.redirect(
              `/feeds/${encodeURIComponent(feedId)}?error=${encodeURIComponent(bodyResult.failure)}`,
              { status: 303 },
            );
          }

          const titleResult = validateTitle(bodyResult.success["title"]);
          if (typeof titleResult !== "string") {
            if (respondJson) {
              return jsonResponse({ error: titleResult.error }, 400);
            }
            return HttpServerResponse.redirect(
              `/feeds/${encodeURIComponent(feedId)}?error=${encodeURIComponent(titleResult.error)}`,
              { status: 303 },
            );
          }

          const iconResult = validateIcon(bodyResult.success["icon"]);
          if (iconResult !== null && typeof iconResult !== "string") {
            if (respondJson) {
              return jsonResponse({ error: iconResult.error }, 400);
            }
            return HttpServerResponse.redirect(
              `/feeds/${encodeURIComponent(feedId)}?error=${encodeURIComponent(iconResult.error)}`,
              { status: 303 },
            );
          }

          const isSettingsForm =
            bodyResult.success["_settingsForm"] === "1" ||
            bodyResult.success["_settingsForm"] === "true";

          const stripResult = parseOptionalBoolean(
            bodyResult.success["stripWrapperFormatting"],
            "stripWrapperFormatting",
            isSettingsForm,
          );
          if (
            stripResult !== undefined &&
            typeof stripResult !== "boolean"
          ) {
            if (respondJson) {
              return jsonResponse({ error: stripResult.error }, 400);
            }
            return HttpServerResponse.redirect(
              `/feeds/${encodeURIComponent(feedId)}?error=${encodeURIComponent(stripResult.error)}`,
              { status: 303 },
            );
          }

          const pixelResult = parseOptionalBoolean(
            bodyResult.success["fetchTrackingPixels"],
            "fetchTrackingPixels",
            isSettingsForm,
          );
          if (
            pixelResult !== undefined &&
            typeof pixelResult !== "boolean"
          ) {
            if (respondJson) {
              return jsonResponse({ error: pixelResult.error }, 400);
            }
            return HttpServerResponse.redirect(
              `/feeds/${encodeURIComponent(feedId)}?error=${encodeURIComponent(pixelResult.error)}`,
              { status: 303 },
            );
          }

          const updated = yield* repo
            .updateFeed(feedId, {
              title: titleResult,
              icon: iconResult,
              stripWrapperFormatting: stripResult,
              fetchTrackingPixels: pixelResult,
            })
            .pipe(
              Effect.map(Option.some),
              Effect.catchTag("FeedNotFoundError", () =>
                Effect.succeed(Option.none()),
              ),
            );

          if (Option.isNone(updated)) {
            return notFoundResponse(request, config);
          }

          if (respondJson) {
            return jsonResponse({ feed: updated.value }, 200);
          }

          return HttpServerResponse.redirect(
            `/feeds/${encodeURIComponent(feedId)}?flash=Feed+settings+updated.`,
            { status: 303 },
          );
        }),
      );

    yield* router.add("PATCH", "/feeds/:feedId", makeUpdateFeedHandler(true));
    yield* router.add(
      "POST",
      "/feeds/:feedId/settings",
      makeUpdateFeedHandler(false),
    );

    // DELETE /feeds/:feedId and POST /feeds/:feedId/delete
    const makeDeleteFeedHandler = (preferJson: boolean) =>
      withStorageErrorHandling(
        Effect.gen(function* () {
          const request = yield* HttpServerRequest.HttpServerRequest;
          const params = yield* HttpRouter.params;
          const feedId = params["feedId"] ?? "";
          const respondJson =
            wantsJson(request) ||
            (preferJson &&
              !(request.headers["accept"] ?? "")
                .toLowerCase()
                .includes("text/html"));

          const deleted = yield* repo.deleteFeed(feedId).pipe(
            Effect.as(true),
            Effect.catchTag("FeedNotFoundError", () => Effect.succeed(false)),
          );

          if (!deleted) {
            return notFoundResponse(request, config);
          }

          if (respondJson) {
            return jsonResponse({ deleted: true }, 200);
          }

          return HttpServerResponse.redirect("/?flash=Feed+deleted.", {
            status: 303,
          });
        }),
      );

    yield* router.add("DELETE", "/feeds/:feedId", makeDeleteFeedHandler(true));
    yield* router.add(
      "POST",
      "/feeds/:feedId/delete",
      makeDeleteFeedHandler(false),
    );

    // GET /feeds/:feedId/entries/:entryFile
    yield* router.add(
      "GET",
      "/feeds/:feedId/entries/:entryFile",
      withStorageErrorHandling(
        Effect.gen(function* () {
          const request = yield* HttpServerRequest.HttpServerRequest;
          const params = yield* HttpRouter.params;
          const feedId = params["feedId"] ?? "";
          const entryFile = params["entryFile"] ?? "";

          if (!entryFile.endsWith(".html")) {
            return notFoundResponse(request, config);
          }
          const entryPublicId = entryFile.slice(0, -5);
          if (entryPublicId.length === 0) {
            return notFoundResponse(request, config);
          }

          const feedOpt = yield* repo.getFeedByFeedId(feedId);
          if (Option.isNone(feedOpt)) {
            return notFoundResponse(request, config);
          }

          const entryOpt = yield* repo.getEntry(
            feedOpt.value.id,
            entryPublicId,
          );
          if (Option.isNone(entryOpt)) {
            return notFoundResponse(request, config);
          }

          const searchParams = yield* HttpServerRequest.ParsedSearchParams;
          const rawParam = getSingleParam(searchParams, "raw");
          const wantRaw = rawParam === "1" || rawParam === "true";
          const htmlBody =
            wantRaw && entryOpt.value.rawContent !== null
              ? entryOpt.value.rawContent
              : entryOpt.value.content;

          return htmlResponse(htmlBody, {
            status: 200,
            headers: {
              "content-security-policy": ENTRY_CSP,
              "cross-origin-embedder-policy": "unsafe-none",
              "x-robots-tag": "none",
              "cache-control": "private, max-age=300",
            },
          });
        }),
      ),
    );

    // POST /feeds/:feedId/websub
    yield* router.add(
      "POST",
      "/feeds/:feedId/websub",
      withStorageErrorHandling(
        Effect.gen(function* () {
          const request = yield* HttpServerRequest.HttpServerRequest;
          const params = yield* HttpRouter.params;
          const feedId = params["feedId"] ?? "";

          const feedOpt = yield* repo.getFeedByFeedId(feedId);
          if (Option.isNone(feedOpt)) {
            return notFoundResponse(request, config);
          }
          const feed = feedOpt.value;

          const formResult = yield* Effect.result(parseUrlEncodedBody(request));
          if (formResult._tag === "Failure") {
            return HttpServerResponse.text(formResult.failure, { status: 400 });
          }
          const form = formResult.success;

          const mode = form["hub.mode"];
          if (mode !== "subscribe" && mode !== "unsubscribe") {
            return HttpServerResponse.text(
              "Invalid hub.mode; expected 'subscribe' or 'unsubscribe'.",
              { status: 400 },
            );
          }

          const topic = form["hub.topic"] ?? form["hub.url"] ?? "";
          const expectedTopic = feedAtomUrl(feed, config);
          if (topic !== expectedTopic) {
            return HttpServerResponse.text(
              "hub.topic does not match this feed's Atom URL.",
              { status: 400 },
            );
          }

          const callback = form["hub.callback"] ?? "";
          if (callback.length === 0) {
            return HttpServerResponse.text("hub.callback is required.", {
              status: 400,
            });
          }

          const validation = yield* Effect.result(
            webSubHub.validateCallbackUrl(callback),
          );
          if (validation._tag === "Failure") {
            const err = validation.failure;
            const reason =
              err._tag === "ValidationError" ? err.message : err.reason;
            return HttpServerResponse.text(reason, { status: 400 });
          }

          if (mode === "subscribe") {
            const otherCount = yield* repo.countOtherWebSubSubscriptions(
              feed.id,
              callback,
            );
            if (otherCount >= config.webSubMaxSubscriptionsPerFeed) {
              return HttpServerResponse.text(
                "Maximum WebSub subscriptions reached for this feed.",
                { status: 429 },
              );
            }
          }

          const rawSecret = form["hub.secret"];
          const secret =
            rawSecret !== undefined && rawSecret.length > 0
              ? rawSecret
              : undefined;

          yield* Effect.forkDetach(
            webSubHub
              .verifyAndApplySubscription({
                feed,
                mode,
                topic,
                callback,
                secret,
              })
              .pipe(
                Effect.tap((verified) => verified ? Effect.void : recordStatus({ webSub: 1 })),
                Effect.catchCause((cause) =>
                  Effect.logWarning("WebSub verification failed").pipe(
                    Effect.andThen(recordStatus({ webSub: 1 })),
                    Effect.annotateLogs({
                      feedId: feed.feedId,
                      callback,
                      cause: String(cause),
                    }),
                  ),
                ),
              ),
          );

          return HttpServerResponse.empty({ status: 202 });
        }),
      ),
    );

    // GET /files/:publicId/:filename
    yield* router.add(
      "GET",
      "/files/:publicId/:filename",
      withStorageErrorHandling(
        Effect.gen(function* () {
          const request = yield* HttpServerRequest.HttpServerRequest;
          const params = yield* HttpRouter.params;
          const publicId = params["publicId"] ?? "";
          const filename = params["filename"] ?? "";

          if (publicId.length === 0 || filename.length === 0) {
            return notFoundResponse(request, config);
          }

          const bytesOpt = yield* enclosureStorage.get(publicId, filename);
          if (Option.isNone(bytesOpt)) {
            return notFoundResponse(request, config);
          }

          return HttpServerResponse.uint8Array(bytesOpt.value, {
            status: 200,
            contentType: inferContentType(filename),
            headers: {
              "cache-control": "public, max-age=2592000, immutable",
              "x-content-type-options": "nosniff",
              "content-security-policy": FILE_CSP,
              "x-robots-tag": "none",
            },
          });
        }),
      ),
    );

    // Fallback 404 handler for any unmatched route
    yield* router.add(
      "*",
      "/*",
      Effect.gen(function* () {
        const request = yield* HttpServerRequest.HttpServerRequest;
        return notFoundResponse(request, config);
      }),
    );
  }),
);

export const makeLetterchuteHttpApp = () =>
  HttpRouter.toHttpEffect(LetterchuteHttpRoutesLive);
