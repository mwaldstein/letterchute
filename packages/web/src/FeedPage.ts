import {
  entryAlternateUrl,
  feedAtomUrl,
  feedEmailAddress,
} from "@atomize/core";
import { Head, UiSchema } from "@effect/ui";
import { Html, HtmlHead } from "@effect/ui/html";
import { Schema } from "effect";
import { formatTimestamp, renderPageShell, safeHttpUrl } from "./Html.js";
import {
  AtomizeConfigSchema,
  FeedEntryWithEnclosuresSchema,
  FeedSchema,
} from "./Schemas.js";

export const FeedPageProps = Schema.Struct({
  config: AtomizeConfigSchema,
  feed: FeedSchema,
  entries: Schema.Array(FeedEntryWithEnclosuresSchema),
  flash: Schema.optional(Schema.UndefinedOr(Schema.String)),
  error: Schema.optional(Schema.UndefinedOr(Schema.String)),
});
export type FeedPageProps = typeof FeedPageProps.Type;

export const FeedPageModel = Schema.Struct({
  copiedTarget: Schema.NullOr(Schema.Literals(["inbox", "feedUrl"])),
  settingsTitle: Schema.String,
  settingsIcon: Schema.String,
  deleteConfirmation: Schema.String,
  flashDismissed: Schema.Boolean,
});
export type FeedPageModel = typeof FeedPageModel.Type;

export const FeedPageMessage = UiSchema.TaggedEnum({
  ClickedCopyInbox: {},
  ClickedCopyFeedUrl: {},
  ClearedCopiedNotice: {},
  UpdatedSettingsTitle: { value: Schema.String },
  UpdatedSettingsIcon: { value: Schema.String },
  UpdatedDeleteConfirmation: { value: Schema.String },
  ClickedDismissFlash: {},
});
export type FeedPageMessage = typeof FeedPageMessage.Type;

