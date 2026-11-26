/**
 * The build's slot catalogue (API.md §5.52): `defineSlot` calls found in the site's
 * source with their lines, routes from a build's module graph, the
 * catalogue made from what was loaded, and, in real builds by Vite's own
 * CLI, the catalogue written and sent to a stand-in deployment, whose
 * refusal fails the build in its words.
 */

import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { z } from "zod";
import {
	astroRoute,
	buildCatalogue,
	type ModuleGraph,
	routeOf,
	routesFrom,
	routeTree,
	scanSlots,
} from "./slot-catalogue.ts";
import { defineSlot, hashOf, jsonSchemaOf } from "./slots.ts";
import {
	type BuildRun,
	ensureBrowserBuilt,
	PLUGIN_ENTRY,
	removeProject,
	runNode,
	VITE_PACKAGE,
	writeProject,
} from "./tests/projects.ts";

const VITE = join(VITE_PACKAGE, "node_modules", "vite", "bin", "vite.js");
const SLOTS_ENTRY = join(VITE_PACKAGE, "src", "slots.ts");
const BUILD_TIMEOUT = 120_000;

describe("scanSlots", () => {
	it("finds each defineSlot with a literal key, at its line, in TypeScript and JSX", async () => {
		const code = `import { defineSlot } from "@plovent/vite/react";
import { z } from "zod";

export const Hero = defineSlot({
	key: "hero",
	version: 1,
	schema: z.object({ headline: z.string() }),
	Default: (props: { headline: string }) => <h1>{props.headline}</h1>,
});
const name = "cta";
export const Cta = slots.defineSlot({ "key": "cta", version: 1, schema });
export const Bad = defineSlot({ key: name, version: 1, schema });
defineSlot(options);
`;
		expect(await scanSlots(code, "/site/src/hero.tsx")).toEqual([
			{ key: "hero", line: 4 },
			{ key: "cta", line: 11 },
			{ key: null, line: 12 },
		]);
		expect(await scanSlots("export const a = 1;", "/site/src/a.ts")).toEqual([]);
	});
});

