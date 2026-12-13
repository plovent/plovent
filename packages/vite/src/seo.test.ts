/**
 * The build's check of its prerendered pages' heads: what a page's HTML says
 * read as data (an icon's `<title>`, a template's, a script's text and a
 * comment none of the page's), each problem found on a fixture build's
 * output and said in one block, error and shell pages and redirects left
 * out, `strict` failing the build, and the plugin running it once the pages
 * are written: at once for a plain Vite build, as TanStack Start's prerender
 * closes its preview for one, never where the framework checks them itself
 * (Astro's) or `seo: false`.
 */

import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Plugin, ResolvedConfig } from "vite";
import { afterEach, describe, expect, it } from "vitest";
import { plovent } from "./plugin.ts";
import { checkHeads, headSummary, pendingHeads, readHead, reportHeads } from "./seo.ts";

const dirs: string[] = [];
afterEach(() => {
	for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
	pendingHeads.clear();
	delete process.env.TSS_PRERENDERING;
});

/** A build's output with these files. */
function output(files: Record<string, string>): string {
	const dir = mkdtempSync(join(tmpdir(), "plovent-seo-"));
	dirs.push(dir);
	for (const [path, text] of Object.entries(files)) {
		mkdirSync(join(dir, path, ".."), { recursive: true });
		writeFileSync(join(dir, path), text);
	}
	return dir;
}

/** A page whose head has all a search engine asks for, but what `change` says. */
function page(
	change: {
		title?: string | null;
		description?: string | null;
		canonical?: string | null;
		head?: string;
		body?: string;
	} = {},
): string {
	const title = change.title === undefined ? "A page" : change.title;
	const description = change.description === undefined ? "What it is" : change.description;
	const canonical = change.canonical === undefined ? "https://shop.example.com/" : change.canonical;
	return [
		"<!doctype html><html><head>",
		title === null ? "" : `<title>${title}</title>`,
		description === null ? "" : `<meta name="description" content="${description}">`,
		canonical === null ? "" : `<link rel="canonical" href="${canonical}">`,
		change.head ?? "",
		"</head><body>",
		change.body ?? "<h1>A page</h1>",
		"</body></html>",
	].join("");
}

describe("a page's head, read as data", () => {
	it("reads its title, description, canonical, noindex, h1s and JSON-LD", () => {
		const facts = readHead(
			`<!DOCTYPE html><html><head><title> Shop &amp;
			Co </title><meta content='Things &quot;for&quot; sale' name="Description"><link rel="alternate canonical" href="/x"><link rel=canonical href=/y><meta name="googlebot" content="none"><script type="application/ld+json">{"@type":"Product"}</script><script type="application/ld+json">{"@type":</script></head><body><h1>One</h1><h1 class="b">Two</h1></body></html>`,
		);
		expect(facts).toEqual({
			title: "Shop & Co",
			description: 'Things "for" sale',
			canonical: "/x",
			noindex: true,
			h1: 2,
			jsonld: 2,
			jsonldErrors: [expect.stringMatching(/^block 2: /u)],
			refresh: false,
		});
	});

	it("takes nothing from an icon's title, a template, a script's or a style's text, or a comment", () => {
		const facts = readHead(
			[
				"<html><head>",
				"<!-- <title>Commented</title> <h1>no</h1> -->",
				'<script>document.write("<h1>no</h1><title>Scripted</title>")</script>',
				"<style>h1::before{content:'<h1>'}</style>",
				"<noscript><h1>no</h1></noscript>",
				"</head><body>",
				'<svg viewBox="0 0 1 1"><title>Icon</title><path d="M0 0"/></svg>',
				"<template><h1>later</h1><title>Templated</title></template>",
				'<img alt="a > b"><h1>Only</h1>',
				"</body></html>",
			].join(""),
		);
		expect(facts.title).toBeNull();
		expect(facts.h1).toBe(1);
	});

	it("tells an empty title and description from a missing one, both none, and a redirect's page", () => {
		const facts = readHead(
			'<title>  </title><meta name="description" content=""><meta http-equiv="Refresh" content="0;url=/x"><meta name="robots" content="index, follow">',
		);
		expect(facts).toMatchObject({ title: null, description: null, refresh: true, noindex: false });
	});
});

