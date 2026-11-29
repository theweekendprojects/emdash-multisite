/** Custom domains, pure parts (hostname rules, Cloudflare mapping, host resolution): `node --no-warnings scripts/domains.selfcheck.ts` */
import { canonicalHost, canonicalRedirect, customHostProblem, domainFromCloudflare, type DomainRow } from "../src/rules.ts";
import { assertSitesConfig, configuredHost, customHostMap, isPrimaryHost, normalizeHost, resolveSite, type SitesConfig } from "../src/sites.ts";
let failed = 0;
const check = (name: string, got: unknown, want: unknown) => {
	const ok = JSON.stringify(got) === JSON.stringify(want);
	if (!ok) failed++;
	console.log(`${ok ? "PASS" : "FAIL"}  ${name}${ok ? "" : `\n      got  ${JSON.stringify(got)}\n      want ${JSON.stringify(want)}`}`);
};

// ---- hostname rules ----
const opts = { wildcard: "example.com", target: "customers.example.com" };
const host = (x: unknown) => {
	const r = customHostProblem(x, opts);
	return "host" in r ? r.host : null;
};
check("accepts a subdomain", host("blog.acme.com"), "blog.acme.com");
check("accepts an apex", host("acme.com"), "acme.com");
check("normalizes a pasted URL, case and trailing dot", host("HTTPS://Blog.Acme.COM./path?x=1"), "blog.acme.com");
check("IDN becomes punycode", host("bücher.de"), "xn--bcher-kva.de");
check(
	"refuses junk",
	["", "   ", "localhost", "acme", "1.2.3.4", "*.acme.com", "acme.com:8080", "user@acme.com", "-a.acme.com", "a..acme.com", `${"a".repeat(64)}.com`, 42, null].map(host),
	Array(13).fill(null),
);
check(
	"refuses our own zone, the CNAME target and workers.dev",
	["example.com", "acme.example.com", "customers.example.com", "x.workers.dev"].map((x) => customHostProblem(x, opts)).map((r) => ("problem" in r ? "problem" : "ok")),
	["problem", "problem", "problem", "problem"],
);

// ---- Cloudflare object -> row ----
const pending = domainFromCloudflare(
	{
		status: "pending",
		ownership_verification: { type: "txt", name: "_cf-custom-hostname.blog.acme.com", value: "uuid-1" },
		ssl: { status: "pending_validation", validation_records: [{ txt_name: "_acme-challenge.blog.acme.com", txt_value: "tok" }] },
		verification_errors: ["custom hostname does not CNAME to this zone."],
	},
	"blog.acme.com",
	"customers.example.com",
);
check("pending: CNAME first, then ownership and certificate TXT", pending.records.map((r) => `${r.type} ${r.name} ${r.value}`), [
	"CNAME blog.acme.com customers.example.com",
	"TXT _cf-custom-hostname.blog.acme.com uuid-1",
	"TXT _acme-challenge.blog.acme.com tok",
]);
check("pending: status and Cloudflare's complaint", [pending.status, pending.error], ["pending", "custom hostname does not CNAME to this zone."]);
check("active needs BOTH the hostname and the certificate", [
	domainFromCloudflare({ status: "active", ssl: { status: "active" } }, "a.b", "t.c").status,
	domainFromCloudflare({ status: "active", ssl: { status: "pending_validation" } }, "a.b", "t.c").status,
	domainFromCloudflare({ status: "pending", ssl: { status: "active" } }, "a.b", "t.c").status,
	domainFromCloudflare(null, "a.b", "t.c").status,
], ["active", "pending", "pending", "pending"]);
check("once live, transient states keep it live, terminal ones take it offline", [
	domainFromCloudflare({ status: "active_redeploying", ssl: { status: "active" } }, "a.b", "t.c", true).status,
	domainFromCloudflare({ status: "active", ssl: { status: "pending_validation" } }, "a.b", "t.c", true).status,
	domainFromCloudflare({ status: "moved", ssl: { status: "active" } }, "a.b", "t.c", true).status,
	domainFromCloudflare({ status: "active", ssl: { status: "expired" } }, "a.b", "t.c", true).status,
	domainFromCloudflare(null, "a.b", "t.c", true).status,
], ["active", "active", "pending", "pending", "pending"]);
check(
	"without a wildcard (staging), the target's zone is still refused",
	["x.example.com", "example.com", "blog.acme.com"].map((x) => "problem" in customHostProblem(x, { target: "customers.example.com" })),
	[true, true, false],
);
check("reserved hosts (app, primary, fixed hosts) are refused", "problem" in customHostProblem("app.other.org", { ...opts, reserved: ["app.other.org"] }), true);
check("active: no error kept", domainFromCloudflare({ status: "active", ssl: { status: "active" }, verification_errors: ["old"] }, "a.b", "t.c").error, undefined);