describe("routes", () => {
	let dir: string;
	beforeAll(async () => {
		dir = await mkdtemp(join(tmpdir(), "plovent-routes-"));
		const files: Record<string, string> = {
			"src/routes/index.tsx": 'export const Route = createFileRoute("/")({ component: Home });',
			"src/routes/posts.$id.tsx": "export const Route = createFileRoute()({});",
			"src/routes/__root.tsx": "export const Route = createRootRoute({});",
			"src/routes/about.tsx": 'export const Route = createFileRoute("/about")({});',
			"src/hero.tsx": "export const Hero = defineSlot({});",
			"src/layout.tsx": 'import { Hero } from "./hero";',
			// Named by their files alone, as TanStack Router writes their ids.
			"src/routes/_auth.tsx": "export const Route = createFileRoute()({});",
			"src/routes/_auth.dashboard.tsx": "export const Route = createFileRoute()({});",
			"src/routes/posts.index.tsx": "export const Route = createFileRoute()({});",
			"src/routes/posts_.$id.edit.tsx": "export const Route = createFileRoute()({});",
			"src/routes/(app)/settings/route.tsx": "export const Route = createFileRoute()({});",
			"src/routes/docs.$page.lazy.tsx":
				'export const Route = createLazyFileRoute("/docs/$page")({});',
			"node_modules/dep/routes.ts": 'export const Route = createFileRoute("/dep")({});',
		};
		for (const [path, text] of Object.entries(files)) {
			await (await import("node:fs/promises")).mkdir(join(dir, path, ".."), { recursive: true });
			await writeFile(join(dir, path), text);
		}
	});
	afterAll(async () => {
		await rm(dir, { recursive: true, force: true });
	});

	it("names a TanStack Start route by its createFileRoute path, else its file, a root route `*`, and an Astro page by its file", () => {
		expect(routeOf(join(dir, "src/routes/index.tsx"), dir)).toBe("/");
		expect(routeOf(join(dir, "src/routes/posts.$id.tsx"), dir)).toBe("/posts/$id");
		expect(routeOf(join(dir, "src/routes/__root.tsx"), dir)).toBe("*");
		expect(routeOf(join(dir, "src/hero.tsx"), dir)).toBeUndefined();
		expect(routeOf(join(dir, "src/pages/blog/[slug].astro"), dir)).toBe("/blog/[slug]");
		expect(astroRoute("index.astro")).toBe("/");
		expect(astroRoute("docs/index.md")).toBe("/docs");
		// A layout's id kept whole, an index route's ending in `/`, which the Worker reads as paths.
		expect(routeOf(join(dir, "src/routes/_auth.tsx"), dir)).toBe("/_auth");
		expect(routeOf(join(dir, "src/routes/_auth.dashboard.tsx"), dir)).toBe("/_auth/dashboard");
		expect(routeOf(join(dir, "src/routes/posts.index.tsx"), dir)).toBe("/posts/");
		expect(routeOf(join(dir, "src/routes/posts_.$id.edit.tsx"), dir)).toBe("/posts_/$id/edit");
		expect(routeOf(join(dir, "src/routes/(app)/settings/route.tsx"), dir)).toBe("/(app)/settings");
		expect(routeOf(join(dir, "src/routes/docs.$page.lazy.tsx"), dir)).toBe("/docs/$page");
	});

	it("reads every route of the site's own a build's module graph holds, never a dependency's", () => {
		const ids = [
			"src/routes/index.tsx",
			"src/routes/__root.tsx",
			"src/routes/_auth.tsx",
			"src/routes/_auth.dashboard.tsx",
			"src/routes/posts.index.tsx?tsr-split=component",
			"src/routes/docs.$page.lazy.tsx",
			"src/hero.tsx",
			"node_modules/dep/routes.ts",
		].map((path) => join(dir, path));
		const graph = { getModuleIds: () => [...ids, "\0routeTree"][Symbol.iterator]() };
		expect([...routeTree(graph, dir)].sort()).toEqual([
			"/",
			"/_auth",
			"/_auth/dashboard",
			"/docs/$page",
			"/posts/",
		]);
	});

	it("follows a slot's importers through the module graph, dynamic and split ones too, up to the routes", () => {
		const at = (path: string) => join(dir, path);
		const importers: Record<string, { importers: string[]; dynamicImporters: string[] }> = {
			[at("src/hero.tsx")]: { importers: [at("src/layout.tsx")], dynamicImporters: [] },
			[at("src/layout.tsx")]: {
				importers: [`${at("src/routes/index.tsx")}?tsr-split=component`],
				dynamicImporters: [at("src/routes/about.tsx")],
			},
			[`${at("src/routes/index.tsx")}?tsr-split=component`]: {
				importers: [],
				dynamicImporters: [at("src/routes/index.tsx")],
			},
			[at("src/routes/index.tsx")]: { importers: ["\0routeTree"], dynamicImporters: [] },
			[at("src/routes/about.tsx")]: { importers: [], dynamicImporters: [] },
			"\0routeTree": { importers: [], dynamicImporters: [] },
		};
		const graph: ModuleGraph = {
			getModuleIds: () => Object.keys(importers)[Symbol.iterator]() as IterableIterator<string>,
			getModuleInfo: (id) => importers[id] ?? null,
		};
		const routes = routesFrom(graph, new Set([at("src/hero.tsx")]), dir);
		expect([...(routes.get(at("src/hero.tsx")) ?? [])].sort()).toEqual(["/", "/about"]);
	});
});

describe("buildCatalogue", () => {
	const hero = defineSlot({
		key: "hero",
		version: 3,
		schema: z.object({ headline: z.string() }),
		locked: ["price", "legal"] as never,
		migrate: (_from, props) => props,
	});
	const cta = defineSlot({ key: "cta", version: 1, schema: z.object({ label: z.string() }) });

	it("holds each slot found and loaded, sorted, with its schema, hash, locked props, migration, place and routes", () => {
		const { catalogue, warnings, errors } = buildCatalogue({
			root: "/site",
			buildId: "build-1",
			release: { name: "site", version: "1.0.0" },
			found: [
				{ key: "hero", file: "/site/src/hero.tsx", line: 4 },
				{ key: "cta", file: "/site/src/cta.tsx", line: 2 },
			],
			definitions: [hero, cta],
			routes: new Map([
				["/site/src/hero.tsx", new Set(["/pricing", "/"])],
				["/site/src/cta.tsx", new Set(["/"])],
			]),
		});
		expect(errors).toEqual([]);
		expect(warnings).toEqual([]);
		expect(catalogue).toEqual({
			format: 1,
			build_id: "build-1",
			release: { name: "site", version: "1.0.0" },
			slots: [
				{
					key: "cta",
					version: 1,
					schema: jsonSchemaOf(cta),
					schema_hash: hashOf(jsonSchemaOf(cta)),
					locked: [],
					migrate: false,
					file: "src/cta.tsx",
					line: 2,
					routes: ["/"],
				},
				{
					key: "hero",
					version: 3,
					schema: jsonSchemaOf(hero),
					schema_hash: hashOf(jsonSchemaOf(hero)),
					locked: ["legal", "price"],
					migrate: true,
					file: "src/hero.tsx",
					line: 4,
					routes: ["/", "/pricing"],
				},
			],
			routes: { "/": ["cta", "hero"], "/pricing": ["hero"] },
		});
	});

	it("refuses two slots with one key, and leaves out one that could not be loaded or exports no JSON Schema, saying so", () => {
		const throwing = {
			...cta,
			key: "broken",
			schema: {
				"~standard": {
					...cta.schema["~standard"],
					jsonSchema: {
						input: () => {
							throw new Error("transforms have no JSON Schema");
						},
						output: () => ({}),
					},
				},
			},
		};
		const { catalogue, warnings, errors } = buildCatalogue({
			root: "/site",
			buildId: "b",
			release: null,
			found: [
				{ key: "hero", file: "/site/src/a.tsx", line: 1 },
				{ key: "hero", file: "/site/src/b.tsx", line: 9 },
				{ key: "lost", file: "/site/src/lost.tsx", line: 3 },
				{ key: "broken", file: "/site/src/broken.tsx", line: 5 },
			],
			definitions: [hero, throwing as never],
			routes: new Map(),
		});
		expect(errors).toEqual([
			'Plovent: two slots have the key "hero" (src/a.tsx:1, src/b.tsx:9): each slot\'s key is its own.',
		]);
		expect(warnings).toHaveLength(2);
		expect(warnings[0]).toContain('the slot "broken" (src/broken.tsx:5) exports no JSON Schema');
		expect(warnings[1]).toContain('the slot "lost" (src/lost.tsx:3) could not be read');
		expect(catalogue.slots).toEqual([]);
	});
});

