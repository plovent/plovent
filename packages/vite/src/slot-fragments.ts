/**
 * Prerendered pages' slot fragments (Generative Slots, the internal plan
 * plan's B2). A page a build prerenders is built for no one: each slot on
 * it renders the code's own props, the control's, in its
 * `<plovent-slot data-slot data-spec>` element, and, while the build
 * prerenders, each live variant of it too, beside them on the same page and
 * in the same place, in a `<template data-plovent-fragment="<spec hash>">`
 * (`@plovent/vite/react`'s `defineSlot`, `@plovent/astro`'s `<Slot>`). Once
 * the framework has written its pages, the build takes those templates out
 * of each page and keeps them as the page's fragments, by slot, spec hash
 * and place, in `plovent/slots.js` beside the Worker (`SlotManifest`),
 * never with the client's assets: a draft's variant is no one's to read.
 * The Worker swaps the fragment of the variant a visitor's page shows into
 * its slot's element, and the page is had from the static assets through
 * it, which `run_worker_first` in the Worker's deploy config asks for.
 *
 * `plovent/slots.js` also holds the catalogue's route map (A1), which the
 * Worker reads for every page: it is a module of the Worker's own, made by
 * the build as a chunk of the server's bundle (`virtual:plovent/slot-data`)
 * and written whole once the catalogue and the pages are known, so it is
 * loaded once an isolate, read by nothing else, and served to no one.
 */

import { readdirSync, readFileSync, writeFileSync } from "node:fs";
import { readdir, readFile, writeFile } from "node:fs/promises";
import { join, relative, sep } from "node:path";
import { FRAGMENT_ATTRIBUTE, SLOT_ELEMENT, templateEnd, withoutFragments } from "./slots.ts";

/** Every HTML file under a directory, absolute, read as the process exits. */
function htmlUnderSync(dir: string): string[] {
	const out: string[] = [];
	const walk = (at: string) => {
		let entries: import("node:fs").Dirent[] = [];
		try {
			entries = readdirSync(at, { withFileTypes: true });
		} catch {
			return;
		}
		for (const entry of entries) {
			const path = join(at, entry.name);
			if (entry.isDirectory()) walk(path);
			else if (entry.name.endsWith(".html")) out.push(path);
		}
	};
	walk(dir);
	return out.sort();
}

/** Every HTML file under a directory, absolute. */
async function htmlUnder(dir: string): Promise<string[]> {
	const out: string[] = [];
	const walk = async (at: string) => {
		for (const entry of await readdir(at, { withFileTypes: true }).catch(() => [])) {
			const path = join(at, entry.name);
			if (entry.isDirectory()) await walk(path);
			else if (entry.name.endsWith(".html")) out.push(path);
		}
	};
	await walk(dir);
	return out.sort();
}

/** Where the Worker's slot data is written, under the server's output: a module of its own. */
export const SLOT_DATA_FILE = join("plovent", "slots.js");

/** The static assets binding the build gives a Worker that has none named. */
export const ASSETS_BINDING = "ASSETS";

/**
 * The most fragments' HTML a build keeps, all told: past it a slot's are
 * left out of a page, every arm's, said once.
 */
export const FRAGMENTS_LIMIT = 4 * 1024 * 1024;

/** What `plovent/slots.js` holds: `@plovent/worker`'s `SlotManifest`. */
export interface SlotData {
	format: 1;
	build: string;
	slots: string[];
	routes: Record<string, string[]>;
	pages: Record<string, Record<string, Record<string, number[]>>>;
	html: string[];
	binding?: string;
	/** The router's base path (`/docs`), which `routes` are below; none at the domain's root. */
	base?: string;
	/** Each page's slots held within others, by path: every slot around each. */
	nested?: Record<string, Record<string, string[]>>;
	/** Each page's slots whose fragments were left out, every arm's, by path. */
	left?: Record<string, string[]>;
	/** The slots defined with `lcp`, each with its image's options (B5). */
	lcp?: Record<string, { widths?: readonly number[] | undefined; sizes?: string | undefined }>;
}

/** A module whose default export is `data`, for the Worker to import. */
export const slotDataModule = (data: SlotData | null): string =>
	`export default ${JSON.stringify(data)};\n`;

