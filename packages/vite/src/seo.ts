/**
 * A build's check of its prerendered pages' heads (API.md §5.72, "At build
 * time"): once the framework has written its pages, each `.html` under the
 * client's output is read, and what a search engine would trip on is said
 * in one block as the build ends: no title or an empty one, no meta
 * description, no canonical, a canonical to another host, `noindex` in a
 * production build, no `<h1>` or more than one, JSON-LD that does not
 * parse, and a title another page has. Each page is named once a kind, the
 * first five a kind shown. It warns and never fails the build unless asked
 * (`seo: { strict: true }`); `seo: false` turns it off.
 *
 * Only what the build wrote is read: a page rendered on each request is
 * never seen. The daily site audit (API.md §5.72) reads those, as Google
 * does, from the site itself. Read with a small tag reader of its own, as
 * data, its scripts never run: what the deployment's audit reads with
 * parse5, here without a parser in the published package. A tag inside an
 * `<svg>` or `<math>` (an icon's `<title>`) or a `<template>` is no page's,
 * and a script's, style's or `<noscript>`'s text holds no tag.
 */

import { readdir, readFile } from "node:fs/promises";
import { join, relative } from "node:path";
import { textOf } from "./llms-txt.ts";
import { pageOfFile } from "./slot-fragments.ts";

/** The head check's settings (`PloventOptions.seo`). */
export interface SeoOptions {
	/** Fail the build where any page has a problem. Default `false`: a warning. */
	strict?: boolean;
}

/** What a page's head may be found to lack or get wrong. */
export type HeadProblem =
	| "no_title"
	| "no_description"
	| "no_canonical"
	| "canonical_elsewhere"
	| "noindex"
	| "no_h1"
	| "several_h1"
	| "invalid_jsonld"
	| "duplicate_title";

/** Each problem in words, in the order the summary says them. */
export const HEAD_PROBLEMS: ReadonlyArray<readonly [HeadProblem, string]> = [
	["no_title", "no <title>, or an empty one"],
	["no_description", "no meta description"],
	["no_canonical", "no canonical"],
	["canonical_elsewhere", "a canonical to another host"],
	["noindex", "noindex in a production build"],
	["no_h1", "no <h1>"],
	["several_h1", "more than one <h1>"],
	["invalid_jsonld", "JSON-LD that does not parse"],
	["duplicate_title", "a title another page has"],
];

/** Where the process keeps the head checks waiting on a prerender (`pendingHeads`). */
const PENDING = Symbol.for("@plovent/vite:pending-heads");

/** The pages a kind names in the summary; the rest are counted. */
export const PAGES_SHOWN = 5;

/** What a page's HTML says in its head, and of its `<h1>`s and JSON-LD. */
export interface HeadFacts {
	/** Its first `<title>`'s text, or null where it has none or an empty one. */
	title: string | null;
	description: string | null;
	/** Its first `rel=canonical`'s `href`, as written. */
	canonical: string | null;
	/** `noindex` (or `none`) in a `robots` or `googlebot` meta tag. */
	noindex: boolean;
	/** How many `<h1>` it has. */
	h1: number;
	/** How many JSON-LD blocks it has, and the parser's word for each that is not JSON. */
	jsonld: number;
	jsonldErrors: string[];
	/** A `<meta http-equiv="refresh">`: a redirect's page, as Astro writes one, no page of its own. */
	refresh: boolean;
}

/** Elements whose text holds no tag, read to their end tag. */
const RAW_TEXT = new Set([
	"script",
	"style",
	"textarea",
	"title",
	"noscript",
	"xmp",
	"iframe",
	"noembed",
	"noframes",
]);

