# Changelog

## Unreleased

- Add an Atom status feed with daily SMTP summaries, grouped service incidents, and optional built-in Basic Auth.

## 0.1.0 (2026-11-29)

First public release of Letterchute, a self-hosted bridge from email newsletters to Atom feeds.

- Create a dedicated inbox for each newsletter and read issues in an Atom reader. Incoming mail supports HTML, inline images, and downloadable attachments.
- Deliver messages with attachments to all accepted inboxes in one transaction. Each recipient receives an entry linked to the same stored attachment.
- Import Kill the Newsletter 2.x databases with SQLite schema versions 1–9. The importer snapshots committed data, including WAL data, preserves existing feed and inbox identifiers, and retains the original Atom IDs for historical issues.
- Choose time-based, count-based, or unlimited entry retention. Use raw HTML when needed and control server-side open-tracking requests per feed.
- Serve Atom with conditional HTTP requests and signed WebSub notifications. Configure SMTP STARTTLS with automatic certificate reload.
- Run on Linux amd64 or arm64 using the published GHCR image.

For a KTN cutover, rehearse on a backup with `LETTERCHUTE_RETENTION_MODE=all` before applying a retention policy. Verify the deployment's HTTPS and SMTP paths before switching production traffic.
