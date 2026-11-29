import {
  enclosureFileUrl,
  entryAlternateUrl,
  feedAtomUrl,
  feedSettingsUrl,
  feedWebSubUrl,
  type LetterchuteConfig,
  type Feed,
  type FeedEntryWithEnclosures,
} from "./Domain.js";

export const escapeXml = (value: string): string =>
  value
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;")
    .replaceAll("'", "&apos;");

export const renderAtomFeed = (params: {
  readonly feed: Feed;
  readonly entries: ReadonlyArray<FeedEntryWithEnclosures>;
  readonly config: Pick<LetterchuteConfig, "hostname" | "baseUrl">;
}): string => {
  const { feed, entries, config } = params;
  // Atom IDs are persistent reader identifiers. Keep the existing namespace after the rename.
  const selfUrl = feedAtomUrl(feed, config);
  const hubUrl = feedWebSubUrl(feed, config);
  const settingsUrl = feedSettingsUrl(feed, config);
  const icon = feed.icon ?? feed.emailIcon;
  const updated = entries[0]?.createdAt ?? feed.createdAt ?? "2000-01-01T00:00:00.000Z";

  const iconTag =
    icon !== null && icon.trim() !== ""
      ? `\n  <icon>${escapeXml(icon)}</icon>`
      : "";

  const entriesXml = entries
    .map((entry) => {
      const altUrl = entryAlternateUrl(feed, entry, config);
      const enclosuresXml = entry.enclosures
        .map(
          (enc) =>
            `\n    <link rel="enclosure" type="${escapeXml(enc.mimeType)}" length="${String(enc.length)}" href="${escapeXml(enclosureFileUrl(enc, config))}" />`,
        )
        .join("");

      const altFeedNotice =
        entry.alternateFeedUrl !== null
          ? `<p><small>Heads up: this newsletter already publishes a native feed at <a href="${escapeXml(entry.alternateFeedUrl)}">${escapeXml(entry.alternateFeedUrl)}</a>.</small></p>`
          : "";

      const footerHtml = `<hr />${altFeedNotice}<p><small><a href="${escapeXml(settingsUrl)}">Letterchute feed settings</a></small></p>`;
      const combinedHtml = `${entry.content}\n${footerHtml}`;
      const authorName = entry.author ?? "Letterchute";
      const authorEmail = entry.author ?? `noreply@${config.hostname}`;

      return `  <entry>
    <id>${escapeXml(entry.legacyAtomId ?? `urn:atomize:entry:${entry.publicId}`)}</id>
    <link rel="alternate" type="text/html" href="${escapeXml(altUrl)}" />${enclosuresXml}
    <published>${escapeXml(entry.createdAt)}</published>
    <updated>${escapeXml(entry.createdAt)}</updated>
    <author>
      <name>${escapeXml(authorName)}</name>
      <email>${escapeXml(authorEmail)}</email>
    </author>
    <title>${escapeXml(entry.title)}</title>
    <content type="html">${escapeXml(combinedHtml)}</content>
  </entry>`;
    })
    .join("\n");

  return `<?xml version="1.0" encoding="utf-8"?>
<feed xmlns="http://www.w3.org/2005/Atom">
  <id>${escapeXml(feed.legacyAtomId ?? `urn:atomize:feed:${feed.feedId}`)}</id>
  <link rel="self" href="${escapeXml(selfUrl)}" />
  <link rel="hub" href="${escapeXml(hubUrl)}" />${iconTag}
  <updated>${escapeXml(updated)}</updated>
  <title>${escapeXml(feed.title)}</title>
${entriesXml}
</feed>
`;
};
