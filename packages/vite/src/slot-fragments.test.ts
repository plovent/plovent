/**
 * A prerendered page's slot fragments taken out once the framework has
 * written it (API.md §5.52): each template kept by slot, spec hash and place, the page
 * left as the browser hydrates it, the fragments written beside the Worker,
 * and the Worker run first for the page with its static assets bound.
 */

import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
	abandonSlotFragments,
	exactRoutes,
	FRAGMENTS_LIMIT,
	finishSlotFragments,
	pageOfFile,
	pagePatterns,
	pendingSlots,
	routerBaseOf,
	type SlotData,
	servedPatterns,
	takeFragments,
} from "./slot-fragments.ts";
import { withoutFragments } from "./slots.ts";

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
		expect(taken.places).toEqual({ hero: 2 });
		expect(taken.nested).toEqual({});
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
		expect(taken.places).toEqual({ outer: 1, inner: 1 });
		expect(taken.nested).toEqual({ inner: ["outer"] });
	});

	it("keeps no slot's variant within another's fragment, and lists every slot within one, in the page or its fragments", () => {
		// A slot within a fragment that rendered its own variants (Astro's, which has no context to
		// say it is within one): the fragment kept without them, its own props alone.
		const html = slot(
			"outer",
			`<div>${slot("middle", "m", template("m1", "M"))}</div>`,
			template(
				"o1",
				`<div>${slot("inner", "own", template("draft", "<b>a draft</b>"))}${slot("middle", "m")}</div>`,
			),
		);
		const taken = takeFragments(html);
		expect(taken.slots.outer).toEqual({
			o1: [`<div>${slot("inner", "own")}${slot("middle", "m")}</div>`],
		});
		expect(JSON.stringify(taken)).not.toContain("a draft");
		expect(taken.slots.inner).toBeUndefined();
		// A slot in no place on the page itself is counted at none.
		expect(taken.places).toEqual({ outer: 1, middle: 1 });
		expect(taken.nested).toEqual({ middle: ["outer"], inner: ["outer"] });
		// Three deep: every slot around one, whatever lies between.
		const deep = takeFragments(
			slot(
				"a",
				slot("b", slot("c", "c", template("c1", "C")), template("b1", "B")),
				template("a1", "A"),
			),
		);
		expect(deep.nested).toEqual({ b: ["a"], c: ["a", "b"] });
		expect(withoutFragments(`x${template("t", template("u", "y"))}z`)).toBe("xz");
		// One never closed: all after it, as a browser would read it into the template.
		expect(withoutFragments(`x<template data-plovent-fragment="t">y`)).toBe("x");
	});

	it("leaves a page with no fragment as it is", () => {
		const html = `<html><body>${slot("hero", "<h1>A</h1>")}<template><i>own</i></template></body></html>`;
		expect(takeFragments(html)).toEqual({ html, slots: {}, places: { hero: 1 }, nested: {} });
	});
});

describe("the router's base", () => {
	it("is TanStack Start's router basepath where it defines one, else Vite's base, and none at the root", () => {
		expect(routerBaseOf({ base: "/" })).toBeUndefined();
		expect(routerBaseOf({ base: "/docs/" })).toBe("/docs");
		expect(routerBaseOf({ base: "./" })).toBeUndefined();
		expect(routerBaseOf({ base: "https://cdn.example.com/site/" })).toBeUndefined();
		const start = (basepath: string, base = "/") => ({
			base,
			define: { "process.env.TSS_ROUTER_BASEPATH": JSON.stringify(basepath) },
		});
		expect(routerBaseOf(start("app"))).toBe("/app");
		expect(routerBaseOf(start("app", "/docs/"))).toBe("/app");
		expect(routerBaseOf(start("", "/docs/"))).toBeUndefined();
		expect(routerBaseOf(start("/", "https://cdn.example.com/"))).toBeUndefined();
	});
});

