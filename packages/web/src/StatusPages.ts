import { Head } from "@effect/ui";
import { Html, HtmlHead } from "@effect/ui/html";
import { Schema } from "effect";
import { renderPageShell } from "./Html.js";
import { LetterchuteConfigSchema } from "./Schemas.js";

export const NotFoundPageProps = Schema.Struct({
  config: LetterchuteConfigSchema,
});
export type NotFoundPageProps = typeof NotFoundPageProps.Type;

export const NotFoundPage = Html.component({
  name: "NotFoundPage",
  props: NotFoundPageProps,
  model: Schema.Struct({}),
  message: Schema.Never,
}).make({
  init: () => ({}),
  update: ($) => $.model,
  head: () => [
    Head.title("Not Found · Letterchute"),
    HtmlHead.lang("en"),
    HtmlHead.link({
      rel: "icon",
      type: "image/svg+xml",
      href: "/favicon.svg",
    }),
  ],
  view: (h) =>
    renderPageShell(h, {
      config: h.props.config,
      content: h.section
        .class("card status-page")
        .children(
          h.span.class("status-code").children("404"),
          h.h1("Page not found"),
          h.p("The feed or entry you requested does not exist, or it may have been deleted."),
          h.a.class("btn btn-primary").attr("href", "/").children("Back to Letterchute"),
        ),
    }),
});

export const ErrorPageProps = Schema.Struct({
  config: LetterchuteConfigSchema,
  message: Schema.optional(Schema.UndefinedOr(Schema.String)),
});
export type ErrorPageProps = typeof ErrorPageProps.Type;

export const ErrorPage = Html.component({
  name: "ErrorPage",
  props: ErrorPageProps,
  model: Schema.Struct({}),
  message: Schema.Never,
}).make({
  init: () => ({}),
  update: ($) => $.model,
  head: () => [
    Head.title("Error · Letterchute"),
    HtmlHead.lang("en"),
    HtmlHead.link({
      rel: "icon",
      type: "image/svg+xml",
      href: "/favicon.svg",
    }),
  ],
  view: (h) => {
    const props = h.props;
    const message =
      props.message && props.message.trim() !== ""
        ? props.message
        : "An unexpected error occurred while processing your request.";

    return renderPageShell(h, {
      config: props.config,
      content: h.section
        .class("card status-page")
        .children(
          h.span.class("status-code").children("Error"),
          h.h1("Something went wrong"),
          h.p(message),
          h.a.class("btn btn-primary").attr("href", "/").children("Back to Letterchute"),
        ),
    });
  },
});
