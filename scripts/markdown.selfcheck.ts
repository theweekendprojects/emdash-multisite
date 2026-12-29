// Pure parts of src/markdown.ts. The HTMLRewriter conversion needs the Workers runtime (workerd does not run on old macOS): check it live with
// `curl -H 'Accept: text/markdown' https://<host>/`.   Run: node --no-warnings scripts/markdown.selfcheck.ts
import assert from "node:assert/strict";
import { addContentSignal, decodeEntities, tidy, wantsMarkdown, withLinks, withMarkdown, withVaryAccept } from "../src/markdown.ts";

// Browsers never ask for Markdown.
assert.equal(wantsMarkdown("text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8"), false);
assert.equal(wantsMarkdown(null), false);
assert.equal(wantsMarkdown("*/*"), false);
// Agents that list it.
assert.equal(wantsMarkdown("text/markdown"), true);
assert.equal(wantsMarkdown("text/markdown, text/html;q=0.9"), true);
assert.equal(wantsMarkdown("text/markdown, */*"), true);
// "Markdown if you must": HTML wins, and q=0 means never.
assert.equal(wantsMarkdown("text/markdown;q=0.1, text/html"), false);
assert.equal(wantsMarkdown("text/html, text/markdown;q=0"), false);
assert.equal(wantsMarkdown("TEXT/MARKDOWN"), true);

assert.equal(decodeEntities("a &amp; b &lt;c&gt; &#39;x&#39; &#x41; &nbsp;&unknown;"), "a & b <c> 'x' A  &unknown;");
assert.equal(tidy("a\n\n\n\nb [ ](/x)  \n   c"), "a\n\nb\n   c"); // indentation (nested lists) is kept
assert.equal(tidy("- a\n  - b  \n\n\n\n- c"), "- a\n  - b\n\n- c");

// Content Signals: under the first `User-agent: *`, once, never overwriting the site's own.
assert.equal(addContentSignal("User-agent: *\nAllow: /\n", "search=yes, ai-train=no"), "User-agent: *\nContent-Signal: search=yes, ai-train=no\nAllow: /\n");
assert.equal(addContentSignal("User-agent: Bot\nDisallow: /\n\nUser-agent: *\nAllow: /", "a=b"), "User-agent: Bot\nDisallow: /\n\nUser-agent: *\nContent-Signal: a=b\nAllow: /");
assert.equal(addContentSignal("User-agent: *\nContent-Signal: ai-train=yes\n", "ai-train=no"), "User-agent: *\nContent-Signal: ai-train=yes\n");
assert.equal(addContentSignal("Sitemap: https://a/s.xml\n", "a=b"), "User-agent: *\nContent-Signal: a=b\n\nSitemap: https://a/s.xml\n");
assert.equal(addContentSignal("User-agent: *\nAllow: /", "a=b\nInjected: x"), "User-agent: *\nContent-Signal: a=b Injected: x\nAllow: /");

// withLinks: one header per value, none when unset.
assert.equal(withLinks(new Response("x"), ['</llms.txt>; rel="describedby"', '</s.xml>; rel="sitemap"']).headers.get("link"), '</llms.txt>; rel="describedby", </s.xml>; rel="sitemap"');
assert.equal(withLinks(new Response("x"), undefined).headers.get("link"), null);

// withVaryAccept: add once, keep existing values, leave `*` alone.
const vary = (v?: string) => withVaryAccept(new Response("x", v ? { headers: { vary: v } } : {})).headers.get("vary");
assert.equal(vary(), "Accept");
assert.equal(vary("Origin"), "Origin, Accept");
assert.equal(vary("accept-encoding, Accept"), "accept-encoding, Accept");
assert.equal(vary("*"), "*");

