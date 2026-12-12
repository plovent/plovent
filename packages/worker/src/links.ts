/**
 * Campaign links on the site's own address (API.md §5.71):
 * `https://www.example.com/go/spring` in place of the deployment's
 * `/l/spring`, so what is shared carries the site's name.
 *
 * - **Off unless turned on**: `links: true` answers under `/go`, or
 *   `links: { path: "/r" }` under a path the site picks.
 * - **A path changed keeps its old links.** `former` lists the paths the
 *   site answered under before: a link under one of them is followed as one
 *   under `path` is, straight to its destination in one redirect, and
 *   counted once. Never drop a former path while links under it are shared.
 * - **The deployment says where a link lands**, and counts the click: this
 *   Worker asks it (`/posthog/link`), as the site's own word, through its
 *   binding or signed under the proxy secret, and redirects. It says
 *   whether the request is one to count, a `GET` that is no prefetch or
 *   preview; the deployment judges bots and the limit.
 * - **Nothing a link does fails the site.** A key that is no link's is the
 *   site's own page to answer; a deployment that cannot be reached, or
 *   takes over three seconds, sends the visitor to the site's front page.
 */

/** Where links are followed where `links` is `true` or names no path. */
export const LINKS_PATH = "/go";

/** How long the deployment is waited on to say where a link lands. */
export const LINK_WAIT_MS = 3_000;

export interface LinksOptions {
	/** The path links are followed under, `/go` unless said: `/go/<key>`. */
	path?: string | undefined;
	/** Paths the site answered under before, each still followed as `path` is. */
	former?: readonly string[] | undefined;
}

/** A link's key as an address spells it: the deployment's `LINK_KEY`, in any case. */
const KEY = /^[a-z0-9][a-z0-9_-]{0,63}$/iu;

/**
 * A path links are followed under, as written, without a closing slash; or
 * why it is none: it starts with `/`, is more than `/`, holds no `?`, `#`,
 * `\`, space or empty or dot segment, and is not the first-party path or
 * under it, whose routes are capture's.
 */
export function linkPrefix(path: unknown, firstParty: string): { path: string } | { why: string } {
	if (typeof path !== "string") return { why: "is not a path" };
	const trimmed = path.replace(/\/+$/u, "");
	if (!path.startsWith("/")) return { why: "does not start with `/`" };
	if (trimmed === "") return { why: "is the site's root: every page would be taken for a link" };
	if (/[?#\\\s]/u.test(trimmed)) return { why: "holds a `?`, a `#`, a `\\` or a space" };
	if (
		trimmed
			.split("/")
			.slice(1)
			.some((part) => part === "" || part === "." || part === "..")
	)
		return { why: "holds an empty or a dot segment" };
	if (trimmed === firstParty || trimmed.startsWith(`${firstParty}/`))
		return { why: `is under ${firstParty}, the site's capture` };
	return { path: trimmed };
}

/**
 * The paths links are followed under, the current one first and each once,
 * and those named that are none, with why. None where `links` is off.
 */
export function linkPathsOf(
	links: boolean | LinksOptions | undefined,
	firstParty: string,
): { paths: string[]; refused: Array<{ path: string; why: string }> } {
	if (links === undefined || links === false) return { paths: [], refused: [] };
	const named = links === true ? {} : links;
	const paths: string[] = [];
	const refused: Array<{ path: string; why: string }> = [];
	for (const one of [named.path ?? LINKS_PATH, ...(named.former ?? [])]) {
		const read = linkPrefix(one, firstParty);
		if ("why" in read) refused.push({ path: String(one), why: read.why });
		else if (!paths.includes(read.path)) paths.push(read.path);
	}
	return { paths, refused };
}

/**
 * The key a request follows, where it is a `GET` or `HEAD` to
 * `<path>/<key>` under one of `paths`; undefined for any other request,
 * which is the site's own.
 */
export function linkAsked(request: Request, paths: readonly string[]): string | undefined {
	if (paths.length === 0) return undefined;
	if (request.method !== "GET" && request.method !== "HEAD") return undefined;
	const { pathname } = new URL(request.url);
	for (const path of paths) {
		if (!pathname.startsWith(`${path}/`)) continue;
		let key: string;
		try {
			key = decodeURIComponent(pathname.slice(path.length + 1));
		} catch {
			continue;
		}
		if (KEY.test(key)) return key.toLowerCase();
	}
	return undefined;
}

/** Whether a request is a browser fetching ahead of a click, or a preview of the page, not a visit. */
export function isPrefetch(headers: Headers): boolean {
	return ["purpose", "sec-purpose", "x-purpose", "x-moz"].some((name) =>
		/prefetch|prerender|preview/iu.test(headers.get(name) ?? ""),
	);
}

/** Where a link lands, as the deployment answered: an `https:` address, or undefined for anything else. */
export function landingOf(answer: unknown): string | undefined {
	if (answer === null || typeof answer !== "object") return undefined;
	const url = (answer as { url?: unknown }).url;
	if (typeof url !== "string" || !URL.canParse(url)) return undefined;
	return new URL(url).protocol === "https:" ? url : undefined;
}
