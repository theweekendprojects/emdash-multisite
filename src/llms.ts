// Public /llms.txt for every site, built by the SEO plugin (@jdevalk/emdash-plugin-seo) and run in-process through EmDash's
// public plugin-route dispatcher (no HTTP self-call). Use it from a page route: `export { GET } from "emdash-multisite/llms";`
// Needs the plugin's `llms/txt` route to be public, which upstream 0.12.0 is not (README "llms.txt" has the pnpm patch).
// The plugin owns the content and the admin on/off switch; this only serves it at the path agents look for.
import { getPublicPluginApiRouteHandler } from "emdash/plugin-utils";

const notFound = () => new Response("Not found", { status: 404, headers: { "cache-control": "no-store" } });

/**
 * Long max-age + stale-while-revalidate: an expired copy is served at once while it refreshes, so an agent never waits for
 * the plugin's cold regeneration (about 450 ms measured). Edits reach the file through the site's cache purge.
 */
const CACHE = "public, max-age=3600, stale-while-revalidate=86400";

export async function GET({ request, locals }: { request: Request; locals: unknown }): Promise<Response> {
	const call = getPublicPluginApiRouteHandler(locals as Parameters<typeof getPublicPluginApiRouteHandler>[0]);
	if (!call) return notFound();
	const req = new Request(new URL("/_emdash/api/plugins/seo/llms/txt", request.url), {
		method: "POST",
		headers: { "content-type": "application/json" },
		body: "{}",
	});
	const res = await call("seo", "POST", "llms/txt", req);
	const data = res.success ? (res.data as { enabled?: boolean; body?: string } | null) : null;
	if (!data?.enabled || !data.body) return notFound();
	return new Response(data.body, { headers: { "content-type": "text/plain; charset=utf-8", "cache-control": CACHE } });
}
