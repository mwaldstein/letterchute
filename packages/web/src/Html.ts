import type { LetterchuteConfig } from "@letterchute/core";
import type { View } from "@effect/ui";
import type { Html } from "@effect/ui/html";

export const escapeHtml = (value: string): string =>
  value
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;")
    .replaceAll("'", "&#39;");

export const safeHttpUrl = (value: string | null | undefined): string | null => {
  if (!value) return null;
  const trimmed = value.trim();
  if (trimmed === "") return null;
  try {
    const parsed = new URL(trimmed);
    if (parsed.protocol === "http:" || parsed.protocol === "https:") {
      return parsed.toString();
    }
    return null;
  } catch {
    return null;
  }
};

export const formatTimestamp = (iso: string): string => {
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) {
    return iso;
  }
  return date
    .toISOString()
    .replace("T", " ")
    .replace(/\.\d{3}Z$/, " UTC");
};

export const renderFaviconSvg = (): string =>
  `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 64 64" width="64" height="64" fill="none">
  <rect width="64" height="64" rx="16" fill="#d97706"/>
  <circle cx="20" cy="44" r="5" fill="#fffbeb"/>
  <path d="M18 31a15 15 0 0 1 15 15" stroke="#fffbeb" stroke-width="5" stroke-linecap="round"/>
  <path d="M18 19a27 27 0 0 1 27 27" stroke="#fffbeb" stroke-width="5" stroke-linecap="round"/>
  <circle cx="44" cy="20" r="4" fill="#fde68a"/>
</svg>`;

export const renderLogo = <Msg>(h: Html.H<Msg>) =>
  h.svg
    .class("brand-mark")
    .attrs({
      viewBox: "0 0 36 36",
      width: "32",
      height: "32",
      fill: "none",
      "aria-hidden": "true",
    })
    .children(
      h.rect.attrs({ width: "36", height: "36", rx: "9", fill: "var(--accent)" }),
      h.circle.attrs({ cx: "11.5", cy: "24.5", r: "2.75", fill: "#fffbeb" }),
      h.path.attrs({
        d: "M10.5 17.5a8 8 0 0 1 8 8",
        stroke: "#fffbeb",
        "stroke-width": "2.75",
        "stroke-linecap": "round",
      }),
      h.path.attrs({
        d: "M10.5 11a14.5 14.5 0 0 1 14.5 14.5",
        stroke: "#fffbeb",
        "stroke-width": "2.75",
        "stroke-linecap": "round",
      }),
      h.circle.attrs({ cx: "24.5", cy: "11.5", r: "2.25", fill: "#fde68a" }),
    );

export const renderPageShell = <Msg>(
  h: Html.H<Msg>,
  options: {
    readonly config: LetterchuteConfig;
    readonly flash?: string | undefined;
    readonly error?: string | undefined;
    readonly onDismissFlash?: NoInfer<Msg> | undefined;
    readonly content: View.Input<NoInfer<Msg>, never>;
  },
) => {
  const { config, flash, error, onDismissFlash, content } = options;

  const dismissButton =
    onDismissFlash !== undefined
      ? h.button
          .class("alert-dismiss")
          .attrs({
            type: "button",
            "aria-label": "Dismiss notice",
            "data-dismiss-alert": "",
          })
          .on("click", onDismissFlash)
          .children("×")
      : h.button
          .class("alert-dismiss")
          .attrs({
            type: "button",
            "aria-label": "Dismiss notice",
            "data-dismiss-alert": "",
          })
          .children("×");

  const flashBanner =
    flash && flash.trim() !== ""
      ? h.div
          .class("alert alert-flash")
          .attrs({ role: "status", "data-auto-dismiss": "" })
          .children(h.span(flash), dismissButton)
      : null;

  const errorBanner =
    error && error.trim() !== ""
      ? h.div.class("alert alert-error").attr("role", "alert").children(h.span(error))
      : null;

  return h.div
    .class("page-shell")
    .children(
      h.header
        .class("site-header")
        .children(
          h.div
            .class("container site-header-inner")
            .children(
              h.a.class("brand").attr("href", "/").children(renderLogo(h), h.span("Letterchute")),
              h.span
                .class("header-tagline")
                .children("Turn email newsletters into clean Atom feeds."),
            ),
        ),
      h.main.children(h.div.class("container").children(flashBanner, errorBanner, content)),
      h.footer
        .class("site-footer")
        .children(
          h.div
            .class("container site-footer-inner")
            .children(
              h.span.children(
                "Letterchute · Private newsletter-to-Atom bridge on ",
                h.code(config.hostname),
              ),
              h.span.children(h.a.attr("href", "/").children("Create a feed")),
            ),
        ),
    );
};