/** A page's slots as the build took them out: by slot, by spec hash, the fragment for each place. */
export type PageFragments = Record<string, Record<string, string[]>>;

/** A prerendered page taken apart (`takeFragments`). */
export interface TakenPage {
	/** The page without any fragment, as the browser hydrates it. */
	html: string;
	/** Its slots' fragments, by slot, spec hash and place. */
	slots: PageFragments;
	/** How many places each slot is on the page. */
	places: Record<string, number>;
	/**
	 * Each slot held within others, in the page or in one of their fragments:
	 * every slot around it, by slot.
	 */
	nested: Record<string, string[]>;
}

const attribute = (tag: string, name: string): string | undefined => {
	const found = new RegExp(`\\s${name}\\s*=\\s*(?:"([^"]*)"|'([^']*)'|([^\\s>]+))`, "u").exec(tag);
	return found ? (found[1] ?? found[2] ?? found[3]) : undefined;
};

const decodeAttribute = (value: string): string =>
	value
		.replace(/&quot;/gu, '"')
		.replace(/&#x27;|&#39;/gu, "'")
		.replace(/&lt;/gu, "<")
		.replace(/&gt;/gu, ">")
		.replace(/&amp;/gu, "&");

/** A slot's element's opening tag, its key in `data-slot`. */
const SLOT_TAG = new RegExp(`<${SLOT_ELEMENT}\\b[^>]*>`, "giu");

/** The slots whose elements `html` holds, by key. */
const slotsIn = (html: string): string[] => {
	const found: string[] = [];
	for (const tag of html.matchAll(new RegExp(SLOT_TAG.source, SLOT_TAG.flags))) {
		const slot = attribute(tag[0], "data-slot");
		if (slot !== undefined) found.push(decodeAttribute(slot));
	}
	return found;
};

/**
 * A prerendered page's fragments taken out: each `<template
 * data-plovent-fragment>` the page's slots rendered, kept as the fragment
 * of the slot whose element holds it, at its place among that slot's on the
 * page, and the page without any of them, as the browser hydrates it. A
 * fragment is kept without any template within it (`withoutFragments`): a
 * slot within another's fragment is the code's own props there, and its
 * variants ship to no one. Each slot within another, in the page or in a
 * fragment of it, is listed with every slot around it (`nested`).
 */
export function takeFragments(html: string): TakenPage {
	const slots: PageFragments = {};
	const places: Record<string, number> = {};
	const nested: Record<string, string[]> = {};
	const within = (slot: string, around: readonly string[]) => {
		const list = (nested[slot] ??= []);
		for (const outer of around) if (outer !== slot && !list.includes(outer)) list.push(outer);
	};
	const open: Array<{ slot: string; place: number }> = [];
	const token = new RegExp(
		`<${SLOT_ELEMENT}\\b[^>]*>|</${SLOT_ELEMENT}\\s*>|<template\\b[^>]*\\s${FRAGMENT_ATTRIBUTE}\\b[^>]*>`,
		"giu",
	);
	let out = "";
	let from = 0;
	for (let found = token.exec(html); found; found = token.exec(html)) {
		const tag = found[0];
		if (tag.startsWith("</")) {
			open.pop();
			continue;
		}
		if (!tag.toLowerCase().startsWith("<template")) {
			const slot = attribute(tag, "data-slot");
			if (slot === undefined) continue;
			const key = decodeAttribute(slot);
			const place = places[key] ?? 0;
			places[key] = place + 1;
			if (open.length > 0)
				within(
					key,
					open.map((one) => one.slot),
				);
			open.push({ slot: key, place });
			continue;
		}
		// The template's own end: past every template it holds. One never closed is left in the
		// page, which the build's last check refuses (`fragmentsLeft`).
		const start = found.index;
		const ended = templateEnd(html, start + tag.length);
		if (!ended) break;
		const spec = attribute(tag, FRAGMENT_ATTRIBUTE);
		const holder = open.at(-1);
		if (spec !== undefined && holder) {
			const body = withoutFragments(html.slice(start + tag.length, ended.end));
			const around = open.map((one) => one.slot);
			for (const inner of slotsIn(body)) within(inner, around);
			const bySpec = (slots[holder.slot] ??= {});
			const list = (bySpec[decodeAttribute(spec)] ??= []);
			list[holder.place] = body;
		}
		out += html.slice(from, start);
		from = ended.close;
		token.lastIndex = ended.close;
	}
	out += html.slice(from);
	return { html: out, slots, places, nested };
}

/** A prerendered page's path, from its file under the client's output: `landing/index.html` is `/landing`. */
export function pageOfFile(file: string): string {
	const path = `/${file.split(sep).join("/")}`
		.replace(/\/index\.html$/u, "/")
		.replace(/\.html$/u, "");
	return path.length > 1 && path.endsWith("/") ? path.slice(0, -1) : path;
}

/** The paths a page is asked for at, which its Worker must run first for: `/landing`, `/landing/`, `/landing/index.html`. */
export function pagePatterns(path: string): string[] {
	if (path === "/") return ["/", "/index.html"];
	return [path, `${path}/`, `${path}/index.html`, `${path}.html`];
}

/**
 * The paths a page written at `path` is asked for at under the router's
 * `base`: its file's own, and below the base where the framework writes its
 * pages without it (TanStack Start's prerender does), which the Worker
 * finds them by.
 */
export function servedPatterns(path: string, base: string | undefined): string[] {
	const root = (base ?? "").replace(/\/+$/u, "");
	const own = pagePatterns(path);
	if (!root.startsWith("/") || path === root || path.startsWith(`${root}/`)) return own;
	return [...own, ...pagePatterns(path === "/" ? root : `${root}${path}`)];
}

/**
 * The router's base path a build's routes and pages are below, from its
 * resolved Vite config: TanStack Start's router `basepath`, which it defines
 * as `TSS_ROUTER_BASEPATH` (Vite's `base` unless the site sets its own),
 * else Vite's `base`, which Astro sets to its own. Undefined at the domain's
 * root, and for a base that is a full URL or relative, which name no path.
 */
export function routerBaseOf(config: {
	readonly base?: string | undefined;
	readonly define?: Readonly<Record<string, unknown>> | undefined;
}): string | undefined {
	const defined =
		config.define?.["process.env.TSS_ROUTER_BASEPATH"] ??
		config.define?.["import.meta.env.TSS_ROUTER_BASEPATH"];
	let base: string | undefined = config.base?.startsWith("/") ? config.base : undefined;
	if (typeof defined === "string") {
		try {
			const read: unknown = JSON.parse(defined);
			if (typeof read === "string" && !/^[a-z][a-z\d+.-]*:/iu.test(read) && !read.startsWith("."))
				base = read;
		} catch {
			// Vite's, then
		}
	}
	const path = (base ?? "").replace(/^\/+|\/+$/gu, "");
	return path === "" ? undefined : `/${path}`;
}

/**
 * The catalogue's routes as the Worker reads them: a route the build's
 * module graph holds with every route below it (`tree`) is written as
 * itself and each of those, each as an index route (`/docs/`,
 * `/docs/$page/`), its own page alone, so a layout's slot is on the pages
 * the layout renders and no other: a pathless layout's (`/_marketing`) on
 * those within it, never every page. `*`, an index route, and a route the
 * graph does not hold are kept as they are, which the Worker reads as a
 * layout's, its whole subtree.
 */
export function exactRoutes(
	routes: Readonly<Record<string, readonly string[]>>,
	tree: Iterable<string>,
): Record<string, string[]> {
	const known = [...tree];
	const out = new Map<string, Set<string>>();
	const add = (route: string, keys: readonly string[]) => {
		const set = out.get(route) ?? new Set<string>();
		for (const key of keys) set.add(key);
		out.set(route, set);
	};
	for (const [route, keys] of Object.entries(routes)) {
		if (route === "*" || route.endsWith("/") || !known.includes(route)) {
			add(route, keys);
			continue;
		}
		add(`${route}/`, keys);
		for (const id of known) {
			if (id.startsWith(`${route}/`)) add(id.endsWith("/") ? id : `${id}/`, keys);
		}
	}
	return Object.fromEntries(
		[...out]
			.sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
			.map(([route, keys]) => [route, [...keys].sort()]),
	);
}

/** What the build knows once its server is written, for the pages' fragments once they are. */
export interface PendingSlots {
	/** The client's output, where the framework writes the prerendered pages. */
	readonly clientDir: string;
	/** The server's output, where `plovent/slots.js` and the deploy config are. */
	readonly serverDir: string;
	readonly data: SlotData;
	readonly warn: (message: string) => void;
	readonly info: (message: string) => void;
}

/** Each build's pending slots in this process, by its root: what the build hands a framework's prerender. */
export const pendingSlots = new Map<string, PendingSlots>();

/** Writes the Worker's slot data. */
export async function writeSlotData(serverDir: string, data: SlotData): Promise<void> {
	await writeFile(join(serverDir, SLOT_DATA_FILE), slotDataModule(data));
}

/** Whether `html` holds a slot fragment's template, which no page may ship with. */
export const holdsFragments = (html: string): boolean =>
	new RegExp(`<template\\b[^>]*\\s${FRAGMENT_ATTRIBUTE}\\b`, "iu").test(html);

/** The pages under the client's output still holding a slot fragment's template, by file. */
export async function fragmentsLeft(clientDir: string): Promise<string[]> {
	const left: string[] = [];
	for (const path of await htmlUnder(clientDir)) {
		if (holdsFragments(await readFile(path, "utf8"))) left.push(relative(clientDir, path));
	}
	return left;
}

/**
 * Whether every place a slot is on the page has a fragment of each of its
 * arms: else no arm's is kept, as a page half swapped is no variant's.
 */
const whole = (bySpec: Record<string, string[]>, places: number): boolean =>
	Object.values(bySpec).every(
		(list) => list.length === places && list.every((one) => typeof one === "string"),
	);

/**
 * The prerendered pages' fragments, once the framework has written them:
 * taken out of each page under the client's output (`takeFragments`), kept
 * in `plovent/slots.js` by page, and the Worker asked to run first for
 * those pages, with its static assets bound (`assets.run_worker_first`,
 * `assets.binding` in the server's `wrangler.json`), so each is had through
 * it. A slot's fragments on a page are kept whole or not at all: every
 * arm's, the control's too, at every place it is on the page, within the
 * build's cap (`FRAGMENTS_LIMIT`), else none of them, listed in `left` so
 * its experiment is shown on that page to no arm (an arm swapped and
 * exposed where another is not would skew the split), said once. Once a
 * build; no page may be left holding a template, which fails the build.
 */
export async function finishSlotFragments(root: string): Promise<void> {
	const pending = pendingSlots.get(root);
	if (!pending) return;
	pendingSlots.delete(root);
	const { clientDir, serverDir, data } = pending;
	const pages: SlotData["pages"] = {};
	const nested: NonNullable<SlotData["nested"]> = {};
	const left: NonNullable<SlotData["left"]> = {};
	const html: string[] = [];
	const index = new Map<string, number>();
	let bytes = 0;
	for (const path of await htmlUnder(clientDir)) {
		const text = await readFile(path, "utf8");
		if (!text.includes(FRAGMENT_ATTRIBUTE)) continue;
		const taken = takeFragments(text);
		await writeFile(path, taken.html);
		const at = pageOfFile(relative(clientDir, path));
		const page: SlotData["pages"][string] = {};
		for (const [slot, bySpec] of Object.entries(taken.slots).sort(([a], [b]) => (a < b ? -1 : 1))) {
			const size = Object.values(bySpec)
				.flat()
				.reduce((sum, one) => sum + Buffer.byteLength(one ?? ""), 0);
			const complete = whole(bySpec, taken.places[slot] ?? 0);
			if (!complete || bytes + size > FRAGMENTS_LIMIT) {
				(left[at] ??= []).push(slot);
				pending.warn(
					complete
						? `Plovent: the slot \`${slot}\`'s fragments on ${at} are left out, as the prerendered pages' fragments are past ${FRAGMENTS_LIMIT / 1024 / 1024} MB: its experiment is shown there to no arm, the control's neither.`
						: `Plovent: the slot \`${slot}\` is on ${at} at a place that rendered no fragment of it, so none of its fragments there are kept: its experiment is shown there to no arm, the control's neither.`,
				);
				continue;
			}
			bytes += size;
			page[slot] = {};
			for (const [spec, places] of Object.entries(bySpec)) {
				page[slot][spec] = places.map((one) => {
					let found = index.get(one);
					if (found === undefined) {
						found = html.length;
						html.push(one);
						index.set(one, found);
					}
					return found;
				});
			}
		}
		const around = Object.fromEntries(
			Object.entries(taken.nested).filter(([slot, outers]) => slot in page && outers.length > 0),
		);
		if (Object.keys(around).length > 0) nested[at] = around;
		if (Object.keys(page).length > 0 || left[at]) pages[at] = page;
	}
	const stuck = await fragmentsLeft(clientDir);
	if (stuck.length > 0) {
		throw new Error(
			`Plovent: ${stuck.join(", ")} still ${stuck.length === 1 ? "holds" : "hold"} a slot fragment's template the build could not take out, which would ship every live variant of the slot, drafts too, to every visitor: the build stops here.`,
		);
	}
	if (Object.keys(pages).length === 0) return;
	const binding = await assetsInDeployConfig(
		serverDir,
		Object.keys(pages).flatMap((path) => servedPatterns(path, data.base)),
	);
	await writeSlotData(serverDir, {
		...data,
		pages,
		html,
		...(Object.keys(nested).length > 0 ? { nested } : {}),
		...(Object.keys(left).length > 0 ? { left } : {}),
		...(binding ? { binding } : {}),
	});
	const count = Object.values(pages).reduce(
		(sum, page) =>
			sum + Object.values(page).reduce((n, bySpec) => n + Object.keys(bySpec).length, 0),
		0,
	);
	pending.info(
		`Plovent: ${count} slot ${count === 1 ? "fragment" : "fragments"} kept for ${Object.keys(pages).length} prerendered ${Object.keys(pages).length === 1 ? "page" : "pages"}, which the Worker serves.`,
	);
}

/**
 * A build's pages whose fragments were never taken out (`finishSlotFragments`
 * not run: a framework's prerender that ended without closing its server),
 * as its process exits: each template taken out of them, so none ships, and
 * the build failed in words. The pages, by file.
 */
export function abandonSlotFragments(root: string): string[] {
	const pending = pendingSlots.get(root);
	if (!pending) return [];
	pendingSlots.delete(root);
	const stripped: string[] = [];
	for (const path of htmlUnderSync(pending.clientDir)) {
		const text = readFileSync(path, "utf8");
		if (!holdsFragments(text)) continue;
		writeFileSync(path, withoutFragments(text));
		stripped.push(relative(pending.clientDir, path));
	}
	if (stripped.length > 0) {
		console.error(
			`Plovent: the prerendered pages' slot fragments were never taken out (${stripped.join(", ")}), as the framework's prerender did not end as it does: the templates are taken out of them, the Worker shows their slots' control, and the build fails.`,
		);
		process.exitCode = 1;
	}
	return stripped;
}

/** The roots whose pending fragments are checked as the process exits, each once. */
const checkedOnExit = new Set<string>();

/** Checks, as the process exits, that the build's pending fragments were taken out (`abandonSlotFragments`). */
export function checkSlotFragmentsOnExit(root: string): void {
	if (checkedOnExit.has(root) || typeof process === "undefined") return;
	checkedOnExit.add(root);
	process.once("exit", () => {
		checkedOnExit.delete(root);
		abandonSlotFragments(root);
	});
}

/**
 * The Worker's deploy config (`wrangler.json` in the server's output, as
 * Cloudflare's Vite plugin writes it) made to run the Worker first at
 * `patterns`, the paths of the pages with slots, and to bind its static assets: its own binding's name,
 * or `ASSETS`. Undefined where there is no such config, when the site's own
 * must say so (said once).
 */
async function assetsInDeployConfig(
	serverDir: string,
	patterns: readonly string[],
): Promise<string | undefined> {
	const file = join(serverDir, "wrangler.json");
	let config: Record<string, unknown>;
	try {
		config = JSON.parse(await readFile(file, "utf8")) as Record<string, unknown>;
	} catch {
		return undefined;
	}
	const assets = (
		typeof config.assets === "object" && config.assets !== null ? config.assets : {}
	) as Record<string, unknown>;
	const binding = typeof assets.binding === "string" ? assets.binding : ASSETS_BINDING;
	const first = assets.run_worker_first;
	const runFirst =
		first === true
			? true
			: [...new Set([...(Array.isArray(first) ? (first as string[]) : []), ...patterns])];
	config.assets = { ...assets, binding, run_worker_first: runFirst };
	await writeFile(file, JSON.stringify(config));
	return binding;
}
