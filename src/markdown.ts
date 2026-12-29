// Markdown for agents: a request that prefers `text/markdown` gets the page converted from the HTML the site already renders.
// Same idea as Cloudflare's "Markdown for Agents" (a Pro-plan zone feature), done in the Worker with the built-in
// HTMLRewriter, so it costs nothing and works for every tenant and theme. Use `withMarkdown` from the gateway entrypoint,
// AFTER the edge cache: the cache only ever stores HTML, so a Markdown body can never be served to a browser.
// Runs only in the Workers runtime (HTMLRewriter). The pure helpers are covered by scripts/markdown.selfcheck.ts.

// Just the slice of the Workers HTMLRewriter API used here, so the package needs no @cloudflare/workers-types.
interface RwElement {
	tagName: string;
	getAttribute(name: string): string | null;
	hasAttribute(name: string): boolean;
	onEndTag(handler: () => void): void;
}
interface RwRewriter {
	on(selector: string, handlers: { element?(el: RwElement): void; text?(t: { text: string }): void }): RwRewriter;
	onDocument(handlers: { text?(t: { text: string }): void }): RwRewriter;
	transform(res: Response): Response;
}
declare const HTMLRewriter: new () => RwRewriter;

/** Does the Accept header prefer Markdown over HTML? (RFC 9110 q-values; browsers never list text/markdown.) */
export function wantsMarkdown(accept: string | null): boolean {
	if (!accept) return false;
	const q = new Map<string, number>();
	for (const part of accept.split(",")) {
		const [type, ...params] = part.trim().toLowerCase().split(";");
		if (!type) continue;
		const qp = params.map((p) => p.trim()).find((p) => p.startsWith("q="));
		const v = qp ? Number(qp.slice(2)) : 1;
		q.set(type.trim(), Number.isFinite(v) ? v : 0);
	}
	const md = q.get("text/markdown") ?? 0;
	// Weight of HTML: the most specific range that names it.
	const html = q.get("text/html") ?? q.get("text/*") ?? q.get("*/*") ?? 0;
	return md > 0 && md >= html;
}

const ENTITIES: Record<string, string> = { amp: "&", lt: "<", gt: ">", quot: '"', apos: "'", nbsp: " ", mdash: "—", ndash: "–", hellip: "…", rsquo: "’", lsquo: "‘", rdquo: "”", ldquo: "“", copy: "©" };
/** HTMLRewriter hands out raw text, entities undecoded. ponytail: an entity split across two text chunks stays encoded. */
export function decodeEntities(s: string): string {
	return s.replace(/&(#x[0-9a-f]+|#\d+|[a-z]+);/gi, (m, e: string) => {
		if (e[0] === "#") {
			const n = e[1] === "x" || e[1] === "X" ? parseInt(e.slice(2), 16) : parseInt(e.slice(1), 10);
			return n > 0 && n < 0x110000 ? String.fromCodePoint(n) : m;
		}
		return ENTITIES[e.toLowerCase()] ?? m;
	});
}

/** Final cleanup of the stitched chunks: no empty links, trimmed lines, at most one blank line in a row. */
export function tidy(s: string): string {
	return s
		.replace(/\[\s*\]\([^)]*\)/g, "")
		.replace(/[ \t]+\n/g, "\n")
		.replace(/\n[ \t]+(?=\S)/g, "\n")
		.replace(/\n{3,}/g, "\n\n")
		.trim();
}

const SKIP = new Set(["head", "nav", "footer", "aside", "script", "style", "noscript", "svg", "template", "iframe", "button", "select", "textarea", "canvas", "dialog"]);
const VOID = new Set(["img", "br", "hr", "input", "meta", "link", "source", "area", "col", "embed", "track", "wbr"]);
const BLOCK = ["p", "div", "section", "article", "main", "header", "ul", "ol", "table", "figure", "figcaption", "details", "summary", "dl", "dt", "dd", "form", "address"];
const abs = (href: string, base: string): string | null => {
	try {
		const u = new URL(href, base);
		return /^(https?|mailto|tel):$/.test(u.protocol) ? u.href : null;
	} catch {
		return null;
	}
};