describe("the heads of a build's pages", () => {
	it("finds each problem once a page, and says them in one block, each kind with its first five pages", async () => {
		const dir = output({
			"index.html": page({ title: "Shop" }),
			"about/index.html": page({ title: null, description: null, canonical: null, body: "" }),
			"pricing.html": page({
				title: "Shop",
				canonical: "https://elsewhere.example.net/pricing",
				head: '<meta name="robots" content="noindex"><script type="application/ld+json">{,}</script>',
				body: "<h1>a</h1><h1>b</h1>",
			}),
			"blog/a.html": page({ title: "Post" }),
			"blog/b.html": page({ title: "Other post", canonical: "/blog/b" }),
		});
		const report = await checkHeads(dir, { production: true });
		expect(report.pages).toBe(5);
		expect(report.host).toBe("shop.example.com");
		expect(report.problems).toEqual({
			no_title: ["/about"],
			no_description: ["/about"],
			no_canonical: ["/about"],
			canonical_elsewhere: ["/pricing"],
			noindex: ["/pricing"],
			no_h1: ["/about"],
			several_h1: ["/pricing"],
			invalid_jsonld: ["/pricing"],
			duplicate_title: ["/", "/pricing"],
		});
		expect(headSummary(report)).toBe(
			[
				"Plovent: the head check found something to fix on 3 of 5 prerendered pages (seo: false to stop looking, seo: { strict: true } to fail the build on it):",
				"  no <title>, or an empty one (1): /about",
				"  no meta description (1): /about",
				"  no canonical (1): /about",
				"  a canonical to another host (1): /pricing",
				"  noindex in a production build (1): /pricing",
				"  no <h1> (1): /about",
				"  more than one <h1> (1): /pricing",
				"  JSON-LD that does not parse (1): /pricing",
				'  a title another page has (2): / ("Shop"), /pricing ("Shop")',
			].join("\n"),
		);
	});

	it("lets noindex be outside a production build, and holds canonicals to the site's host: the one given, else most pages'", async () => {
		const dir = output({
			"index.html": page({ head: '<meta name="robots" content="noindex">' }),
			"a.html": page({ title: "A", canonical: "https://www.shop.example.com/a" }),
			"b.html": page({ title: "B", canonical: "//shop.example.com/b" }),
		});
		const most = await checkHeads(dir, { production: false });
		expect(most.host).toBe("shop.example.com");
		expect(most.problems).toEqual({ canonical_elsewhere: ["/a"] });
		const known = await checkHeads(dir, {
			production: false,
			site: "https://www.shop.example.com",
		});
		expect(known.host).toBe("www.shop.example.com");
		expect(known.problems).toEqual({ canonical_elsewhere: ["/", "/b"] });
	});

	it("names five pages a kind and counts the rest", async () => {
		const files: Record<string, string> = {};
		for (let n = 1; n <= 7; n++) files[`p${n}.html`] = page({ title: `P${n}`, description: null });
		const summary = headSummary(await checkHeads(output(files), { production: true }));
		expect(summary?.split("\n")[1]).toBe(
			"  no meta description (7): /p1, /p2, /p3, /p4, /p5, and 2 more",
		);
	});

	it("leaves out error pages, a single-page shell, a redirect's page and hidden folders", async () => {
		const bare = "<html><head></head><body></body></html>";
		const dir = output({
			"404.html": bare,
			"500/index.html": bare,
			"_shell.html": bare,
			"old.html":
				'<!doctype html><title>Redirecting to: /new</title><meta http-equiv="refresh" content="0;url=/new">',
			".prerender/x.html": bare,
			"index.html": page(),
		});
		const report = await checkHeads(dir, { production: true });
		expect(report.pages).toBe(1);
		expect(headSummary(report)).toBeNull();
	});

	it("warns, says a clean build in a line, says nothing without pages, and fails the build only where strict", async () => {
		const said: string[] = [];
		const context = {
			production: true,
			info: (message: string) => said.push(`info ${message}`),
			warn: (message: string) => said.push(`warn ${message}`),
		};
		await reportHeads(output({ "style.css": "" }), {}, context);
		expect(said).toEqual([]);
		await reportHeads(output({ "index.html": page() }), {}, context);
		expect(said).toEqual([
			"info Plovent: the head check read 1 prerendered page and found nothing to fix.",
		]);
		const wrong = output({ "index.html": page({ description: null }) });
		await reportHeads(wrong, {}, context);
		expect(said[1]).toMatch(/^warn Plovent: the head check found something to fix on 1 of 1/u);
		await expect(reportHeads(wrong, { strict: true }, context)).rejects.toThrow(
			/no meta description \(1\): \//u,
		);
		expect(said).toHaveLength(2);
	});
});

