# Atomize

**Turn email newsletters into clean Atom feeds — modular, Effect-TS native re-implementation of [Kill the Newsletter!](https://github.com/leafac/kill-the-newsletter).**

Built on **Effect v4** (`effect@4.1.7`), `@effect/sql-sqlite-node`, `@effect/platform-node`, and **`@effect/ui`**.

## Key Improvements Over Upstream

- **Modular Effect-TS Architecture**: Composable `Context.Service` + `Layer` packages — swap SQLite for Postgres, local disk for S3/R2, or SMTP for inbound webhooks without touching core domain logic.
- **Privacy by Design**: Separate `inboxId` (email address) and `feedId` (Atom feed URL) so sharing or leaking a feed URL does not expose your subscription email address.
- **SSRF-Hardened WebSub Hub**: Validates callback URLs with DNS resolution + IPv4/IPv6 CIDR filtering (blocks loopback, RFC 1918, cloud metadata `169.254.169.254`, ULA, link-local), HMAC-SHA256 signing, and automatic HTTP `410` unsubscription.
- **Native Feed Discovery**: Detects `<link rel="alternate" type="application/atom+xml">` in incoming newsletters and surfaces a notice in feed entries.
- **HTTP Caching**: Weak `ETag` + `If-None-Match` (`304 Not Modified`) and `Cache-Control` headers on Atom feeds and immutable enclosures.
- **Cutting-Edge UI**: Built with **`@effect/ui`** Elm-Architecture components and `HtmlServer.renderToHtml` SSR.
- **Decoupled Deployment**: No embedded Caddy or `root` requirement; standard HTTP + SMTP ports configurable via environment variables.

## Workspace Packages

| Package | Description |
|---|---|
| `@atomize/core` | Domain schemas, errors, `FeedRepository` & `EnclosureStorage` ports, `EmailIngestor` (`postal-mime` + `linkedom`), `AtomRenderer`, SSRF-safe `WebSubHub`, and `Retention` |
| `@atomize/sql-sqlite` | `@effect/sql-sqlite-node` migrations, `SqliteFeedRepositoryLive`, and `LocalFsEnclosureStorage` |
| `@atomize/smtp` | `Layer.scoped` wrapper around `smtp-server` feeding `EmailIngestor` |
| `@atomize/web` | `@effect/ui` components + `HtmlServer.renderToHtml` SSR UI |
| `@atomize/http` | Effect `HttpRouter` routes (JSON API, Atom XML, CSP-hardened entry HTML, WebSub hub, `/files/*`, Web UI) |
| `@atomize/app` | Composition root (`Config`, `Layer` wiring, HTTP + SMTP + Retention fibers) |

## Quick Start

```bash
pnpm install
pnpm typecheck
pnpm test
pnpm dev
```

### Docker / GHCR

Prebuilt multi-arch (`linux/amd64`, `linux/arm64`) images are published to GitHub Container Registry on pushes to `main` and `v*` tags:

```bash
docker run -d \
  --name atomize \
  -p 3000:3000 \
  -p 25:2525 \
  -v atomize-data:/data \
  -e ATOMIZE_HOSTNAME=news.example.com \
  -e ATOMIZE_BASE_URL=https://news.example.com \
  ghcr.io/<owner>/atomize:latest
```

### Environment Variables

| Variable | Default | Description |
|---|---|---|
| `ATOMIZE_HOSTNAME` | `localhost` | Inbound email domain (`<inboxId>@<hostname>`) |
| `ATOMIZE_BASE_URL` | `http://localhost:3000` | Public base URL for Atom links |
| `ATOMIZE_ENV` | `development` | `development` or `production` |
| `ATOMIZE_HTTP_HOST` | `0.0.0.0` | HTTP bind host |
| `ATOMIZE_HTTP_PORT` | `3000` | HTTP bind port |
| `ATOMIZE_SMTP_HOST` | `0.0.0.0` | SMTP bind host |
| `ATOMIZE_SMTP_PORT` | `2525` (`25` in prod) | SMTP bind port |
| `ATOMIZE_SMTP_TLS_KEY` | *(optional)* | Path to TLS private key for STARTTLS (auto-reloaded on renewal) |
| `ATOMIZE_SMTP_TLS_CERT` | *(optional)* | Path to TLS certificate for STARTTLS (auto-reloaded on renewal) |
| `ATOMIZE_DATA_DIR` | `./data` | SQLite database & enclosure directory |
| `ATOMIZE_MAX_FEED_BYTES` | `524288` (512 KiB) | Per-feed rolling size cap |
| `ATOMIZE_MAX_EMAIL_BYTES` | `524288` (512 KiB) | Max accepted SMTP message size |
| `ATOMIZE_RETENTION_MODE` | `duration` | Retention strategy: `duration`, `quantity`, or `all` |
| `ATOMIZE_RETENTION_DAYS` | `30` | Entry TTL in days (when `ATOMIZE_RETENTION_MODE=duration`) |
| `ATOMIZE_RETENTION_COUNT` | `50` | Max entries kept per feed (when `ATOMIZE_RETENTION_MODE=quantity`) |

## Importing Kill the Newsletter data

Atomize upgrades KTN 2.x databases with SQLite schema versions 1–9 through
the pinned KTN v2.1.3 migrations, then converts that schema to Atomize. The
schema version is SQLite's `PRAGMA user_version`, which is separate from the
KTN release number. The importer rejects newer schema versions until their
upstream migrations and conversion have been verified.

Stop KTN and take a consistent SQLite backup. Put a copy named
`kill-the-newsletter.db` and the associated `files/` directory in a separate
Atomize data directory before the first startup. Use
`ATOMIZE_RETENTION_MODE=all` for the rehearsal so you can compare the imported
history before applying a retention policy.

When updating the KTN baseline, append upstream schema migrations in version
order in [KtnMigrations.ts](packages/sql-sqlite/src/KtnMigrations.ts), update the
conversion for the new final schema, and extend the import test matrix.

## License

MIT — see [LICENSE](./LICENSE). Inspired by [Kill the Newsletter!](https://github.com/leafac/kill-the-newsletter) by Leandro Facchinetti.
