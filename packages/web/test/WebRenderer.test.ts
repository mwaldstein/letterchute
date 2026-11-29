import {
  defaultLetterchuteConfig,
  type Feed,
  type FeedEntryWithEnclosures,
} from "@letterchute/core";
import { Locator, Scene } from "@effect/ui/testing";
import { Effect } from "effect";
import { describe, expect, it } from "vitest";
import {
  escapeHtml,
  FeedPage,
  HomePage,
  renderErrorPage,
  renderErrorPageEffect,
  renderFaviconSvg,
  renderFeedPage,
  renderFeedPageEffect,
  renderHomePage,
  renderHomePageEffect,
  renderNotFoundPage,
  renderNotFoundPageEffect,
} from "../src/index.js";

const config = defaultLetterchuteConfig({
  hostname: "news.example.com",
  baseUrl: "https://news.example.com",
  environment: "production",
});

const sampleFeed: Feed = {
  id: 1,
  feedId: "feedabcd12345678",
  inboxId: "inboxxyz87654321",
  title: "Weekly Systems Digest",
  icon: "https://example.com/icon.png",
  emailIcon: null,
  stripWrapperFormatting: true,
  fetchTrackingPixels: true,
  createdAt: "2026-11-28T12:00:00.000Z",
};

const sampleEntries: ReadonlyArray<FeedEntryWithEnclosures> = [
  {
    id: 10,
    publicId: "entry0001abcdef",
    feedDbId: 1,
    createdAt: "2026-11-28T13:30:00.000Z",
    author: "Alice <alice@example.com>",
    title: "Issue #42: Designing Resilient Queues",
    content: "<p>Hello world</p>",
    rawContent: "<!doctype html><html><body><p>Hello world</p></body></html>",
    alternateFeedUrl: null,
    enclosures: [
      {
        id: 1,
        publicId: "enc001",
        mimeType: "application/pdf",
        length: 12345,
        filename: "issue-42.pdf",
      },
    ],
  },
];

