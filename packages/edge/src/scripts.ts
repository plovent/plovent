/**
 * The scripts posthog-js loads from its `api_host` (REPLAY.md §6): its
 * recorder, and the other extensions it loads lazily.
 *
 * posthog-js 1.417 and later asks for `/static/{version}/{name}.js`, and on a
 * load error for `/static/{name}.js?v={version}`
 * (`packages/browser/src/entrypoints/external-scripts-loader.ts`). Each is its
 * npm release's `dist/{name}.js`, so this answers either with that file, from
 * jsDelivr, cached for good: a version's files never change. Both are loaded
 * by a `<script crossorigin="anonymous">`, so the answer carries CORS.
 *
 * Without a version there is no telling which file is meant, so neither is
 * answered.
 */

/** A version npm publishes posthog-js under. */
const VERSION = /^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?$/;

/** A `dist/` file's name, as posthog-js's entry points are named. */
const NAME = /^[a-z0-9][a-z0-9-]*$/;

const SCRIPT_PATH = /^\/static\/(?:([^/]+)\/)?([^/]+)\.js$/;

/** A year: the file at a version never changes. */
const IMMUTABLE = "public, max-age=31536000, immutable";

/** Fetches a script's source; `fetch`, cached by Cloudflare, in a Worker. */
export type ScriptFetcher = (url: string) => Promise<Response>;

export const fetchScriptFromCdn: ScriptFetcher = (url) =>
	fetch(url, { cf: { cacheEverything: true, cacheTtl: 31_536_000 } } as RequestInit);

/** Whether a PostHog path is one of these scripts. */
export function isScriptPath(path: string): boolean {
	return SCRIPT_PATH.test(path);
}

export async function handleScript(
	request: Request,
	path: string,
	fetchScript: ScriptFetcher = fetchScriptFromCdn,
): Promise<Response> {
	if (request.method !== "GET" && request.method !== "HEAD") {
		return new Response("Method not allowed", { status: 405 });
	}
	const [, pathVersion, name] = SCRIPT_PATH.exec(path) ?? [];
	const version = pathVersion ?? new URL(request.url).searchParams.get("v") ?? "";
	if (!name || !NAME.test(name) || !VERSION.test(version)) {
		return new Response("Not found", {
			status: 404,
			headers: { "access-control-allow-origin": "*" },
		});
	}

	const source = await fetchScript(
		`https://cdn.jsdelivr.net/npm/posthog-js@${version}/dist/${name}.js`,
	);
	if (!source.ok) {
		const status = source.status === 404 ? 404 : 502;
		return new Response(status === 404 ? "Not found" : "Bad gateway", {
			status,
			headers: { "access-control-allow-origin": "*" },
		});
	}
	return new Response(request.method === "HEAD" ? null : source.body, {
		status: 200,
		headers: {
			"content-type": "application/javascript; charset=utf-8",
			"cache-control": IMMUTABLE,
			"access-control-allow-origin": "*",
		},
	});
}
