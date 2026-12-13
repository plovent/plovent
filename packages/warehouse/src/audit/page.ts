/**
 * What a page says to search engines, read from its HTML (API.md §5.39,
 * §5.72): its title, first `<h1>` and how many it has, meta description,
 * `rel=canonical`, `noindex`, JSON-LD blocks, `hreflang` alternates, and
 * the Worker's bootstrap. Read by parse5 as data: its scripts never run.
 * What the experiments' check for search engines and the daily site audit
 * share (`@plovent/api`'s `seocheck.ts` re-exports it).
 */

import { type DefaultTreeAdapterMap, parse } from "parse5";

type Json = Record<string, unknown>;
type Node = DefaultTreeAdapterMap["node"];
type Element = DefaultTreeAdapterMap["element"];

/**
 * A JSON-LD item's shape: each property it holds with a value, as `true`
 * for a value, its shape for an object, a list of shapes for a list; its
 * `@type` kept as written. Enough to tell which properties an item has,
 * at any depth Google's rich results ask, without keeping what it says.
 */
export type JsonLdShape = { [key: string]: JsonLdValue };
export type JsonLdValue = true | string | string[] | JsonLdShape | JsonLdValue[];

/** What a page says to search engines, read from its HTML. */
export interface PageSignals {
	title: string | null;
	h1: string | null;
	/** How many `<h1>` it has. */
	h1_count: number;
	description: string | null;
	/** Its `rel=canonical`, resolved against the page. */
	canonical: string | null;
	/** `noindex` in a `robots` or `googlebot` meta tag. */
	noindex: boolean;
	/** Each JSON-LD block, its keys sorted, or its text where it is not JSON. */
	structured: string[];
	/** Each JSON-LD item (an `@graph`'s members each), as its shape. */
	jsonld: JsonLdShape[];
	/** Each JSON-LD block that is not JSON: its place and the parser's word. */
	jsonld_errors: string[];
	/** Each `<link rel="alternate" hreflang>`: its language and the page, resolved. */
	hreflang: Array<{ lang: string; href: string }>;
	/** `window.__PLOVENT_BOOTSTRAP__`, read as JSON, where the Worker wrote one. */
	bootstrap: Json | null;
}

const attr = (element: Element, name: string): string | null =>
	element.attrs.find((one) => one.name === name)?.value ?? null;

function textOf(node: Node): string {
	if (node.nodeName === "#text") return (node as DefaultTreeAdapterMap["textNode"]).value;
	if ("childNodes" in node) return node.childNodes.map(textOf).join("");
	return "";
}

const squeezed = (text: string) => text.replace(/\s+/gu, " ").trim();

/** JSON with its objects' keys sorted: two blocks the same whatever order they were written in. */
function sortedJson(value: unknown): string {
	if (Array.isArray(value)) return `[${value.map(sortedJson).join(",")}]`;
	if (value !== null && typeof value === "object") {
		const entries = Object.entries(value as Json).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
		return `{${entries.map(([key, one]) => `${JSON.stringify(key)}:${sortedJson(one)}`).join(",")}}`;
	}
	return JSON.stringify(value);
}

/** How deep an item's shape is kept: Google's rich results ask no deeper. */
const SHAPE_DEPTH = 4;
/** A list's members kept in a shape. */
const SHAPE_LIST = 20;
/** Items kept of a page's JSON-LD. */
const ITEMS_KEPT = 30;

/** A value's shape (`JsonLdShape`), or undefined where it holds nothing. */
function shapeOf(value: unknown, depth: number): JsonLdValue | undefined {
	if (value === null || value === undefined) return undefined;
	if (typeof value === "string") return value.trim() === "" ? undefined : true;
	if (typeof value === "number" || typeof value === "boolean") return true;
	if (Array.isArray(value)) {
		const members = value
			.slice(0, SHAPE_LIST)
			.map((one) => shapeOf(one, depth))
			.filter((one): one is JsonLdValue => one !== undefined);
		return members.length > 0 ? members : undefined;
	}
	if (typeof value !== "object") return undefined;
	if (depth <= 0) return true;
	const out: JsonLdShape = {};
	for (const [key, one] of Object.entries(value as Json)) {
		if (key === "@type") {
			if (typeof one === "string") out[key] = one;
			else if (Array.isArray(one))
				out[key] = one.filter((type): type is string => typeof type === "string");
			continue;
		}
		const shaped = shapeOf(one, depth - 1);
		if (shaped !== undefined) out[key] = shaped;
	}
	return Object.keys(out).length > 0 ? out : undefined;
}

