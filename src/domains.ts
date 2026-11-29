/**
 * Custom domains: an owner connects `blog.acme.com` to their site.
 *
 * Cloudflare for SaaS does the certificate and the routing (the customer's CNAME points at the zone's fallback origin, `*\/*`
 * routes it to this Worker); this module keeps the host -> site rows on the control plane, talks to the Custom Hostnames API,
 * and keeps `site:url` and the edge cache in step. A host is served only while Cloudflare reports it active, and only TXT
 * validation is used, so a dangling CNAME alone never lets another tenant claim a domain.
 *
 * Needs `SitesConfig.domains` and a `CF_SAAS_API_TOKEN` Worker secret (Custom Hostnames edit on that zone only). Without the
 * token the feature is off (`domainsEnabled`), so a host can ship the config before the Cloudflare setup is done.
 *
 * ponytail: rows live in `options` and a site's domains are found with a prefix scan. Fine for hundreds of domains; past a few
 * thousand, move them to a table with an index on the site.
 */
import { sql } from "kysely";
import { runAsSite } from "./dialect.ts";
import { purgeSiteCache } from "./edge-cache.ts";
import { log } from "./log.ts";
import { platformEnv } from "./platform-env.ts";
import { controlDb, readActivePlan, readOrgs } from "./registry.ts";
import { HOST_KEY_PREFIX, canonicalHost, customHostProblem, domainFromCloudflare, type DomainRow } from "./rules.ts";
import { scopeState } from "./scope.ts";
import { customHostMap, normalizeHost, siteUrl, type SitesConfig } from "./sites.ts";
import { t } from "./i18n.ts";

type Domains = NonNullable<SitesConfig["domains"]>;
const parse = (s: string | undefined): DomainRow | null => {
	try {
		return s ? (JSON.parse(s) as DomainRow) : null;
	} catch {
		return null;
	}
};

async function token(): Promise<string | null> {
	const v = (await platformEnv())?.CF_SAAS_API_TOKEN;
	return typeof v === "string" && v.length > 0 ? v : null;
}

/** Is the feature usable: configured AND the API token is set. */
export async function domainsEnabled(c: SitesConfig): Promise<boolean> {
	return !!c.domains && !!(await token());
}

// ---- Cloudflare Custom Hostnames API -------------------------------------------------------------------------------------

async function cf(d: Domains, method: string, path = "", body?: unknown): Promise<{ ok: boolean; status: number; result: unknown; error?: string }> {
	const key = await token();
	if (!key) return { ok: false, status: 503, result: null, error: "CF_SAAS_API_TOKEN is not set" };
	try {
		const res = await fetch(`https://api.cloudflare.com/client/v4/zones/${d.zoneId}/custom_hostnames${path}`, {
			method,
			headers: { authorization: `Bearer ${key}`, "content-type": "application/json" },
			...(body ? { body: JSON.stringify(body) } : {}),
		});
		const json = (await res.json().catch(() => null)) as { success?: boolean; result?: unknown; errors?: Array<{ message?: string }> } | null;
		return { ok: res.ok && json?.success === true, status: res.status, result: json?.result ?? null, error: json?.errors?.[0]?.message };
	} catch (error) {
		// Network failure: answer like any other provider error instead of a raw 500.
		return { ok: false, status: 502, result: null, error: String((error as Error)?.message ?? error) };
	}
}

// ---- rows on the control plane ---------------------------------------------------------------------------------------------

async function readRow(host: string): Promise<DomainRow | null> {
	const db = controlDb();
	const r = await runAsSite(scopeState().primary, () => sql<{ value: string }>`SELECT value FROM options WHERE name = ${HOST_KEY_PREFIX + host}`.execute(db));
	return parse(r.rows[0]?.value);
}

async function writeRow(host: string, row: DomainRow): Promise<void> {
	const db = controlDb();
	await runAsSite(scopeState().primary, () =>
		sql`INSERT INTO options (name, value) VALUES (${HOST_KEY_PREFIX + host}, ${JSON.stringify(row)})
			ON CONFLICT(name) DO UPDATE SET value = excluded.value`.execute(db),
	);
	remember(host, row.status === "active" ? row.site : null);
	canonicalMemo().clear();
}

async function deleteRow(host: string): Promise<void> {
	const db = controlDb();
	await runAsSite(scopeState().primary, () => sql`DELETE FROM options WHERE name = ${HOST_KEY_PREFIX + host}`.execute(db));
	remember(host, null);
	canonicalMemo().clear();
}