/** A stand-in deployment's slot paths: what each is answered, and what it was sent. */
function standIn() {
	const sent: Array<{ method: string; path: string; auth: string | undefined; body: unknown }> = [];
	let answer: { status: number; body: unknown } = { status: 200, body: {} };
	let listed: { status: number; body: unknown } = { status: 404, body: {} };
	const server = createServer((req: IncomingMessage, res: ServerResponse) => {
		const chunks: Buffer[] = [];
		req.on("data", (chunk: Buffer) => chunks.push(chunk));
		req.on("end", () => {
			const text = Buffer.concat(chunks).toString();
			const path = new URL(req.url ?? "/", "http://x").pathname;
			sent.push({
				method: req.method ?? "",
				path,
				auth: req.headers.authorization,
				body: text ? JSON.parse(text) : undefined,
			});
			const given =
				path === "/v0/slots"
					? listed
					: path === "/v0/slots/catalogue"
						? answer
						: { status: 404, body: {} };
			res.writeHead(given.status, { "content-type": "application/json" });
			res.end(JSON.stringify(given.body));
		});
	});
	return {
		sent,
		answer: (status: number, body: unknown) => {
			answer = { status, body };
		},
		list: (status: number, body: unknown) => {
			listed = { status, body };
		},
		start: () =>
			new Promise<string>((done) =>
				server.listen(0, "127.0.0.1", () =>
					done(`http://127.0.0.1:${(server.address() as AddressInfo).port}`),
				),
			),
		close: () => new Promise<void>((done) => server.close(() => done())),
	};
}

function slotSite(withSlot = true): Record<string, string> {
	return {
		"package.json": JSON.stringify({
			name: "slot-site",
			version: "1.0.0",
			private: true,
			type: "module",
		}),
		"index.html": `<!doctype html><html><body><script type="module" src="/src/main.ts"></script></body></html>`,
		"vite.config.ts": `import { defineConfig } from "vite";
import { plovent } from ${JSON.stringify(PLUGIN_ENTRY)};

export default defineConfig({ plugins: [plovent({ sourcemaps: false, capture: false, release: { name: "slot-site", version: "1.0.0" } })] });
`,
		"src/main.ts": withSlot
			? `import { hero } from "./hero";\nconsole.log(hero.key);\n`
			: `console.log("no slot");\n`,
		...(withSlot
			? {
					"src/hero.ts": `import { defineSlot } from ${JSON.stringify(SLOTS_ENTRY)};
import { z } from "zod";

export const hero = defineSlot({
	key: "hero",
	version: 1,
	schema: z.object({ headline: z.string().max(80) }),
});
`,
				}
			: {}),
	};
}

