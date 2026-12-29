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

/** Final cleanup of the stitched chunks: no empty links, no trailing spaces, at most one blank line in a row. Indentation (nested lists) is kept. */
export function tidy(s: string): string {
	return s
		.replace(/\[\s*\]\([^)]*\)/g, "")
		.replace(/[ \t]+\n/g, "\n")
		.replace(/\n{3,}/g, "\n\n")
		.trim();
}

const SKIP = new Set(["head", "nav", "footer", "aside", "script", "style", "noscript", "svg", "template", "iframe", "button", "select", "textarea", "canvas", "dialog"]);
const VOID = new Set(["img", "br", "hr", "input", "meta", "link", "source", "area", "col", "embed", "track", "wbr"]);
const BLOCK = ["p", "div", "section", "article", "main", "header", "table", "figure", "figcaption", "details", "summary", "dl", "dt", "dd", "form", "address"];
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
	const tables: { row: number; cols: number }[] = [];
	let last = "\n"; // last character written, so text at the start of a line can drop its leading space
	const emit = (s: string) => {
		if (skip || !s) return;
		out.push(s);
		last = s[s.length - 1] as string;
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
				const ends: Array<() => void> = []; // HTMLRewriter keeps only the LAST onEndTag() per element, so collect and register once
				const end = (f: () => void) => void ends.push(f);
				if (/^h[1-6]$/.test(tag)) {
					emit(`\n\n${"#".repeat(Number(tag[1]))} `);
					end(() => emit("\n\n"));
				} else if (tag === "ul" || tag === "ol") {
					// A nested list stays tight under its item (no blank line); a top-level list is a block.
					const nested = lists.length > 0;
					lists.push({ ordered: tag === "ol", n: 0 });
					emit(nested ? "" : "\n\n"); // each li starts its own line
					end(() => {
						lists.pop();
						if (!nested) emit("\n\n");
					});
				} else if (BLOCK.includes(tag)) {
					if (tag === "table") {
						tables.push({ row: 0, cols: 0 });
						end(() => void tables.pop());
					}
					emit("\n\n");
					end(() => emit("\n\n"));
				} else if (tag === "li") {
					const l = lists[lists.length - 1];
					if (l) l.n++;
					emit(`\n${"  ".repeat(Math.max(0, lists.length - 1))}${l?.ordered ? `${l.n}.` : "-"} `);
				} else if (tag === "br") emit("\n");
				else if (tag === "hr") emit("\n\n---\n\n");
				else if (tag === "blockquote") {
					emit("\n\n> ");
					end(() => emit("\n\n"));
				} else if (tag === "strong" || tag === "b") {
					emit("**");
					end(() => emit("**"));
				} else if (tag === "em" || tag === "i") {
					emit("*");
					end(() => emit("*"));
				} else if (tag === "pre") {
					pre++;
					emit("\n\n```\n");
					end(() => {
						pre--;
						emit("\n```\n\n");
					});
				} else if (tag === "code" && !pre) {
					emit("`");
					end(() => emit("`"));
				} else if (tag === "a") {
					const href = abs(el.getAttribute("href") ?? "", pageUrl);
					if (href) {
						if (out[out.length - 1]?.startsWith("](")) emit(" "); // two links in a row would run together
						emit("[");
						end(() => emit(`](${href})`));
					}
				} else if (tag === "img") {
					const alt = el.getAttribute("alt")?.trim();
					const src = abs(el.getAttribute("src") ?? "", pageUrl);
					if (alt && src) emit(`![${alt}](${src})`);
				} else if (tag === "tr") {
					emit("\n| ");
					// Markdown tables need a separator row after the header row (the first row we meet).
					end(() => {
						const t = tables[tables.length - 1];
						if (!t) return;
						if (t.row === 0 && t.cols > 0) emit(`\n|${" --- |".repeat(t.cols)}`);
						t.row++;
					});
				} else if (tag === "td" || tag === "th") {
					end(() => {
						const t = tables[tables.length - 1];
						if (t && t.row === 0) t.cols++;
						emit(" | ");
					});
				}
				if (ends.length) el.onEndTag(() => ends.forEach((f) => f()));
			},
		})
		.onDocument({
			text(t) {
				if (skip) return;
				let text = decodeEntities(t.text);
				// Whitespace-only chunks between tags would glue words together; keep one space, but not at the start of a line.
				if (!pre) {
					text = text.replace(/\s+/g, " ");
					if (last === "\n" || last === " ") text = text.replace(/^ /, "");
				}
				emit(text);
			},
		});
	await rw.transform(html).arrayBuffer(); // drive the stream; the rewritten HTML itself is discarded
	const front = ["---", `title: ${JSON.stringify(title.trim())}`, ...(description ? [`description: ${JSON.stringify(description)}`] : []), `url: ${pageUrl}`, "---"].join("\n");
	return `${front}\n\n${tidy(out.join(""))}\n`;
}

