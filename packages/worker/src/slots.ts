/**
 * Generative Slots at the edge (the internal plan's B2 and A1's route
 * map): what a site's build tells its Worker of its slots, and what the
 * Worker does with it.
 *
 * - **The route map.** The build's catalogue says which slots each route
 *   renders (`routes`, `*` every route). A slot experiment is one whose
 *   variants' values name a slot (`{ slot, … }`); on a route that renders
 *   none of its slot it shows nothing, so it is left out of the page's
 *   view and variant vector (`offRouteFlags`), and a route is kept as as
 *   many pages as its own experiments make. Every other experiment, a code
 *   branch's, stays as before; and a slot the catalogue does not hold, or
 *   holds with no route, is taken to be on every route.
 * - **Prerendered pages.** A page built once, for no one, renders each
 *   slot's control in a `<plovent-slot data-slot data-spec>` element, and
 *   the build renders each live variant of it, on that page, to an HTML
 *   fragment, kept with the server's own build (never the client's
 *   assets): `pages[path][slot][specHash]`, one a place the slot is on the
 *   page. The Worker swaps the fragment for the variant the page's view
 *   shows into the element (`swapSlots`) and writes the same value into the
 *   page's bootstrap (`slots`), which the browser hydrates the slot from: the
 *   bootstrap is the only source of a slot's props in the browser, so markup
 *   is never swapped without its props. A variant with no fragment (made or
 *   changed since the build) is shown as the control, and nothing written:
 *   no exposure (`missing`, said in `Server-Timing` as
 *   `slot_fragment_missing`).
 */

import type { FlagValue } from "@plovent/browser/flags";
import type { LocalFeed } from "./local.ts";
import type { SlotImageOptions } from "./slot-images.ts";

/** The element a slot's markup is rendered in, which a fragment is swapped into. */
export const SLOT_ELEMENT = "plovent-slot";

/** What a site's build tells its Worker of its slots: `@plovent/vite`'s `plovent/slots.js`. */
export interface SlotManifest {
	readonly format: 1;
	/** The build that made it (`buildId`). */
	readonly build?: string | undefined;
	/** Every slot the catalogue holds, by key. */
	readonly slots: readonly string[];
	/** Each route's slots, by route, as the catalogue maps them: `*` is every route. */
	readonly routes: Readonly<Record<string, readonly string[]>>;
	/**
	 * The prerendered pages that render a slot, by path (`/`, `/landing`):
	 * each slot's fragments by the spec hash of the value each was rendered
	 * with, one a place the slot is on the page, each an index into `html`.
	 */
	readonly pages: Readonly<
		Record<string, Readonly<Record<string, Readonly<Record<string, readonly number[]>>>>>
	>;
	/** The fragments' HTML, each once. */
	readonly html: readonly string[];
	/** The Worker's static assets binding, a prerendered page is had from. */
	readonly binding?: string | undefined;
	/**
	 * The slots defined with `lcp` (B5), by key, each with its image's
	 * options: the image of the variant a page shows is preloaded in its head.
	 */
	readonly lcp?: Readonly<Record<string, SlotImageOptions>> | undefined;
}

/** A slot's value as a page shows it: what the bootstrap's `slots` holds for each, and the browser renders. */
export interface ShownSlot {
	readonly flag: string;
	readonly variant: string;
	readonly value: FlagValue;
}

const isObject = (value: unknown): value is Record<string, unknown> =>
	typeof value === "object" && value !== null && !Array.isArray(value);

/** Whether `value` is a manifest this reads: anything else is none. */
export function readSlotManifest(value: unknown): SlotManifest | undefined {
	if (!isObject(value) || value.format !== 1) return undefined;
	if (!Array.isArray(value.slots) || !isObject(value.routes)) return undefined;
	if (!isObject(value.pages) || !Array.isArray(value.html)) return undefined;
	return value as unknown as SlotManifest;
}

/**
 * JSON with every object's keys sorted, at any depth, and undefined fields
 * left out: `@plovent/flags`' and `@plovent/vite/slots`' `canonical`, so a
 * value's hash here is its spec hash there.
 */
export function canonicalJson(value: unknown): string {
	if (Array.isArray(value))
		return `[${value.map((item) => canonicalJson(item ?? null)).join(",")}]`;
	if (value !== null && typeof value === "object") {
		const fields = Object.entries(value)
			.filter(([, field]) => field !== undefined)
			.sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
			.map(([key, field]) => `${JSON.stringify(key)}:${canonicalJson(field)}`);
		return `{${fields.join(",")}}`;
	}
	return JSON.stringify(value) ?? "null";
}