/** Every connected domain (any site), host -> row. */
export async function allDomains(): Promise<Map<string, DomainRow>> {
	const db = controlDb();
	const r = await runAsSite(scopeState().primary, () =>
		sql<{ name: string; value: string }>`SELECT name, value FROM options WHERE name LIKE ${`${HOST_KEY_PREFIX}%`}`.execute(db),
	);
	const out = new Map<string, DomainRow>();
	for (const row of r.rows) {
		const v = parse(row.value);
		if (v) out.set(row.name.slice(HOST_KEY_PREFIX.length), v);
	}
	return out;
}

export async function siteDomains(site: string): Promise<Array<[string, DomainRow]>> {
	return [...(await allDomains())].filter(([, d]) => d.site === site);
}

// ---- request path ------------------------------------------------------------------------------------------------------------

const LOOKUP = Symbol.for("emdash-multisite:host-lookup");
const HIT_TTL_MS = 60_000;
const MISS_TTL_MS = 10_000;
type LookupMemo = Map<string, { site: string | null; expires: number }>;
const lookupMemo = (): LookupMemo => ((globalThis as Record<symbol, unknown>)[LOOKUP] ??= new Map()) as LookupMemo;

function remember(host: string, site: string | null, ttl = site ? HIT_TTL_MS : MISS_TTL_MS): void {
	const memo = lookupMemo();
	if (memo.size > 2000) memo.clear();
	memo.set(host, { site, expires: Date.now() + ttl });
	if (site) customHostMap().set(host, site);
	else customHostMap().delete(host);
}

/**
 * The site an unconfigured host belongs to, or null (the middleware then answers 404). One indexed read per host per minute per
 * isolate (10 s for a miss). Only hosts registered with Cloudflare reach the Worker, so misses cannot be farmed. `fresh` (a render
 * that fills the edge cache) skips the memo.
 */
export async function lookupHost(hostname: string, fresh = false): Promise<string | null> {
	const host = normalizeHost(hostname);
	const hit = lookupMemo().get(host);
	if (!fresh && hit && hit.expires > Date.now()) return hit.site;
	try {
		const row = await readRow(host);
		const site = row?.status === "active" ? row.site : null;
		remember(host, site);
		return site;
	} catch {
		return null;
	}
}

// ---- canonical address ---------------------------------------------------------------------------------------------------

const CANONICAL = Symbol.for("emdash-multisite:canonical-host");
type CanonicalMemo = Map<string, { host: string | null; expires: number }>;
const canonicalMemo = (): CanonicalMemo => ((globalThis as Record<symbol, unknown>)[CANONICAL] ??= new Map()) as CanonicalMemo;

/**
 * The custom host a site's public pages live on, or null (no active domain). Asked on every public tenant request of a deploy with
 * `domains` configured, so it is memoised per isolate for a minute (one prefix scan per site per minute); writes in this isolate
 * drop the memo. `fresh` (a render that fills the edge cache) reads it again.
 */
export async function canonicalHostOf(site: string, fresh = false): Promise<string | null> {
	const memo = canonicalMemo();
	const hit = memo.get(site);
	if (!fresh && hit && hit.expires > Date.now()) return hit.host;
	try {
		const host = canonicalHost(await siteDomains(site));
		if (memo.size > 2000) memo.clear();
		memo.set(site, { host, expires: Date.now() + HIT_TTL_MS });
		return host;
	} catch {
		return null;
	}
}

/** The site's public address: its oldest active custom domain, else `siteUrl`. */
export async function publicUrl(site: string, c: SitesConfig, domains?: Map<string, DomainRow>): Promise<string | null> {
	const rows = domains ? [...domains].filter(([, d]) => d.site === site) : await siteDomains(site);
	const host = canonicalHost(rows);
	return host ? `https://${host}` : siteUrl(site, c);
}

/**
 * Point the tenant's `site:url` (sitemap, robots, llms.txt, SEO, plugins) at its public address, and drop its cached pages.
 * ponytail: core's per-isolate site-settings memo and the plugin `ctx.site.url` snapshot are not dropped here (they are per site
 * and this runs in a control-plane request). Cached public pages refill with the new value (fills drop the memo); signed-in
 * renders and plugin contexts can show the old origin until the isolate recycles.
 */
async function syncCanonical(site: string, c: SitesConfig): Promise<void> {
	const url = await publicUrl(site, c);
	if (url) {
		const db = controlDb();
		await runAsSite(site, () =>
			sql`INSERT INTO options (name, value) VALUES ('site:url', ${JSON.stringify(url)}) ON CONFLICT(name) DO UPDATE SET value = excluded.value`.execute(db),
		);
	}
	await purgeSiteCache(site);
}

