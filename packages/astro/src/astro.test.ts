/**
 * The integration in a real build: an Astro site on Cloudflare's adapter, a
 * static page with a script and a server-rendered one, built by Astro's own
 * CLI in a child process and uploading to a Plovent deployment served from
 * this process. The helpers are `@plovent/vite`'s (`src/tests/`).
 */

import { identityCookieName, serializeIdentityCookie } from "@plovent/browser/cookie";
import { readFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
	type BuiltChunk,
	CLICKS_ENTRIES,
	CLICKS_WORK,
	clientChunks,
	firstFrame,
	lazyChunk,
	processThrow,
	runSnippet,
	uploaded,
} from "../../vite/src/tests/checks.ts";
import {
	FEED_VARIANT,
	FEED_VERSION,
	FLAGS_TOKEN,
	startDeployment,
	type TestDeployment,
} from "../../vite/src/tests/deployment.ts";
import {
	type BuildRun,
	COMPATIBILITY_DATE,
	commit,
	ensureBrowserBuilt,
	filesUnder,
	removeProject,
	runNode,
	writeProject,
} from "../../vite/src/tests/projects.ts";

const PACKAGE = join(dirname(fileURLToPath(import.meta.url)), "..");
const ASTRO = join(PACKAGE, "node_modules", "astro", "bin", "astro.mjs");
const INTEGRATION = join(PACKAGE, "src", "index.ts");
const PROJECT_TOKEN = "phc_fixture_astro_token";
const BUILD_TIMEOUT = 180_000;
/** A person's browser, as its user agent says. */
const BROWSER =
	"Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/130.0.0.0 Safari/537.36";

function astroSite(integration = "plovent()"): Record<string, string> {
	return {
		".gitignore": "node_modules\ndist\n.astro\n.wrangler\n",
		"package.json": JSON.stringify({
			name: "fixture-astro",
			version: "0.1.0",
			private: true,
			type: "module",
		}),
		"wrangler.jsonc": JSON.stringify({
			name: "fixture-astro",
			compatibility_date: COMPATIBILITY_DATE,
			compatibility_flags: ["nodejs_compat"],
			// The local flags feed's token: the Worker decides each page's flags itself.
			vars: { PLOVENT_FLAGS_TOKEN: FLAGS_TOKEN },
		}),
		"astro.config.mjs": `import cloudflare from "@astrojs/cloudflare";
import { defineConfig } from "astro/config";
import plovent from ${JSON.stringify(INTEGRATION)};

export default defineConfig({ adapter: cloudflare(), integrations: [${integration}] });
`,
		"src/pages/index.astro": `---
const title = "Fixture";
---
<html lang="en">
	<head><title>{title}</title></head>
	<body>
		<button id="boom">Boom</button>
		<script>
			const boom = document.getElementById("boom");
			import("../explode").then(({ explode }) => boom?.addEventListener("click", () => explode("clicked")));
		</script>
	</body>
</html>
`,
		"src/pages/small.astro": `<html lang="en">
	<head><title>Small</title></head>
	<body><script>console.log("plovent-small-inline-script");</script></body>
</html>
`,
		"src/pages/live.astro": `---
import { release } from "virtual:plovent/release";
export const prerender = false;
const { variant } = await Astro.locals.plovent.variant("new-checkout");
// Anyone's shown its variants: a shared cache may keep it.
Astro.response.headers.set("cache-control", "public, s-maxage=60");
---
<html lang="en"><head><title>Live</title></head><body><p id="release">{release?.version}</p><p id="variant">{String(variant ?? "default")}</p></body></html>
`,
		"src/explode.ts": `export function explode(reason: string): never {
	throw new Error(\`plovent-fixture-boom: \${reason}\`);
}
`,
	};
}