/** Convert an HTML response to Markdown (front matter + body). Needs the Workers runtime (HTMLRewriter). */
export async function htmlToMarkdown(html: Response, pageUrl: string): Promise<string> {
	const out: string[] = [];
	let title = "";
	let description = "";
	let skip = 0;
	let pre = 0;
	const lists: { ordered: boolean; n: number }[] = [];
	const emit = (s: string) => {
		if (!skip) out.push(s);
	};
	const rw = new HTMLRewriter()
		.on("title", { text: (t) => void (title += decodeEntities(t.text)) })
		.on('meta[name="description"]', { element: (el) => void (description = decodeEntities(el.getAttribute("content") ?? "")) })
		.on("*", {
			element(el) {
				const tag = el.tagName;
				// Page chrome, anything the page hides, and "skip to content" links. Void tags have no end tag to close the skip.
				if (SKIP.has(tag) || el.hasAttribute("hidden") || el.getAttribute("aria-hidden") === "true" || /(^|[\s_-])skip([\s_-]|$)/i.test(el.getAttribute("class") ?? "")) {
					if (!VOID.has(tag)) {
						skip++;
						el.onEndTag(() => void skip--);
					}
					return;
				}
				if (skip) return;
				if (/^h[1-6]$/.test(tag)) {
					emit(`\n\n${"#".repeat(Number(tag[1]))} `);
					el.onEndTag(() => emit("\n\n"));
				} else if (BLOCK.includes(tag)) {
					if (tag === "ul" || tag === "ol") {
						lists.push({ ordered: tag === "ol", n: 0 });
						el.onEndTag(() => void lists.pop());
					}
					emit("\n\n");
					el.onEndTag(() => emit("\n\n"));
				} else if (tag === "li") {
					const l = lists[lists.length - 1];
					if (l) l.n++;
					emit(`\n${"  ".repeat(Math.max(0, lists.length - 1))}${l?.ordered ? `${l.n}.` : "-"} `);
				} else if (tag === "br") emit("\n");
				else if (tag === "hr") emit("\n\n---\n\n");
				else if (tag === "blockquote") {
					emit("\n\n> ");
					el.onEndTag(() => emit("\n\n"));
				} else if (tag === "strong" || tag === "b") {
					emit("**");
					el.onEndTag(() => emit("**"));
				} else if (tag === "em" || tag === "i") {
					emit("*");
					el.onEndTag(() => emit("*"));
				} else if (tag === "pre") {
					pre++;
					emit("\n\n```\n");
					el.onEndTag(() => {
						pre--;
						emit("\n```\n\n");
					});
				} else if (tag === "code" && !pre) {
					emit("`");
					el.onEndTag(() => emit("`"));
				} else if (tag === "a") {
					const href = abs(el.getAttribute("href") ?? "", pageUrl);
					if (href) {
						emit("[");
						el.onEndTag(() => emit(`](${href}) `));
					}
				} else if (tag === "img") {
					const alt = el.getAttribute("alt")?.trim();
					const src = abs(el.getAttribute("src") ?? "", pageUrl);
					if (alt && src) emit(`![${alt}](${src})`);
				} else if (tag === "tr") {
					emit("\n| ");
				} else if (tag === "td" || tag === "th") {
					el.onEndTag(() => emit(" | "));
				}
			},
		})
		.onDocument({
			text(t) {
				if (skip) return;
				const raw = decodeEntities(t.text);
				// Whitespace-only chunks between tags would glue words together; keep one space.
				out.push(pre ? raw : raw.replace(/\s+/g, " "));
			},
		});
	await rw.transform(html).arrayBuffer(); // drive the stream; the rewritten HTML itself is discarded
	const front = ["---", `title: ${JSON.stringify(title.trim())}`, ...(description ? [`description: ${JSON.stringify(description)}`] : []), `url: ${pageUrl}`, "---"].join("\n");
	return `${front}\n\n${tidy(out.join(""))}\n`;
}

/** Add `Vary: Accept` (once) so caches keep the HTML and Markdown variants apart. */
export function withVaryAccept(res: Response): Response {
	const vary = res.headers.get("vary") ?? "";
	if (vary === "*" || /(^|,)\s*accept\s*(,|$)/i.test(vary)) return res;
	const out = new Response(res.body, res);
	out.headers.set("vary", vary ? `${vary}, Accept` : "Accept");
	return out;
}

/**
 * Turn the HTML response for a page into the Markdown response. Anything that is not a plain 200 HTML page passes through,
 * and any failure falls back to the HTML (an agent getting HTML is degraded, a 500 is broken).
 */
export async function markdownResponse(res: Response, pageUrl: string): Promise<Response> {
	if (res.status !== 200 || !(res.headers.get("content-type") ?? "").toLowerCase().startsWith("text/html")) return res;
	try {
		const md = await htmlToMarkdown(res.clone(), pageUrl);
		const headers = new Headers(res.headers);
		for (const h of ["content-length", "content-encoding", "etag", "content-md5", "digest", "accept-ranges", "content-range"]) headers.delete(h);
		headers.set("content-type", "text/markdown; charset=utf-8");
		headers.set("x-markdown-tokens", String(Math.ceil(md.length / 4))); // rough: ~4 chars per token
		return withVaryAccept(new Response(md, { status: 200, headers }));
	} catch {
		return withVaryAccept(res);
	}
}

/**
 * One call for the gateway. `next` fetches the page the normal way (through the edge cache).
 * - GET that prefers Markdown: `next` is asked for the HTML (Accept is rewritten), and the answer is converted.
 * - Anything else: passed through, with `Vary: Accept` added to HTML pages because the URL now has two variants.
 */
export async function withMarkdown(request: Request, next: (request: Request) => Promise<Response>): Promise<Response> {
	if (request.method === "GET" && wantsMarkdown(request.headers.get("accept"))) {
		const headers = new Headers(request.headers);
		headers.set("accept", "text/html");
		return markdownResponse(await next(new Request(request, { headers })), request.url);
	}
	const res = await next(request);
	return (res.headers.get("content-type") ?? "").toLowerCase().startsWith("text/html") ? withVaryAccept(res) : res;
}