/** A parsed block's items: a list's members, an `@graph`'s, or the block itself. */
function itemsOf(value: unknown): unknown[] {
	if (Array.isArray(value)) return value.flatMap(itemsOf);
	if (value === null || typeof value !== "object") return [];
	const graph = (value as Json)["@graph"];
	if (Array.isArray(graph)) {
		const own = "@type" in (value as Json) ? [value] : [];
		return [...own, ...graph.flatMap(itemsOf)];
	}
	return [value];
}

const BOOTSTRAP = "window.__PLOVENT_BOOTSTRAP__=";

/** The object after `window.__PLOVENT_BOOTSTRAP__=`, as JSON: its braces matched outside strings. */
export function bootstrapOf(script: string): Json | null {
	const start = script.indexOf(BOOTSTRAP);
	if (start < 0) return null;
	const from = start + BOOTSTRAP.length;
	if (script[from] !== "{") return null;
	let depth = 0;
	let inString = false;
	for (let at = from; at < script.length; at++) {
		const char = script[at];
		if (inString) {
			if (char === "\\") at++;
			else if (char === '"') inString = false;
			continue;
		}
		if (char === '"') inString = true;
		else if (char === "{") depth++;
		else if (char === "}") {
			depth--;
			if (depth === 0) {
				try {
					const read = JSON.parse(script.slice(from, at + 1)) as unknown;
					return read !== null && typeof read === "object" && !Array.isArray(read)
						? (read as Json)
						: null;
				} catch {
					return null;
				}
			}
		}
	}
	return null;
}

const resolved = (href: string, base: string): string => {
	try {
		const url = new URL(href.trim(), base);
		url.hash = "";
		return url.href;
	} catch {
		return href.trim();
	}
};

/** What `html`, fetched from `base`, says to search engines. Its scripts are read, never run. */
export function readPage(html: string, base: string): PageSignals {
	const signals: PageSignals = {
		title: null,
		h1: null,
		h1_count: 0,
		description: null,
		canonical: null,
		noindex: false,
		structured: [],
		jsonld: [],
		jsonld_errors: [],
		hreflang: [],
		bootstrap: null,
	};
	let blocks = 0;
	const walk = (node: Node) => {
		if ("tagName" in node) {
			const element = node;
			switch (element.tagName) {
				case "title":
					signals.title ??= squeezed(textOf(element));
					break;
				case "h1":
					signals.h1 ??= squeezed(textOf(element));
					signals.h1_count += 1;
					break;
				case "meta": {
					const name = (attr(element, "name") ?? "").toLowerCase();
					const content = attr(element, "content") ?? "";
					if (name === "description") signals.description ??= squeezed(content);
					if ((name === "robots" || name === "googlebot") && /\b(noindex|none)\b/iu.test(content)) {
						signals.noindex = true;
					}
					break;
				}
				case "link": {
					const rel = (attr(element, "rel") ?? "").toLowerCase().split(/\s+/u);
					const href = attr(element, "href");
					if (rel.includes("canonical") && href !== null && signals.canonical === null) {
						signals.canonical = resolved(href, base);
					}
					const lang = attr(element, "hreflang");
					if (rel.includes("alternate") && lang && href !== null && signals.hreflang.length < 100) {
						signals.hreflang.push({ lang: lang.trim().toLowerCase(), href: resolved(href, base) });
					}
					break;
				}
				case "script": {
					const type = (attr(element, "type") ?? "").toLowerCase().trim();
					const text = textOf(element);
					if (type === "application/ld+json") {
						blocks += 1;
						try {
							const parsed = JSON.parse(text) as unknown;
							signals.structured.push(sortedJson(parsed));
							for (const item of itemsOf(parsed)) {
								if (signals.jsonld.length >= ITEMS_KEPT) break;
								const shape = shapeOf(item, SHAPE_DEPTH);
								if (shape && !Array.isArray(shape) && typeof shape === "object")
									signals.jsonld.push(shape);
							}
						} catch (error) {
							signals.structured.push(squeezed(text));
							signals.jsonld_errors.push(
								`block ${blocks}: ${(error instanceof Error ? error.message : String(error)).slice(0, 160)}`,
							);
						}
					} else if (signals.bootstrap === null && text.includes(BOOTSTRAP)) {
						signals.bootstrap = bootstrapOf(text);
					}
					break;
				}
			}
			// A template's content is not the page's.
			if (element.tagName === "template") return;
		}
		if ("childNodes" in node) for (const child of node.childNodes) walk(child);
	};
	walk(parse(html));
	return signals;
}
