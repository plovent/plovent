/**
 * The example sites, built as `pnpm --filter <example> build` builds them: in
 * their own directories, by Vite's and Astro's own CLIs, in a child process
 * whose environment holds a build machine's and nothing of the test runner's
 * (`@plovent/vite`'s test helpers). No API token, so nothing is uploaded and
 * nothing leaves the machine. What the built site carries of Plovent is
 * checked: the client started against the deployment in each site's `.env`
 * with consent handled by default, what sends events and what asks `/flags`
 * in the files the client loads with itself, the banner pointed at the site's
 * own privacy page, the site's own event, flag and experiment, and Plovent's
 * middleware in the Worker. And the packages they install, built as they are
 * released: importing nothing a site would not have, and the sites
 * typechecking against them (`scripts/check-packages.ts`).
 */

import { createHash } from "node:crypto";
import { readFile, rm, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
	ensurePackagesBuilt,
	importProblems,
	packageDir,
	publishedManifest,
	tscErrors,
	typeProblems,
} from "../scripts/check-packages.ts";
import { ORDER } from "../scripts/release-site-packages.ts";
import {
	LOCAL_FEED,
	startDeployment,
	type TestDeployment,
	type TestSlots,
} from "../packages/vite/src/tests/deployment.ts";
import {
	type BuildRun,
	ensureBrowserBuilt,
	filesUnder,
	runNode,
} from "../packages/vite/src/tests/projects.ts";
import {
	BROWSER,
	feedWithSlot,
	returningVisitor,
	type ServedWorker,
	serveBuilt,
} from "../packages/vite/src/tests/served.ts";

const HERE = dirname(fileURLToPath(import.meta.url));

/** JSON with every object's keys sorted and undefined fields left out, as the deployment writes a value. */
const canonical = (value: unknown): string =>
	Array.isArray(value)
		? `[${value.map((item) => canonical(item ?? null)).join(",")}]`
		: value !== null && typeof value === "object"
			? `{${Object.keys(value)
					.filter((key) => (value as Record<string, unknown>)[key] !== undefined)
					.sort()
					.map(
						(key) => `${JSON.stringify(key)}:${canonical((value as Record<string, unknown>)[key])}`,
					)
					.join(",")}}`
			: (JSON.stringify(value) ?? "null");

/** A slot variant's spec hash: SHA-256 of its value's canonical JSON. */
const specHash = (value: unknown): string =>
	createHash("sha256").update(canonical(value)).digest("hex");
const BUILD_TIMEOUT = 180_000;

/** Every built file's text under a directory, of the given extensions. */
async function texts(dir: string, extensions: RegExp): Promise<Map<string, string>> {
	const out = new Map<string, string>();
	for (const file of await filesUnder(dir)) {
		if (extensions.test(file)) out.set(file, await readFile(join(dir, file), "utf8"));
	}
	return out;
}

/** `key: "value"`, an object's property as a bundler or a minifier writes it, in any quotes. */
const property = (key: string, value: string) =>
	new RegExp(`["'\`]?${key}["'\`]?:\\s*[\`'"]${value.replace(/[./]/g, "\\$&")}[\`'"]`, "u");

const withText = (files: Map<string, string>, pattern: RegExp | string) =>
	[...files].filter(([, text]) =>
		typeof pattern === "string" ? text.includes(pattern) : pattern.test(text),
	);

/**
 * The built files a built file loads with itself: those it imports, and those
 * they import (`import … from "./x.js"`, `import "./x.js"`, `export … from`).
 * Never one it loads later, `import("./x.js")`.
 */
function loadedWith(files: Map<string, string>, file: string): Set<string> {
	const loaded = new Set([file]);
	// A set walks what is added to it meanwhile.
	for (const current of loaded) {
		const imports = (files.get(current) ?? "").matchAll(
			/(?:^|[;}\n])\s*(?:import|export)\b[^("'`;]*["'`](\.[^"'`]+)["'`]/gu,
		);
		for (const [, specifier] of imports) loaded.add(join(dirname(current), specifier as string));
	}
	return loaded;
}

/** Words of `@plovent/browser`'s `flags/remote.ts`, what asks `/flags`: where they are, it is. */
const ASKS_FLAGS = "Stopped refreshing feature flags";

/** Where `@plovent/browser`'s `capture-v1.ts` sends events, what delivers them: where it is, that is. */
const SENDS_EVENTS = "/i/v1/analytics/events";

