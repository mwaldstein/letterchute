import { Context, Effect, Option } from "effect";
import { escapeXml } from "./AtomRenderer.js";
import type { StorageError } from "./Errors.js";

export const statusMetrics = {
  messages: { label: "SMTP messages ingested", severity: "info" },
  deliveries: { label: "Feed entries delivered", severity: "info" },
  enclosures: { label: "Attachments stored", severity: "info" },
  rejected: { label: "Permanent SMTP rejection responses (5xx)", severity: "info" },
  deferred: { label: "Temporary SMTP failure responses (4xx)", severity: "info" },
  tlsClientIncompatible: { label: "Incompatible SMTP TLS client handshakes", severity: "info" },
  smtpThrottled: { label: "Temporarily throttled SMTP connections", severity: "info" },
  starts: { label: "Service starts", severity: "info" },
  tlsReloads: { label: "SMTP TLS certificate reloads", severity: "info" },
  smtpDelivery: { label: "SMTP delivery failures", severity: "error" },
  smtpServer: { label: "SMTP server or socket errors", severity: "error" },
  tlsCertificate: { label: "SMTP TLS certificate load or reload failures", severity: "error" },
  tlsExpired: { label: "SMTP TLS certificate has expired", severity: "error" },
  http: { label: "HTTP route failures", severity: "error" },
  retention: { label: "Retention cleanup failures", severity: "error" },
  tlsHandshake: { label: "SMTP TLS handshake failures", severity: "warning" },
  tlsExpiring: { label: "SMTP TLS certificate expires within 14 days", severity: "warning" },
  maintenance: {
    label: "Attachment cleanup or delivery maintenance failures",
    severity: "warning",
  },
  webSub: { label: "WebSub verification or delivery failures", severity: "warning" },
} as const;

export type StatusMetric = keyof typeof statusMetrics;
export type StatusCounts = Readonly<Partial<Record<StatusMetric, number>>>;

export interface StatusRow {
  readonly day: string;
  readonly metric: StatusMetric;
  readonly count: number;
  readonly updatedAt: string;
}

export class StatusFeed extends Context.Service<
  StatusFeed,
  {
    readonly token: string | undefined;
    readonly record: (counts: StatusCounts) => Effect.Effect<void, StorageError>;
    readonly read: (sinceDay: string) => Effect.Effect<
      {
        readonly firstDay: string | null;
        readonly rows: ReadonlyArray<StatusRow>;
      },
      StorageError
    >;
  }
>()("@letterchute/core/StatusFeed") {}

// Telemetry must not turn an accepted delivery into a temporary SMTP failure.
export const recordStatus = (counts: StatusCounts) =>
  Effect.serviceOption(StatusFeed).pipe(
    Effect.flatMap((status) =>
      Option.isSome(status)
        ? status.value
            .record(counts)
            .pipe(Effect.catch(() => Effect.logWarning("Could not record status feed metrics")))
        : Effect.void,
    ),
  );

const dayMillis = 86_400_000;
export const statusFeedWindowStart = (now: Date): string =>
  new Date(now.getTime() - 30 * dayMillis).toISOString().slice(0, 10);

const formatCount = (value: number): string => value.toLocaleString("en-US");

const renderMetricSection = (
  heading: string,
  columnHeading: string,
  items: ReadonlyArray<{ readonly label: string; readonly count: number }>,
): string => {
  const rowsHtml = items
    .map(({ label, count }) => {
      const formatted = formatCount(count);
      const countCell = count > 0 ? `<strong>${formatted}</strong>` : formatted;
      return `<tr><td style="padding:4px 8px">${escapeXml(label)}</td><td style="padding:4px 8px;text-align:right;white-space:nowrap">${countCell}</td></tr>`;
    })
    .join("");
  return `<h3>${escapeXml(heading)}</h3><table style="border-collapse:collapse;width:100%;max-width:36em"><thead><tr><th style="padding:4px 8px;text-align:left">${escapeXml(columnHeading)}</th><th style="padding:4px 8px;text-align:right;white-space:nowrap">Count</th></tr></thead><tbody>${rowsHtml}</tbody></table>`;
};

