import { describe, expect, it } from "vitest";
import {
  defaultLetterchuteConfig,
  escapeXml,
  renderAtomFeed,
  type Feed,
  type FeedEntryWithEnclosures,
} from "@letterchute/core";

const baseConfig = defaultLetterchuteConfig({
  hostname: "feeds.example.com",
  baseUrl: "https://feeds.example.com",
  environment: "production",
});

const makeFeed = (overrides?: Partial<Feed>): Feed => ({
  id: 1,
  feedId: "feed12345678",
  inboxId: "inbox12345678",
  title: "Weekly Tech Digest",
  icon: null,
  emailIcon: "https://newsletter.example.org/favicon.ico",
  stripWrapperFormatting: true,
  fetchTrackingPixels: true,
  createdAt: "2026-01-15T10:00:00.000Z",
  ...overrides,
});

const makeEntry = (
  overrides?: Partial<FeedEntryWithEnclosures>,
): FeedEntryWithEnclosures => ({
  id: 10,
  publicId: "entryabcdef123456",
  feedDbId: 1,
  createdAt: "2026-02-01T12:30:00.000Z",
  author: "editor@newsletter.example.org",
  title: "Issue #42",
  content: "<p>Hello subscribers!</p>",
  rawContent: null,
  alternateFeedUrl: null,
  enclosures: [],
  ...overrides,
});

