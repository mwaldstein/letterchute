# Changelog

## Unreleased

## 0.3.1 (2026-12-24)

- Preserve text alignment when stripping email wrapper formatting, so outer centering no longer applies to left-aligned body text and intentionally aligned cells stay aligned, including in readers such as FreshRSS that drop inline styles. Existing entries keep their stored HTML.

## 0.3.0 (2026-12-03)

- Format `/status.xml` daily summaries and incident entries as structured HTML tables and paragraphs, hiding zero-count error and warning sections.
- Record pre-certificate SMTP TLS client incompatibilities (such as unsupported protocol or cipher probes) as daily status activity instead of TLS warning incidents, include the remote client IP in SMTP TLS error logs, and deduplicate repeated error events from a single failed STARTTLS handshake.
- Throttle repeated incompatible SMTP TLS probe bursts and excessive per-IP concurrent connections with temporary `421` responses, while never throttling client certificate alerts and automatically suspending TLS probe cooldowns when the active certificate is expired or nearing expiration.
- Upgrade Effect to `4.2.0` and migrate `@letterchute/web` from the `@effect/ui` preview package to core `effect/ui`, eliminate nested `Effect.run*` calls outside the single `NodeRuntime.runMain` entrypoint, and add Effect v4 language-service diagnostics, `oxlint`, and `oxfmt` checks.

## 0.2.0 (2026-11-29)

- Subscribe to `/status.xml` for daily UTC summaries of SMTP ingestion, deliveries, rejected and deferred replies, warnings, and errors.
- See grouped incidents for SMTP TLS handshake failures, certificate reload failures and expiration, and other service errors. Status counters persist in SQLite across restarts.
- Use reverse-proxy authentication or set `LETTERCHUTE_STATUS_FEED_TOKEN` for built-in Basic Auth. The feed is available by default.

## 0.1.0 (2026-11-29)

First public release of Letterchute, a self-hosted bridge from email newsletters to Atom feeds.

- Create a dedicated inbox for each newsletter and read issues in an Atom reader. Incoming mail supports HTML, inline images, and downloadable attachments.
- Deliver messages with attachments to all accepted inboxes in one transaction. Each recipient receives an entry linked to the same stored attachment.
- Import Kill the Newsletter 2.x databases with SQLite schema versions 1–9. The importer snapshots committed data, including WAL data, preserves existing feed and inbox identifiers, and retains the original Atom IDs for historical issues.
- Choose time-based, count-based, or unlimited entry retention. Use raw HTML when needed and control server-side open-tracking requests per feed.
- Serve Atom with conditional HTTP requests and signed WebSub notifications. Configure SMTP STARTTLS with automatic certificate reload.
- Run on Linux amd64 or arm64 using the published GHCR image.

For a KTN cutover, rehearse on a backup with `LETTERCHUTE_RETENTION_MODE=all` before applying a retention policy. Verify the deployment's HTTPS and SMTP paths before switching production traffic.