/** What every example's client must carry: Plovent started as the docs' install leaves it. */
function expectClient(client: Map<string, string>) {
	// One client, started against the deployment in .env, with consent handled by default.
	const started = withText(client, property("apiHost", "https://plovent.example.com/posthog"));
	expect(started.map(([file]) => file)).toHaveLength(1);
	const [file, entry] = started[0] as [string, string];
	expect(entry).toMatch(property("projectToken", "phc_example_public_token"));
	expect(entry).toMatch(property("consent", "auto"));
	expect(entry).toContain("__PLOVENT_BOOTSTRAP__");
	// What asks /flags comes with the client, not one download later: `@plovent/browser/flags`
	// bundles it as `flags` is made, which a bundler taking the package's word that it has no
	// side effects cannot leave out (a statement that bundled it, Vite 8's Rolldown did).
	const asks = withText(client, ASKS_FLAGS).map(([name]) => name);
	expect(asks).toHaveLength(1);
	expect([...loadedWith(client, file)]).toContain(asks[0]);
	// What sends events comes with the client too, behind no import: an event waits for no
	// download, and what is left as the page hides has its sender (a visit shorter than the
	// download lost its events, and one whose download failed sent none).
	const sends = withText(client, SENDS_EVENTS).map(([name]) => name);
	expect(sends).toHaveLength(1);
	expect([...loadedWith(client, file)]).toContain(sends[0]);
	// The banner, pointed at the site's own privacy page.
	expect(entry).toMatch(property("privacyUrl", "/privacy"));
	// The site's own code: its event, its flag, its experiment.
	for (const name of ["signed_up", "new-pricing", "signup-cta-test"]) {
		expect(withText(client, name), name).not.toHaveLength(0);
	}
	// No API token, so no maps were turned on, and none are served.
	expect([...client.keys()].filter((file) => file.endsWith(".map"))).toEqual([]);
}

const offline = (output: string) =>
	expect(output).toContain(
		"Plovent: source maps not uploaded: set PLOVENT_API_TOKEN (a token with error_tracking:write) to upload them.",
	);

describe("examples/tanstack-start", () => {
	const dir = join(HERE, "tanstack-start");
	let run: BuildRun;
	let client: Map<string, string>;
	let server: Map<string, string>;

	beforeAll(async () => {
		ensureBrowserBuilt();
		await rm(join(dir, "dist"), { recursive: true, force: true });
		run = await runNode(join(dir, "node_modules", "vite", "bin", "vite.js"), ["build"], dir, {});
		client = await texts(join(dir, "dist", "client"), /\.(js|map)$/u);
		server = await texts(join(dir, "dist", "server"), /\.js$/u);
	}, BUILD_TIMEOUT);

	it("builds offline, and says it uploaded nothing", () => {
		expect(run.code, run.output).toBe(0);
		offline(run.output);
	});

	it("starts Plovent's client in the browser, with the site's own event, flag and experiment", () => {
		expectClient(client);
	});

	it("writes the slot catalogue beside the Worker, never with the client: the hero, its Zod schema, and its routes", async () => {
		const catalogue = JSON.parse(
			await readFile(join(dir, "dist", "server", "plovent", "slots.json"), "utf8"),
		);
		expect(catalogue).toMatchObject({
			format: 1,
			slots: [
				{
					key: "hero",
					version: 1,
					locked: ["price"],
					migrate: false,
					file: "src/hero.tsx",
					// Its layouts' too: a pathless one's id, and a parent's, each its pages' below it.
					routes: ["/", "/_marketing", "/docs", "/landing"],
					schema: {
						type: "object",
						properties: { headline: { type: "string", maxLength: 80 } },
						required: ["headline", "cta"],
					},
				},
			],
			routes: { "/": ["hero"], "/_marketing": ["hero"], "/docs": ["hero"], "/landing": ["hero"] },
		});
		expect(catalogue.slots[0].schema_hash).toMatch(/^[0-9a-f]{64}$/u);
		expect([...client.keys()].filter((file) => file.includes("slots.json"))).toEqual([]);
	});

	it("runs Plovent's middleware in the Worker, configured from the build", () => {
		expect(withText(server, property("projectToken", "phc_example_public_token"))).not.toHaveLength(
			0,
		);
		expect(withText(server, "cf-ray")).not.toHaveLength(0);
	});
});

