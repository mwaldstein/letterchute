import { Context, Effect, Option } from "effect";
import { escapeXml } from "./AtomRenderer.js";
import type { StorageError } from "./Errors.js";

export const statusMetrics = {
  starts: { label: "Service starts", severity: "info" },
  messages: { label: "SMTP messages ingested", severity: "info" },
  deliveries: { label: "Feed entries delivered", severity: "info" },
  enclosures: { label: "Attachments stored", severity: "info" },
  rejected: { label: "Permanent SMTP rejection responses (5xx)", severity: "info" },
  deferred: { label: "Temporary SMTP failure responses (4xx)", severity: "info" },
  smtpDelivery: { label: "SMTP delivery failures", severity: "error" },
  smtpServer: { label: "SMTP server or socket errors", severity: "error" },
  tlsHandshake: { label: "SMTP TLS handshake failures", severity: "warning" },
  tlsCertificate: { label: "SMTP TLS certificate load or reload failures", severity: "error" },
  tlsExpired: { label: "SMTP TLS certificate has expired", severity: "error" },
  tlsExpiring: { label: "SMTP TLS certificate expires within 14 days", severity: "warning" },
  tlsReloads: { label: "SMTP TLS certificate reloads", severity: "info" },
  http: { label: "HTTP route failures", severity: "error" },
  retention: { label: "Retention cleanup failures", severity: "error" },
  maintenance: { label: "Attachment cleanup or delivery maintenance failures", severity: "warning" },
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

export class StatusFeed extends Context.Service<StatusFeed, {
  readonly token: string | undefined;
  readonly record: (counts: StatusCounts) => Effect.Effect<void, StorageError>;
  readonly read: (sinceDay: string) => Effect.Effect<{
    readonly firstDay: string | null;
    readonly rows: ReadonlyArray<StatusRow>;
  }, StorageError>;
}>()("@letterchute/core/StatusFeed") {}

// Telemetry must not turn an accepted delivery into a temporary SMTP failure.
export const recordStatus = (counts: StatusCounts) =>
  Effect.serviceOption(StatusFeed).pipe(
    Effect.flatMap((status) =>
      Option.isSome(status)
        ? status.value.record(counts).pipe(
            Effect.catch(() => Effect.logWarning("Could not record status feed metrics")),
          )
        : Effect.void,
    ),
  );

const dayMillis = 86_400_000;
export const statusFeedWindowStart = (now: Date): string =>
  new Date(now.getTime() - 30 * dayMillis).toISOString().slice(0, 10);

export const renderStatusFeed = (params: {
  readonly baseUrl: string;
  readonly now: Date;
  readonly firstDay: string | null;
  readonly rows: ReadonlyArray<StatusRow>;
}): string => {
  const { baseUrl, now, firstDay, rows } = params;
  const today = now.toISOString().slice(0, 10);
  const entries: Array<{ id: string; title: string; updated: string; summary: string }> = [];
  const metrics = Object.keys(statusMetrics) as StatusMetric[];
  const since = statusFeedWindowStart(now);
  if (firstDay !== null) {
    const first = Math.max(Date.parse(firstDay), Date.parse(since));
    for (let ms = Date.parse(today) - dayMillis; ms >= first; ms -= dayMillis) {
      const day = new Date(ms).toISOString().slice(0, 10);
      const daily = rows.filter((row) => row.day === day);
      const count = (metric: StatusMetric) => daily.find((row) => row.metric === metric)?.count ?? 0;
      const totals = (severity: "error" | "warning") =>
        metrics.filter((metric) => statusMetrics[metric].severity === severity)
          .reduce((total, metric) => total + count(metric), 0);
      entries.push({
        id: `daily:${day}`,
        title: `Daily status · ${day} (UTC)`,
        updated: new Date(ms + dayMillis).toISOString(),
        summary: [
          ...(day === firstDay ? ["Collection began during this UTC day."] : []),
          ...(daily.length === 0 ? ["No events recorded. This is not an uptime check."] : []),
          `Errors: ${totals("error")}`,
          `Warnings: ${totals("warning")}`,
          ...metrics.map((metric) => `${statusMetrics[metric].label}: ${count(metric)}`),
        ].join("\n"),
      });
    }
  }
  for (const row of rows) {
    const metric = statusMetrics[row.metric];
    if (!metric || metric.severity === "info") continue;
    const { severity, label } = metric;
    entries.push({
      id: `incident:${row.day}:${row.metric}`,
      title: `${severity === "error" ? "Error" : "Warning"} · ${label} · ${row.day} (UTC)`,
      updated: row.updatedAt,
      summary: `${row.count} occurrence${row.count === 1 ? "" : "s"} recorded on ${row.day} UTC. See service logs for diagnostics.`,
    });
  }
  entries.sort((a, b) => b.updated.localeCompare(a.updated) || a.id.localeCompare(b.id));
  return `<?xml version="1.0" encoding="utf-8"?>
<feed xmlns="http://www.w3.org/2005/Atom">
  <id>${escapeXml(baseUrl + "/status.xml")}</id>
  <title>Letterchute status</title>
  <link rel="self" href="${escapeXml(baseUrl + "/status.xml")}" />
  <updated>${entries[0]?.updated ?? rows.map((row) => row.updatedAt).sort().at(-1) ?? "2000-01-01T00:00:00.000Z"}</updated>
  <author><name>Letterchute</name></author>
${entries.map((entry) => `  <entry>
    <id>${escapeXml(baseUrl + "/status.xml#" + entry.id)}</id>
    <title>${escapeXml(entry.title)}</title>
    <updated>${entry.updated}</updated>
    <content type="text">${escapeXml(entry.summary)}</content>
  </entry>`).join("\n")}
</feed>
`;
};