// ---- canonical host ----
const row = (status: DomainRow["status"], verifiedAt?: string): DomainRow => ({ site: "acme", status, cfId: "x", records: [], createdAt: "2026-01-01", ...(verifiedAt ? { verifiedAt } : {}) });
check("canonical: oldest active wins, pending ignored", canonicalHost([["new.acme.com", row("active", "2026-03-01")], ["p.acme.com", row("pending")], ["old.acme.com", row("active", "2026-02-01")]]), "old.acme.com");
check("canonical: none active", canonicalHost([["p.acme.com", row("pending")]]), null);
check("canonical: the owner's main address wins over the oldest", canonicalHost([["acme.com", row("active", "2026-02-01")], ["www.acme.com", { ...row("active", "2026-03-01"), primary: true }]]), "www.acme.com");
check("canonical: a pending main address does not count", canonicalHost([["acme.com", row("active", "2026-02-01")], ["www.acme.com", { ...row("pending"), primary: true }]]), "acme.com");

// ---- one public address per site (SEO) ----
const go = (host: string, path: string, method = "GET") => canonicalRedirect(host, method, new URL(`https://${host}${path}`), "acme.com");
check(
	"other hosts' public pages and crawler files redirect, same path and query",
	[go("acme.example.com", "/posts/x?p=2"), go("www.acme.com", "/"), go("www.acme.com", "/sitemap.xml"), go("www.acme.com", "/robots.txt"), go("www.acme.com", "/rss.xml", "HEAD")],
	["https://acme.com/posts/x?p=2", "https://acme.com/", "https://acme.com/sitemap.xml", "https://acme.com/robots.txt", "https://acme.com/rss.xml"],
);
check(
	"admin, API, auth, account, assets, writes and the canonical host itself never redirect",
	[go("acme.example.com", "/_emdash/admin"), go("acme.example.com", "/api/auth/get-session"), go("acme.example.com", "/auth/sign-in"), go("acme.example.com", "/account"), go("acme.example.com", "/_astro/x.css"), go("acme.example.com", "/", "POST"), go("acme.com", "/")],
	[null, null, null, null, null, null, null],
);
check("no custom domain: nothing redirects", canonicalRedirect("acme.example.com", "GET", new URL("https://acme.example.com/"), null), null);

// ---- host resolution ----
const c: SitesConfig = { primary: "main", wildcard: "example.com", appUrl: "https://example.com", primaryHosts: ["admin.example.org"] };
check("normalizeHost", normalizeHost("Blog.Acme.COM.:443"), "blog.acme.com");
check(
	"primary hosts",
	["example.com", "admin.example.org", "localhost", "x-y.acct.workers.dev", "blog.acme.com", "acme.example.com"].map((h) => isPrimaryHost(h, c)),
	[true, true, true, true, false, false],
);
check(
	"configured hosts: platform ones yes, custom and malformed no",
	["example.com", "acme.example.com", "Acme.Example.com.", "blog.acme.com", "a.b.example.com", "-x.example.com"].map((h) => configuredHost(h, c)),
	[true, true, true, false, false, false],
);
check("unknown host resolves to the primary only until looked up", resolveSite("blog.acme.com", c), "main");
customHostMap().set("blog.acme.com", "acme");
check("a looked-up custom host resolves to its site (any case, trailing dot)", [resolveSite("blog.acme.com", c), resolveSite("BLOG.acme.com.", c)], ["acme", "acme"]);
check("the wildcard still wins over the map", (customHostMap().set("acme.example.com", "other"), resolveSite("acme.example.com", c)), "acme");
customHostMap().clear();

// ---- config ----
const bad = (domains: unknown) => {
	try {
		assertSitesConfig({ primary: "main", domains } as SitesConfig);
		return null;
	} catch (e) {
		return (e as Error).message.split(" must")[0];
	}
};
check("config: good domains block", bad({ zoneId: "a".repeat(32), target: "customers.example.com", perSite: 2 }), null);
check("config: bad zone id, target, perSite", [bad({ zoneId: "x", target: "customers.example.com" }), bad({ zoneId: "a".repeat(32), target: "nope" }), bad({ zoneId: "a".repeat(32), target: "c.example.com", perSite: 0 })], [
	"[multisite] domains.zoneId",
	"[multisite] domains.target",
	"[multisite] domains.perSite",
]);

console.log(failed ? `\n${failed} FAILED` : "\nall passed");
process.exit(failed ? 1 : 0);