describe("examples/astro", () => {
	const dir = join(HERE, "astro");
	let run: BuildRun;
	let client: Map<string, string>;
	let html: string;
	let middleware: string;

	beforeAll(async () => {
		ensureBrowserBuilt();
		await rm(join(dir, "dist"), { recursive: true, force: true });
		run = await runNode(join(dir, "node_modules", "astro", "bin", "astro.mjs"), ["build"], dir, {
			ASTRO_TELEMETRY_DISABLED: "1",
		});
		client = await texts(join(dir, "dist", "client"), /\.(js|map)$/u);
		html = await readFile(join(dir, "dist", "client", "index.html"), "utf8");
		// Astro's middleware module and what it loads with itself: Plovent's, in a chunk the
		// Worker's entry (`@plovent/astro/worker`) shares.
		const server = await texts(join(dir, "dist", "server"), /\.mjs$/u);
		middleware = [...loadedWith(server, "virtual_astro_middleware.mjs")]
			.map((file) => server.get(file) ?? "")
			.join("\n");
	}, BUILD_TIMEOUT);

	it("builds offline, and says it uploaded nothing", () => {
		expect(run.code, run.output).toBe(0);
		offline(run.output);
	});

	it("starts Plovent's client in the browser, with the site's own event, flag and experiment", () => {
		expectClient(client);
		// From a module script in the prerendered page.
		expect(html).toMatch(/<script type="module" src="\/_astro\/page\.[^"]+\.js"/u);
	});

	it("writes the slot catalogue in the server's output: the heading, its Valibot schema, and the pages that render it", async () => {
		const catalogue = JSON.parse(
			await readFile(join(dir, "dist", "server", "plovent", "slots.json"), "utf8"),
		);
		expect(catalogue).toMatchObject({
			slots: [
				{
					key: "experiment-heading",
					file: "src/slots.ts",
					routes: ["/experiment", "/landing"],
					schema: { properties: { title: { type: "string", maxLength: 60 } }, required: ["title"] },
				},
			],
			routes: { "/experiment": ["experiment-heading"], "/landing": ["experiment-heading"] },
		});
	});

	it("runs Plovent's middleware for the privacy page, which renders on demand", async () => {
		expect(middleware).toContain("cf-ray");
		expect(middleware).toMatch(property("projectToken", "phc_example_public_token"));
		await expect(readFile(join(dir, "dist", "client", "privacy", "index.html"))).rejects.toThrow();
	});
});

/**
 * A prerendered page's slots served through the Worker (Generative Slots,
 * B2): each example built twice against a stand-in deployment, first to
 * have its catalogue's schema hash, then with a slot experiment live, whose
 * variants the build renders into the prerendered page's fragments and the
 * Worker swaps in for a visitor shown one, writing its value into the
 * page's head, which the browser renders the slot from.
 */
