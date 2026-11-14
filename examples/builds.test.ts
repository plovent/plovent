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
 * middleware in the Worker.
 */

import { readFile, rm } from "node:fs/promises";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { beforeAll, describe, expect, it } from "vitest";
import {
	type BuildRun,
	ensureBrowserBuilt,
	filesUnder,
	runNode,
} from "../packages/vite/src/tests/projects.ts";

const HERE = dirname(fileURLToPath(import.meta.url));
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

	it("writes the slot catalogue beside the Worker, never with the client: the hero, its Zod schema, and its route", async () => {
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
					routes: ["/"],
					schema: {
						type: "object",
						properties: { headline: { type: "string", maxLength: 80 } },
						required: ["headline", "cta"],
					},
				},
			],
			routes: { "/": ["hero"] },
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
		middleware = await readFile(
			join(dir, "dist", "server", "virtual_astro_middleware.mjs"),
			"utf8",
		);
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

	it("writes the slot catalogue in the server's output: the heading, its Valibot schema, and the page that renders it", async () => {
		const catalogue = JSON.parse(
			await readFile(join(dir, "dist", "server", "plovent", "slots.json"), "utf8"),
		);
		expect(catalogue).toMatchObject({
			slots: [
				{
					key: "experiment-heading",
					file: "src/slots.ts",
					routes: ["/experiment"],
					schema: { properties: { title: { type: "string", maxLength: 60 } }, required: ["title"] },
				},
			],
			routes: { "/experiment": ["experiment-heading"] },
		});
	});

	it("runs Plovent's middleware for the privacy page, which renders on demand", async () => {
		expect(middleware).toContain("cf-ray");
		expect(middleware).toMatch(property("projectToken", "phc_example_public_token"));
		await expect(readFile(join(dir, "dist", "client", "privacy", "index.html"))).rejects.toThrow();
	});
});
