import type {
  LetterchuteConfig,
  Feed,
  FeedEntryWithEnclosures,
} from "@letterchute/core";
import { HtmlServer } from "@effect/ui/html";
import { Effect } from "effect";
import { FeedPage } from "./FeedPage.js";
import { HomePage } from "./HomePage.js";
import { ErrorPage, NotFoundPage } from "./StatusPages.js";
import { renderDocument } from "./Styles.js";

export const renderHomePageEffect = (params: {
  readonly config: LetterchuteConfig;
  readonly flash?: string | undefined;
  readonly error?: string | undefined;
}): Effect.Effect<string> =>
  HtmlServer.renderToHtml(HomePage, params, { budget: 0 }).pipe(
    Effect.map(renderDocument),
  );

export const renderFeedPageEffect = (params: {
  readonly config: LetterchuteConfig;
  readonly feed: Feed;
  readonly entries: ReadonlyArray<FeedEntryWithEnclosures>;
  readonly flash?: string | undefined;
  readonly error?: string | undefined;
}): Effect.Effect<string> =>
  HtmlServer.renderToHtml(FeedPage, params, { budget: 0 }).pipe(
    Effect.map(renderDocument),
  );

export const renderNotFoundPageEffect = (params: {
  readonly config: LetterchuteConfig;
}): Effect.Effect<string> =>
  HtmlServer.renderToHtml(NotFoundPage, params, { budget: 0 }).pipe(
    Effect.map(renderDocument),
  );

export const renderErrorPageEffect = (params: {
  readonly config: LetterchuteConfig;
  readonly message?: string | undefined;
}): Effect.Effect<string> =>
  HtmlServer.renderToHtml(ErrorPage, params, { budget: 0 }).pipe(
    Effect.map(renderDocument),
  );

export const renderHomePage = (params: {
  readonly config: LetterchuteConfig;
  readonly flash?: string | undefined;
  readonly error?: string | undefined;
}): string => Effect.runSync(renderHomePageEffect(params));

export const renderFeedPage = (params: {
  readonly config: LetterchuteConfig;
  readonly feed: Feed;
  readonly entries: ReadonlyArray<FeedEntryWithEnclosures>;
  readonly flash?: string | undefined;
  readonly error?: string | undefined;
}): string => Effect.runSync(renderFeedPageEffect(params));

export const renderNotFoundPage = (params: {
  readonly config: LetterchuteConfig;
}): string => Effect.runSync(renderNotFoundPageEffect(params));

export const renderErrorPage = (params: {
  readonly config: LetterchuteConfig;
  readonly message?: string | undefined;
}): string => Effect.runSync(renderErrorPageEffect(params));