describe("examples/tanstack-start: a prerendered page's slot, swapped by the Worker", () => {
	const dir = join(HERE, "tanstack-start");
	const state: { slots: TestSlots; feed: unknown } = {
		slots: { slots: [], variants: {} },
		feed: LOCAL_FEED,
	};
	let deployment: TestDeployment;
	let run: BuildRun;
	let bold: Record<string, unknown>;
	let long: Record<string, unknown>;
	const env = () => ({ PLOVENT_HOST: deployment.url, PLOVENT_API_TOKEN: deployment.token });
	const build = () =>
		runNode(join(dir, "node_modules", "vite", "bin", "vite.js"), ["build"], dir, env());

	beforeAll(async () => {
		ensureBrowserBuilt();
		deployment = await startDeployment(state);
		await rm(join(dir, "dist"), { recursive: true, force: true });
		const first = await build();
		if (first.code !== 0) throw new Error(first.output);
		const catalogue = JSON.parse(
			await readFile(join(dir, "dist", "server", "plovent", "slots.json"), "utf8"),
		);
		const schema = catalogue.slots[0].schema_hash as string;
		bold = {
			slot: "hero",
			v: 1,
			schema,
			props: { headline: "Ship it on your own Cloudflare", cta: "Book a demo" },
		};
		// Past the schema's 80 characters: the build renders no fragment of it.
		long = { slot: "hero", v: 1, schema, props: { headline: "x".repeat(81), cta: "Start free" } };
		state.slots = {
			slots: [{ key: "hero", live_variants: 2 }],
			variants: {
				hero: [
					{ flag: "hero-test", variant: "bold", value: bold },
					{ flag: "hero-test", variant: "long", value: long },
				],
			},
		};
		state.feed = feedWithSlot("hero-test", [
			{ key: "control", value: { slot: "hero" }, weight: 0 },
			{ key: "bold", value: bold, weight: 100 },
			{ key: "long", value: long, weight: 0 },
		]);
		run = await build();
	}, BUILD_TIMEOUT);

	afterAll(async () => {
		await deployment?.close();
	});

	it("takes each live variant's fragment out of the prerendered page, keeps it beside the Worker, and runs the Worker first for the page", async () => {
		expect(run.code, run.output).toBe(0);
		expect(run.output).toContain("slot fragment");
		const html = await readFile(join(dir, "dist", "client", "landing", "index.html"), "utf8");
		// The page as built for no one: the hero's own props, and no variant's markup.
		expect(html).toContain('<plovent-slot data-slot="hero" data-spec="" style="display:contents">');
		expect(html).toContain("Analytics on your own Cloudflare");
		expect(html).not.toContain("data-plovent-fragment");
		expect(html).not.toContain("Ship it on your own Cloudflare");
		const data = await import(
			`${join(dir, "dist", "server", "plovent", "slots.js")}?t=${Date.now()}`
		).then((module) => module.default);
		// Each layout's own pages, from the build's route tree: never every page for the pathless one.
		expect(data.routes).toEqual({
			"/": ["hero"],
			"/_marketing/": ["hero"],
			"/_marketing/pricing/": ["hero"],
			"/docs/": ["hero"],
			"/docs/$page/": ["hero"],
			"/landing/": ["hero"],
		});
		const page = data.pages["/landing"].hero;
		// The variant's and the control's, never the one its schema refuses.
		expect(Object.keys(page).sort()).toEqual([specHash(bold), specHash({ slot: "hero" })].sort());
		expect(data.html[page[specHash(bold)][0]]).toContain("Ship it on your own Cloudflare");
		// Kept with the server, never served from the client's assets.
		const client = await texts(join(dir, "dist", "client"), /\.(js|html|json)$/u);
		expect(withText(client, "Ship it on your own Cloudflare")).toEqual([]);
		// No page ships a template: every variant's is beside the Worker, read by no visitor.
		expect(
			withText(client, /<template\b[^>]*data-plovent-fragment/u)
				.map(([file]) => file)
				.filter((file) => file.endsWith(".html")),
		).toEqual([]);
		const deploy = JSON.parse(await readFile(join(dir, "dist", "server", "wrangler.json"), "utf8"));
		expect(deploy.assets.binding).toBe("ASSETS");
		expect(deploy.assets.run_worker_first).toEqual(
			expect.arrayContaining(["/landing", "/landing/"]),
		);
	});

	it(
		"serves a visitor's variant swapped into the prerendered page with its props in the head, which the browser renders the same; a variant with no fragment shows the control and reports nothing",
		async () => {
			const config = join(dir, "dist", "server", "wrangler.json");
			const visit = (worker: ServedWorker, path: string, id: string) =>
				worker.fetch(path, {
					headers: {
						accept: "text/html",
						"user-agent": BROWSER,
						cookie: returningVisitor("phc_example_public_token", id),
					},
				});
			let worker = await serveBuilt(config);
			try {
				// The local feed is had behind the first page, never waited for.
				await (await visit(worker, "/landing", "warming-up")).text();
				await new Promise((resolve) => setTimeout(resolve, 500));
				const page = await visit(worker, "/landing", "visitor-1");
				const html = await page.text();
				expect(page.status).toBe(200);
				expect(page.headers.get("server-timing")).toContain("slots hero swapped");
				const element = new RegExp(
					`<plovent-slot data-slot="hero" data-spec="${specHash(bold)}"[^>]*>[\\s\\S]*?</plovent-slot>`,
					"u",
				).exec(html)?.[0];
				expect(element).toContain("Ship it on your own Cloudflare");
				expect(element).toContain("Book a demo");
				// The locked price is the code's.
				expect(element).toContain("$9 a month");
				// The head names what was swapped, the one source of the slot's props in the browser.
				const shown = { flag: "hero-test", variant: "bold", value: bold };
				expect(html).toContain(`"slots":{"hero":${JSON.stringify(shown)}}`);
				// What the browser renders the slot with from it is the markup served: no mismatch.
				// The example's own slot, as its pages import it, rendered by the React the plugin's
				// tests resolve: by path, as this project resolves no React of its own.
				type Props = { headline: string; cta: string; price: string };
				const { Hero } = (await import(
					/* @vite-ignore */ join(HERE, "tanstack-start", "src", "hero.tsx")
				)) as { Hero: (props: Props) => unknown };
				const { renderedFrom } = (await import(
					/* @vite-ignore */ join(HERE, "..", "packages", "vite", "src", "tests", "rendered.ts")
				)) as {
					renderedFrom: (slot: typeof Hero, props: Props, shown: object) => string;
				};
				expect(
					renderedFrom(
						Hero,
						{
							headline: "Analytics on your own Cloudflare",
							cta: "Start free",
							price: "$9 a month",
						},
						shown,
					),
				).toBe(element);
				// A visitor shown the variant the build refused: the page as built, nothing in the head.
				state.feed = feedWithSlot("hero-test", [
					{ key: "control", value: { slot: "hero" }, weight: 0 },
					{ key: "bold", value: bold, weight: 0 },
					{ key: "long", value: long, weight: 100 },
				]);
				await worker.dispose();
				worker = await serveBuilt(config);
				await (await visit(worker, "/landing", "warming-up")).text();
				await new Promise((resolve) => setTimeout(resolve, 500));
				const missing = await visit(worker, "/landing", "visitor-2");
				const missingHtml = await missing.text();
				expect(missing.headers.get("server-timing")).toContain("hero slot_fragment_missing");
				expect(missingHtml).toContain('<plovent-slot data-slot="hero" data-spec=""');
				expect(missingHtml).toContain("Analytics on your own Cloudflare");
				expect(missingHtml).not.toContain('"slots":');
				// The route map: the page's view, which TanStack Start dehydrates in its body, holds
				// the hero's experiment on a route that renders the hero, and not on one that does not.
				const bodyOf = (text: string) => text.slice(text.indexOf("</head>"));
				const home = bodyOf(await (await visit(worker, "/", "visitor-2")).text());
				expect(home).toContain('"hero-test"');
				expect(home).toContain('"new-checkout"');
				const privacy = await visit(worker, "/privacy", "visitor-2");
				const privacyBody = bodyOf(await privacy.text());
				expect(privacyBody).toContain('"new-checkout"');
				expect(privacyBody).not.toContain('"hero-test"');
				// A page within a pathless layout (`/_marketing`) and one below a parent layout
				// (`/docs`), each rendering the layout's hero: the hero's experiment in its view.
				for (const path of ["/pricing", "/docs/intro"]) {
					const within = await visit(worker, path, "visitor-2");
					expect(within.status, path).toBe(200);
					const body = bodyOf(await within.text());
					expect(body, path).toContain('id="hero"');
					expect(body, path).toContain('"hero-test"');
				}
			} finally {
				await worker.dispose();
			}
		},
		BUILD_TIMEOUT,
	);
});

