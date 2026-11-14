/**
 * A prerendered page's slot fragments taken out once the framework has
 * written it (B2): each template kept by slot, spec hash and place, the page
 * left as the browser hydrates it, the fragments written beside the Worker,
 * and the Worker run first for the page with its static assets bound.
 */

import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
	finishSlotFragments,
	pageOfFile,
	pagePatterns,
	pendingSlots,
	type SlotData,
	takeFragments,
} from "./slot-fragments.ts";

const slot = (key: string, inner: string, templates = "") =>
	`<plovent-slot data-slot="${key}" data-spec="" style="display:contents">${inner}${templates}</plovent-slot>`;
const template = (spec: string, inner: string) =>
	`<template data-plovent-fragment="${spec}">${inner}</template>`;

describe("takeFragments", () => {
	it("keeps each template as its slot's fragment, by spec hash and place, and leaves the page without them", () => {
		const html = `<main>${slot("hero", "<h1>A</h1>", template("s1", "<h1>B</h1>") + template("s2", "<h1>C</h1>"))}<p>x</p>${slot("hero", "<h1>A2</h1>", template("s1", "<h1>B2</h1>"))}</main>`;
		const taken = takeFragments(html);
		expect(taken.html).toBe(
			`<main>${slot("hero", "<h1>A</h1>")}<p>x</p>${slot("hero", "<h1>A2</h1>")}</main>`,
		);
		expect(taken.slots).toEqual({
			hero: { s1: ["<h1>B</h1>", "<h1>B2</h1>"], s2: ["<h1>C</h1>"] },
		});
	});

	it("keeps a fragment whole that holds a template of its own, and a slot's within another's to it", () => {
		const html = slot(
			"outer",
			`<div>${slot("inner", "<em>a</em>", template("i1", "<em>b</em>"))}</div>`,
			template("o1", "<div><template><b>kept</b></template></div>"),
		);
		const taken = takeFragments(html);
		expect(taken.slots).toEqual({
			outer: { o1: ["<div><template><b>kept</b></template></div>"] },
			inner: { i1: ["<em>b</em>"] },
		});
		expect(taken.html).toBe(slot("outer", `<div>${slot("inner", "<em>a</em>")}</div>`));
	});

	it("leaves a page with no fragment as it is", () => {
		const html = `<html><body>${slot("hero", "<h1>A</h1>")}<template><i>own</i></template></body></html>`;
		expect(takeFragments(html)).toEqual({ html, slots: {} });
	});
});

describe("a prerendered page's path", () => {
	it("is its file's, without index.html or .html, and is asked for at each of its addresses", () => {
		expect(pageOfFile("index.html")).toBe("/");
		expect(pageOfFile(join("landing", "index.html"))).toBe("/landing");
		expect(pageOfFile("about.html")).toBe("/about");
		expect(pagePatterns("/")).toEqual(["/", "/index.html"]);
		expect(pagePatterns("/landing")).toEqual([
			"/landing",
			"/landing/",
			"/landing/index.html",
			"/landing.html",
		]);
	});
});

describe("finishSlotFragments", () => {
	let dir: string;
	afterEach(async () => {
		if (dir) await rm(dir, { recursive: true, force: true });
	});

	const data: SlotData = {
		format: 1,
		build: "build-1",
		slots: ["hero"],
		routes: { "/landing": ["hero"] },
		pages: {},
		html: [],
	};

	async function site(deploy: Record<string, unknown>) {
		dir = await mkdtemp(join(tmpdir(), "plovent-fragments-"));
		const client = join(dir, "dist", "client");
		const server = join(dir, "dist", "server");
		await mkdir(join(client, "landing"), { recursive: true });
		await mkdir(join(server, "plovent"), { recursive: true });
		await writeFile(
			join(client, "landing", "index.html"),
			`<body>${slot("hero", "<h1>A</h1>", template("s1", "<h1>B</h1>") + template("s2", "<h1>B</h1>"))}</body>`,
		);
		await writeFile(join(client, "index.html"), "<body>no slot</body>");
		await writeFile(join(server, "wrangler.json"), JSON.stringify(deploy));
		const said: string[] = [];
		pendingSlots.set(dir, {
			clientDir: client,
			serverDir: server,
			data,
			warn: (message) => said.push(message),
			info: (message) => said.push(message),
		});
		await finishSlotFragments(dir);
		const module = await readFile(join(server, "plovent", "slots.js"), "utf8");
		return {
			said,
			written: JSON.parse(/^export default (.*);$/mu.exec(module)?.[1] ?? "null") as SlotData,
			deploy: JSON.parse(await readFile(join(server, "wrangler.json"), "utf8")) as {
				assets: Record<string, unknown>;
			},
			page: await readFile(join(client, "landing", "index.html"), "utf8"),
		};
	}

	it("writes the pages' fragments beside the Worker, each once, and runs the Worker first for them with its assets bound", async () => {
		const { said, written, deploy, page } = await site({ assets: { directory: "../client" } });
		expect(page).toBe(`<body>${slot("hero", "<h1>A</h1>")}</body>`);
		expect(written).toEqual({
			...data,
			pages: { "/landing": { hero: { s1: [0], s2: [0] } } },
			html: ["<h1>B</h1>"],
			binding: "ASSETS",
		});
		expect(deploy.assets).toEqual({
			directory: "../client",
			binding: "ASSETS",
			run_worker_first: ["/landing", "/landing/", "/landing/index.html", "/landing.html"],
		});
		expect(said).toEqual([
			"Plovent: 2 slot fragments kept for 1 prerendered page, which the Worker serves.",
		]);
		// Once a build.
		expect(pendingSlots.has(dir)).toBe(false);
	});

	it("keeps the site's own binding and what its Worker runs first for", async () => {
		const own = await site({
			assets: { directory: "../client", binding: "STATIC", run_worker_first: ["/api/*"] },
		});
		expect(own.written.binding).toBe("STATIC");
		expect(own.deploy.assets.run_worker_first).toEqual([
			"/api/*",
			"/landing",
			"/landing/",
			"/landing/index.html",
			"/landing.html",
		]);
		await rm(dir, { recursive: true, force: true });
		const every = await site({ assets: { directory: "../client", run_worker_first: true } });
		expect(every.deploy.assets.run_worker_first).toBe(true);
	});
});