// ---- owner actions ---------------------------------------------------------------------------------------------------------

const TAKEOVER_AFTER_MS = 24 * 3_600_000;
const notFound = (r: { status: number; error?: string }) => r.status === 404 || /not found|does not exist/i.test(r.error ?? "");

export type DomainResult = { ok: true; host: string; row: DomainRow } | { ok: false; status: number; code: string; message: string };
const fail = (status: number, code: string, message: string): DomainResult => ({ ok: false, status, code, message });

/** Connect a domain to `site`: validate, check uniqueness and the limit, register it with Cloudflare, store it as pending. */
export async function addDomain(site: string, input: unknown, c: SitesConfig, actor: { userId: string; staff: boolean }): Promise<DomainResult> {
	const d = c.domains;
	if (!d) return fail(404, "NOT_CONFIGURED", t("api.domain.unavailable"));
	const reserved = [...Object.keys(c.hosts ?? {}), ...(c.primaryHosts ?? []), ...(c.appUrl ? [new URL(c.appUrl).hostname] : [])].map(normalizeHost);
	const checked = customHostProblem(input, { wildcard: c.wildcard, target: d.target, reserved });
	if ("problem" in checked) return fail(400, "INVALID_DOMAIN", checked.problem);
	const host = checked.host;
	if (!(await readOrgs()).some((o) => o.slug === site)) return fail(404, "NOT_FOUND", t("api.domain.notFound"));
	const all = await allDomains();
	const existing = all.get(host);
	if (existing) {
		// A domain that was never proven (still pending after a day) can be taken over, so nobody can squat a domain by adding
		// it first. A live one cannot: its owner proved control with the TXT records.
		const stale = existing.status === "pending" && Date.now() - Date.parse(existing.createdAt) > TAKEOVER_AFTER_MS;
		if (existing.site === site || !stale) return fail(409, "DOMAIN_TAKEN", t("api.domain.taken"));
		if (existing.cfId) await cf(d, "DELETE", `/${existing.cfId}`);
		all.delete(host);
		log("domain.taken_over", { host, from: existing.site, to: site });
	}
	if ([...all.values()].filter((r) => r.site === site).length >= (d.perSite ?? 1)) return fail(409, "DOMAIN_LIMIT", t("api.domain.limit", { max: d.perSite ?? 1 }));
	if (!actor.staff && !(await planAllowsDomains(site, c))) return fail(402, "PLAN_REQUIRED", t("api.domain.paidOnly"));
	const created = await cf(d, "POST", "", { hostname: host, ssl: { method: "txt", type: "dv", settings: { min_tls_version: "1.2" } } });
	if (!created.ok) {
		log("domain.add_failed", { site, host, status: created.status, error: created.error });
		return fail(502, "PROVIDER_ERROR", t("api.domain.providerFailed", { reason: created.error ?? String(created.status) }));
	}
	const id = (created.result as { id?: string } | null)?.id;
	if (!id) return fail(502, "PROVIDER_ERROR", t("api.domain.providerFailed", { reason: "no id" }));
	// Pending until a check confirms both statuses: activation goes through checkDomain, which also moves site:url.
	const row: DomainRow = { site, cfId: id, createdAt: new Date().toISOString(), ...domainFromCloudflare(created.result, host, d.target), status: "pending" };
	await writeRow(host, row);
	log("domain.added", { site, host, by: actor.userId });
	return { ok: true, host, row };
}

/** Ask Cloudflare where a domain stands. Activating or losing it updates `site:url` and purges the site's cached pages. */
export async function checkDomain(site: string, host: string, c: SitesConfig): Promise<DomainResult> {
	const d = c.domains;
	if (!d) return fail(404, "NOT_CONFIGURED", t("api.domain.unavailable"));
	const row = await readRow(host);
	if (row?.site !== site) return fail(404, "NOT_FOUND", t("api.domain.notFound"));
	const got = await cf(d, "GET", `/${row.cfId}`);
	const now = new Date().toISOString();
	if (!got.ok) {
		const reason = got.error ?? String(got.status);
		// Gone at Cloudflare (deleted by hand): stop serving it. Other failures only record the attempt, so the cron moves on to
		// the next domain instead of retrying the same broken ones on every tick.
		const lost = notFound(got);
		const next: DomainRow = { ...row, checkedAt: now, error: reason, ...(lost ? { status: "pending" as const } : {}) };
		await writeRow(host, next);
		if (lost && row.status === "active") {
			log("domain.lost", { site: row.site, host, reason });
			await syncCanonical(row.site, c);
		}
		return fail(502, "PROVIDER_ERROR", t("api.domain.providerFailed", { reason }));
	}
	const seen = domainFromCloudflare(got.result, host, d.target, row.status === "active");
	const next: DomainRow = { ...row, ...seen, checkedAt: now };
	if (!seen.error) delete next.error;
	if (next.status === "active" && row.status !== "active") next.verifiedAt = now;
	await writeRow(host, next);
	if (next.status !== row.status) {
		log(next.status === "active" ? "domain.active" : "domain.lost", { site: row.site, host });
		await syncCanonical(row.site, c);
	}
	return { ok: true, host, row: next };
}