export const FeedPage = Html.component({
  name: "FeedPage",
  props: FeedPageProps,
  model: FeedPageModel,
  message: FeedPageMessage,
}).make({
  init: ({ props }) => ({
    copiedTarget: null,
    settingsTitle: props.feed.title,
    settingsIcon: props.feed.icon ?? "",
    deleteConfirmation: "",
    flashDismissed: false,
  }),
  update: ($, message) =>
    FeedPageMessage.match(message, {
      ClickedCopyInbox: () => $.evolve({ copiedTarget: "inbox" }),
      ClickedCopyFeedUrl: () => $.evolve({ copiedTarget: "feedUrl" }),
      ClearedCopiedNotice: () => $.evolve({ copiedTarget: null }),
      UpdatedSettingsTitle: ({ value }) => $.evolve({ settingsTitle: value }),
      UpdatedSettingsIcon: ({ value }) => $.evolve({ settingsIcon: value }),
      UpdatedDeleteConfirmation: ({ value }) =>
        $.evolve({ deleteConfirmation: value }),
      ClickedDismissFlash: () => $.evolve({ flashDismissed: true }),
    }),
  head: ({ props }) => [
    Head.title(`${props.feed.title} · Atomize`),
    HtmlHead.lang("en"),
    HtmlHead.meta({
      name: "description",
      content: `Manage Atomize feed "${props.feed.title}"`,
    }),
    HtmlHead.link({
      rel: "icon",
      type: "image/svg+xml",
      href: "/favicon.svg",
    }),
  ],
  view: (h, model) => {
    const props = h.props;
    const { config, feed, entries } = props;
    const emailAddress = feedEmailAddress(feed, config);
    const atomUrl = feedAtomUrl(feed, config);
    const effectiveIcon = safeHttpUrl(feed.icon) ?? safeHttpUrl(feed.emailIcon);
    const feedPathId = encodeURIComponent(feed.feedId);
    const deleteMatches = model.deleteConfirmation === feed.title;
    const deleteMismatchMsg =
      model.deleteConfirmation.length > 0 && !deleteMatches
        ? "Title does not match exactly."
        : "";

    const entriesContent =
      entries.length > 0
        ? h.ul.class("entries-list").children(
            ...entries.map((entry) => {
              const altUrl = entryAlternateUrl(feed, entry, config);
              const enclosureCount = entry.enclosures.length;
              return h.li.key(entry.publicId).class("entry-item").children(
                h.div.class("entry-main").children(
                  h.a.class("entry-title").attr("href", altUrl).children(entry.title),
                  h.div.class("entry-meta").children(
                    entry.author ? h.span(`From ${entry.author}`) : null,
                    h.time
                      .attr("datetime", entry.createdAt)
                      .children(formatTimestamp(entry.createdAt)),
                    enclosureCount > 0
                      ? h.span
                          .class("badge")
                          .children(
                            `${String(enclosureCount)} ${enclosureCount === 1 ? "attachment" : "attachments"}`,
                          )
                      : null,
                  ),
                ),
                h.a.class("btn btn-secondary").attr("href", altUrl).children("Read HTML"),
              );
            }),
          )
        : h.div.class("empty-state").children(
            h.p.children(h.strong("No newsletter issues yet.")),
            h.p.children(
              "Subscribe to a newsletter or send a test email to ",
              h.code(emailAddress),
              " and it will appear here and in your Atom feed within seconds.",
            ),
          );

    return renderPageShell(h, {
      config,
      flash: model.flashDismissed ? undefined : props.flash,
      error: props.error,
      onDismissFlash: FeedPageMessage.ClickedDismissFlash(),
      content: [
        h.div.class("feed-header").children(
          effectiveIcon
            ? h.img.class("feed-icon").attrs({
                src: effectiveIcon,
                alt: "",
                width: "52",
                height: "52",
              })
            : null,
          h.div.children(
            h.h1(feed.title),
            h.p.class("feed-meta").children(`Created ${formatTimestamp(feed.createdAt)}`),
          ),
        ),
        h.div.class("copy-grid").children(
          h.section
            .class("card")
            .attr("aria-labelledby", "inbox-heading")
            .children(
              h.div.class("copy-card-label").children(
                h.h2.id("inbox-heading").children("Newsletter Inbox Address"),
                h.span.class("badge").children("Private"),
              ),
              h.div.class("copy-row").children(
                h.div.class("copy-value").attr("title", emailAddress).children(emailAddress),
                h.div.class("copy-actions").children(
                  h.button
                    .class("btn btn-primary")
                    .attrs({
                      type: "button",
                      "data-copy": emailAddress,
                      "data-testid": "copy-inbox-btn",
                    })
                    .on("click", FeedPageMessage.ClickedCopyInbox())
                    .children(model.copiedTarget === "inbox" ? "Copied!" : "Copy email"),
                ),
              ),
              h.p
                .class("copy-note")
                .children(
                  "Use this address to subscribe to newsletters. It uses a separate ID from your Atom feed URL so sharing your feed never exposes your inbox.",
                ),
            ),
          h.section
            .class("card")
            .attr("aria-labelledby", "atom-heading")
            .children(
              h.div.class("copy-card-label").children(
                h.h2.id("atom-heading").children("Atom Feed URL"),
                h.span.class("badge").children("Atom 1.0 + WebSub"),
              ),
              h.div.class("copy-row").children(
                h.div.class("copy-value").attr("title", atomUrl).children(atomUrl),
                h.div.class("copy-actions").children(
                  h.button
                    .class("btn btn-primary")
                    .attrs({
                      type: "button",
                      "data-copy": atomUrl,
                      "data-testid": "copy-feed-url-btn",
                    })
                    .on("click", FeedPageMessage.ClickedCopyFeedUrl())
                    .children(model.copiedTarget === "feedUrl" ? "Copied!" : "Copy URL"),
                  h.a
                    .class("btn btn-secondary")
                    .attrs({
                      href: atomUrl,
                      target: "_blank",
                      rel: "noopener noreferrer",
                    })
                    .children("Open Atom XML"),
                ),
              ),
              h.p
                .class("copy-note")
                .children("Add this URL to your favorite RSS or Atom feed reader."),
            ),
        ),
        h.section
          .class("card section")
          .attr("aria-labelledby", "entries-heading")
          .children(
            h.h2
              .id("entries-heading")
              .class("section-title")
              .children(`Recent Entries (${String(entries.length)})`),
            entriesContent,
          ),
        h.section
          .class("card section")
          .attr("aria-labelledby", "settings-heading")
          .children(
            h.h2.id("settings-heading").class("section-title").children("Feed Settings"),
            h.form
              .attrs({ method: "post", action: `/feeds/${feedPathId}/settings` })
              .children(
                h.div.class("field-group").children(
                  h.label.attr("for", "settings-title").children("Feed title"),
                  h.input
                    .id("settings-title")
                    .attrs({
                      name: "title",
                      type: "text",
                      required: "",
                      maxlength: "200",
                    })
                    .value(model.settingsTitle)
                    .on("input", ({ value }) =>
                      FeedPageMessage.UpdatedSettingsTitle({ value }),
                    ),
                ),
                h.div.class("field-group").children(
                  h.label.attr("for", "settings-icon").children("Custom icon URL (optional)"),
                  h.input
                    .id("settings-icon")
                    .attrs({
                      name: "icon",
                      type: "url",
                      placeholder: "https://example.com/icon.png",
                    })
                    .value(model.settingsIcon)
                    .on("input", ({ value }) =>
                      FeedPageMessage.UpdatedSettingsIcon({ value }),
                    ),
                  h.p.class("field-hint").children(
                    "Leave blank to use an automatically inferred sender icon.",
                    feed.emailIcon && !feed.icon
                      ? [" Currently using inferred sender icon: ", h.code(feed.emailIcon), "."]
                      : null,
                  ),
                ),
                h.button
                  .class("btn btn-primary")
                  .attr("type", "submit")
                  .children("Save settings"),
              ),
          ),
        h.section
          .class("card section danger-card")
          .attr("aria-labelledby", "danger-heading")
          .children(
            h.h2.id("danger-heading").children("Danger Zone — Delete Feed"),
            h.p(
              "Deleting this feed permanently removes its inbox address, Atom feed, and all stored entries. This action cannot be undone.",
            ),
            h.form
              .attrs({
                method: "post",
                action: `/feeds/${feedPathId}/delete`,
                "data-delete-form": "",
                "data-expected-title": feed.title,
              })
              .children(
                h.div.class("field-group").children(
                  h.label.attr("for", "delete-confirm").children(
                    "Type ",
                    h.code(feed.title),
                    " to confirm",
                  ),
                  h.div.class("inline-form").children(
                    h.input
                      .id("delete-confirm")
                      .attrs({
                        name: "confirmTitle",
                        type: "text",
                        required: "",
                        autocomplete: "off",
                        placeholder: feed.title,
                        "data-delete-input": "",
                        "data-testid": "delete-confirm-input",
                      })
                      .value(model.deleteConfirmation)
                      .on("input", ({ value }) =>
                        FeedPageMessage.UpdatedDeleteConfirmation({ value }),
                      ),
                    h.button
                      .class("btn btn-danger")
                      .attrs({
                        type: "submit",
                        "data-delete-submit": "",
                        "data-testid": "delete-submit-btn",
                      })
                      .disabled(!deleteMatches)
                      .children("Delete feed"),
                  ),
                  h.p
                    .class("validation-msg")
                    .attrs({
                      "data-delete-validation": "",
                      "data-testid": "delete-validation-msg",
                      "aria-live": "polite",
                    })
                    .children(deleteMismatchMsg),
                ),
              ),
          ),
      ],
    });
  },
});