describe("a build with a slot, sent to the deployment", () => {
	const deployment = standIn();
	let url: string;
	let dir: string;
	let bare: string;
	const build = (cwd: string, env: Record<string, string> = {}): Promise<BuildRun> =>
		runNode(VITE, ["build"], cwd, {
			PLOVENT_HOST: url,
			PLOVENT_API_TOKEN: "prc_slots_token",
			...env,
		});

	beforeAll(async () => {
		ensureBrowserBuilt();
		url = await deployment.start();
		dir = await writeProject(slotSite(), join(VITE_PACKAGE, "node_modules"));
		bare = await writeProject(slotSite(false), join(VITE_PACKAGE, "node_modules"));
	});
	afterAll(async () => {
		await deployment.close();
		if (dir) await removeProject(dir);
		if (bare) await removeProject(bare);
	});

	it(
		"writes the catalogue where nothing serves it and sends it, with the token, and says what was kept",
		async () => {
			deployment.sent.length = 0;
			deployment.answer(200, {
				catalogue: { id: 1, slots: 1 },
				migrated: [{ slot: "hero" }],
				forced: [],
			});
			const run = await build(dir);
			expect(run.code, run.output).toBe(0);
			expect(run.output).toContain(
				"Plovent: slot catalogue: 1 slot sent, 1 live variants migrated.",
			);
			const written = JSON.parse(await readFile(join(dir, ".plovent", "slots.json"), "utf8"));
			expect(written).toMatchObject({
				format: 1,
				release: { name: "slot-site", version: "1.0.0" },
				slots: [
					{ key: "hero", version: 1, file: "src/hero.ts", line: 4, locked: [], migrate: false },
				],
			});
			const sent = deployment.sent.find((one) => one.path === "/v0/slots/catalogue");
			expect(sent?.auth).toBe("Bearer prc_slots_token");
			expect(sent?.body).toEqual(written);
		},
		BUILD_TIMEOUT,
	);

	it(
		"fails the build in the deployment's words where it refuses the catalogue",
		async () => {
			const detail =
				"The slot hero's schema changed while the experiment hero-test (flag hero-test) has live variants made for it: raise its version and give it migrate, end the experiment, or send the catalogue with force.";
			deployment.answer(409, {
				type: "invalid_request",
				code: "slot_variants_incompatible",
				detail,
				extra: { incompatible: [{ slot: "hero" }] },
			});
			const run = await build(dir);
			expect(run.code).not.toBe(0);
			expect(run.output).toContain(`Plovent: ${detail}`);
		},
		BUILD_TIMEOUT,
	);

	it(
		"sends force only where asked, by PLOVENT_SLOTS_FORCE",
		async () => {
			deployment.sent.length = 0;
			deployment.answer(200, {
				catalogue: { slots: [{}] },
				migrated: [],
				forced: [{ slot: "hero" }],
			});
			const run = await build(dir, { PLOVENT_SLOTS_FORCE: "1" });
			expect(run.code, run.output).toBe(0);
			expect(run.output).toContain("1 live variants forced back to their control");
			const sent = deployment.sent.find((one) => one.path === "/v0/slots/catalogue");
			expect((sent?.body as { force?: unknown } | undefined)?.force).toBe(true);
		},
		BUILD_TIMEOUT,
	);

	it(
		"warns and builds where the token may not send it",
		async () => {
			deployment.answer(403, { type: "permission_denied", code: "missing_scope", detail: "no" });
			const run = await build(dir);
			expect(run.code, run.output).toBe(0);
			expect(run.output).toContain(
				"Plovent: the slot catalogue was not sent: POST /v0/slots/catalogue answered 403 missing_scope (does the token hold release:write, the `build` template's, for this project?).",
			);
		},
		BUILD_TIMEOUT,
	);

	it(
		"sends an empty catalogue for a site with no slot only where the deployment holds some",
		async () => {
			deployment.sent.length = 0;
			deployment.answer(200, { catalogue: { slots: [] }, migrated: [], forced: [] });
			deployment.list(404, {});
			expect((await build(bare)).code).toBe(0);
			// The slots' calls: the build's code references (§5.54) go to a path of their own.
			const slotCalls = () =>
				deployment.sent
					.filter((one) => one.path.startsWith("/v0/slots"))
					.map((one) => `${one.method} ${one.path}`);
			expect(slotCalls()).toEqual(["GET /v0/slots"]);
			expect(deployment.sent.map((one) => one.path)).toContain("/v0/code_references");
			deployment.sent.length = 0;
			deployment.list(200, { slots: [{ key: "hero" }] });
			const run = await build(bare);
			expect(run.code, run.output).toBe(0);
			expect(slotCalls()).toEqual(["GET /v0/slots", "POST /v0/slots/catalogue"]);
			const sent = deployment.sent.find((one) => one.path === "/v0/slots/catalogue");
			expect((sent?.body as { slots?: unknown } | undefined)?.slots).toEqual([]);
		},
		BUILD_TIMEOUT,
	);
});