/** A slot variant's spec hash, `$slot_spec_hash`: SHA-256 of its value's canonical JSON, in hex. */
export async function specHashOf(value: unknown): Promise<string> {
	const digest = await crypto.subtle.digest(
		"SHA-256",
		new TextEncoder().encode(canonicalJson(value)),
	);
	return [...new Uint8Array(digest)].map((byte) => byte.toString(16).padStart(2, "0")).join("");
}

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

/** A route's segments as a pattern: each a literal, one segment (`$id`, `[slug]`), or the rest (`$`, `[...rest]`). */
type Segment = { readonly literal: string } | "one" | "rest" | "unknown";

function segmentOf(part: string): Segment {
	if (part === "$" || /^\[\.\.\.[^\]]*\]$/u.test(part)) return "rest";
	if (/^\$[A-Za-z_][\w]*$/u.test(part) || /^\[[^\].]+\]$/u.test(part)) return "one";
	// An optional segment, a group, or anything else a route may be written with: not read.
	if (/[$[\]{}()*?]/u.test(part)) return "unknown";
	return { literal: part };
}

/**
 * Whether a catalogue route (`/`, `/posts/$id`, `/blog/[slug]`, `/docs/$`,
 * `/[...rest]`, `*`) is the page at `path`. A route written in a way not
 * read here is taken to match every page, so a slot is never left out of
 * one it may be on.
 */
export function routeMatches(route: string, path: string): boolean {
	if (route === "*") return true;
	const want = route
		.split("/")
		.filter((part) => part !== "")
		.map(segmentOf);
	if (want.includes("unknown")) return true;
	const have = pagePath(path)
		.split("/")
		.filter((part) => part !== "");
	for (const [index, segment] of want.entries()) {
		if (segment === "rest") return true;
		const part = have[index];
		if (part === undefined) return false;
		if (segment === "one") continue;
		if (segment === "unknown") return true;
		let decoded = part;
		try {
			decoded = decodeURIComponent(part);
		} catch {
			// as it is, then
		}
		if (segment.literal !== decoded && segment.literal !== part) return false;
	}
	return have.length === want.length;
}

/** The slots the page at `path` may render, by the catalogue's routes: every one `*` names among them. */
export function routeSlots(manifest: SlotManifest, path: string): Set<string> {
	const slots = new Set<string>();
	for (const [route, keys] of Object.entries(manifest.routes)) {
		if (routeMatches(route, path)) for (const key of keys) slots.add(key);
	}
	// A slot the catalogue holds on no route at all: it may be on any.
	const routed = new Set(Object.values(manifest.routes).flat());
	for (const key of manifest.slots) if (!routed.has(key)) slots.add(key);
	return slots;
}

/**
 * Each slot experiment's flag in the feed, by flag key: the slot its
 * experiment rules' variants name (`{ slot, … }`, the control's `{ slot }`
 * too). A flag whose variants name more than one slot, or none, is no slot
 * experiment's.
 */
export function slotFlags(feed: Pick<LocalFeed, "flags">): Map<string, string> {
	const found = new Map<string, string>();
	for (const flag of feed.flags) {
		const named = new Set<string>();
		for (const rule of flag.filters.rules) {
			if (rule.rule_type !== "experiment") continue;
			for (const variant of rule.variants) {
				const value: unknown = variant.value;
				if (isObject(value) && typeof value.slot === "string") named.add(value.slot);
			}
		}
		if (named.size === 1) found.set(flag.key, [...named][0] as string);
	}
	return found;
}

const offRoute = new WeakMap<object, Map<string, ReadonlySet<string>>>();

/**
 * The slot experiments the page at `path` cannot show, by flag key: those
 * whose slot the catalogue holds and routes only elsewhere. Left out of the
 * page's view, variants and vector, and of the pages its route is counted to
 * make. Kept per feed and path, the feed being replaced whole when it changes.
 */