export const renderStatusFeed = (params: {
  readonly baseUrl: string;
  readonly now: Date;
  readonly firstDay: string | null;
  readonly rows: ReadonlyArray<StatusRow>;
}): string => {
  const { baseUrl, now, firstDay, rows } = params;
  const today = now.toISOString().slice(0, 10);
  const entries: Array<{ id: string; title: string; updated: string; contentHtml: string }> = [];
  const metrics = Object.keys(statusMetrics) as StatusMetric[];
  const metricsBySeverity = (severity: "info" | "error" | "warning") =>
    metrics.filter((metric) => statusMetrics[metric].severity === severity);
  const infoMetrics = metricsBySeverity("info");
  const errorMetrics = metricsBySeverity("error");
  const warningMetrics = metricsBySeverity("warning");
  const since = statusFeedWindowStart(now);
  if (firstDay !== null) {
    const first = Math.max(Date.parse(firstDay), Date.parse(since));
    for (let ms = Date.parse(today) - dayMillis; ms >= first; ms -= dayMillis) {
      const day = new Date(ms).toISOString().slice(0, 10);
      const daily = rows.filter((row) => row.day === day);
      const count = (metric: StatusMetric) =>
        daily.find((row) => row.metric === metric)?.count ?? 0;
      const toItems = (list: ReadonlyArray<StatusMetric>) =>
        list.map((metric) => ({ label: statusMetrics[metric].label, count: count(metric) }));
      const activeErrors = toItems(errorMetrics).filter((item) => item.count > 0);
      const activeWarnings = toItems(warningMetrics).filter((item) => item.count > 0);
      const errorTotal = activeErrors.reduce((total, item) => total + item.count, 0);
      const warningTotal = activeWarnings.reduce((total, item) => total + item.count, 0);
      const parts = [
        `<p><strong>Errors:</strong> ${formatCount(errorTotal)} · <strong>Warnings:</strong> ${formatCount(warningTotal)}</p>`,
        ...(day === firstDay ? ["<p><em>Collection began during this UTC day.</em></p>"] : []),
        ...(daily.length === 0
          ? ["<p><em>No events recorded. This is not an uptime check.</em></p>"]
          : []),
        ...(activeErrors.length > 0
          ? [renderMetricSection("Errors", "Category", activeErrors)]
          : []),
        ...(activeWarnings.length > 0
          ? [renderMetricSection("Warnings", "Category", activeWarnings)]
          : []),
        ...(daily.length > 0
          ? [renderMetricSection("Activity", "Metric", toItems(infoMetrics))]
          : []),
      ];
      entries.push({
        id: `daily:${day}`,
        title: `Daily status · ${day} (UTC)`,
        updated: new Date(ms + dayMillis).toISOString(),
        contentHtml: parts.join("\n"),
      });
    }
  }
  for (const row of rows) {
    const metric = statusMetrics[row.metric];
    if (!metric || metric.severity === "info" || row.count <= 0) continue;
    const { severity, label } = metric;
    entries.push({
      id: `incident:${row.day}:${row.metric}`,
      title: `${severity === "error" ? "Error" : "Warning"} · ${label} · ${row.day} (UTC)`,
      updated: row.updatedAt,
      contentHtml: `<p>${formatCount(row.count)} occurrence${row.count === 1 ? "" : "s"} recorded on ${escapeXml(row.day)} (UTC).</p>\n<p>See service logs for diagnostics.</p>`,
    });
  }
  entries.sort((a, b) => b.updated.localeCompare(a.updated) || a.id.localeCompare(b.id));
  return `<?xml version="1.0" encoding="utf-8"?>
<feed xmlns="http://www.w3.org/2005/Atom">
  <id>${escapeXml(baseUrl + "/status.xml")}</id>
  <title>Letterchute status</title>
  <link rel="self" href="${escapeXml(baseUrl + "/status.xml")}" />
  <updated>${
    entries[0]?.updated ??
    rows
      .map((row) => row.updatedAt)
      .toSorted()
      .at(-1) ??
    "2000-01-01T00:00:00.000Z"
  }</updated>
  <author><name>Letterchute</name></author>
${entries
  .map(
    (entry) => `  <entry>
    <id>${escapeXml(baseUrl + "/status.xml#" + entry.id)}</id>
    <title>${escapeXml(entry.title)}</title>
    <updated>${entry.updated}</updated>
    <content type="html">${escapeXml(entry.contentHtml)}</content>
  </entry>`,
  )
  .join("\n")}
</feed>
`;
};
