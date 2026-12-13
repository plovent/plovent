/**
 * The plugin in real builds: a TanStack Start site on Cloudflare's Vite
 * plugin, and a plain Vite page, each built by Vite's own CLI in a child
 * process, uploading to a Plovent deployment served from this process
 * (`tests/deployment.ts`). What the browser would get is checked, then an
 * exception from it is processed by Plovent's own error tracking against what
 * the build uploaded.
 */

import { readFile } from "node:fs/promises";
import { basename, join } from "node:path";
import { gzipSync } from "node:zlib";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { identityCookieName, serializeIdentityCookie } from "@plovent/browser/cookie";
import { chunkIdOf, createChunkIdSnippet } from "./chunk-ids.ts";
import { releaseHashId } from "./release.ts";
import {
	type BuiltChunk,
	CLICKS_ENTRIES,
	CLICKS_WORK,
	clientChunks,
	firstFrame,
	lazyChunk,
	passesOn,
	processThrow,
	runSnippet,
	uploaded,
} from "./tests/checks.ts";
import {
	FEED_VARIANT,
	FEED_VERSION,
	FLAGS_TOKEN,
	startDeployment,
	type TestDeployment,
} from "./tests/deployment.ts";
import {
	type BuildRun,
	COMPATIBILITY_DATE,
	commit,
	ensureBrowserBuilt,
	filesUnder,
	PLUGIN_ENTRY,
	REACT_ENTRY,
	removeProject,
	TANSTACK_START_ENTRY,
	runNode,
	VITE_PACKAGE,
	writeProject,
} from "./tests/projects.ts";

const VITE = join(VITE_PACKAGE, "node_modules", "vite", "bin", "vite.js");
const NODE_MODULES = join(VITE_PACKAGE, "node_modules");
const PROJECT_TOKEN = "phc_fixture_public_token";
const BUILD_TIMEOUT = 180_000;
/** A person's browser, as its user agent says. */
const BROWSER =
	"Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/130.0.0.0 Safari/537.36";

const EXPLODE = `export function explode(reason: string): never {
	throw new Error(\`plovent-fixture-boom: \${reason}\`);
}
`;

function tanstackStartSite(
	plugin = "plovent()",
	start = "tanstackStart()",
): Record<string, string> {
	return {
		".gitignore": "node_modules\ndist\n.wrangler\n",
		"package.json": JSON.stringify({
			name: "fixture-site",
			version: "1.0.0",
			private: true,
			type: "module",
		}),
		"wrangler.jsonc": JSON.stringify({
			name: "fixture-site",
			main: "@tanstack/react-start/server-entry",
			compatibility_date: COMPATIBILITY_DATE,
			compatibility_flags: ["nodejs_compat"],
			// The local flags feed's token: the Worker decides each page's flags itself.
			vars: { PLOVENT_FLAGS_TOKEN: FLAGS_TOKEN },
		}),
		"vite.config.ts": `import { cloudflare } from "@cloudflare/vite-plugin";
import { tanstackStart } from "@tanstack/react-start/plugin/vite";
import react from "@vitejs/plugin-react";
import { defineConfig } from "vite";
import { plovent } from ${JSON.stringify(PLUGIN_ENTRY)};

export default defineConfig({
	plugins: [${plugin}, cloudflare({ viteEnvironment: { name: "ssr" } }), ${start}, react()],
});
`,
		"src/router.tsx": `import { createRouter } from "@tanstack/react-router";
import { routeTree } from "./routeTree.gen";

export const getRouter = () => createRouter({ routeTree });
`,
		"src/routes/__root.tsx": `import { createRootRoute, HeadContent, Outlet, Scripts } from "@tanstack/react-router";
import { PloventProvider, ploventContext } from ${JSON.stringify(REACT_ENTRY)};

export const Route = createRootRoute({
	head: () => ({ meta: [{ charSet: "utf-8" }, { title: "Fixture" }] }),
	beforeLoad: ploventContext,
	component: Root,
});

function Root() {
	const { plovent } = Route.useRouteContext();
	return (
		<html lang="en">
			<head>
				<HeadContent />
			</head>
			<body>
				<PloventProvider bootstrap={plovent}>
					<Outlet />
				</PloventProvider>
				<Scripts />
			</body>
		</html>
	);
}
`,
		"src/routes/index.tsx": `import { createFileRoute } from "@tanstack/react-router";
import { release } from "virtual:plovent/release";
import { Experiment, getVariant, useVariant } from ${JSON.stringify(REACT_ENTRY)};
import { explode } from "../explode";

export const Route = createFileRoute("/")({
	loader: (ctx) => ({ loaded: String(getVariant(ctx, "new-checkout").variant ?? "default") }),
	// Anyone's shown its variants: a shared cache may keep it.
	headers: () => ({ "cache-control": "public, s-maxage=60" }),
	component: Home,
});

function Home() {
	const { variant } = useVariant("new-checkout");
	const { loaded } = Route.useLoaderData();
	return (
		<main>
			<p id="variant">{String(variant ?? "default")}</p>
			<p id="loaded">{loaded}</p>
			<Experiment
				flag="new-checkout"
				variants={{ "${FEED_VARIANT}": <p id="branch">one page</p> }}
				fallback={<p id="branch">two pages</p>}
			/>
			<p id="release">{release?.version}</p>
			<p id="env-release">{import.meta.env.PLOVENT_RELEASE}</p>
			<button type="button" onClick={() => explode("clicked")}>Boom</button>
		</main>
	);
}
`,
		"src/explode.ts": EXPLODE,
		// The site's own server: Plovent's request middleware around every request.
		"src/start.ts": `import { createMiddleware, createStart } from "@tanstack/react-start";
import { ploventRequest } from ${JSON.stringify(TANSTACK_START_ENTRY)};

export const startInstance = createStart(() => ({
	requestMiddleware: [createMiddleware().server(ploventRequest)],
}));
`,
	};
}