describe("the Worker's routes", () => {
	it("are each layout's own pages, from the build's route tree, and the catalogue's routes as they are where the tree does not hold them", () => {
		const tree = [
			"/",
			"/_marketing",
			"/_marketing/pricing",
			"/docs",
			"/docs/$page",
			"/docs/",
			"/posts_/$id/edit",
			"/posts",
		];
		expect(
			exactRoutes(
				{
					"*": ["footer"],
					"/": ["hero"],
					"/_marketing": ["banner"],
					"/docs": ["sidebar"],
					"/posts": ["list"],
					"/unknown": ["stray"],
				},
				tree,
			),
		).toEqual({
			"*": ["footer"],
			"/": ["hero"],
			"/_marketing/": ["banner"],
			"/_marketing/pricing/": ["banner"],
			"/docs/": ["sidebar"],
			"/docs/$page/": ["sidebar"],
			// Un-nested from `/posts`: no page of its layout.
			"/posts/": ["list"],
			"/unknown": ["stray"],
		});
		expect(exactRoutes({ "/posts": ["list"] }, [])).toEqual({ "/posts": ["list"] });
	});
});

describe("a prerendered page's path", () => {
	it("is its file's, without index.html or .html, and is asked for at each of its addresses", () => {
		expect(pageOfFile("index.html")).toBe("/");
		expect(pageOfFile(join("landing", "index.html"))).toBe("/landing");
		expect(pageOfFile("about.html")).toBe("/about");
		expect(pagePatterns("/")).toEqual(["/", "/index.html"]);
		// Below the router's base, where the framework writes its pages without it.
		expect(servedPatterns("/landing", "/docs")).toEqual([
			...pagePatterns("/landing"),
			...pagePatterns("/docs/landing"),
		]);
		expect(servedPatterns("/", "/docs/")).toEqual([...pagePatterns("/"), ...pagePatterns("/docs")]);
		expect(servedPatterns("/docs/landing", "/docs")).toEqual(pagePatterns("/docs/landing"));
		expect(servedPatterns("/landing", undefined)).toEqual(pagePatterns("/landing"));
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

	/** A build whose client output holds `files`, its fragments taken out (or its error). */
	async function built(files: Record<string, string>, more: Partial<SlotData> = {}) {
		dir = await mkdtemp(join(tmpdir(), "plovent-fragments-"));
		const client = join(dir, "dist", "client");
		const server = join(dir, "dist", "server");
		await mkdir(join(server, "plovent"), { recursive: true });
		for (const [file, html] of Object.entries(files)) {
			await mkdir(join(client, file, ".."), { recursive: true });
			await writeFile(join(client, file), html);
		}
		await writeFile(join(server, "wrangler.json"), JSON.stringify({ assets: {} }));
		const said: string[] = [];
		pendingSlots.set(dir, {
			clientDir: client,
			serverDir: server,
			data: { ...data, ...more },
			warn: (message) => said.push(message),
			info: (message) => said.push(message),
		});
		const error = await finishSlotFragments(dir).then(
			() => undefined,
			(failed: unknown) => failed as Error,
		);
		const module = await readFile(join(server, "plovent", "slots.js"), "utf8").catch(() => "");
		return {
			said,
			error,
			written: JSON.parse(
				/^export default (.*);$/mu.exec(module)?.[1] ?? "null",
			) as SlotData | null,
			deploy: JSON.parse(await readFile(join(server, "wrangler.json"), "utf8")) as {
				assets: Record<string, unknown>;
			},
			read: (file: string) => readFile(join(client, file), "utf8"),
		};
	}

	it("keeps a slot's fragments on a page whole, the control's with every variant's, or none past the cap, its experiment then shown there to no arm", async () => {
		// The second page's variant fits under the cap and its control, written last, would not.
		const big = "x".repeat(Math.floor(FRAGMENTS_LIMIT * 0.35));
		const near = "y".repeat(Math.floor(FRAGMENTS_LIMIT * 0.2));
		const { said, written } = await built({
			"a/index.html": slot(
				"hero",
				"own",
				template("bold", `${big}a`) + template("control", `${big}b`),
			),
			"b/index.html": slot(
				"hero",
				"own",
				template("bold", `${near}a`) + template("control", `${near}b`),
			),
		});
		expect(Object.keys(written?.pages["/a"]?.hero ?? {}).sort()).toEqual(["bold", "control"]);
		expect(written?.pages["/b"]).toEqual({});
		expect(written?.left).toEqual({ "/b": ["hero"] });
		expect(written?.html.every((one) => !one.startsWith(near))).toBe(true);
		expect(said.filter((one) => one.includes("left out"))).toEqual([
			"Plovent: the slot `hero`'s fragments on /b are left out, as the prerendered pages' fragments are past 4 MB: its experiment is shown there to no arm, the control's neither.",
		]);
	});

	it("keeps no arm of a slot one of whose places on the page rendered no fragment of it", async () => {
		const { said, written, read } = await built({
			"landing/index.html": `${slot("hero", "one", template("bold", "B") + template("control", "C"))}${slot("hero", "two", template("bold", "B2"))}${slot("footer", "f", template("plain", "F"))}`,
		});
		expect(written?.pages["/landing"]).toEqual({ footer: { plain: [0] } });
		expect(written?.left).toEqual({ "/landing": ["hero"] });
		expect(said[0]).toContain(
			"the slot `hero` is on /landing at a place that rendered no fragment of it",
		);
		expect(await read("landing/index.html")).toBe(
			`${slot("hero", "one")}${slot("hero", "two")}${slot("footer", "f")}`,
		);
	});

	it("writes each slot within another with the slots around it, and runs the Worker first below the router's base too", async () => {
		const { written, deploy } = await built(
			{
				"landing/index.html": slot(
					"outer",
					slot("inner", "i", template("i1", "I")),
					template("o1", slot("inner", "i")),
				),
			},
			{ base: "/docs" },
		);
		expect(written?.nested).toEqual({ "/landing": { inner: ["outer"] } });
		expect(written?.base).toBe("/docs");
		expect(deploy.assets.run_worker_first).toEqual([
			...pagePatterns("/landing"),
			...pagePatterns("/docs/landing"),
		]);
	});

	it("fails the build where a page still holds a template it could not take out", async () => {
		const { error, read } = await built({
			"landing/index.html": `${slot("hero", "own", template("bold", "B"))}<template data-plovent-fragment="lost"><b>a draft</b>`,
		});
		expect(error?.message).toContain(
			`${join("landing", "index.html")} still holds a slot fragment's template the build could not take out`,
		);
		expect(await read("landing/index.html")).toContain("a draft");
	});

	it("takes every template out of the pages, and fails the build, where the process exits before they were taken out", async () => {
		dir = await mkdtemp(join(tmpdir(), "plovent-fragments-"));
		const client = join(dir, "client");
		await mkdir(join(client, "landing"), { recursive: true });
		await writeFile(
			join(client, "landing", "index.html"),
			`<body>${slot("hero", "own", template("draft", "<b>a draft</b>"))}</body>`,
		);
		await writeFile(join(client, "index.html"), "<body>no slot</body>");
		pendingSlots.set(dir, {
			clientDir: client,
			serverDir: join(dir, "server"),
			data,
			warn: () => {},
			info: () => {},
		});
		const had = process.exitCode;
		const errors: unknown[] = [];
		const error = console.error;
		console.error = (...args: unknown[]) => errors.push(args.join(" "));
		try {
			expect(abandonSlotFragments(dir)).toEqual([join("landing", "index.html")]);
			expect(process.exitCode).toBe(1);
		} finally {
			process.exitCode = had;
			console.error = error;
		}
		expect(await readFile(join(client, "landing", "index.html"), "utf8")).toBe(
			`<body>${slot("hero", "own")}</body>`,
		);
		expect(String(errors[0])).toContain("the build fails");
		expect(pendingSlots.has(dir)).toBe(false);
		// Taken out as it should be: nothing to do.
		expect(abandonSlotFragments(dir)).toEqual([]);
	});
});
