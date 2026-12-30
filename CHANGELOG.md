# Changelog

All notable changes to this project are documented here. The format is based on
[Keep a Changelog](https://keepachangelog.com/en/1.1.0/), and this project aims to follow
[Semantic Versioning](https://semver.org/spec/v2.0.0.html) (pre-1.0: minor versions may
contain breaking changes).

## [Unreleased]
## [0.9.0] - 2026-12-29
### Fixed
- **Themed pages were never edge-cached** (regression in the unreleased custom-domains work). The middleware looked up the
  request's site on `context.request` after `handle()`, but a theme rewrite replaces `context.request`, so every themed page
  and `/llms.txt` lost its site tag and got `no-store`. Core routes (robots.txt, sitemaps) were unaffected. The original
  Request is now kept. Check: `scripts/cache-check.mjs` in the host (MISS then HIT on a plain second request).
- **Theme demos could not load plugin page assets** (the consent banner bundle answered 404). `demoGuard` now lets plugin GET
  routes through; plugin writes are still refused (405) and private plugin routes still need a session.
### Added
- `emdash-multisite/AuthLinks.astro`: the header component for the Sign in / Sign up / My account / Admin links (`authLinks: true`).
  Hosts used to copy it from a reference app.
- `emdash-multisite/llms`: `GET` for a public `/llms.txt` route served by the SEO plugin (one line per theme). See README "llms.txt"
  for the plugin patch it still needs.
- The `astro.config` snippet shows the `image.remotePatterns` every multi-site host needs for `<Image>` to resize CMS media.
- **Markdown for AI agents** (`emdash-multisite/markdown`). A request with `Accept: text/markdown` gets the page as Markdown
  (front matter, no nav/footer/scripts, absolute links) instead of HTML, for every site and theme, with no Cloudflare Pro
  plan. One call in the gateway: `withMarkdown(request, (r) => cache.fetch(r))`. The conversion runs after the edge cache,
  so only HTML is ever cached and a browser can never get a Markdown copy. HTML pages now send `Vary: Accept`. Failure
  falls back to the HTML. See README "Markdown for AI agents". The worker template and SETUP.md include the wiring.
  Optional `links` (extra `Link` headers on HTML pages) and `contentSignal` (a Content Signals line in robots.txt) help agents
  and scanners find the site's discovery files and its AI-use policy. Tables get a header separator row, nested lists keep their
  indentation, and "skip to content" links are dropped.
- **Custom domains** (#12). Owners connect `blog.acme.com` from the Sites tab; Cloudflare for SaaS issues the
  certificate. New `SitesConfig.domains` (`zoneId`, `target`, `perSite`, `paidOnly`) and the Worker secret
  `CF_SAAS_API_TOKEN`; without the token the feature is hidden. Rows live in the control plane's `options`
  (`multisite:host:<hostname>`), the cron activates and re-checks them, `site:url` follows the active domain, purge
  removes them. See README "Custom domains".
- `SitesConfig.primaryHosts`: extra hostnames that serve the primary site.
- **One public address per site**: with a live custom domain, the site's other hosts 301 to its main address for public
  pages and crawler files (admin, API and auth are never redirected). Owners pick the main address (`.../primary`).
- Domain screen: plan notice before the form, copy buttons, Cloudflare (DNS only) and bare-domain notes, an offer to
  connect the `www`/bare partner, plain-language DNS errors, domain status on the site card.
### Changed
- **Unknown hosts get a 404 instead of the primary site** (#15). Only the `wildcard` apex, `appUrl`'s host,
  `primaryHosts`, `hosts` entries mapped to the primary, localhost and `*.workers.dev` serve the control plane. A host
  that used to reach the primary through the fallback (another domain routed to the Worker, `a.b.<wildcard>`) now gets
  a `no-store` 404: add it to `primaryHosts` if that was intended.
- The site resolver and the edge cache share one host normalization (`normalizeHost`, now also dropping a trailing dot
  in `resolveSite`).

## [0.8.3] - 2026-11-25

### Fixed
- **Saving a plugin's settings did not refresh the cached public pages.** The edge-cache watcher knew the core admin
  settings routes but not plugin ones, so a settings change (for example the privacy plugin's banner config, which is
  in the cached HTML) could stay stale for up to an hour. Writes to a plugin's private admin route now purge the site.
  Page loads do not. Public plugin routes are still deliberately not watched.
- **Byline cache purges ran on EmDash 1.6.** The plugin declared `byline:afterSave` and `byline:afterDelete` without the `bylines:read` capability, so core skipped both hooks and byline edits did not purge cached pages. The capability is now declared.

## [0.8.2] - 2026-11-23

## [0.8.1] - 2026-11-23

### Added
- **French translation** (#3). New `locale` option in `SitesConfig` (`"en"` or `"fr"`), defaulting
  to the Astro/EmDash `i18n.defaultLocale`, then English. Build-time only, never read from the
  request. The console, account "Sites" tab, Fleet, the site admin page, status and handoff pages
  and API error messages follow it; `<html lang>` on the console and status pages follows it too.
  French catalog in `src/i18n-fr.ts`.

### Fixed
- **Compatible with EmDash 1.6.0.** Search on non-primary sites returned nothing: core builds the
  FTS table name at run time (`"_emdash_fts_" || c.slug`), and the rewrite now suffixes it. Per-site
  cache patch classifies the new 1.6 keys and handles the `getLocks()` helper, with the `.v2` lock names.
  The selfchecks cover both.
### Changed
- **User-facing strings moved to a catalog** (`src/i18n.ts`, English only), groundwork for
  translations (#3). Console, account "Sites" tab, Fleet, the site's admin page, status and
  handoff pages, sign-in links, the demo strip and the API error messages people read now go
  through `t(key, params)` / `tn(base, count)` with `{named}` placeholders. The console page
  embeds only the `console.*` messages as JSON for its client script. No visible change: the
  rendered text and HTML are the same. New self-check: `scripts/i18n.selfcheck.ts`.

### Added
- Shard pool plumbing (first step of #4): `SitesConfig.shards` lists extra D1 bindings, and
  the runtime keeps one inner dialect per binding, built on first use, selected per site by
  `shardOf`. No behaviour change: `shardOf` puts every site in the main database, so a
  declared pool is never opened. A site mapped to a binding missing from `shards` fails
  instead of falling back: that site's host answers 500 until the config or the site record is
  fixed. New `scripts/shards.selfcheck.ts`.

### Fixed
- Self-checks aligned with EmDash 1.4.0: dropped the dead taxonomy holder cache keys
  (`emdash:taxonomy-defs@2`, `emdash:taxonomy-names`, now the `:swr` variants), and the
  edge-cache settings-memo self-check now uses the current `emdash:site-settings:swr` key.
  No runtime change.
- EmDash 1.5.0 support: the cache tripwire failed the build on 11 cache keys new in
  1.5.0. All are classified site-independent in `SITE_INDEPENDENT_KEYS`: two per-row
  markers (`emdash:entryTitleField`, `emdash:foldedBylineFieldsVersion`), four object-cache
  internals (object cache stays unsupported), three co-editing keys (`emdash:rooms:*`,
  opt-in, off by default), the build-config plugin memo (`emdash:plugins`) and three
  browser-side admin keys (`emdash.admin.adminLayoutStores`, `emdash.blocks-field.*`).

## [0.8.0] - 2026-11-02

### Added
- **Host-aware edge cache.** Cloudflare Workers Cache keys entries by path, not hostname,
  and one Worker serves every tenant; a cached inner entrypoint folds the host into the
  cache key, with a default-deny response guard so only clean anonymous 200s are stored.
  Tagged `site:<slug>` for per-site purging. (`edge-cache` export + `scheduled`.)
- **Purge on edit.** Public content changes purge the site's cache immediately via the
  `site:<slug>` tag, instead of waiting for the TTL (1 hour + 1 day stale-while-revalidate).
- Pre-warming of a new site's cold public routes (including `/sitemap.xml`) at provisioning.
- SMTP provider config is inherited into tenants at provisioning.

### Changed
- Cache patcher classifies the EmDash 1.4.0 cache keys and the globalThis-cast holder shape.
- `site:url` and `emdash:site_title` are written at provisioning so plugins read them.

### Fixed
- Turnstile sign-up token read from the `x-captcha-response` header; removed a redundant
  verify in `guardSignup`.
- Cache-filling renders no longer serve a stale per-isolate site-settings memo after a purge.
- `/llms.txt` is themed instead of left unserved.

## [0.7.0] - 2026-11-01

First open-source release (MIT), published to npm as `emdash-multisite`.

### Added
- Published to npm with a `bin` scaffolder (`npx emdash-multisite setup`), copy-paste
  `templates/` (worker + wrangler + astro config snippets), `SETUP.md`, and an
  open-source `README.md`.
- Plan-driven per-site limits: `resolveLimits` prefers organization-metadata entitlements
  over the built-in `PLAN_LIMITS` map.
- Abuse controls: per-IP site-creation cap and a Turnstile sign-up check.
- Public search hides members-only and premium entries.

### Fixed
- Site owner is granted the Better Auth `admin` role on their new site.
- SQL rewrite round-trips the `$site` suffix through stored DDL and introspection params, so
  media-usage activation completes on every tenant (previously failed on non-primary sites).
- The "My sites" account tab shows a tenant notice instead of bouncing on a tenant host.

[Unreleased]: https://github.com/theweekendprojects/emdash-multisite/compare/v0.8.3...HEAD
[0.8.3]: https://github.com/theweekendprojects/emdash-multisite/compare/v0.8.2...v0.8.3
[0.8.2]: https://github.com/theweekendprojects/emdash-multisite/compare/v0.8.1...v0.8.2
[0.8.0]: https://github.com/theweekendprojects/emdash-multisite/compare/v0.7.0...v0.8.0
[0.7.0]: https://github.com/theweekendprojects/emdash-multisite/releases/tag/v0.7.0