const TAG_NAME = /[a-z][^\s/>]*/iy;
const ATTRIBUTE = /([^\s"'>/=]+)(?:\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'=<>`]+)))?/gu;

/** A start tag's attributes, by lower-case name, the first of a name kept, values decoded. */
function attributesOf(inner: string): Map<string, string> {
	const out = new Map<string, string>();
	for (const match of inner.matchAll(ATTRIBUTE)) {
		const name = (match[1] as string).toLowerCase();
		if (!out.has(name)) out.set(name, textOf(match[2] ?? match[3] ?? match[4] ?? ""));
	}
	return out;
}

/** What `html` says in its head, read as data. */
export function readHead(html: string): HeadFacts {
	const facts: HeadFacts = {
		title: null,
		description: null,
		canonical: null,
		noindex: false,
		h1: 0,
		jsonld: 0,
		jsonldErrors: [],
		refresh: false,
	};
	let titled = false;
	/** How deep in `<svg>` or `<math>`, and in `<template>`: what is there is no page's. */
	let foreign = 0;
	let template = 0;
	let at = 0;
	const length = html.length;
	while (at < length) {
		const open = html.indexOf("<", at);
		if (open < 0) break;
		if (html.startsWith("<!--", open)) {
			const end = html.indexOf("-->", open + 4);
			at = end < 0 ? length : end + 3;
			continue;
		}
		if (html[open + 1] === "!" || html[open + 1] === "?") {
			const end = html.indexOf(">", open);
			at = end < 0 ? length : end + 1;
			continue;
		}
		const closing = html[open + 1] === "/";
		TAG_NAME.lastIndex = open + (closing ? 2 : 1);
		const named = TAG_NAME.exec(html);
		if (!named) {
			at = open + 1;
			continue;
		}
		const name = named[0].toLowerCase();
		// The tag's end: its first `>` outside a quoted value.
		let end = TAG_NAME.lastIndex;
		let quote: string | null = null;
		for (; end < length; end++) {
			const char = html[end];
			if (quote) {
				if (char === quote) quote = null;
			} else if (char === '"' || char === "'") quote = char;
			else if (char === ">") break;
		}
		const inner = html.slice(TAG_NAME.lastIndex, end);
		at = end + 1;
		if (closing) {
			if (name === "svg" || name === "math") foreign = Math.max(0, foreign - 1);
			else if (name === "template") template = Math.max(0, template - 1);
			continue;
		}
		const selfClosing = /\/\s*$/u.test(inner);
		if (name === "svg" || name === "math") {
			if (!selfClosing) foreign += 1;
			continue;
		}
		if (name === "template") {
			template += 1;
			continue;
		}
		let text = "";
		if (RAW_TEXT.has(name) && !(foreign > 0 && name === "title")) {
			const close = new RegExp(`</${name}[\\s/>]`, "giu");
			close.lastIndex = at;
			const found = close.exec(html);
			const stop = found ? found.index : length;
			text = html.slice(at, stop);
			at = stop;
		}
		if (foreign > 0 || template > 0) continue;
		switch (name) {
			case "title":
				if (!titled) {
					titled = true;
					facts.title = textOf(text) || null;
				}
				break;
			case "h1":
				facts.h1 += 1;
				break;
			case "meta": {
				const attributes = attributesOf(inner);
				const metaName = (attributes.get("name") ?? "").trim().toLowerCase();
				const content = attributes.get("content") ?? "";
				if (metaName === "description" && facts.description === null)
					facts.description = content.trim() || null;
				if (
					(metaName === "robots" || metaName === "googlebot") &&
					/\b(noindex|none)\b/iu.test(content)
				)
					facts.noindex = true;
				if ((attributes.get("http-equiv") ?? "").trim().toLowerCase() === "refresh")
					facts.refresh = true;
				break;
			}
			case "link": {
				const attributes = attributesOf(inner);
				const rel = (attributes.get("rel") ?? "").toLowerCase().split(/\s+/u);
				const href = attributes.get("href");
				if (rel.includes("canonical") && href !== undefined && facts.canonical === null)
					facts.canonical = href.trim() || null;
				break;
			}
			case "script": {
				const type = (attributesOf(inner).get("type") ?? "").trim().toLowerCase();
				if (type !== "application/ld+json") break;
				facts.jsonld += 1;
				try {
					JSON.parse(text);
				} catch (error) {
					facts.jsonldErrors.push(
						`block ${facts.jsonld}: ${(error instanceof Error ? error.message : String(error)).slice(0, 160)}`,
					);
				}
				break;
			}
		}
	}
	return facts;
}

/** What the check found: the pages read, and each problem's pages, by path. */
export interface HeadReport {
	/** How many pages were read. */
	pages: number;
	/** The host the site's canonicals are on: the one given, else the one most of them name. */
	host: string | null;
	/** Each problem's pages, by path, in order. */
	problems: Partial<Record<HeadProblem, string[]>>;
	/** The title each page sharing one has, by path. */
	titles: Record<string, string>;
}

/** Whether a page in the output is none a search engine is meant to have: an error page, or a shell. */
function skipped(file: string): boolean {
	const name = file.split(/[\\/]/u).pop() ?? "";
	// TanStack Start's single-page shell, `_shell.html`.
	if (name.startsWith("_")) return true;
	return /^\/(?:404|500)$/u.test(pageOfFile(file));
}

/** Every `.html` under `dir`, relative, sorted; hidden folders and `node_modules` left out. */
async function pagesUnder(dir: string): Promise<string[]> {
	const out: string[] = [];
	const walk = async (at: string) => {
		for (const entry of await readdir(at, { withFileTypes: true }).catch(() => [])) {
			if (entry.name.startsWith(".") || entry.name === "node_modules") continue;
			const path = join(at, entry.name);
			if (entry.isDirectory()) await walk(path);
			else if (entry.isFile() && entry.name.endsWith(".html")) out.push(relative(dir, path));
		}
	};
	await walk(dir);
	return out.sort();
}

/**
 * A canonical's host: `""` where it is a path, on the page's own host; null
 * where it is no web address.
 */
function hostOf(href: string): string | null {
	const absolute = href.startsWith("//") ? `https:${href}` : href;
	if (!/^[a-z][a-z\d+.-]*:/iu.test(absolute)) return "";
	try {
		const url = new URL(absolute);
		return url.protocol === "http:" || url.protocol === "https:"
			? url.hostname.toLowerCase()
			: null;
	} catch {
		return null;
	}
}

/**
 * The heads of the pages written under `dir`, checked. `production`: a
 * production build, where `noindex` is a problem. `site`: the site's address
 * (Astro's `site`), whose host a canonical must be on; else the host most of
 * the pages' canonicals name.
 */
export async function checkHeads(
	dir: string,
	settings: { production: boolean; site?: string | undefined },
): Promise<HeadReport> {
	const read: Array<{ path: string; facts: HeadFacts }> = [];
	for (const file of await pagesUnder(dir)) {
		if (skipped(file)) continue;
		const facts = readHead(await readFile(join(dir, file), "utf8"));
		if (facts.refresh) continue;
		read.push({ path: pageOfFile(file), facts });
	}
	read.sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));
	let host: string | null = null;
	if (settings.site) host = hostOf(settings.site) || null;
	if (host === null) {
		const counts = new Map<string, number>();
		for (const { facts } of read) {
			const one = facts.canonical === null ? null : hostOf(facts.canonical);
			if (one) counts.set(one, (counts.get(one) ?? 0) + 1);
		}
		let most = 0;
		for (const [one, count] of counts) {
			if (count > most) {
				most = count;
				host = one;
			}
		}
	}
	const problems: HeadReport["problems"] = {};
	const add = (kind: HeadProblem, path: string) => {
		(problems[kind] ??= []).push(path);
	};
	const byTitle = new Map<string, string[]>();
	for (const { path, facts } of read) {
		if (facts.title === null) add("no_title", path);
		else byTitle.set(facts.title, [...(byTitle.get(facts.title) ?? []), path]);
		if (facts.description === null) add("no_description", path);
		if (facts.canonical === null) add("no_canonical", path);
		else {
			const one = hostOf(facts.canonical);
			if (one && host && one !== host) add("canonical_elsewhere", path);
		}
		if (facts.noindex && settings.production) add("noindex", path);
		if (facts.h1 === 0) add("no_h1", path);
		if (facts.h1 > 1) add("several_h1", path);
		if (facts.jsonldErrors.length > 0) add("invalid_jsonld", path);
	}
	const titles: Record<string, string> = {};
	for (const [title, paths] of byTitle) {
		if (paths.length < 2) continue;
		for (const path of paths) titles[path] = title;
	}
	if (Object.keys(titles).length > 0)
		problems.duplicate_title = read.map((one) => one.path).filter((path) => path in titles);
	return { pages: read.length, host, problems, titles };
}