describe("an Astro site on Cloudflare", () => {
	let deployment: TestDeployment;
	let dir: string;
	let sha: string;
	let run: BuildRun;
	let chunks: BuiltChunk[];
	let clientFiles: string[];

	beforeAll(async () => {
		ensureBrowserBuilt();
		deployment = await startDeployment();
		dir = await writeProject(astroSite(), join(PACKAGE, "node_modules"));
		sha = commit(dir);
		run = await runNode(ASTRO, ["build"], dir, {
			PLOVENT_HOST: deployment.url,
			PLOVENT_PROJECT_TOKEN: PROJECT_TOKEN,
			PLOVENT_API_TOKEN: deployment.token,
			ASTRO_TELEMETRY_DISABLED: "1",
		});
		clientFiles = await filesUnder(join(dir, "dist", "client"));
		chunks = await clientChunks(join(dir, "dist", "client"), clientFiles);
	}, BUILD_TIMEOUT);

	afterAll(async () => {
		await deployment?.close();
		if (dir) await removeProject(dir);
	});

	it("builds, and its release is made from git", async () => {
		expect(run.code, run.output).toBe(0);
		expect(run.output).not.toContain(deployment.token);
		expect(await deployment.issues.releases()).toMatchObject([
			{
				project: "fixture-site",
				version: sha,
				metadata: { git: { commit_id: sha, branch: "main" } },
			},
		]);
	});

	it("checks its prerendered pages' heads in the client's output as the build ends, and never a page rendered on request", () => {
		expect(run.code, run.output).toBe(0);
		expect(run.output).toContain(
			"Plovent: the head check found something to fix on 2 of 2 prerendered pages",
		);
		expect(run.output).toContain("no meta description (2): /, /small");
		const named = run.output.split("\n").filter((line) => /\(\d+\): \//u.test(line));
		expect(named.length).toBeGreaterThan(0);
		expect(named.join("\n")).not.toContain("/live");
	});

	it("gives every client chunk with a map a chunk id, uploads it with its map, and leaves no map behind", async () => {
		expect(chunks.length).toBeGreaterThan(0);
		expect(clientFiles.filter((file) => file.endsWith(".map"))).toEqual([]);
		// Vite's preload helper is the one chunk built without a map, so it has nothing to upload.
		expect(chunks.filter((chunk) => !chunk.chunkId).map((chunk) => chunk.file)).toEqual([
			expect.stringMatching(/^_astro\/preload-helper\.[\w-]+\.js$/u),
		]);
		for (const chunk of chunks.filter((one) => one.chunkId)) {
			const { row, contents } = uploaded(deployment, chunk.chunkId as string);
			expect(row, chunk.file).toMatchObject({ failure_reason: null });
			expect(contents?.minifiedSource).toBe(chunk.code);
		}
	});

	it("starts the browser library in every page from a page script, and pins the release", async () => {
		const html = await readFile(join(dir, "dist", "client", "index.html"), "utf8");
		const scripts = [...html.matchAll(/<script type="module" src="([^"]+)"/gu)].map(
			(match) => match[1],
		);
		expect(scripts.length).toBeGreaterThan(0);
		const client = chunks.map((chunk) => chunk.code).join("\n");
		expect(client).toContain(PROJECT_TOKEN);
		expect(client).toContain(`${deployment.url}/posthog`);
		const releaseId = (await deployment.issues.releases())[0]?.id;
		const pinned = chunks.filter((chunk) => chunk.firstLine.includes("_ploventReleaseId"));
		expect(pinned.length).toBeGreaterThan(0);
		for (const chunk of pinned) {
			expect(runSnippet(chunk.firstLine, `https://astro.example.com/${chunk.file}`).releaseId).toBe(
				releaseId,
			);
		}
	});

	it("installs autocapture, heatmaps and dead clicks, each one's work in a chunk loaded only once it is on", () => {
		const client = chunks.map((chunk) => chunk.code).join("\n");
		for (const kept of CLICKS_ENTRIES) expect(client).toContain(kept);
		for (const marker of CLICKS_WORK) {
			expect(lazyChunk(chunks, marker), marker).toEqual({
				holding: [expect.any(String)],
				importedStatically: [],
				named: true,
			});
		}
	});

	it("leaves a script Astro inlines without a chunk id, and its map with nothing", async () => {
		const html = await readFile(join(dir, "dist", "client", "small", "index.html"), "utf8");
		const inline = /<script type="module">([\s\S]*?)<\/script>/u.exec(html)?.[1] ?? "";
		expect(inline).toContain("plovent-small-inline-script");
		expect(inline).not.toContain("_ploventChunkIds");
		expect(inline).not.toContain("chunkId=");
		expect(clientFiles.filter((file) => file.endsWith(".map"))).toEqual([]);
	});

	it("keeps the client out of the Worker, and gives it the release and Plovent's middleware", async () => {
		const serverFiles = (await filesUnder(join(dir, "dist", "server"))).filter((file) =>
			/\.m?js$/u.test(file),
		);
		const server = (
			await Promise.all(
				serverFiles.map((file) => readFile(join(dir, "dist", "server", file), "utf8")),
			)
		).join("\n");
		expect(server).not.toContain("_ploventChunkIds");
		expect(server).toContain(sha);
		// the middleware, and `virtual:plovent/server`: the public token and the deployment, nothing secret
		expect(server).toContain("x-plovent-distinct-id");
		expect(server).toContain("__PLOVENT_BOOTSTRAP__");
		expect(server).toMatch(new RegExp(`"?projectToken"?:\\s*"${PROJECT_TOKEN}"`, "u"));
		expect(server).not.toContain(deployment.token);
		// and the page's side of it: the ids on its own requests, and the identity cookie
		const client = chunks.map((chunk) => chunk.code).join("\n");
		expect(client).toContain("x-plovent-session-id");
		expect(client).toContain("plovent_");
	});

	it(
		"renders a returning visitor's page with their flags, keeps it by its variants for the next visitor with their own head, and names the Ray ID, from the built Worker",
		async () => {
			const { unstable_startWorker } = await import("wrangler");
			const worker = await unstable_startWorker({
				config: join(dir, "dist", "server", "wrangler.json"),
				dev: { server: { port: 0 }, inspector: false, logLevel: "error" },
			} as Parameters<typeof unstable_startWorker>[0]);
			try {
				await worker.ready;
				// A returning visitor who said yes, as the browser library keeps the answer: their cookie is read.
				// A person's browser: an HTTP library's user agent is a bot's, shown every experiment's
				// control and asked no flags for.
				const visit = (distinctId: string) =>
					worker.fetch("http://localhost/live", {
						headers: {
							accept: "text/html",
							"user-agent": BROWSER,
							cookie: `${identityCookieName(PROJECT_TOKEN)}=${encodeURIComponent(
								serializeIdentityCookie({ distinctId, isIdentified: true }),
							)}; __ph_opt_in_out_${PROJECT_TOKEN}=1`,
							"cf-ray": "8d3f2c1b7a9e1234-LHR",
						},
					});
				// The local feed is had behind the first page, never waited for: the next decides by it.
				await (await visit("warming-up")).text();
				await new Promise((resolve) => setTimeout(resolve, 500));
				const page = await visit("visitor-9");
				const html = await page.text();
				expect(page.status).toBe(200);
				expect(html).toContain(
					'<script>window.__PLOVENT_BOOTSTRAP__={"distinctId":"visitor-9","isIdentified":true,"response":{"flags":{"new-checkout"',
				);
				expect(html).toContain(`"feedVersion":"${FEED_VERSION}"`);
				expect(html).toContain('<p id="release">');
				// Rendered from the page's view, by `Astro.locals.plovent`.
				expect(html).toContain(`<p id="variant">${FEED_VARIANT}</p>`);
				expect(page.headers.get("server-timing")).toContain('cf-ray;desc="8d3f2c1b7a9e1234-LHR"');
				expect(page.headers.get("server-timing")).toContain("variant miss");
				// Kept once whole, behind the response.
				await new Promise((resolve) => setTimeout(resolve, 500));
				// The next visitor shown the same variants: the kept page, with their own head.
				const next = await visit("visitor-10");
				const nextHtml = await next.text();
				expect(next.headers.get("server-timing")).toContain("variant hit");
				expect(nextHtml).toContain('window.__PLOVENT_BOOTSTRAP__={"distinctId":"visitor-10"');
				expect(nextHtml).not.toContain("visitor-9");
				const bodyOf = (text: string) => text.slice(text.indexOf("</head>"));
				expect(bodyOf(nextHtml)).toBe(bodyOf(html));
				// a first visit is rendered as it is
				const first = await worker.fetch("http://localhost/live", {
					headers: { accept: "text/html" },
				});
				const firstHtml = await first.text();
				// No one to bootstrap: at most what was decided of consent.
				expect(firstHtml).not.toContain('"distinctId"');
				// and no variant: the page's default.
				expect(firstHtml).toContain('<p id="variant">default</p>');
			} finally {
				await worker.dispose();
			}
		},
		BUILD_TIMEOUT,
	);

	it("resolves an exception from the page's script to its source, in its release", async () => {
		const chunk = chunks.find((one) => one.code.includes("plovent-fixture-boom")) as BuiltChunk;
		const releases = await deployment.issues.releases();
		const processed = await processThrow(
			deployment,
			chunk,
			`https://astro.example.com/${chunk.file}`,
			"plovent-fixture-boom",
			releases[0]?.id,
		);
		expect(processed.kind).toBe("processed");
		expect(processed.properties.$exception_release).toMatchObject({
			id: releases[0]?.id,
			version: sha,
		});
		const frame = firstFrame(processed.properties);
		// The throw's line in src/explode.ts, its second, 0-based as cymbal keeps it.
		expect(frame).toMatchObject({ resolved: true, line: 1 });
		expect(String(frame.source)).toMatch(/\/src\/explode\.ts$/u);
	});
});

