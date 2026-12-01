import { describe, expect, it } from "vitest";
import { renderStatusFeed, type StatusRow } from "@letterchute/core";

const decodeXmlEntities = (value: string): string =>
  value
    .replaceAll("&lt;", "<")
    .replaceAll("&gt;", ">")
    .replaceAll("&quot;", '"')
    .replaceAll("&apos;", "'")
    .replaceAll("&amp;", "&");

const extractEntryContent = (xml: string, idSuffix: string): string => {
  const escapedSuffix = idSuffix.replaceAll(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const match = xml.match(
    new RegExp(
      `<id>[^<]*#${escapedSuffix}</id>[\\s\\S]*?<content type="html">([\\s\\S]*?)</content>`,
    ),
  );
  if (!match) {
    throw new Error(`Entry #${idSuffix} not found in XML`);
  }
  return decodeXmlEntities(match[1]!);
};

describe("StatusFeed", () => {
  it("renders a healthy daily status entry as structured HTML without zero-count error or warning sections", () => {
    const rows: StatusRow[] = [
      { day: "2026-11-29", metric: "starts", count: 1, updatedAt: "2026-11-29T19:00:00.000Z" },
      { day: "2026-11-29", metric: "rejected", count: 3, updatedAt: "2026-11-29T20:00:00.000Z" },
      { day: "2026-11-29", metric: "deferred", count: 1, updatedAt: "2026-11-29T21:00:00.000Z" },
      {
        day: "2026-11-29",
        metric: "tlsClientIncompatible",
        count: 12,
        updatedAt: "2026-11-29T21:30:00.000Z",
      },
      {
        day: "2026-11-29",
        metric: "smtpThrottled",
        count: 4,
        updatedAt: "2026-11-29T21:31:00.000Z",
      },
    ];

    const xml = renderStatusFeed({
      baseUrl: "https://feeds.example.com",
      now: new Date("2026-11-30T02:00:00.000Z"),
      firstDay: "2026-11-29",
      rows,
    });

    expect(xml).toContain('<content type="html">');
    expect(xml).not.toContain('<content type="text">');
    expect(xml).not.toContain("incident:2026-11-29:tlsClientIncompatible");
    expect(xml).not.toContain("incident:2026-11-29:smtpThrottled");

    const html = extractEntryContent(xml, "daily:2026-11-29");
    expect(html).toContain("<p><strong>Errors:</strong> 0 · <strong>Warnings:</strong> 0</p>");
    expect(html).toContain("<p><em>Collection began during this UTC day.</em></p>");
    expect(html).toContain("<h3>Activity</h3>");
    expect(html).not.toContain("<h3>Errors</h3>");
    expect(html).not.toContain("<h3>Warnings</h3>");
    expect(html).not.toContain("SMTP delivery failures");
    expect(html).not.toContain("SMTP TLS handshake failures");
    expect(html).toContain(">Permanent SMTP rejection responses (5xx)</td>");
    expect(html).toContain("><strong>3</strong></td>");
    expect(html).toContain(">Temporary SMTP failure responses (4xx)</td>");
    expect(html).toContain(">Incompatible SMTP TLS client handshakes</td>");
    expect(html).toContain("><strong>12</strong></td>");
    expect(html).toContain(">Temporarily throttled SMTP connections</td>");
    expect(html).toContain("><strong>4</strong></td>");
    expect(html).toContain(">Service starts</td>");
    expect(html).toContain(">SMTP messages ingested</td>");
    expect(html).toContain(">0</td>");
  });

  it("renders non-zero error and warning breakdowns before activity and formats large counts", () => {
    const rows: StatusRow[] = [
      { day: "2026-11-29", metric: "messages", count: 1234, updatedAt: "2026-11-29T22:00:00.000Z" },
      {
        day: "2026-11-29",
        metric: "smtpDelivery",
        count: 2,
        updatedAt: "2026-11-29T22:00:00.000Z",
      },
      { day: "2026-11-29", metric: "http", count: 1, updatedAt: "2026-11-29T22:30:00.000Z" },
      {
        day: "2026-11-29",
        metric: "tlsHandshake",
        count: 4,
        updatedAt: "2026-11-29T23:00:00.000Z",
      },
    ];

    const xml = renderStatusFeed({
      baseUrl: "https://feeds.example.com",
      now: new Date("2026-11-30T02:00:00.000Z"),
      firstDay: "2026-11-20",
      rows,
    });

    const html = extractEntryContent(xml, "daily:2026-11-29");
    expect(html).toContain("<p><strong>Errors:</strong> 3 · <strong>Warnings:</strong> 4</p>");
    expect(html).not.toContain("Collection began during this UTC day.");

    const errorsIndex = html.indexOf("<h3>Errors</h3>");
    const warningsIndex = html.indexOf("<h3>Warnings</h3>");
    const activityIndex = html.indexOf("<h3>Activity</h3>");
    expect(errorsIndex).toBeGreaterThan(-1);
    expect(warningsIndex).toBeGreaterThan(errorsIndex);
    expect(activityIndex).toBeGreaterThan(warningsIndex);

    expect(html).toContain(">SMTP delivery failures</td>");
    expect(html).toContain(">HTTP route failures</td>");
    expect(html).not.toContain("Retention cleanup failures");
    expect(html).toContain(">SMTP TLS handshake failures</td>");
    expect(html).not.toContain("WebSub verification or delivery failures");
    expect(html).toContain("><strong>1,234</strong></td>");
  });

  it("renders a concise quiet-day notice without empty metric tables", () => {
    const xml = renderStatusFeed({
      baseUrl: "https://feeds.example.com",
      now: new Date("2026-11-30T02:00:00.000Z"),
      firstDay: "2026-11-28",
      rows: [
        { day: "2026-11-28", metric: "starts", count: 1, updatedAt: "2026-11-28T10:00:00.000Z" },
      ],
    });

    const quietHtml = extractEntryContent(xml, "daily:2026-11-29");
    expect(quietHtml).toContain("<p><strong>Errors:</strong> 0 · <strong>Warnings:</strong> 0</p>");
    expect(quietHtml).toContain("<p><em>No events recorded. This is not an uptime check.</em></p>");
    expect(quietHtml).not.toContain("<h3>Activity</h3>");
    expect(quietHtml).not.toContain("<h3>Errors</h3>");
    expect(quietHtml).not.toContain("<h3>Warnings</h3>");
  });

  it("renders incident entries as HTML paragraphs with singular and plural counts", () => {
    const rows: StatusRow[] = [
      {
        day: "2026-11-30",
        metric: "tlsHandshake",
        count: 1,
        updatedAt: "2026-11-30T01:00:00.000Z",
      },
      {
        day: "2026-11-30",
        metric: "tlsCertificate",
        count: 2,
        updatedAt: "2026-11-30T01:30:00.000Z",
      },
    ];

    const xml = renderStatusFeed({
      baseUrl: "https://feeds.example.com",
      now: new Date("2026-11-30T02:00:00.000Z"),
      firstDay: "2026-11-30",
      rows,
    });

    expect(extractEntryContent(xml, "incident:2026-11-30:tlsHandshake")).toBe(
      "<p>1 occurrence recorded on 2026-11-30 (UTC).</p>\n<p>See service logs for diagnostics.</p>",
    );
    expect(extractEntryContent(xml, "incident:2026-11-30:tlsCertificate")).toBe(
      "<p>2 occurrences recorded on 2026-11-30 (UTC).</p>\n<p>See service logs for diagnostics.</p>",
    );
  });
});