function spaSite(
	plugin = 'plovent({ release: { name: "spa", version: "2.3.4" } })',
	build = "",
): Record<string, string> {
	return {
		".gitignore": "node_modules\ndist\n",
		"package.json": JSON.stringify({
			name: "fixture-spa",
			version: "2.3.4",
			private: true,
			type: "module",
		}),
		"index.html": `<!doctype html>
<html><head><title>SPA</title></head><body><button id="boom">Boom</button><script type="module" src="/src/main.ts"></script></body></html>
`,
		"vite.config.ts": `import { defineConfig } from "vite";
import { plovent } from ${JSON.stringify(PLUGIN_ENTRY)};

export default defineConfig({ ${build}plugins: [${plugin}] });
`,
		"src/main.ts": `import { explode } from "./explode";
document.getElementById("boom")?.addEventListener("click", () => explode("clicked"));
`,
		"src/explode.ts": EXPLODE,
	};
}

const build = (dir: string, env: Record<string, string>) => runNode(VITE, ["build"], dir, env);

const SNIPPET_START = '!function(){try{var e="undefined"!=typeof window';

function expectInjected(chunks: BuiltChunk[]) {
	expect(chunks.length).toBeGreaterThan(0);
	for (const chunk of chunks) {
		expect(chunk.chunkId, chunk.file).toMatch(
			/^[0-9a-f]{8}-[0-9a-f]{4}-5[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/u,
		);
		expect(chunk.firstLine.startsWith(SNIPPET_START), chunk.file).toBe(true);
		expect(chunk.code.endsWith(`\n//# chunkId=${chunk.chunkId}`), chunk.file).toBe(true);
	}
}

describe("a TanStack Start site on Cloudflare", () => {
	let deployment: TestDeployment;
	let dir: string;
	let sha: string;
	let first: BuildRun;
	let firstUploads: string[];
	let chunks: BuiltChunk[];
	let clientFiles: string[];

	beforeAll(async () => {
		ensureBrowserBuilt();
		deployment = await startDeployment();
		dir = await writeProject(tanstackStartSite(), NODE_MODULES);
		sha = commit(dir);
		first = await build(dir, {
			PLOVENT_HOST: deployment.url,
			PLOVENT_PROJECT_TOKEN: PROJECT_TOKEN,
			PLOVENT_API_TOKEN: deployment.token,
			// The deployed build: only a production build's code references are kept (§5.54).
			PLOVENT_ENVIRONMENT: "production",
		});
		firstUploads = [...deployment.requests];
		clientFiles = await filesUnder(join(dir, "dist", "client"));
		chunks = await clientChunks(join(dir, "dist", "client"), clientFiles);
	}, BUILD_TIMEOUT);

	afterAll(async () => {
		await deployment?.close();
		if (dir) await removeProject(dir);
	});

	it("builds, and says what it uploaded, for which release", () => {
		expect(first.code, first.output).toBe(0);
		expect(first.output).toContain(
			`Plovent: source maps for fixture-site@${sha}: ${chunks.length} uploaded, 0 already held.`,
		);
		// The token went in a header, and is printed nowhere.
		expect(first.output).not.toContain(deployment.token);
		// The project names no one who runs the site: said once, and the build done all the same.
		expect(first.output).toContain(
			"Plovent: the privacy notice does not say who runs the site, or how to reach them: set `privacy_controller` and `privacy_contact`",
		);
		expect(first.output.split("the privacy notice does not say")).toHaveLength(2);
	});

	it("sends where the source reads each flag, by its literal key, with the release (§5.54)", async () => {
		expect(first.output).toMatch(
			/Plovent: code references of \S+ \(production\): 3 to 1 flag sent\./u,
		);
		const [kept] = await deployment.flags.codeManifests();
		expect(kept).toMatchObject({
			format: 1,
			release: { name: "fixture-site", version: sha, commit: sha },
			environment: "production",
			complete: true,
			unresolved: 0,
			references: [
				{ key: "new-checkout", kind: "getVariant", file: "src/routes/index.tsx", line: 7 },
				{ key: "new-checkout", kind: "useVariant", file: "src/routes/index.tsx", line: 14 },
				{ key: "new-checkout", kind: "Experiment", file: "src/routes/index.tsx", line: 21 },
			],
		});
		expect(kept?.references).toHaveLength(3);
		// Beside the server's build, which no one is served.
		const written = JSON.parse(
			await readFile(join(dir, "dist", "server", "plovent", "code-references.json"), "utf8"),
		) as { references: unknown[] };
		expect(written.references).toEqual(kept?.references);
	});

	it("makes the release from git: the repository's name, the commit, and no credential", async () => {
		const releases = await deployment.issues.releases();
		expect(releases).toHaveLength(1);
		expect(releases[0]).toMatchObject({
			project: "fixture-site",
			version: sha,
			hash_id: releaseHashId("fixture-site", sha),
			metadata: {
				git: {
					remote_url: "https://github.com/acme/fixture-site.git",
					repo_name: "fixture-site",
					branch: "main",
					commit_id: sha,
				},
			},
		});
		expect(JSON.stringify(releases[0])).not.toContain("ghs_");
	});

	it("gives every client chunk a chunk id, and the entry the release, and leaves no map behind", async () => {
		expectInjected(chunks);
		expect(clientFiles.filter((file) => file.endsWith(".map"))).toEqual([]);
		const releaseId = (await deployment.issues.releases())[0]?.id as string;
		const entries = chunks.filter((chunk) => chunk.firstLine.includes("_ploventReleaseId"));
		expect(entries.length).toBeGreaterThan(0);
		for (const entry of entries) {
			expect(entry.firstLine).toBe(createChunkIdSnippet(entry.chunkId as string, releaseId));
		}
		for (const chunk of chunks.filter((one) => !entries.includes(one))) {
			expect(chunk.firstLine).toBe(createChunkIdSnippet(chunk.chunkId as string));
		}
	});

	it("carries what asks /flags in a chunk of the client's, and leaves alone the file that only passes it on", async () => {
		// `@plovent/browser/flags` bundles that half as `flags` is made, which a bundler taking the
		// package's word that it has no side effects cannot leave out: with it left out (Vite 8's
		// Rolldown left a statement that bundled it out), every page asked one download later.
		const asks = lazyChunk(chunks, "Stopped refreshing feature flags");
		expect(asks.holding).toHaveLength(1);
		// Not a chunk loaded on demand, as each of the clicks' work is: one no chunk imports, and one names.
		expect(asks).not.toMatchObject({ importedStatically: [], named: true });
		// The import that would load it on demand still names a file, which only passes it on:
		// no code, so no map, no chunk id, and nothing of it uploaded.
		const passedOn: string[] = [];
		for (const file of clientFiles.filter((name) => name.endsWith(".js"))) {
			const code = await readFile(join(dir, "dist", "client", file), "utf8");
			if (passesOn(code)) passedOn.push(code);
		}
		expect(passedOn).toHaveLength(1);
		expect(chunkIdOf(passedOn[0] as string)).toBeUndefined();
	});

	it("runs the snippet as a page does: the chunk's stack mapped to its id, the release pinned", async () => {
		const releaseId = (await deployment.issues.releases())[0]?.id;
		const entry = chunks.find((chunk) =>
			chunk.firstLine.includes("_ploventReleaseId"),
		) as BuiltChunk;
		const url = `https://fixture.example.com/${entry.file}`;
		const ran = runSnippet(entry.firstLine, url);
		expect(ran.releaseId).toBe(releaseId);
		const [stack, id] = Object.entries(ran.chunkIds ?? {})[0] ?? [];
		expect(id).toBe(entry.chunkId);
		expect(stack).toContain(url);
	});

	it("uploads each chunk as it is served, with its map, as one symbol set unbound to the release", async () => {
		for (const chunk of chunks) {
			const { row, contents } = uploaded(deployment, chunk.chunkId as string);
			expect(row, chunk.file).toMatchObject({ failure_reason: null, release_id: null });
			expect(contents?.minifiedSource).toBe(chunk.code);
			const map = JSON.parse(contents?.sourcemap ?? "{}") as {
				sources?: string[];
				chunk_id?: string;
			};
			expect(map.sources?.length).toBeGreaterThan(0);
			// As posthog-cli writes it into a map.
			expect(map.chunk_id).toBe(chunk.chunkId);
		}
		expect(firstUploads.filter((request) => request.startsWith("PUT "))).toHaveLength(
			chunks.length,
		);
	});

	it("resolves an exception from the built page to its source, in its release", async () => {
		const chunk = chunks.find((one) => one.code.includes("plovent-fixture-boom")) as BuiltChunk;
		const releases = await deployment.issues.releases();
		const processed = await processThrow(
			deployment,
			chunk,
			`https://fixture.example.com/${chunk.file}`,
			"plovent-fixture-boom",
			releases[0]?.id,
		);
		expect(processed.kind).toBe("processed");
		expect(processed.properties.$exception_release).toMatchObject({
			id: releases[0]?.id,
			project: "fixture-site",
			version: sha,
		});
		const frame = firstFrame(processed.properties);
		// The throw's line in src/explode.ts, its second, 0-based as cymbal keeps it. Its
		// function keeps its minified name: Rolldown's maps name no function declaration.
		expect(frame).toMatchObject({ resolved: true, line: 1, lang: "javascript" });
		expect(String(frame.source)).toMatch(/\/src\/explode\.ts$/u);
	});

	it("starts Plovent's browser library against the deployment in the client, and none of it in server code", async () => {
		const client = chunks.map((chunk) => chunk.code).join("\n");
		expect(client).toContain(PROJECT_TOKEN);
		expect(client).toContain(`${deployment.url}/posthog`);
		expect(client).toContain("__plovent");
		expect(client).toContain("plovent-browser");
		// posthog-js's own global, which nothing of Plovent's sets.
		expect(client).not.toContain("__PosthogExtensions__");
		const serverFiles = (await filesUnder(join(dir, "dist", "server"))).filter((file) =>
			file.endsWith(".js"),
		);
		const server = (
			await Promise.all(
				serverFiles.map((file) => readFile(join(dir, "dist", "server", file), "utf8")),
			)
		).join("\n");
		expect(server).not.toContain("_ploventChunkIds");
		expect(server).not.toContain("plovent-browser");
		// The release, though, is the server's to show too: its version, not the client's id for it.
		expect(server).toContain(sha);
		const releaseId = (await deployment.issues.releases())[0]?.id as string;
		expect(server).not.toContain(releaseId);
	});

	it("runs @plovent/worker around every request, configured from the build", async () => {
		const serverFiles = (await filesUnder(join(dir, "dist", "server"))).filter((file) =>
			file.endsWith(".js"),
		);
		const server = (
			await Promise.all(
				serverFiles.map((file) => readFile(join(dir, "dist", "server", file), "utf8")),
			)
		).join("\n");
		// the middleware, and what it reads and writes
		expect(server).toContain("x-plovent-distinct-id");
		expect(server).toContain("__PLOVENT_BOOTSTRAP__");
		expect(server).toContain("cf-ray;desc=");
		expect(server).toContain("plovent.release");
		// `virtual:plovent/server`: the public token, the deployment and the release, nothing secret
		// (as the bundler writes the module's object: its keys quoted or not)
		expect(server).toMatch(new RegExp(`"?projectToken"?:\\s*"${PROJECT_TOKEN}"`, "u"));
		expect(server).toMatch(
			new RegExp(`"?host"?:\\s*"${deployment.url.replace(/[.*+?^${}()|[\]\\]/gu, "\\$&")}"`, "u"),
		);
		expect(server).not.toContain(deployment.token);
		// and the page's side of it: the ids on its own requests, and the identity cookie
		const client = chunks.map((chunk) => chunk.code).join("\n");
		expect(client).toContain("x-plovent-session-id");
		expect(client).toContain("plovent_");
	});

	it(
		"serves a returning visitor's page with their flags, keeps it by its variants for the next visitor with their own head, and names the Ray ID, from the built Worker",
		async () => {
			const config = join(dir, "dist", "server", "wrangler.json");
			const { unstable_startWorker } = await import("wrangler");
			const worker = await unstable_startWorker({
				config,
				dev: { server: { port: 0 }, inspector: false, logLevel: "error" },
			} as Parameters<typeof unstable_startWorker>[0]);
			try {
				await worker.ready;
				// A returning visitor who said yes, as the browser library keeps the answer: their cookie is read.
				const cookieOf = (distinctId: string) =>
					`${identityCookieName(PROJECT_TOKEN)}=${encodeURIComponent(
						serializeIdentityCookie({ distinctId, isIdentified: false }),
					)}; __ph_opt_in_out_${PROJECT_TOKEN}=1`;
				// As Cloudflare serves it: a Ray ID on every request, so the bootstrap's body is wrapped again.
				// A person's browser: an HTTP library's user agent is a bot's, shown every experiment's
				// control and asked no flags for.
				const visit = (distinctId: string, more: Record<string, string> = {}) =>
					worker.fetch("http://localhost/", {
						headers: {
							accept: "text/html",
							"user-agent": BROWSER,
							cookie: cookieOf(distinctId),
							"cf-ray": "8d3f2c1b7a9e1234-LHR",
							...more,
						},
					});
				// The local feed is had behind the first page, never waited for: the next decides by it.
				await (await visit("warming-up")).text();
				await new Promise((resolve) => setTimeout(resolve, 500));
				const page = await visit("visitor-7");
				const html = await page.text();
				expect(page.status).toBe(200);
				expect(html).toContain(
					'<script>window.__PLOVENT_BOOTSTRAP__={"distinctId":"visitor-7","isIdentified":false,"response":{"flags":{"new-checkout"',
				);
				// The head names the feed that decided it, which the page's exposures carry.
				expect(html).toContain(`"feedVersion":"${FEED_VERSION}"`);
				// Rendered on the server from the page's view, by the hook, a loader and an experiment's
				// branch, and dehydrated with the page for the browser.
				expect(html).toContain(`<p id="variant">${FEED_VARIANT}</p>`);
				expect(html).toContain(`<p id="loaded">${FEED_VARIANT}</p>`);
				expect(html).toContain('<p id="branch">one page</p>');
				expect(page.headers.get("server-timing")).toContain('cf-ray;desc="8d3f2c1b7a9e1234-LHR"');
				expect(page.headers.get("server-timing")).toContain("variant miss");
				// The visitor is named in their head alone: the page's own body is anyone's shown its variants.
				const bodyOf = (text: string) => text.slice(text.indexOf("</head>"));
				expect(bodyOf(html)).not.toContain("visitor-7");
				expect(bodyOf(html)).not.toContain("experiment_split");
				// The view, as TanStack Start dehydrates the root's context.
				expect(bodyOf(html)).toMatch(
					new RegExp(
						`plovent:\\$R\\[\\d+\\]=\\{experiments:\\$R\\[\\d+\\]=\\{"new-checkout":\\$R\\[\\d+\\]=\\{variant:"${FEED_VARIANT}"`,
						"u",
					),
				);
				// Kept once whole, behind the response.
				await new Promise((resolve) => setTimeout(resolve, 500));
				// The next visitor shown the same variants: the kept page, without the handler, with their
				// own head; nothing of the first visitor's.
				const next = await visit("visitor-8");
				const nextHtml = await next.text();
				expect(next.status).toBe(200);
				expect(next.headers.get("server-timing")).toContain("variant hit");
				expect(next.headers.get("cache-control")).toContain("private");
				expect(nextHtml).toContain(
					'<script>window.__PLOVENT_BOOTSTRAP__={"distinctId":"visitor-8","isIdentified":false,',
				);
				expect(nextHtml).not.toContain("visitor-7");
				expect(bodyOf(nextHtml)).toBe(bodyOf(html));
				// A visitor carrying a paid click's analytics cookies is served it too; one carrying a
				// session of the site's own is rendered for.
				const paid = await visit("visitor-9", {
					cookie: `${cookieOf("visitor-9")}; _ga=GA1.1.1; _fbp=fb.1.2.3`,
				});
				expect(paid.headers.get("server-timing")).toContain("variant hit");
				expect(await paid.text()).toContain('"distinctId":"visitor-9"');
				const session = await visit("visitor-10", {
					cookie: `${cookieOf("visitor-10")}; session=s3cr3t`,
				});
				expect(session.headers.get("server-timing")).not.toContain("variant hit");
				await session.text();
				// a first visit is rendered as it is
				const first = await worker.fetch("http://localhost/", { headers: { accept: "text/html" } });
				const firstHtml = await first.text();
				// No one to bootstrap: at most what was decided of consent.
				expect(firstHtml).not.toContain('"distinctId"');
				// and no variant: the page's default.
				expect(firstHtml).toContain('<p id="variant">default</p>');
				expect(firstHtml).toContain('<p id="branch">two pages</p>');
				// and every response names its Ray ID, where Cloudflare gave the request one
				const rayed = await worker.fetch("http://localhost/", {
					headers: { accept: "text/html", "cf-ray": "8d3f2c1b7a9e1234-LHR" },
				});
				expect(await rayed.text()).toContain('<p id="release">');
				expect(rayed.headers.get("server-timing")).toContain('cf-ray;desc="8d3f2c1b7a9e1234-LHR"');
			} finally {
				await worker.dispose();
			}
		},
		BUILD_TIMEOUT,
	);

	it("installs errors, flags and replay, with the recorder in a chunk of its own, loaded only to record", () => {
		const client = chunks.map((chunk) => chunk.code).join("\n");
		expect(client).toContain("$exception_list");
		expect(client).toContain("/flags/?v=3");
		// The minifier may quote it with any of the three.
		expect(client).toMatch(/["'`]session-replay["'`]/u);
		// rrweb's recorder, which only recording loads: one chunk, which nothing imports statically.
		// (`rr_dataURL` is rrweb's snapshot's own; its patching helper is in the console plugin too.)
		const recorders = chunks.filter((chunk) => chunk.code.includes("rr_dataURL"));
		expect(recorders).toHaveLength(1);
		const recorder = recorders[0] as BuiltChunk;
		const name = basename(recorder.file).replace(/[.*+?^${}()|[\]\\]/gu, "\\$&");
		const others = chunks.filter((chunk) => chunk !== recorder);
		const statically = new RegExp(`(?:from|import)\\s*["'][^"']*${name}["']`, "u");
		expect(others.filter((chunk) => statically.test(chunk.code))).toEqual([]);
		expect(others.some((chunk) => chunk.code.includes(basename(recorder.file)))).toBe(true);
		const entry = chunks.find((chunk) => chunk.code.includes("__plovent"));
		expect(entry?.code).not.toContain("rr_dataURL");
	});

	it("installs autocapture, heatmaps and dead clicks, each one's work in a chunk loaded only once it is on", () => {
		const client = chunks.map((chunk) => chunk.code).join("\n");
		for (const kept of CLICKS_ENTRIES) expect(client).toContain(kept);
		const entry = chunks.find((chunk) => chunk.code.includes("__plovent"));
		for (const marker of CLICKS_WORK) {
			expect(lazyChunk(chunks, marker), marker).toEqual({
				holding: [expect.any(String)],
				importedStatically: [],
				named: true,
			});
			expect(entry?.code, marker).not.toContain(marker);
		}
	});

	it(
		"uploads nothing again for an unchanged build: the same chunk ids, the same content",
		async () => {
			deployment.requests.length = 0;
			const again = await build(dir, {
				PLOVENT_HOST: deployment.url,
				PLOVENT_PROJECT_TOKEN: PROJECT_TOKEN,
				PLOVENT_API_TOKEN: deployment.token,
			});
			expect(again.code, again.output).toBe(0);
			expect(again.output).toContain(`0 uploaded, ${chunks.length} already held.`);
			expect(deployment.requests.filter((request) => request.startsWith("PUT "))).toEqual([]);
			const rebuilt = await clientChunks(
				join(dir, "dist", "client"),
				await filesUnder(join(dir, "dist", "client")),
			);
			const ids = (list: BuiltChunk[]) =>
				list.map((chunk) => chunk.chunkId as string).sort((a, b) => a.localeCompare(b));
			expect(ids(rebuilt)).toEqual(ids(chunks));
			expect(await deployment.issues.releases()).toHaveLength(1);
		},
		BUILD_TIMEOUT,
	);
});

describe("builds that do not upload", () => {
	let deployment: TestDeployment;
	const dirs: string[] = [];

	beforeAll(async () => {
		ensureBrowserBuilt();
		deployment = await startDeployment();
	});

	afterAll(async () => {
		await deployment?.close();
		for (const dir of dirs) await removeProject(dir);
	});

	it(
		"without a token: no maps are made and no chunk is touched, and capture still starts",
		async () => {
			const dir = await writeProject(tanstackStartSite(), NODE_MODULES);
			dirs.push(dir);
			const run = await build(dir, {
				PLOVENT_HOST: deployment.url,
				PLOVENT_PROJECT_TOKEN: PROJECT_TOKEN,
			});
			expect(run.code, run.output).toBe(0);
			expect(run.output).toContain("Plovent: source maps not uploaded: set PLOVENT_API_TOKEN");
			const files = await filesUnder(join(dir, "dist", "client"));
			expect(files.filter((file) => file.endsWith(".map"))).toEqual([]);
			const chunks = await clientChunks(join(dir, "dist", "client"), files);
			for (const chunk of chunks) {
				expect(chunk.chunkId).toBeUndefined();
				expect(chunk.firstLine.startsWith(SNIPPET_START)).toBe(false);
			}
			expect(chunks.map((chunk) => chunk.code).join("\n")).toContain(PROJECT_TOKEN);
			expect(deployment.requests).toEqual([]);
		},
		BUILD_TIMEOUT,
	);

	it(
		"with a token the deployment refuses: a warning without the token, the maps deleted all the same, the build done",
		async () => {
			const dir = await writeProject(tanstackStartSite(), NODE_MODULES);
			dirs.push(dir);
			const secret = "prc_not_a_token_the_deployment_knows";
			const run = await build(dir, {
				PLOVENT_HOST: deployment.url,
				PLOVENT_PROJECT_TOKEN: PROJECT_TOKEN,
				PLOVENT_API_TOKEN: secret,
			});
			expect(run.code, run.output).toBe(0);
			expect(run.output).toContain("Plovent: source maps not uploaded:");
			expect(run.output).toContain("answered 401");
			expect(run.output).toContain("The .map files were deleted, so they will not be served");
			expect(run.output).not.toContain(secret);
			// The maps the plugin made never stay where the site would serve them.
			const files = await filesUnder(join(dir, "dist", "client"));
			expect(files.filter((file) => file.endsWith(".map"))).toEqual([]);
		},
		BUILD_TIMEOUT,
	);

	it(
		"checks the pages TanStack Start prerenders once it has written them, after the plugin's last step",
		async () => {
			const dir = await writeProject(
				tanstackStartSite("plovent()", "tanstackStart({ prerender: { enabled: true } })"),
				NODE_MODULES,
			);
			dirs.push(dir);
			const run = await build(dir, {
				PLOVENT_HOST: deployment.url,
				PLOVENT_PROJECT_TOKEN: PROJECT_TOKEN,
			});
			expect(run.code, run.output).toBe(0);
			expect(await readFile(join(dir, "dist", "client", "index.html"), "utf8")).toContain(
				"<title>Fixture</title>",
			);
			expect(run.output).toContain(
				"Plovent: the head check found something to fix on 1 of 1 prerendered page",
			);
			expect(run.output).toContain("no meta description (1): /");
			expect(run.output).toContain("no canonical (1): /");
			expect(run.output).toContain("no <h1> (1): /");
			// As the prerender's preview closed, not as the process ended, where llms.txt is looked for.
			expect(run.output.indexOf("the head check")).toBeLessThan(
				run.output.indexOf("no llms.txt was written"),
			);
		},
		BUILD_TIMEOUT,
	);

	it(
		"with failOnError, the refused upload fails the build",
		async () => {
			const dir = await writeProject(
				tanstackStartSite("plovent({ sourcemaps: { failOnError: true } })"),
				NODE_MODULES,
			);
			dirs.push(dir);
			const run = await build(dir, {
				PLOVENT_HOST: deployment.url,
				PLOVENT_PROJECT_TOKEN: PROJECT_TOKEN,
				PLOVENT_API_TOKEN: "prc_not_a_token_the_deployment_knows",
			});
			expect(run.code).not.toBe(0);
			expect(run.output).toContain("answered 401");
			// Failing the build still deletes them, for a pipeline that deploys what is there.
			const files = await filesUnder(join(dir, "dist", "client")).catch(() => []);
			expect(files.filter((file) => file.endsWith(".map"))).toEqual([]);
		},
		BUILD_TIMEOUT,
	);
});

describe("a plain Vite page", () => {
	let deployment: TestDeployment;
	let dir: string;
	let run: BuildRun;
	let chunks: BuiltChunk[];

	beforeAll(async () => {
		ensureBrowserBuilt();
		deployment = await startDeployment();
		dir = await writeProject(spaSite(), NODE_MODULES);
		run = await build(dir, {
			PLOVENT_HOST: deployment.url,
			PLOVENT_PROJECT_TOKEN: PROJECT_TOKEN,
			PLOVENT_API_TOKEN: deployment.token,
		});
		chunks = await clientChunks(join(dir, "dist"), await filesUnder(join(dir, "dist")));
	}, BUILD_TIMEOUT);

	afterAll(async () => {
		await deployment?.close();
		if (dir) await removeProject(dir);
	});

	it("starts capture from a module script in the page, and names the release as told", async () => {
		expect(run.code, run.output).toBe(0);
		expectInjected(chunks);
		const html = await readFile(join(dir, "dist", "index.html"), "utf8");
		expect(chunks.map((chunk) => chunk.code).join("\n")).toContain(PROJECT_TOKEN);
		expect(html).toMatch(/<script type="module" crossorigin src="\/assets\/[^"]+\.js"><\/script>/u);
		expect(await deployment.issues.releases()).toMatchObject([
			{ project: "spa", version: "2.3.4", hash_id: releaseHashId("spa", "2.3.4") },
		]);
		const chunk = chunks.find((one) => one.code.includes("plovent-fixture-boom")) as BuiltChunk;
		const processed = await processThrow(
			deployment,
			chunk,
			`https://spa.example.com/${chunk.file}`,
			"plovent-fixture-boom",
			(await deployment.issues.releases())[0]?.id,
		);
		const frame = firstFrame(processed.properties);
		expect(frame).toMatchObject({ resolved: true, line: 1 });
		expect(String(frame.source)).toMatch(/\/src\/explode\.ts$/u);
	});

	it("checks the page's head once it is written, and warns without failing the build", () => {
		expect(run.code, run.output).toBe(0);
		expect(run.output).toContain(
			"Plovent: the head check found something to fix on 1 of 1 prerendered page",
		);
		expect(run.output).toContain("no meta description (1): /");
		expect(run.output).toContain("no <h1> (1): /");
	});
});

describe("a page that wants its page views alone", () => {
	const dirs: string[] = [];

	afterAll(async () => {
		for (const dir of dirs) await removeProject(dir);
	});

	/** The page's built JavaScript, and how much of it a browser downloads, gzipped. */
	async function built(capture: string) {
		const dir = await writeProject(
			spaSite(`plovent({ capture: ${JSON.stringify(capture)}, sourcemaps: false })`),
			NODE_MODULES,
		);
		dirs.push(dir);
		const run = await build(dir, {
			PLOVENT_HOST: "https://plovent.example.com",
			PLOVENT_PROJECT_TOKEN: PROJECT_TOKEN,
		});
		expect(run.code, run.output).toBe(0);
		const files = (await filesUnder(join(dir, "dist"))).filter((file) => file.endsWith(".js"));
		const code = (
			await Promise.all(files.map((file) => readFile(join(dir, "dist", file), "utf8")))
		).join("\n");
		return { code, gzipped: gzipSync(code).length };
	}

	it(
		"reports each view with the beacon alone, about 1.2 KB, and none of the browser library",
		async () => {
			const { code, gzipped } = await built("beacon");
			expect(code).toContain("/_p/v");
			expect(code).toContain("keepalive");
			expect(code).not.toContain("plovent-browser");
			// Its views name the project, public as it is, for a site whose views the deployment records.
			expect(code).toContain(PROJECT_TOKEN);
			// The page's own code, the beacon and the release: a kilobyte and a half, all told.
			expect(gzipped).toBeLessThan(1_536);
		},
		BUILD_TIMEOUT,
	);

	it(
		"puts nothing of Plovent's in the page where the server records each view",
		async () => {
			const { code } = await built("server");
			expect(code).not.toContain("/_p/v");
			expect(code).not.toContain("plovent-browser");
			expect(code).not.toContain("keepalive");
		},
		BUILD_TIMEOUT,
	);
});

describe("a page with a web worker, and a plugin that drops a script's map", () => {
	let deployment: TestDeployment;
	let dir: string;

	beforeAll(async () => {
		ensureBrowserBuilt();
		deployment = await startDeployment();
	});

	afterAll(async () => {
		await deployment?.close();
		if (dir) await removeProject(dir);
	});

	it(
		"leaves no map in the output, the worker's included, uploads the page's, and says what was dropped in its words",
		async () => {
			const files = spaSite(
				`plovent({ release: { name: "spa", version: "2.3.4" } }), { name: "no-map", transform(code, id) { return id.endsWith("explode.ts") ? { code: code + "\\nexport const touched = 1;" } : null; } }`,
			);
			files["src/main.ts"] = `import { explode } from "./explode";
const worker = new Worker(new URL("./count.worker.ts", import.meta.url), { type: "module" });
worker.postMessage(1);
document.getElementById("boom")?.addEventListener("click", () => explode("clicked"));
`;
			files["src/count.worker.ts"] =
				"self.onmessage = (event) => self.postMessage(event.data + 1);\n";
			dir = await writeProject(files, NODE_MODULES);
			const run = await build(dir, {
				PLOVENT_HOST: deployment.url,
				PLOVENT_PROJECT_TOKEN: PROJECT_TOKEN,
				PLOVENT_API_TOKEN: deployment.token,
			});
			expect(run.code, run.output).toBe(0);
			const built = await filesUnder(join(dir, "dist"));
			expect(built.some((file) => /count\.worker-[^/]+\.js$/u.test(file))).toBe(true);
			// No map is left to be served: the page's are uploaded and deleted, the worker's dropped.
			expect(built.filter((file) => file.endsWith(".map"))).toEqual([]);
			const chunks = (await clientChunks(join(dir, "dist"), built)).filter(
				(chunk) => chunk.chunkId,
			);
			expect(chunks.length).toBeGreaterThan(0);
			for (const chunk of chunks) {
				expect(uploaded(deployment, chunk.chunkId as string).row).toMatchObject({
					failure_reason: null,
				});
			}
			// Rolldown's own warning is Plovent's, once.
			expect(run.output).not.toContain("SOURCEMAP_BROKEN");
			expect(run.output).toContain("Plovent: no-map changes");
			expect(run.output.match(/Plovent: no-map changes/gu)).toHaveLength(1);
		},
		BUILD_TIMEOUT,
	);
});

describe("a page that keeps its own maps", () => {
	let deployment: TestDeployment;
	let dir: string;

	beforeAll(async () => {
		ensureBrowserBuilt();
		deployment = await startDeployment();
	});

	afterAll(async () => {
		await deployment?.close();
		if (dir) await removeProject(dir);
	});

	it(
		"uploads them, leaves them where the app put them, and writes each one's chunk id in",
		async () => {
			dir = await writeProject(spaSite(undefined, "build: { sourcemap: true }, "), NODE_MODULES);
			const run = await build(dir, {
				PLOVENT_HOST: deployment.url,
				PLOVENT_PROJECT_TOKEN: PROJECT_TOKEN,
				PLOVENT_API_TOKEN: deployment.token,
			});
			expect(run.code, run.output).toBe(0);
			const files = await filesUnder(join(dir, "dist"));
			const chunks = await clientChunks(join(dir, "dist"), files);
			expectInjected(chunks);
			for (const chunk of chunks) {
				expect(files).toContain(`${chunk.file}.map`);
				const map = JSON.parse(await readFile(join(dir, "dist", `${chunk.file}.map`), "utf8")) as {
					chunk_id?: string;
				};
				expect(map.chunk_id).toBe(chunk.chunkId);
				expect(uploaded(deployment, chunk.chunkId as string).row).toMatchObject({
					failure_reason: null,
				});
				// The app's own visible map keeps its reference, ahead of the chunk id.
				expect(chunk.code).toMatch(/\/\/# sourceMappingURL=[^\n]+\.map\n\/\/# chunkId=/u);
			}
		},
		BUILD_TIMEOUT,
	);
});