// withMarkdown, the paths that need no HTMLRewriter (it only exists in the Workers runtime).
const seen: string[] = [];
const page = (init: ResponseInit, body = "<p>hi</p>") => async (r: Request) => {
	seen.push(r.headers.get("accept") ?? "");
	return new Response(body, init);
};
const html = { status: 200, headers: { "content-type": "text/html; charset=utf-8" } };
const get = (accept?: string) => new Request("https://a.example/", { headers: accept ? { accept } : {} });
{
	// A browser gets HTML untouched, with Vary: Accept; the inner request keeps its own Accept.
	const res = await withMarkdown(get("text/html,*/*;q=0.8"), page(html));
	assert.equal(res.headers.get("vary"), "Accept");
	assert.equal(res.headers.get("content-type"), "text/html; charset=utf-8");
	assert.equal(await res.text(), "<p>hi</p>");
	assert.equal(seen.at(-1), "text/html,*/*;q=0.8");
	// Non-HTML (robots.txt, images) gets no Vary.
	const txt = await withMarkdown(get(), page({ status: 200, headers: { "content-type": "text/plain" } }));
	assert.equal(txt.headers.get("vary"), null);
	// An agent: the inner request is rewritten to ask for HTML, so the cache only ever sees HTML.
	await withMarkdown(get("text/markdown"), page({ status: 404, headers: { "content-type": "text/html" } }));
	assert.equal(seen.at(-1), "text/html");
	// Errors and non-HTML pass through unconverted even when Markdown was asked for.
	const nf = await withMarkdown(get("text/markdown"), page({ status: 404, headers: { "content-type": "text/html" } }));
	assert.equal(nf.status, 404);
	assert.equal(nf.headers.get("content-type"), "text/html");
	const png = await withMarkdown(get("text/markdown"), page({ status: 200, headers: { "content-type": "image/png" } }, "png"));
	assert.equal(png.headers.get("content-type"), "image/png");
	// No HTMLRewriter here (plain Node): the conversion throws, and the agent still gets the HTML page, not a 500.
	const fb = await withMarkdown(get("text/markdown"), page(html));
	assert.equal(fb.status, 200);
	assert.equal(fb.headers.get("content-type"), "text/html; charset=utf-8");
	assert.equal(fb.headers.get("vary"), "Accept");
	assert.equal(await fb.text(), "<p>hi</p>");
	// Options: Link headers on HTML pages (also when the conversion falls back), Content Signals on robots.txt only.
	const opts = { links: ['</llms.txt>; rel="describedby"; type="text/plain"'], contentSignal: "search=yes, ai-train=no" };
	const withLink = await withMarkdown(get(), page(html), opts);
	assert.equal(withLink.headers.get("link"), '</llms.txt>; rel="describedby"; type="text/plain"');
	assert.equal((await withMarkdown(get("text/markdown"), page(html), opts)).headers.get("link"), '</llms.txt>; rel="describedby"; type="text/plain"');
	assert.equal((await withMarkdown(get(), page({ status: 200, headers: { "content-type": "text/plain" } }), opts)).headers.get("link"), null);
	const robotsReq = new Request("https://a.example/robots.txt");
	const robots = await withMarkdown(robotsReq, page({ status: 200, headers: { "content-type": "text/plain; charset=utf-8", "content-length": "99" } }, "User-agent: *\nAllow: /\n"), opts);
	assert.equal(await robots.text(), "User-agent: *\nContent-Signal: search=yes, ai-train=no\nAllow: /\n");
	assert.equal(robots.headers.get("content-length"), null);
	assert.equal(await (await withMarkdown(robotsReq, page({ status: 200, headers: { "content-type": "text/plain" } }, "User-agent: *\nAllow: /\n"))).text(), "User-agent: *\nAllow: /\n"); // no option, no change
	assert.equal(await (await withMarkdown(new Request("https://a.example/other.txt"), page({ status: 200, headers: { "content-type": "text/plain" } }, "User-agent: *\n"), opts)).text(), "User-agent: *\n");
	// HEAD is never converted.
	const head = await withMarkdown(new Request("https://a.example/", { method: "HEAD", headers: { accept: "text/markdown" } }), page(html));
	assert.equal(head.headers.get("content-type"), "text/html; charset=utf-8");
}
console.log("markdown selfcheck: ok");