export interface MarkdownOptions {
	/** Raw `Link` header values added to every HTML page, so agents can find the discovery files, e.g. `</llms.txt>; rel="describedby"; type="text/plain"`. */
	links?: string[];
	/** Content Signals policy, e.g. `search=yes, ai-train=no`. Added to robots.txt under the first `User-agent: *` (skipped if the file already has one). */
	contentSignal?: string;
}

/** Add `Vary: Accept` (once) so caches keep the HTML and Markdown variants apart. */
export function withVaryAccept(res: Response): Response {
	const vary = res.headers.get("vary") ?? "";
	if (vary === "*" || /(^|,)\s*accept\s*(,|$)/i.test(vary)) return res;
	const out = new Response(res.body, res);
	out.headers.set("vary", vary ? `${vary}, Accept` : "Accept");
	return out;
}

/** Add the configured `Link` header values (agent discovery files) to a response. */
export function withLinks(res: Response, links: string[] | undefined): Response {
	if (!links?.length) return res;
	const out = new Response(res.body, res);
	for (const l of links) out.headers.append("link", l);
	return out;
}

/** Put `Content-Signal: <policy>` under the first `User-agent: *` of a robots.txt. A file that already has one is left alone. */
export function addContentSignal(robots: string, policy: string): string {
	if (/^content-signal:/im.test(robots)) return robots;
	const line = `Content-Signal: ${policy.replace(/[\r\n]+/g, " ").trim()}`;
	const star = /^user-agent:[ \t]*\*[ \t]*$/im;
	return star.test(robots) ? robots.replace(star, (m) => `${m}\n${line}`) : `User-agent: *\n${line}\n\n${robots}`;
}

/**
 * Turn the HTML response for a page into the Markdown response. Anything that is not a plain 200 HTML page passes through,
 * and any failure falls back to the HTML (an agent getting HTML is degraded, a 500 is broken).
 */
export async function markdownResponse(res: Response, pageUrl: string, options: MarkdownOptions = {}): Promise<Response> {
	if (res.status !== 200 || !(res.headers.get("content-type") ?? "").toLowerCase().startsWith("text/html")) return res;
	try {
		const md = await htmlToMarkdown(res.clone(), pageUrl);
		const headers = new Headers(res.headers);
		for (const h of ["content-length", "content-encoding", "etag", "content-md5", "digest", "accept-ranges", "content-range"]) headers.delete(h);
		headers.set("content-type", "text/markdown; charset=utf-8");
		headers.set("x-markdown-tokens", String(Math.ceil(md.length / 4))); // rough: ~4 chars per token
		return withLinks(withVaryAccept(new Response(md, { status: 200, headers })), options.links);
	} catch {
		return withLinks(withVaryAccept(res), options.links);
	}
}

/**
 * One call for the gateway. `next` fetches the page the normal way (through the edge cache).
 * - GET that prefers Markdown: `next` is asked for the HTML (Accept is rewritten), and the answer is converted.
 * - Other HTML pages: passed through with `Vary: Accept` (the URL now has two variants) and the optional `Link` headers.
 * - `/robots.txt`: gets the optional Content Signals line.
 * Everything else passes through untouched.
 */
export async function withMarkdown(request: Request, next: (request: Request) => Promise<Response>, options: MarkdownOptions = {}): Promise<Response> {
	if (request.method === "GET" && wantsMarkdown(request.headers.get("accept"))) {
		const headers = new Headers(request.headers);
		headers.set("accept", "text/html");
		return markdownResponse(await next(new Request(request, { headers })), request.url, options);
	}
	const res = await next(request);
	const type = (res.headers.get("content-type") ?? "").toLowerCase();
	if (type.startsWith("text/html")) return withLinks(withVaryAccept(res), options.links);
	if (options.contentSignal && request.method === "GET" && res.status === 200 && type.startsWith("text/plain") && new URL(request.url).pathname === "/robots.txt") {
		const headers = new Headers(res.headers);
		headers.delete("content-length");
		return new Response(addContentSignal(await res.text(), options.contentSignal), { status: 200, headers });
	}
	return res;
}
