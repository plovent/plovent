/**
 * A site's routes, as its slot catalogue's route map writes them, read as
 * the page paths they match: what `@plovent/worker` puts a slot on a page
 * by (`routeSlots`), and what a router reads to tell a tagged visit landed
 * off the page it routes (`url_expanded`, `routers.ts`). Pure, so the
 * deployment's `/flags` and the site's Worker read a route alike.
 */

/**
 * A request's path as a prerendered page's is kept: no trailing `/` but
 * the root's, and `index.html` and `.html` left off, as the static assets
 * serve `/landing/index.html` at `/landing` and `/landing/`.
 */
export function pagePath(pathname: string): string {
	let path = pathname.replace(/\/index\.html$/u, "/").replace(/\.html$/u, "");
	while (path.length > 1 && path.endsWith("/")) path = path.slice(0, -1);
	return path === "" ? "/" : path;
}

/**
 * A route's segment as a pattern: a literal; one segment, any (`$id`,
 * `{$id}`, `[slug]`) or of a pattern (`post-{$id}.json`, `[lang]-[ver]`);
 * one or none (`{-$lang}`); or the rest, any number (`$`, `[...rest]`).
 */
type Segment =
	| { readonly kind: "literal"; readonly text: string; readonly written?: string }
	| { readonly kind: "one"; readonly pattern?: RegExp }
	| { readonly kind: "optional" }
	| { readonly kind: "rest" };

const NAME = "[A-Za-z_][\\w]*";
const escaped = (text: string): string => text.replace(/[.*+?^${}()|[\]\\]/gu, "\\$&");

/**
 * A route id's segment read as the page paths it matches: null where it is
 * no part of the path (a pathless layout's `_auth`, a group's `(marketing)`),
 * undefined where it is written in a way not read here.
 */
function segmentOf(written: string): Segment | null | undefined {
	// TanStack Router: a group, and a pathless layout (`_auth`, the root's `__root`), are no part of the path.
	if (/^\(.+\)$/u.test(written) || written.startsWith("_")) return null;
	// `posts_`: a route un-nested from its parent's layout, at the same path.
	const part = written.length > 1 && written.endsWith("_") ? written.slice(0, -1) : written;
	if (part === "$" || part === "{$}" || new RegExp(`^\\[\\.\\.\\.${NAME}\\]$`, "u").test(part))
		return { kind: "rest" };
	if (new RegExp(`^(?:\\$${NAME}|\\{\\$${NAME}\\}|\\[${NAME}\\])$`, "u").test(part))
		return { kind: "one" };
	if (new RegExp(`^\\{-\\$${NAME}\\}$`, "u").test(part)) return { kind: "optional" };
	if (!/[$[\]{}()*?\\]/u.test(part))
		return { kind: "literal", text: part, ...(part === written ? {} : { written }) };
	// A segment with a parameter inside it: TanStack's `post-{$id}.json`, Astro's `[lang]-[version]`.
	const pieces = part.split(new RegExp(`(\\{\\$${NAME}\\}|\\[${NAME}\\])`, "u"));
	const literals = pieces.filter((_, index) => index % 2 === 0);
	if (literals.some((text) => /[$[\]{}()*?\\]/u.test(text))) return undefined;
	const pattern = pieces
		.map((piece, index) => (index % 2 === 0 ? escaped(piece) : "[^/]+"))
		.join("");
	return { kind: "one", pattern: new RegExp(`^${pattern}$`, "u") };
}

/** A catalogue route read as a pattern of page paths, or undefined where it is not read here. */
interface RoutePattern {
	readonly segments: readonly Segment[];
	/** An index route's (`/`, `/posts/`): its own page alone. Else its subtree's too, as a layout's is. */
	readonly exact: boolean;
}

function routePattern(route: string): RoutePattern | undefined {
	const segments: Segment[] = [];
	for (const written of route.split("/").filter((part) => part !== "")) {
		const segment = segmentOf(written);
		if (segment === undefined) return undefined;
		if (segment !== null) segments.push(segment);
	}
	// An index route ends in `/` (TanStack Start's `/posts/`, and `/` itself); any other may be a
	// layout, whose pages are below it (`/posts` of `/posts/42`, `/_auth` of every page), which a
	// catalogue cannot tell from a leaf, so its subtree is taken: a slot is never left out of a
	// page it may be on.
	return { segments, exact: route.endsWith("/") };
}

function matchesFrom(
	pattern: RoutePattern,
	at: number,
	parts: readonly string[],
	from: number,
): boolean {
	if (at === pattern.segments.length) return pattern.exact ? from === parts.length : true;
	const segment = pattern.segments[at] as Segment;
	if (segment.kind === "rest") return true;
	if (segment.kind === "optional") {
		return (
			matchesFrom(pattern, at + 1, parts, from) ||
			(from < parts.length && matchesFrom(pattern, at + 1, parts, from + 1))
		);
	}
	const part = parts[from];
	if (part === undefined) return false;
	let decoded = part;
	try {
		decoded = decodeURIComponent(part);
	} catch {
		// as it is, then
	}
	if (
		segment.kind === "literal" &&
		![segment.text, segment.written].some((text) => text === decoded || text === part)
	)
		return false;
	if (segment.kind === "one" && segment.pattern && !segment.pattern.test(decoded)) return false;
	return matchesFrom(pattern, at + 1, parts, from + 1);
}

/**
 * Whether a catalogue route is the page at `path` (below the router's base,
 * `routePath`), or a layout around it: route ids as TanStack Start writes
 * them (`/`, `/posts/`, `/posts/$id`, `/_auth/dashboard`, `/(marketing)/about`,
 * `/posts_/$id/edit`, `/docs/$`, `/{-$lang}/about`, `/file-{$id}.json`) and
 * Astro's (`/blog/[slug]`, `/[...rest]`), and `*`. A route that is not an
 * index route matches its subtree too, as a layout's slot renders on every
 * page below it; one written in a way not read here matches every page, so a
 * slot is never left out of one it may be on.
 */
export function routeMatches(route: string, path: string): boolean {
	if (route === "*") return true;
	const pattern = routePattern(route);
	if (!pattern) return true;
	const parts = pagePath(path)
		.split("/")
		.filter((part) => part !== "");
	return matchesFrom(pattern, 0, parts, 0);
}