export function offRouteFlags(
	feed: Pick<LocalFeed, "flags">,
	manifest: SlotManifest,
	path: string,
): ReadonlySet<string> {
	const key = pagePath(path);
	let byPath = offRoute.get(feed);
	if (!byPath) {
		byPath = new Map();
		offRoute.set(feed, byPath);
	}
	const known = byPath.get(key);
	if (known) return known;
	const catalogued = new Set(manifest.slots);
	const here = routeSlots(manifest, key);
	const skip = new Set<string>();
	for (const [flag, slot] of slotFlags(feed)) {
		if (catalogued.has(slot) && !here.has(slot)) skip.add(flag);
	}
	// Bounded: a site's paths are many, its routes few.
	if (byPath.size > 500) byPath.clear();
	byPath.set(key, skip);
	return skip;
}

/** The prerendered page at `path`'s slots, where the build made fragments for it. */
export function prerenderedPage(
	manifest: SlotManifest | undefined,
	path: string,
): SlotManifest["pages"][string] | undefined {
	if (!manifest) return undefined;
	const key = pagePath(path);
	return Object.hasOwn(manifest.pages, key) ? manifest.pages[key] : undefined;
}

/** A slot as a prerendered page shows it: the value, and the fragment for each place it is on the page. */
export interface SlotSwap extends ShownSlot {
	readonly slot: string;
	readonly spec: string;
	readonly fragments: readonly string[];
}

/** What a prerendered page's slots show: those swapped, and those whose variant has no fragment. */
export interface SlotSwaps {
	readonly swaps: readonly SlotSwap[];
	/** Slots whose variant has no fragment: shown as built, the control, and no exposure. */
	readonly missing: readonly string[];
}

/**
 * The page's slots as its view shows them: for each slot on the
 * prerendered page, the experiment of the view whose value names it (the
 * first by key, as the browser's `resolveSlot` picks), and the fragment the
 * build rendered for that value's spec hash; a value the build did not
 * render, or validated and refused (it rendered none), is `missing`. A slot
 * no experiment of the view names is left as built.
 */
export async function slotSwaps(
	experiments: Readonly<Record<string, { readonly variant: string; readonly value: unknown }>>,
	manifest: SlotManifest,
	path: string,
): Promise<SlotSwaps> {
	const page = prerenderedPage(manifest, path);
	if (!page) return { swaps: [], missing: [] };
	const swaps: SlotSwap[] = [];
	const missing: string[] = [];
	const flags = Object.keys(experiments).sort();
	for (const slot of Object.keys(page).sort()) {
		const flag = flags.find((key) => {
			const value = experiments[key]?.value;
			return isObject(value) && value.slot === slot;
		});
		const shown = flag === undefined ? undefined : experiments[flag];
		if (flag === undefined || !shown) continue;
		const spec = await specHashOf(shown.value);
		const indices = Object.hasOwn(page[slot] ?? {}, spec) ? page[slot]?.[spec] : undefined;
		const fragments = (indices ?? []).map((index) => manifest.html[index]);
		if (!indices || fragments.length === 0 || fragments.some((one) => typeof one !== "string")) {
			missing.push(slot);
			continue;
		}
		swaps.push({
			slot,
			flag,
			variant: shown.variant,
			// A flag's value, as the feed gave it: JSON.
			value: shown.value as FlagValue,
			spec,
			fragments: fragments as string[],
		});
	}
	return { swaps, missing };
}

/** The bootstrap's `slots`: each slot swapped, its flag, variant and value, which the browser renders it with. */
export function shownSlots(swaps: readonly SlotSwap[]): Record<string, ShownSlot> {
	return Object.fromEntries(
		swaps.map((one) => [one.slot, { flag: one.flag, variant: one.variant, value: one.value }]),
	);
}

/**
 * The page with each slot's fragment swapped into its element, place by
 * place, its `data-spec` the value's: as it streams (`HTMLRewriter`). The
 * response unchanged where there is nothing to swap or no `HTMLRewriter`.
 */
export function swapSlots(response: Response, swaps: readonly SlotSwap[]): Response {
	if (swaps.length === 0 || typeof HTMLRewriter === "undefined") return response;
	const bySlot = new Map(swaps.map((one) => [one.slot, one]));
	const seen = new Map<string, number>();
	return new HTMLRewriter()
		.on(SLOT_ELEMENT, {
			element(element) {
				const slot = element.getAttribute("data-slot");
				if (slot === null) return;
				const place = seen.get(slot) ?? 0;
				seen.set(slot, place + 1);
				const swap = bySlot.get(slot);
				const html = swap?.fragments[place];
				if (!swap || html === undefined) return;
				element.setAttribute("data-spec", swap.spec);
				element.setInnerContent(html, { html: true });
			},
		})
		.transform(response);
}
