import { Head, UiSchema, type View } from "@effect/ui";
import { Html, HtmlHead } from "@effect/ui/html";
import { Schema } from "effect";
import { renderPageShell } from "./Html.js";
import { LetterchuteConfigSchema } from "./Schemas.js";

export const HomePageProps = Schema.Struct({
  config: LetterchuteConfigSchema,
  flash: Schema.optional(Schema.UndefinedOr(Schema.String)),
  error: Schema.optional(Schema.UndefinedOr(Schema.String)),
});
export type HomePageProps = typeof HomePageProps.Type;

export const HomePageModel = Schema.Struct({
  titleDraft: Schema.String,
  openFaqId: Schema.NullOr(Schema.String),
  flashDismissed: Schema.Boolean,
});
export type HomePageModel = typeof HomePageModel.Type;

export const HomePageMessage = UiSchema.TaggedEnum({
  UpdatedTitleDraft: { value: Schema.String },
  ToggledFaqItem: { id: Schema.String, open: Schema.Boolean },
  ClickedDismissFlash: {},
});
export type HomePageMessage = typeof HomePageMessage.Type;

export const HomePage = Html.component({
  name: "HomePage",
  props: HomePageProps,
  model: HomePageModel,
  message: HomePageMessage,
}).make({
  init: () => ({
    titleDraft: "",
    openFaqId: null,
    flashDismissed: false,
  }),
  update: ($, message) =>
    HomePageMessage.match(message, {
      UpdatedTitleDraft: ({ value }) => $.evolve({ titleDraft: value }),
      ToggledFaqItem: ({ id, open }) =>
        $.evolve({
          openFaqId: open ? id : $.model.openFaqId === id ? null : $.model.openFaqId,
        }),
      ClickedDismissFlash: () => $.evolve({ flashDismissed: true }),
    }),
  head: () => [
    Head.title("Letterchute — Turn email newsletters into clean Atom feeds"),
    HtmlHead.lang("en"),
    HtmlHead.meta({
      name: "description",
      content: "Turn email newsletters into clean Atom feeds with private inbox addresses.",
    }),
    HtmlHead.link({
      rel: "icon",
      type: "image/svg+xml",
      href: "/favicon.svg",
    }),
  ],
  view: (h, model) => {
    const props = h.props;
    const { config } = props;
    const maxKiB = Math.round(config.maxFeedBytes / 1024);
    const apiUrl = `${config.baseUrl}/api/feeds`;

    const faqItem = (
      id: string,
      question: string,
      body: ReadonlyArray<View.Input<HomePageMessage, never>>,
    ) =>
      h.details
        .class("faq-item")
        .open(model.openFaqId === id)
        .on("toggle", ({ open }) => HomePageMessage.ToggledFaqItem({ id, open }))
        .children(h.summary(question), h.div.class("faq-body").children(...body));

    return renderPageShell(h, {
      config,
      flash: model.flashDismissed ? undefined : props.flash,
      error: props.error,
      onDismissFlash: HomePageMessage.ClickedDismissFlash(),
      content: [
        h.section
          .class("hero")
          .children(
            h.h1("Turn email newsletters into clean Atom feeds."),
            h.p(
              "Keep your inbox calm and read every newsletter alongside your blogs in any RSS or Atom reader—with a private inbox address that stays separate from your feed URL.",
            ),
          ),
        h.section
          .class("card")
          .attr("aria-labelledby", "create-feed-heading")
          .children(
            h.h2.id("create-feed-heading").class("section-title").children("Create a feed"),
            h.form.attrs({ method: "post", action: "/feeds" }).children(
              h.div.class("field-group").children(
                h.label.attr("for", "feed-title").children("Newsletter or feed title"),
                h.div.class("inline-form").children(
                  h.input
                    .id("feed-title")
                    .attrs({
                      name: "title",
                      type: "text",
                      required: "",
                      maxlength: "200",
                      placeholder: "e.g. Stratechery, Morning Brew, Weekly Engineering",
                      autocomplete: "off",
                      autofocus: "",
                    })
                    .value(model.titleDraft)
                    .on("input", ({ value }) => HomePageMessage.UpdatedTitleDraft({ value })),
                  h.button.class("btn btn-primary").attr("type", "submit").children("Create feed"),
                ),
                h.p
                  .class("field-hint")
                  .children("No account required. You can rename it or add a custom icon later."),
              ),
            ),
          ),
        h.section
          .class("section")
          .attr("aria-labelledby", "how-it-works-heading")
          .children(
            h.h2.id("how-it-works-heading").class("section-title").children("How it works"),
            h.div
              .class("steps-grid")
              .children(
                h.div
                  .class("step-card")
                  .children(
                    h.span.class("step-num").children("1"),
                    h.h3("Create a feed"),
                    h.p(
                      "Name your feed to generate a dedicated inbox address and a separate Atom feed URL.",
                    ),
                  ),
                h.div
                  .class("step-card")
                  .children(
                    h.span.class("step-num").children("2"),
                    h.h3("Subscribe with your private inbox"),
                    h.p.children(
                      "Use the generated ",
                      h.code(`@${config.hostname}`),
                      " address when signing up for any newsletter.",
                    ),
                  ),
                h.div
                  .class("step-card")
                  .children(
                    h.span.class("step-num").children("3"),
                    h.h3("Read in any RSS/Atom reader"),
                    h.p(
                      "Paste the Atom URL into NetNewsWire, Feedbin, Miniflux, Reeder, or any standard reader.",
                    ),
                  ),
              ),
          ),
        h.section
          .class("section")
          .attr("aria-labelledby", "faq-heading")
          .children(
            h.h2.id("faq-heading").class("section-title").children("Frequently asked questions"),
            h.div
              .class("faq-list")
              .children(
                faqItem("how", "How does Letterchute work?", [
                  h.p(
                    "Letterchute listens for incoming emails sent to your unique inbox address, sanitizes and converts each message into an Atom entry, and serves it at your feed URL.",
                  ),
                ]),
                faqItem("privacy", "Why are my inbox address and Atom feed URL separate?", [
                  h.p(
                    "Unlike traditional newsletter bridges that reuse the same identifier for both email and feed URLs, Letterchute generates two independent random IDs. Sharing your Atom feed URL with a reader or friend never exposes your private inbox address, protecting it from unwanted emails.",
                  ),
                ]),
                faqItem("confirm", "How do I confirm a newsletter subscription?", [
                  h.p(
                    "Confirmation emails are delivered directly to your feed as regular entries. Open the confirmation entry in your reader or on your feed page and click the verification link.",
                  ),
                ]),
                faqItem("retention", "How long are entries retained?", [
                  config.retentionPolicy._tag === "All"
                    ? h.p("All entries are retained indefinitely until you delete the feed.")
                    : config.retentionPolicy._tag === "Quantity"
                      ? h.p.children(
                          "Up to ",
                          h.strong(`${String(config.retentionPolicy.maxEntries)} entries`),
                          " are kept per feed so readers remain fast and lightweight.",
                        )
                      : h.p.children(
                          "Entries are kept for up to ",
                          h.strong(`${String(config.retentionPolicy.days)} days`),
                          ", and each feed is trimmed to stay within ",
                          h.strong(`${String(maxKiB)} KiB`),
                          " so readers remain fast and lightweight.",
                        ),
                ]),
                faqItem("websub", "Does Letterchute support real-time updates (WebSub)?", [
                  h.p.children(
                    "Yes. Every Atom feed advertises a built-in WebSub hub via ",
                    h.code('<link rel="hub">'),
                    ", so compatible feed readers receive new newsletter issues immediately without waiting for polling.",
                  ),
                ]),
                faqItem("api", "Can I self-host Letterchute or create feeds via JSON API?", [
                  h.p(
                    "Yes—Letterchute is built for effortless self-hosting and exposes a clean JSON API for automation:",
                  ),
                  h.pre.children(
                    h.code(
                      `curl -X POST ${apiUrl} \\\n  -H "Content-Type: application/json" \\\n  -d '{"title":"My Newsletter"}'`,
                    ),
                  ),
                ]),
              ),
          ),
      ],
    });
  },
});