describe("an Astro site that wants its page views alone", () => {
	let dir: string;
	let run: BuildRun;

	beforeAll(async () => {
		ensureBrowserBuilt();
		dir = await writeProject(
			astroSite(`plovent({ capture: "beacon", sourcemaps: false })`),
			join(PACKAGE, "node_modules"),
		);
		run = await runNode(ASTRO, ["build"], dir, {
			PLOVENT_HOST: "https://plovent.example.com",
			PLOVENT_PROJECT_TOKEN: PROJECT_TOKEN,
			ASTRO_TELEMETRY_DISABLED: "1",
		});
	}, BUILD_TIMEOUT);

	afterAll(async () => {
		if (dir) await removeProject(dir);
	});

	it("gives every page the beacon alone, and the server records the views it reports", async () => {
		expect(run.code, run.output).toBe(0);
		const read = async (root: string) => {
			const files = (await filesUnder(join(dir, "dist", root))).filter((file) =>
				/\.m?js$/u.test(file),
			);
			return (
				await Promise.all(files.map((file) => readFile(join(dir, "dist", root, file), "utf8")))
			).join("\n");
		};
		const client = await read("client");
		expect(client).toContain("/_p/v");
		expect(client).toContain("keepalive");
		expect(client).not.toContain("plovent-browser");
		// Each view names the project, for a site whose views the deployment records.
		expect(client).toContain(PROJECT_TOKEN);
		const html = await readFile(join(dir, "dist", "client", "small", "index.html"), "utf8");
		expect(html).toMatch(/<script type="module"/u);
		const server = await read("server");
		expect(server).toMatch(/"?pageviews"?:\s*"beacon"/u);
		expect(server).toContain("plovent-worker");
	});

	it(
		"takes a static page's beacon in the built Worker's middleware",
		async () => {
			const { unstable_startWorker } = await import("wrangler");
			const worker = await unstable_startWorker({
				config: join(dir, "dist", "server", "wrangler.json"),
				dev: { server: { port: 0 }, inspector: false, logLevel: "error" },
			} as Parameters<typeof unstable_startWorker>[0]);
			try {
				await worker.ready;
				const beacon = (page: string) =>
					worker.fetch("http://localhost/_p/v", {
						method: "POST",
						// As a browser's beacon comes: Astro refuses a cross-site text POST (`checkOrigin`).
						headers: { "content-type": "text/plain;charset=UTF-8", origin: "http://localhost" },
						body: JSON.stringify({ u: page, r: "", t: "Small" }),
					});
				// Answered by the middleware, which records it behind the answer.
				expect((await beacon("http://localhost/small/")).status).toBe(204);
				// Another site's page is no view of this one.
				expect((await beacon("https://elsewhere.example.org/")).status).toBe(400);
			} finally {
				await worker.dispose();
			}
		},
		BUILD_TIMEOUT,
	);
});
