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

import { readdir, readFile, writeFile } from "node:fs/promises";
import { join, relative, sep } from "node:path";
import { FRAGMENT_ATTRIBUTE, SLOT_ELEMENT } from "./slots.ts";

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

/** The most fragments' HTML a build keeps, all told: past it a page's are left out, said once. */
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
	/** The slots defined with `lcp`, each with its image's options (B5). */
	lcp?: Record<string, { widths?: readonly number[] | undefined; sizes?: string | undefined }>;
}

/** A module whose default export is `data`, for the Worker to import. */
export const slotDataModule = (data: SlotData | null): string =>
	`export default ${JSON.stringify(data)};\n`;

/** A page's slots as the build took them out: by slot, by spec hash, the fragment for each place. */
export type PageFragments = Record<string, Record<string, string[]>>;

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

/**
 * A prerendered page's fragments taken out: each `<template
 * data-plovent-fragment>` the page's slots rendered, kept as the fragment
 * of the slot whose element holds it, at its place among that slot's on the
 * page, and the page without any of them, as the browser hydrates it.
 * Nested templates are counted, so a fragment holding one is whole.
 */
export function takeFragments(html: string): { html: string; slots: PageFragments } {
	const slots: PageFragments = {};
	const places = new Map<string, number>();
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
			const place = places.get(key) ?? 0;
			places.set(key, place + 1);
			open.push({ slot: key, place });
			continue;
		}
		// The template's own end: past every template it holds.
		const start = found.index;
		const body = start + tag.length;
		const nested = /<template\b[^>]*>|<\/template\s*>/giu;
		nested.lastIndex = body;
		let depth = 1;
		let end = -1;
		let close = -1;
		for (let next = nested.exec(html); next; next = nested.exec(html)) {
			depth += next[0].startsWith("</") ? -1 : 1;
			if (depth === 0) {
				end = next.index;
				close = next.index + next[0].length;
				break;
			}
		}
		if (end < 0) break;
		const spec = attribute(tag, FRAGMENT_ATTRIBUTE);
		const holder = open.at(-1);
		if (spec !== undefined && holder) {
			const bySpec = (slots[holder.slot] ??= {});
			const list = (bySpec[decodeAttribute(spec)] ??= []);
			list[holder.place] = html.slice(body, end);
		}
		out += html.slice(from, start);
		from = close;
		token.lastIndex = close;
	}
	out += html.slice(from);
	return { html: out, slots };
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

/**
 * The prerendered pages' fragments, once the framework has written them:
 * taken out of each page under the client's output (`takeFragments`), kept
 * in `plovent/slots.js` by page, and the Worker asked to run first for
 * those pages, with its static assets bound (`assets.run_worker_first`,
 * `assets.binding` in the server's `wrangler.json`), so each is had through
 * it. Once a build; nothing where no page rendered a fragment.
 */
export async function finishSlotFragments(root: string): Promise<void> {
	const pending = pendingSlots.get(root);
	if (!pending) return;
	pendingSlots.delete(root);
	const { clientDir, serverDir, data } = pending;
	const pages: SlotData["pages"] = {};
	const html: string[] = [];
	const index = new Map<string, number>();
	let bytes = 0;
	let over = false;
	for (const path of await htmlUnder(clientDir)) {
		const text = await readFile(path, "utf8");
		if (!text.includes(FRAGMENT_ATTRIBUTE)) continue;
		const taken = takeFragments(text);
		await writeFile(path, taken.html);
		const page: SlotData["pages"][string] = {};
		for (const [slot, bySpec] of Object.entries(taken.slots)) {
			for (const [spec, places] of Object.entries(bySpec)) {
				// Every place the slot is on the page, or none: a page half swapped is no variant's.
				if (places.length === 0 || places.some((one) => typeof one !== "string")) continue;
				const size = places.reduce((sum, one) => sum + Buffer.byteLength(one), 0);
				if (bytes + size > FRAGMENTS_LIMIT) {
					over = true;
					continue;
				}
				bytes += size;
				(page[slot] ??= {})[spec] = places.map((one) => {
					let at = index.get(one);
					if (at === undefined) {
						at = html.length;
						html.push(one);
						index.set(one, at);
					}
					return at;
				});
			}
		}
		if (Object.keys(page).length > 0) pages[pageOfFile(relative(clientDir, path))] = page;
	}
	if (over) {
		pending.warn(
			`Plovent: the prerendered pages' slot fragments are past ${FRAGMENTS_LIMIT / 1024 / 1024} MB, so some are left out: their variants show the control on those pages.`,
		);
	}
	if (Object.keys(pages).length === 0) return;
	const binding = await assetsInDeployConfig(serverDir, Object.keys(pages));
	await writeSlotData(serverDir, {
		...data,
		pages,
		html,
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
 * The Worker's deploy config (`wrangler.json` in the server's output, as
 * Cloudflare's Vite plugin writes it) made to run the Worker first for the
 * pages with slots, and to bind its static assets: its own binding's name,
 * or `ASSETS`. Undefined where there is no such config, when the site's own
 * must say so (said once).
 */
async function assetsInDeployConfig(
	serverDir: string,
	paths: readonly string[],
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
	const patterns = paths.flatMap(pagePatterns);
	const runFirst =
		first === true
			? true
			: [...new Set([...(Array.isArray(first) ? (first as string[]) : []), ...patterns])];
	config.assets = { ...assets, binding, run_worker_first: runFirst };
	await writeFile(file, JSON.stringify(config));
	return binding;
}