/** Disconnect a domain: delete it at Cloudflare (a missing one is fine), drop the row, move `site:url` back, purge. */
export async function removeDomain(site: string, host: string, c: SitesConfig): Promise<DomainResult> {
	const row = await readRow(host);
	if (row?.site !== site) return fail(404, "NOT_FOUND", t("api.domain.notFound"));
	if (c.domains && row.cfId) {
		const gone = await cf(c.domains, "DELETE", `/${row.cfId}`);
		if (!gone.ok && !notFound(gone)) return fail(502, "PROVIDER_ERROR", t("api.domain.providerFailed", { reason: gone.error ?? String(gone.status) }));
	}
	await deleteRow(host);
	log("domain.removed", { site: row.site, host });
	await syncCanonical(row.site, c);
	return { ok: true, host, row };
}

/**
 * Purge of a site: disconnect all its domains. Never blocks the purge: a failed Cloudflare delete is logged with the id so staff
 * can delete the hostname by hand (otherwise it stays billed and a later re-add fails).
 */
export async function removeSiteDomains(site: string, c: SitesConfig | undefined): Promise<void> {
	for (const [host, row] of await siteDomains(site)) {
		if (c?.domains && row.cfId) {
			const gone = await cf(c.domains, "DELETE", `/${row.cfId}`);
			if (!gone.ok && !notFound(gone)) log("domain.purge_failed", { site, host, cfId: row.cfId, error: gone.error ?? String(gone.status) });
		}
		await deleteRow(host).catch((error) => log("domain.purge_failed", { site, host, error: String(error) }));
	}
}

/** Make an active domain the site's main address: the others (and the platform subdomain) redirect to it. */
export async function setPrimaryDomain(site: string, host: string, c: SitesConfig): Promise<DomainResult> {
	const rows = await siteDomains(site);
	const chosen = rows.find(([h]) => h === host)?.[1];
	if (!chosen) return fail(404, "NOT_FOUND", t("api.domain.notFound"));
	if (chosen.status !== "active") return fail(409, "DOMAIN_PENDING", t("api.domain.notLive"));
	for (const [h, r] of rows) if (!!r.primary !== (h === host)) await writeRow(h, { ...r, primary: h === host });
	await syncCanonical(site, c);
	return { ok: true, host, row: { ...chosen, primary: true } };
}

/** May the owner of `site` connect domains on their plan? False only when `paidOnly` is set and the owner has no paid plan. */
export async function planAllowsDomains(site: string, c: SitesConfig): Promise<boolean> {
	if (!c.domains?.paidOnly) return true;
	const owner = (await readOrgs()).find((o) => o.slug === site)?.ownerUserId;
	return !!owner && !!(await readActivePlan(owner));
}

const RECHECK_ACTIVE_MS = 6 * 3_600_000;
/**
 * Cron: re-check a few domains, oldest check first: pending ones (so a domain goes live without the owner pressing Check) and
 * active ones not checked for 6 hours (so a removed CNAME stops being served). Sites that are suspended or deleted are skipped.
 */
export async function checkDueDomains(c: SitesConfig, inactiveSites: ReadonlySet<string>, now = Date.now(), max = 5): Promise<number> {
	if (!(await domainsEnabled(c))) return 0;
	const due = [...(await allDomains())]
		.filter(([, r]) => !inactiveSites.has(r.site) && (r.status === "pending" || now - Date.parse(r.checkedAt ?? r.createdAt) >= RECHECK_ACTIVE_MS))
		.sort((a, b) => (a[1].checkedAt ?? "").localeCompare(b[1].checkedAt ?? ""))
		.slice(0, max);
	for (const [host, r] of due) await checkDomain(r.site, host, c).catch(() => null);
	return due.length;
}