/** The report in one block, each kind with its count and first pages; null where nothing was found. */
export function headSummary(report: HeadReport): string | null {
	const lines: string[] = [];
	const pagesWith = new Set<string>();
	for (const [kind, words] of HEAD_PROBLEMS) {
		const paths = report.problems[kind];
		if (!paths || paths.length === 0) continue;
		for (const path of paths) pagesWith.add(path);
		const shown = paths
			.slice(0, PAGES_SHOWN)
			.map((path) =>
				kind === "duplicate_title" ? `${path} (${JSON.stringify(report.titles[path])})` : path,
			);
		const more = paths.length > PAGES_SHOWN ? `, and ${paths.length - PAGES_SHOWN} more` : "";
		lines.push(`  ${words} (${paths.length}): ${shown.join(", ")}${more}`);
	}
	if (lines.length === 0) return null;
	const pages = report.pages === 1 ? "page" : "pages";
	return [
		`Plovent: the head check found something to fix on ${pagesWith.size} of ${report.pages} prerendered ${pages} (seo: false to stop looking, seo: { strict: true } to fail the build on it):`,
		...lines,
	].join("\n");
}

/**
 * The heads under `dir` checked and said: a warning of what was found, a
 * line where nothing was, nothing where no page was written; thrown, to fail
 * the build, where `strict` and something was found.
 */
export async function reportHeads(
	dir: string,
	options: SeoOptions,
	context: {
		production: boolean;
		site?: string | undefined;
		info: (message: string) => void;
		warn: (message: string) => void;
	},
): Promise<HeadReport> {
	const report = await checkHeads(dir, context);
	if (report.pages === 0) return report;
	const summary = headSummary(report);
	if (summary === null) {
		context.info(
			`Plovent: the head check read ${report.pages} prerendered ${report.pages === 1 ? "page" : "pages"} and found nothing to fix.`,
		);
		return report;
	}
	if (options.strict) throw new Error(summary);
	context.warn(summary);
	return report;
}

/**
 * Each build's head check waiting on the framework's prerender in this
 * process, by its root: TanStack Start writes its pages after the plugin's
 * last build step, on a preview server of the build, which runs it as it
 * closes (`finishHeadCheck`). Kept on the process, as the preview loads the
 * site's Vite config again, and with it, where the config bundles it, a
 * second copy of this module.
 */
export const pendingHeads: Map<string, () => Promise<void>> = ((
	globalThis as { [PENDING]?: Map<string, () => Promise<void>> }
)[PENDING] ??= new Map());

/** The head check waiting for `root`'s pages, run once they are written; nothing where none waits. */
export async function finishHeadCheck(root: string): Promise<void> {
	const pending = pendingHeads.get(root);
	if (!pending) return;
	pendingHeads.delete(root);
	await pending();
}
