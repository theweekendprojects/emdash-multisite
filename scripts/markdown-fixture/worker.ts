import { withMarkdown } from "../../src/markdown.ts";
const HTML = `<!doctype html><html lang="en"><head><title>Fixture &amp; Co</title><meta name="description" content="It&#39;s a test"><style>.x{}</style><script>var a=1</script></head>
<body><a class="skip-link" href="#main">Skip to content</a>
<nav><a href="/home">Home</a><ul><li>Nav item</li></ul></nav>
<header><h1>Main   title</h1></header>
<main id="main">
<p>Hello <strong>bold</strong> and <em>it</em> &amp; <code>code()</code> with a <a href="/rel/path?x=1">relative link</a>, <a href="javascript:alert(1)">bad link</a> and <a href="https://ex.com/">abs</a>.</p>
<h2>Lists</h2>
<ul><li>One<ul><li>Nested A</li><li>Nested B<ul><li>Deep</li></ul></li></ul></li><li>Two</li></ul>
<ol><li>First</li><li>Second</li><li>Third</li></ol>
<h2>Table</h2>
<table><thead><tr><th>Name</th><th>Price</th></tr></thead><tbody><tr><td>Free</td><td>0</td></tr><tr><td>Pro</td><td>20</td></tr></tbody></table>
<h2>Code and quote</h2>
<pre>line 1
  indented &lt;tag&gt;
line 3</pre>
<blockquote>Quoted text</blockquote>
<img src="/img/a.png" alt="An image"><img src="/img/decor.png" alt="">
<button>Click</button><div hidden>Hidden text</div><div aria-hidden="true">Aria hidden</div>
<a href="/icon"><svg><path d="M0"/></svg></a>
</main>
<footer><p>Footer text</p></footer></body></html>`;
export default {
	async fetch(request: Request) {
		const p = new URL(request.url).pathname;
		return withMarkdown(request, async () => {
			if (p === "/robots.txt") return new Response("User-agent: *\nAllow: /\n", { headers: { "content-type": "text/plain; charset=utf-8" } });
			if (p === "/boom") return new Response(null, { status: 200, headers: { "content-type": "text/html" } });
			return new Response(HTML, { headers: { "content-type": "text/html; charset=utf-8" } });
		}, { links: ['</llms.txt>; rel="describedby"; type="text/plain"'], contentSignal: "search=yes, ai-train=no" });
	},
};