type Hook = (...args: unknown[]) => unknown;
const hookOf = (plugin: Plugin, name: keyof Plugin): Hook | undefined => {
	const hook = plugin[name] as Hook | { handler: Hook } | undefined;
	return typeof hook === "function" ? hook : hook?.handler;
};
const CLIENT = { name: "client", config: { consumer: "client" } };

/** The plugin as a production build of `root` sees it, its client written to `dir`. */
async function building(
	root: string,
	dir: string,
	options: Parameters<typeof plovent>[0] = {},
	hints: Parameters<typeof plovent>[1] = {},
	mode = "production",
) {
	const said: string[] = [];
	const logger = {
		info: (message: string) => said.push(`info ${message}`),
		warn: (message: string) => said.push(`warn ${message}`),
	};
	const plugin = plovent(
		{
			capture: false,
			sourcemaps: false,
			codeReferences: false,
			slots: false,
			llmsTxt: false,
			...options,
		},
		hints,
	);
	hookOf(plugin, "config")?.call({}, { root }, { command: "build", mode });
	hookOf(plugin, "configResolved")?.call({}, { root, logger } as unknown as ResolvedConfig);
	await hookOf(plugin, "writeBundle")?.call({ environment: CLIENT }, { dir }, {});
	return { plugin, said };
}

describe("the plugin's head check", () => {
	const noindexed = () =>
		output({ "index.html": page({ head: '<meta name="robots" content="noindex">' }) });

	it("runs as a plain build's client is written, noindex a problem in production alone", async () => {
		const dir = noindexed();
		const built = await building(dir, dir);
		await hookOf(built.plugin, "closeBundle")?.call({ environment: CLIENT });
		expect(built.said).toEqual([
			expect.stringMatching(/^warn .*\n {2}noindex in a production build \(1\): \/$/u),
		]);
		const staging = await building(dir, dir, {}, {}, "staging");
		await hookOf(staging.plugin, "closeBundle")?.call({ environment: CLIENT });
		expect(staging.said).toEqual([
			"info Plovent: the head check read 1 prerendered page and found nothing to fix.",
		]);
	});

	it("waits for TanStack Start's prerender, and runs as its preview closes", async () => {
		const dir = output({});
		const built = await building(dir, dir);
		const builder = {
			environments: { client: { isBuilt: true } },
			config: { plugins: [{ name: "tanstack-start-core:post-build" }] },
		};
		await hookOf(built.plugin, "buildApp")?.call({}, builder);
		expect(built.said).toEqual([]);
		expect(pendingHeads.has(dir)).toBe(true);
		// The prerender writes its pages, then closes the preview of the build it ran on.
		writeFileSync(join(dir, "index.html"), page({ description: null }));
		process.env.TSS_PRERENDERING = "true";
		const preview = plovent({ capture: false, sourcemaps: false });
		hookOf(preview, "config")?.call({}, { root: dir }, { command: "serve", mode: "production" });
		const server = { middlewares: { use: () => {} }, close: async () => {} };
		hookOf(preview, "configurePreviewServer")?.call({}, server);
		await server.close();
		expect(built.said).toEqual([expect.stringMatching(/no meta description \(1\): \/$/u)]);
		expect(pendingHeads.size).toBe(0);
	});

	it("leaves the check to a framework that runs it itself, and to none with seo: false", async () => {
		const dir = noindexed();
		for (const built of [
			await building(dir, dir, {}, { checksHeads: true }),
			await building(dir, dir, { seo: false }),
		]) {
			await hookOf(built.plugin, "closeBundle")?.call({ environment: CLIENT });
			expect(built.said).toEqual([]);
		}
	});

	it("fails the build where strict", async () => {
		const dir = noindexed();
		const built = await building(dir, dir, { seo: { strict: true } });
		await expect(
			Promise.resolve(hookOf(built.plugin, "closeBundle")?.call({ environment: CLIENT })),
		).rejects.toThrow(/noindex in a production build/u);
	});
});