describe("@letterchute/web (@effect/ui SSR & components)", () => {
  it("escapes HTML special characters", () => {
    expect(escapeHtml(`<script>alert("1") & '2'</script>`)).toBe(
      "&lt;script&gt;alert(&quot;1&quot;) &amp; &#39;2&#39;&lt;/script&gt;",
    );
  });

  it("renders a valid SVG favicon", () => {
    const svg = renderFaviconSvg();
    expect(svg).toContain("<svg");
    expect(svg).toContain("</svg>");
    expect(svg).toContain("#d97706");
  });

  it("renders HomePage via @effect/ui HtmlServer with create form, steps, FAQ, serialized state, and escaped flash/error", async () => {
    const html = await Effect.runPromise(
      renderHomePageEffect({
        config,
        flash: `Feed <script>alert(1)</script> created!`,
        error: `Bad "input" <img src=x onerror=alert(1)>`,
      }),
    );

    expect(html.startsWith("<!doctype html>")).toBe(true);
    expect(html).toContain('<html lang="en" data-eui="lang">');
    expect(html).toContain('<script type="application/json" id="state">');
    expect(html).toContain('action="/feeds"');
    expect(html).toContain('name="title"');
    expect(html).toContain("news.example.com");
    expect(html).toContain("https://news.example.com/api/feeds");
    expect(html).toContain("&lt;script&gt;alert(1)&lt;/script&gt;");
    expect(html).not.toContain("<script>alert(1)</script>");
    expect(html).not.toContain("<img src=x onerror=alert(1)>");

    // Also verify sync convenience wrapper
    const syncHtml = renderHomePage({ config });
    expect(syncHtml.startsWith("<!doctype html>")).toBe(true);
  });

  it("renders FeedPage via @effect/ui HtmlServer with separate inbox address, Atom URL, entries, settings, and delete form", async () => {
    const html = await Effect.runPromise(
      renderFeedPageEffect({
        config,
        feed: sampleFeed,
        entries: sampleEntries,
      }),
    );

    expect(html.startsWith("<!doctype html>")).toBe(true);
    expect(html).toContain("<title data-eui>Weekly Systems Digest · Letterchute</title>");
    expect(html).toContain("inboxxyz87654321@news.example.com");
    expect(html).toContain("https://news.example.com/feeds/feedabcd12345678.xml");
    expect(html).toContain(
      "https://news.example.com/feeds/feedabcd12345678/entries/entry0001abcdef.html",
    );
    expect(html).toContain("Issue #42: Designing Resilient Queues");
    expect(html).toContain("1 attachment");
    expect(html).toContain('action="/feeds/feedabcd12345678/settings"');
    expect(html).toContain('action="/feeds/feedabcd12345678/delete"');
    expect(html).toContain('src="https://example.com/icon.png"');

    // Sync wrapper check
    const syncHtml = renderFeedPage({
      config,
      feed: sampleFeed,
      entries: [],
    });
    expect(syncHtml).toContain("No newsletter issues yet.");
    expect(syncHtml).toContain("inboxxyz87654321@news.example.com");
  });

  it("escapes XSS payloads in feed title, entry title, author, and rejects unsafe icon URLs", async () => {
    const xssFeed: Feed = {
      ...sampleFeed,
      title: `<script>alert(1)</script>`,
      icon: `javascript:alert(1)`,
      emailIcon: `javascript:alert(2)`,
    };
    const xssEntries: ReadonlyArray<FeedEntryWithEnclosures> = [
      {
        ...sampleEntries[0]!,
        title: `<script>alert(1)</script> Entry`,
        author: `<img src=x onerror=alert(1)>`,
      },
    ];

    const html = await Effect.runPromise(
      renderFeedPageEffect({
        config,
        feed: xssFeed,
        entries: xssEntries,
      }),
    );

    expect(html).not.toContain("<script>alert(1)</script>");
    expect(html).not.toContain("<img src=x onerror=alert(1)>");
    expect(html).not.toContain('src="javascript:alert(1)"');
    expect(html).toContain("&lt;script&gt;alert(1)&lt;/script&gt;");
  });

  it("renders 404 and error pages with proper escaping", async () => {
    const notFound = await Effect.runPromise(renderNotFoundPageEffect({ config }));
    expect(notFound.startsWith("<!doctype html>")).toBe(true);
    expect(notFound).toContain("404");
    expect(notFound).toContain("Page not found");
    expect(renderNotFoundPage({ config })).toContain("404");

    const errorHtml = await Effect.runPromise(
      renderErrorPageEffect({
        config,
        message: `<script>alert("boom")</script>`,
      }),
    );
    expect(errorHtml.startsWith("<!doctype html>")).toBe(true);
    expect(errorHtml).not.toContain('<script>alert("boom")</script>');
    expect(errorHtml).toContain('&lt;script&gt;alert("boom")&lt;/script&gt;');
    expect(renderErrorPage({ config })).toContain("Something went wrong");
  });

  it("drives FeedPage interactive state transitions with @effect/ui Scene (copy feedback & delete confirmation)", () => {
    Effect.gen(function* () {
      const s = yield* Scene.make(FeedPage, {
        config,
        feed: sampleFeed,
        entries: sampleEntries,
      });

      // Initially copy buttons show default labels and delete submit is disabled
      s.expect(Locator.testId("copy-inbox-btn"))
        .toHaveText("Copy email")
        .expect(Locator.testId("copy-feed-url-btn"))
        .toHaveText("Copy URL")
        .expect(Locator.testId("delete-submit-btn"))
        .toHaveAttribute("disabled");

      // Clicking copy inbox updates button text to Copied!
      s.click(Locator.testId("copy-inbox-btn"))
        .expect(Locator.testId("copy-inbox-btn"))
        .toHaveText("Copied!")
        .expect(Locator.testId("copy-feed-url-btn"))
        .toHaveText("Copy URL");

      // Typing a mismatched title shows validation message and keeps delete disabled
      s.fire(Locator.testId("delete-confirm-input"), "input", {
        value: "Wrong Title",
        checked: false,
        files: [],
        composing: false,
        inputType: "insertText",
        selectionStart: 11,
        selectionEnd: 11,
      })
        .expect(Locator.testId("delete-validation-msg"))
        .toHaveText("Title does not match exactly.")
        .expect(Locator.testId("delete-submit-btn"))
        .toHaveAttribute("disabled");

      // Typing the exact feed title clears validation error and enables delete button
      s.fire(Locator.testId("delete-confirm-input"), "input", {
        value: sampleFeed.title,
        checked: false,
        files: [],
        composing: false,
        inputType: "insertText",
        selectionStart: sampleFeed.title.length,
        selectionEnd: sampleFeed.title.length,
      })
        .expect(Locator.testId("delete-validation-msg"))
        .toHaveText("")
        .expect(Locator.testId("delete-submit-btn"))
        .toHaveAttribute("disabled", false);
    }).pipe(Effect.scoped, Effect.runSync);
  });

  it("drives HomePage interactive state transitions with @effect/ui Scene (title input & flash dismiss)", () => {
    Effect.gen(function* () {
      const s = yield* Scene.make(HomePage, {
        config,
        flash: "Feed deleted.",
      });

      s.expect(Locator.text("Feed deleted.")).toExist();
      s.click(Locator.attr("data-dismiss-alert"))
        .expect(Locator.text("Feed deleted."))
        .toBeAbsent();
    }).pipe(Effect.scoped, Effect.runSync);
  });
});