describe("AtomRenderer", () => {
  describe("escapeXml", () => {
    it("escapes all five XML special characters", () => {
      expect(escapeXml(`a & b < c > d "e" 'f'`)).toBe(
        "a &amp; b &lt; c &gt; d &quot;e&quot; &apos;f&apos;",
      );
    });

    it("returns plain strings unchanged", () => {
      expect(escapeXml("Hello world 123")).toBe("Hello world 123");
    });
  });

  describe("renderAtomFeed", () => {
    it("renders valid Atom 1.0 XML with self, hub, icon, updated, and title", () => {
      const feed = makeFeed({
        icon: "https://cdn.example.com/custom-icon.png",
        emailIcon: "https://newsletter.example.org/favicon.ico",
      });
      const entry = makeEntry();

      const xml = renderAtomFeed({
        feed,
        entries: [entry],
        config: baseConfig,
      });

      expect(xml).toContain('<?xml version="1.0" encoding="utf-8"?>');
      expect(xml).toContain('<feed xmlns="http://www.w3.org/2005/Atom">');
      expect(xml).toContain("<id>urn:atomize:feed:feed12345678</id>");
      expect(xml).toContain(
        '<link rel="self" href="https://feeds.example.com/feeds/feed12345678.xml" />',
      );
      expect(xml).toContain(
        '<link rel="hub" href="https://feeds.example.com/feeds/feed12345678/websub" />',
      );
      // Custom icon overrides emailIcon
      expect(xml).toContain(
        "<icon>https://cdn.example.com/custom-icon.png</icon>",
      );
      expect(xml).not.toContain("https://newsletter.example.org/favicon.ico");
      expect(xml).toContain("<updated>2026-02-01T12:30:00.000Z</updated>");
      expect(xml).toContain("<title>Weekly Tech Digest</title>");
      expect(xml).toContain("<id>urn:atomize:entry:entryabcdef123456</id>");
      expect(xml).toContain(
        '<link rel="alternate" type="text/html" href="https://feeds.example.com/feeds/feed12345678/entries/entryabcdef123456.html" />',
      );
      expect(xml).toContain("<published>2026-02-01T12:30:00.000Z</published>");
      expect(xml).toContain("<name>editor@newsletter.example.org</name>");
      expect(xml).toContain("<email>editor@newsletter.example.org</email>");
      expect(xml).toContain("<title>Issue #42</title>");
      expect(xml).toContain("</feed>");
    });

    it("falls back to emailIcon when custom icon is null and omits icon when both are null or blank", () => {
      const withEmailIcon = renderAtomFeed({
        feed: makeFeed({ icon: null, emailIcon: "https://sender.test/favicon.ico" }),
        entries: [],
        config: baseConfig,
      });
      expect(withEmailIcon).toContain("<icon>https://sender.test/favicon.ico</icon>");
      // Empty entries uses feed.createdAt as updated
      expect(withEmailIcon).toContain("<updated>2026-01-15T10:00:00.000Z</updated>");

      const withNoIcon = renderAtomFeed({
        feed: makeFeed({ icon: null, emailIcon: null }),
        entries: [],
        config: baseConfig,
      });
      expect(withNoIcon).not.toContain("<icon>");

      const withBlankIcon = renderAtomFeed({
        feed: makeFeed({ icon: "   ", emailIcon: "https://sender.test/favicon.ico" }),
        entries: [],
        config: baseConfig,
      });
      expect(withBlankIcon).not.toContain("<icon>");
    });

    it("uses fallback author name and noreply email when entry.author is null", () => {
      const xml = renderAtomFeed({
        feed: makeFeed(),
        entries: [makeEntry({ author: null })],
        config: baseConfig,
      });

      expect(xml).toContain("<name>Letterchute</name>");
      expect(xml).toContain("<email>noreply@feeds.example.com</email>");
    });

    it("escapes XML special characters in feed title, entry title, author, and content", () => {
      const feed = makeFeed({
        title: `News & "Views" <Daily> 'Edition'`,
        icon: "https://cdn.example.com/icon.png?a=1&b=2",
      });
      const entry = makeEntry({
        author: `Alice & "Bob" <team@example.com> 'Ops'`,
        title: `5 < 10 & "Quotes" > 'Single'`,
        content: `<p data-x="1" data-y='2'>Rock & Roll: 1 < 2 & 3 > 2</p>`,
      });

      const xml = renderAtomFeed({
        feed,
        entries: [entry],
        config: baseConfig,
      });

      expect(xml).toContain(
        "<title>News &amp; &quot;Views&quot; &lt;Daily&gt; &apos;Edition&apos;</title>",
      );
      expect(xml).toContain(
        "<icon>https://cdn.example.com/icon.png?a=1&amp;b=2</icon>",
      );
      expect(xml).toContain(
        "<name>Alice &amp; &quot;Bob&quot; &lt;team@example.com&gt; &apos;Ops&apos;</name>",
      );
      expect(xml).toContain(
        "<email>Alice &amp; &quot;Bob&quot; &lt;team@example.com&gt; &apos;Ops&apos;</email>",
      );
      expect(xml).toContain(
        "<title>5 &lt; 10 &amp; &quot;Quotes&quot; &gt; &apos;Single&apos;</title>",
      );
      expect(xml).toContain(
        "&lt;p data-x=&quot;1&quot; data-y=&apos;2&apos;&gt;Rock &amp; Roll: 1 &lt; 2 &amp; 3 &gt; 2&lt;/p&gt;",
      );
    });

    it("renders enclosures as <link rel=\"enclosure\" ... />", () => {
      const entry = makeEntry({
        enclosures: [
          {
            id: 1,
            publicId: "enc11111111",
            mimeType: "application/pdf",
            length: 4096,
            filename: "report.pdf",
          },
          {
            id: 2,
            publicId: "enc22222222",
            mimeType: "image/png",
            length: 1024,
            filename: "chart.png",
          },
        ],
      });

      const xml = renderAtomFeed({
        feed: makeFeed(),
        entries: [entry],
        config: baseConfig,
      });

      expect(xml).toContain(
        '<link rel="enclosure" type="application/pdf" length="4096" href="https://feeds.example.com/files/enc11111111/report.pdf" />',
      );
      expect(xml).toContain(
        '<link rel="enclosure" type="image/png" length="1024" href="https://feeds.example.com/files/enc22222222/chart.png" />',
      );
    });

    it("renders alternateFeedUrl notice when present and omits it when null", () => {
      const withAlt = renderAtomFeed({
        feed: makeFeed(),
        entries: [
          makeEntry({
            alternateFeedUrl: "https://news.example.com/feed.xml?format=atom&v=1",
          }),
        ],
        config: baseConfig,
      });

      expect(withAlt).toContain("Heads up: this newsletter already publishes a native feed at");
      expect(withAlt).toContain(
        "https://news.example.com/feed.xml?format=atom&amp;amp;v=1",
      );
      expect(withAlt).toContain("Letterchute feed settings");

      const withoutAlt = renderAtomFeed({
        feed: makeFeed(),
        entries: [makeEntry({ alternateFeedUrl: null })],
        config: baseConfig,
      });

      expect(withoutAlt).not.toContain(
        "Heads up: this newsletter already publishes a native feed at",
      );
      expect(withoutAlt).toContain("Letterchute feed settings");
    });
  });
});
