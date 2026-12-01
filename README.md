# Letterchute

**Turn email newsletters into clean Atom feeds — modular, Effect-TS native re-implementation of [Kill the Newsletter!](https://github.com/leafac/kill-the-newsletter).**

Built on **Effect v4** (`effect@4.1.7`), `@effect/sql-sqlite-node`, `@effect/platform-node`, and **`@effect/ui`**.

## Key Improvements Over Upstream

- **Modular Effect-TS Architecture**: Composable `Context.Service` + `Layer` packages — swap SQLite for Postgres, local disk for S3/R2, or SMTP for inbound webhooks without touching core domain logic.
- **Privacy by Design**: Separate `inboxId` (email address) and `feedId` (Atom feed URL) so sharing or leaking a feed URL does not expose your subscription email address.
- **SSRF-Hardened WebSub Hub**: Validates callback URLs with DNS resolution + IPv4/IPv6 CIDR filtering (blocks loopback, RFC 1918, cloud metadata `169.254.169.254`, ULA, link-local), HMAC-SHA256 signing, and automatic HTTP `410` unsubscription.
- **Native Feed Discovery**: Detects `<link rel="alternate" type="application/atom+xml">` in incoming newsletters and surfaces a notice in feed entries.
- **HTTP Caching**: Weak `ETag` + `If-None-Match` (`304 Not Modified`) and `Cache-Control` headers on Atom feeds and immutable enclosures.
- **Cutting-Edge UI**: Built with **`@effect/ui`** Elm-Architecture components and `HtmlServer.renderToHtml` SSR.
- **Decoupled Deployment**: HTTP and SMTP ports are configurable. Letterchute can run as an unprivileged user behind a reverse proxy.

Letterchute intentionally requests newsletter open-tracking pixels from the
server when mail arrives. Publishers can register an open even when the feed
reader blocks images, which helps prevent automatic unsubscribes for inactivity.
This behavior is enabled by default and can be turned off in each feed’s settings.

## Workspace Packages

| Package                   | Description                                                                                                                                                               |
| ------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `@letterchute/core`       | Domain schemas, errors, `FeedRepository` & `EnclosureStorage` ports, `EmailIngestor` (`postal-mime` + `linkedom`), `AtomRenderer`, SSRF-safe `WebSubHub`, and `Retention` |
| `@letterchute/sql-sqlite` | `@effect/sql-sqlite-node` migrations, `SqliteFeedRepositoryLive`, and `LocalFsEnclosureStorage`                                                                           |
| `@letterchute/smtp`       | `Layer.scoped` wrapper around `smtp-server` feeding `EmailIngestor`                                                                                                       |
| `@letterchute/web`        | `@effect/ui` components + `HtmlServer.renderToHtml` SSR UI                                                                                                                |
| `@letterchute/http`       | Effect `HttpRouter` routes (JSON API, Atom XML, CSP-hardened entry HTML, WebSub hub, `/files/*`, Web UI)                                                                  |
| `@letterchute/app`        | Composition root (`Config`, `Layer` wiring, HTTP + SMTP + Retention fibers)                                                                                               |

## Quick Start

```bash
pnpm install
pnpm check
pnpm dev
```

### Docker / GHCR

Prebuilt Linux amd64 and arm64 images are published to GitHub Container
Registry. Use an exact version for deployment. A stable Git tag such as
`v0.2.0` publishes `0.2.0`, `0.2`, and `latest`. Builds from `main` publish
`main` and `sha-<commit>` for testing.

```bash
docker run -d \
  --name letterchute \
  -p 3000:3000 \
  -p 25:2525 \
  -v letterchute-data:/data \
  -e LETTERCHUTE_HOSTNAME=news.example.com \
  -e LETTERCHUTE_BASE_URL=https://news.example.com \
  ghcr.io/mwaldstein/letterchute:0.2.0
```

### Environment Variables

| Variable                        | Default                 | Description                                                            |
| ------------------------------- | ----------------------- | ---------------------------------------------------------------------- |
| `LETTERCHUTE_HOSTNAME`          | `localhost`             | Inbound email domain (`<inboxId>@<hostname>`)                          |
| `LETTERCHUTE_BASE_URL`          | `http://localhost:3000` | Public base URL for Atom links                                         |
| `LETTERCHUTE_ENV`               | `development`           | `development` or `production`                                          |
| `LETTERCHUTE_HTTP_HOST`         | `0.0.0.0`               | HTTP bind host                                                         |
| `LETTERCHUTE_HTTP_PORT`         | `3000`                  | HTTP bind port                                                         |
| `LETTERCHUTE_STATUS_FEED_TOKEN` | _(optional)_            | Password for Letterchute's Basic Auth on `/status.xml`                 |
| `LETTERCHUTE_SMTP_HOST`         | `0.0.0.0`               | SMTP bind host                                                         |
| `LETTERCHUTE_SMTP_PORT`         | `2525` (`25` in prod)   | SMTP bind port                                                         |
| `LETTERCHUTE_SMTP_TLS_KEY`      | _(optional)_            | Path to TLS private key for STARTTLS (auto-reloaded on renewal)        |
| `LETTERCHUTE_SMTP_TLS_CERT`     | _(optional)_            | Path to TLS certificate for STARTTLS (auto-reloaded on renewal)        |
| `LETTERCHUTE_DATA_DIR`          | `./data`                | SQLite database & enclosure directory                                  |
| `LETTERCHUTE_MAX_FEED_BYTES`    | `524288` (512 KiB)      | Per-feed rolling size cap                                              |
| `LETTERCHUTE_MAX_EMAIL_BYTES`   | `524288` (512 KiB)      | Max accepted SMTP message size                                         |
| `LETTERCHUTE_RETENTION_MODE`    | `duration`              | Retention strategy: `duration`, `quantity`, or `all`                   |
| `LETTERCHUTE_RETENTION_DAYS`    | `30`                    | Entry TTL in days (when `LETTERCHUTE_RETENTION_MODE=duration`)         |
| `LETTERCHUTE_RETENTION_COUNT`   | `50`                    | Max entries kept per feed (when `LETTERCHUTE_RETENTION_MODE=quantity`) |

Existing deployments can keep their `ATOMIZE_*` variables and `atomize.db`.
When both environment variable names are set, `LETTERCHUTE_*` takes precedence.
New databases use `letterchute.db`. Keep your public base URL and inbox domain
during the rename so existing feeds and subscriptions continue to work.

## Status feed

The Atom status feed is available at `/status.xml` by default. Leave
`LETTERCHUTE_STATUS_FEED_TOKEN` unset to let your reverse proxy handle
authentication or to share the feed publicly. If your proxy handles
authentication, include `/status.xml` in its access rules and restrict direct
access to Letterchute's HTTP port.

For Letterchute-managed authentication, set `LETTERCHUTE_STATUS_FEED_TOKEN`
to a random, URL-safe value of 32–128 characters. Subscribe over HTTPS using
HTTP Basic Auth with username `status` and the token as the password. The
proxy must allow the request through to Letterchute with its `Authorization`
header intact. Enter the token in the reader's credentials field.

The feed reports completed UTC days for the past 30 days, plus current and
recent incident entries. Repeated incidents in one UTC day update a single
entry per category. SQLite preserves counters across restarts. Statistics
include accepted messages, recipient deliveries, attachments, SMTP response
counts, service starts, and warnings and errors. SMTP rejection and deferral
counts represent 5xx and 4xx SMTP replies, so one message can account for
multiple replies. Pre-certificate TLS client incompatibilities (such as
unsupported protocol or cipher probes) and temporarily throttled connections
are recorded as daily activity counts, while TLS incidents cover unexpected
handshake failures, certificate load or reload failures, and expiration.

Entries contain aggregate counts and fixed descriptions. A quiet day can
also mean the service was offline, so keep an independent availability check
for outages.

## Importing Kill the Newsletter data

Letterchute upgrades KTN 2.x databases with SQLite schema versions 1–9 through
the pinned KTN v2.1.3 migrations, then converts that schema to Letterchute. The
schema version is SQLite's `PRAGMA user_version`, which is separate from the
KTN release number. The importer rejects newer schema versions until their
upstream migrations and conversion have been verified.

Stop KTN and take a consistent SQLite backup. Put a copy named
`kill-the-newsletter.db` and the associated `files/` directory in a separate
Letterchute data directory before the first startup. Startup snapshots the KTN
database, including committed WAL data, before migrating the copy. Keep the KTN
database and its enclosure tree together for rollback. Use
`LETTERCHUTE_RETENTION_MODE=all` for the rehearsal so you can compare the imported
history before applying a retention policy.

Imports preserve the original KTN Atom IDs for feeds and existing entries,
so readers can match issues they have already seen. Entries received by
Letterchute use the same ID format as other new entries. For a rehearsal that
used an older importer, start again from the KTN backup to capture the original
IDs.

When updating the KTN baseline, append upstream schema migrations in version
order in [KtnMigrations.ts](packages/sql-sqlite/src/KtnMigrations.ts), update the
conversion for the new final schema, and extend the import test matrix.

## Releasing

Update the workspace package versions and [changelog](./CHANGELOG.md), then
merge the changes to `main`. Create an annotated Git tag matching the package
version, such as `v0.2.0`, and push it. The tag workflow runs the tests, publishes
the multi-arch image, and attests the published digest. Once it passes, create a
GitHub Release from that existing tag using the changelog section and include
the verified image digest for deployments that pin by digest.

## License

MIT — see [LICENSE](./LICENSE). Inspired by [Kill the Newsletter!](https://github.com/leafac/kill-the-newsletter) by Leandro Facchinetti.