describe("examples/astro: a static page's slot, swapped by the Worker", () => {
	const dir = join(HERE, "astro");
	const state: { slots: TestSlots; feed: unknown } = {
		slots: { slots: [], variants: {} },
		feed: LOCAL_FEED,
	};
	let deployment: TestDeployment;
	let run: BuildRun;
	let plain: Record<string, unknown>;
	const local = join(dir, ".env.local");
	let kept: string | undefined;
	const build = () =>
		runNode(join(dir, "node_modules", "astro", "bin", "astro.mjs"), ["build"], dir, {
			ASTRO_TELEMETRY_DISABLED: "1",
			PLOVENT_HOST: deployment.url,
			PLOVENT_API_TOKEN: deployment.token,
		});

	beforeAll(async () => {
		ensureBrowserBuilt();
		deployment = await startDeployment(state);
		await rm(join(dir, "dist"), { recursive: true, force: true });
		// Astro's CLI puts the site's .env and .env.local over the process's environment: the
		// deployment in .env.local, which git ignores, the site's own put back after.
		kept = await readFile(local, "utf8").catch(() => undefined);
		await writeFile(
			local,
			`PLOVENT_HOST=${deployment.url}\nPLOVENT_API_TOKEN=${deployment.token}\n`,
		);
		const first = await build();
		if (first.code !== 0) throw new Error(first.output);
		const catalogue = JSON.parse(
			await readFile(join(dir, "dist", "server", "plovent", "slots.json"), "utf8"),
		);
		const schema = catalogue.slots[0].schema_hash as string;
		plain = {
			slot: "experiment-heading",
			v: 1,
			schema,
			props: { title: "Plovent, plainly", lead: "Built once, shown to each." },
		};
		state.slots = {
			slots: [{ key: "experiment-heading", live_variants: 1 }],
			variants: {
				"experiment-heading": [{ flag: "heading-test", variant: "plain", value: plain }],
			},
		};
		state.feed = feedWithSlot("heading-test", [
			{ key: "control", value: { slot: "experiment-heading" }, weight: 0 },
			{ key: "plain", value: plain, weight: 100 },
		]);
		run = await build();
	}, BUILD_TIMEOUT);

	afterAll(async () => {
		if (kept === undefined) await rm(local, { force: true });
		else await writeFile(local, kept);
		await deployment?.close();
	});

	it("takes the variant's fragment, its exposure with it, out of the static page and keeps it beside the Worker", async () => {
		expect(run.code, run.output).toBe(0);
		const html = await readFile(join(dir, "dist", "client", "landing", "index.html"), "utf8");
		expect(html).toMatch(/<plovent-slot data-slot="experiment-heading" data-spec(?:="")? /u);
		expect(html).toContain("Plovent on Astro");
		expect(html).not.toContain("data-plovent-fragment");
		expect(html).not.toContain("Plovent, plainly");
		const data = await import(
			`${join(dir, "dist", "server", "plovent", "slots.js")}?t=${Date.now()}`
		).then((module) => module.default);
		const page = data.pages["/landing"]["experiment-heading"];
		const fragment = data.html[page[specHash(plain)][0]] as string;
		expect(fragment).toContain('<h2 id="heading">Plovent, plainly</h2>');
		// Its exposure, as the page would render it on demand for the variant.
		expect(fragment).toMatch(
			/<plovent-exposure data-flag="heading-test" data-variant="plain" data-slot="experiment-heading" data-spec-hash="[0-9a-f]{64}"/u,
		);
		// The control's fragment carries the control's exposure.
		expect(data.html[page[specHash({ slot: "experiment-heading" })][0]]).toContain(
			'data-variant="control"',
		);
	});

	it(
		"serves the static page through Plovent's Worker entry, the visitor's variant and its exposure swapped in, and its value in the head",
		async () => {
			const worker = await serveBuilt(join(dir, "dist", "server", "wrangler.json"));
			try {
				const visit = (id: string) =>
					worker.fetch("/landing", {
						headers: {
							accept: "text/html",
							"user-agent": BROWSER,
							cookie: returningVisitor("phc_example_public_token", id),
						},
					});
				await (await visit("warming-up")).text();
				await new Promise((resolve) => setTimeout(resolve, 500));
				const page = await visit("visitor-1");
				const html = await page.text();
				expect(page.status).toBe(200);
				expect(page.headers.get("server-timing")).toContain("slots experiment-heading swapped");
				expect(html).toContain(`data-spec="${specHash(plain)}"`);
				expect(html).toContain('<h2 id="heading">Plovent, plainly</h2>');
				expect(html).not.toContain("Plovent on Astro");
				expect(html).toContain('data-flag="heading-test" data-variant="plain"');
				expect(html).toContain(
					`"slots":{"experiment-heading":${JSON.stringify({ flag: "heading-test", variant: "plain", value: plain })}}`,
				);
				// The exposure's script, outside the element, is still the page's.
				expect(html).toMatch(
					/<script type="module" src="\/_astro\/Exposure[^"]*"><\/script><plovent-slot/u,
				);
			} finally {
				await worker.dispose();
			}
		},
		BUILD_TIMEOUT,
	);
});

describe("the published packages, built as they are released", () => {
	beforeAll(() => {
		ensurePackagesBuilt();
	}, BUILD_TIMEOUT);

	it("import only what they ship or declare: never the deployment's own packages", () => {
		for (const name of ORDER) {
			const dir = packageDir(name);
			expect(importProblems(dir, publishedManifest(dir)), name).toEqual([]);
		}
	});

	it("typecheck with their declarations read and none of the Workers' types", () => {
		expect(typeProblems()).toEqual([]);
	}, 60_000);

	it.each(["tanstack-start", "astro"])(
		"typecheck examples/%s against them, as the site would once installed",
		(example) => {
			expect(tscErrors(join(HERE, example))).toEqual([]);
		},
		60_000,
	);
});
