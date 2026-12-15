/**
 * The Worker's modules as scripts/build.mjs makes them: what a Worker starts
 * with is the main module and the chunks it imports, never what it imports
 * by `import()`, and Cloudflare refuses an upload whose startup takes too
 * long (error 10021). So the main module holds capture and flags, and what
 * only the API, MCP, the Workflows, Hog and the SQL parser need is loaded
 * where it is used. Every class the config binds is exported by the main
 * module, every chunk an `import()` names is there, and every workspace
 * package built in is one `wrangler dev` watches.
 */

import { execFileSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

const ROOT = fileURLToPath(new URL("..", import.meta.url).href);
const config = readFileSync(path.join(ROOT, "wrangler.example.jsonc"), "utf8");

interface Metafile {
	inputs: Record<string, { imports: { path: string; kind: string; external?: boolean }[] }>;
	outputs: Record<
		string,
		{
			entryPoint?: string;
			exports: string[];
			imports: { path: string; kind: string; external?: boolean }[];
			inputs: Record<string, unknown>;
		}
	>;
}

let out: string;
let meta: Metafile;

beforeAll(() => {
	out = mkdtempSync(path.join(tmpdir(), "edge-self-build-"));
	execFileSync(
		process.execPath,
		[
			"scripts/build.mjs",
			"--outdir",
			path.join(out, "dist"),
			"--metafile",
			path.join(out, "meta.json"),
		],
		{ cwd: ROOT, stdio: "pipe" },
	);
	meta = JSON.parse(readFileSync(path.join(out, "meta.json"), "utf8")) as Metafile;
}, 120_000);

afterAll(() => {
	rmSync(out, { recursive: true, force: true });
});

/** The main module's output, and the source of every chunk that starts with it. */
function starting() {
	const main = Object.keys(meta.outputs).find(
		(file) => meta.outputs[file]?.entryPoint === "src/index.ts",
	) as string;
	const chunks = new Set<string>();
	const visit = (file: string) => {
		if (chunks.has(file)) return;
		chunks.add(file);
		for (const one of meta.outputs[file]?.imports ?? []) {
			if (one.kind === "import-statement" && !one.external) visit(one.path);
		}
	};
	visit(main);
	const sources = [...chunks].flatMap((file) => Object.keys(meta.outputs[file]?.inputs ?? {}));
	return { main, chunks, sources };
}

describe("edge-self's modules (scripts/build.mjs)", () => {
	it("start with capture and flags, and none of what only other routes need", () => {
		const { sources } = starting();
		const has = (part: string) => sources.some((source) => source.includes(part));
		for (const hot of [
			"src/capture.ts",
			"packages/edge/src/router.ts",
			"packages/ingest/src/pipeline.ts",
			"packages/flags/src/serve.ts",
			"packages/cookieless/src/object.ts",
			"packages/person/src/do.ts",
		]) {
			expect(has(hot), hot).toBe(true);
		}
		for (const lazy of [
			"src/app.ts",
			"src/objects.ts",
			"src/workflows.ts",
			"packages/api/src/api.ts",
			"packages/mcp/src/",
			"packages/hog/src/",
			"packages/warehouse/src/",
			"packages/library/src/object.ts",
			"packages/library/src/live.ts",
			"packages/destinations/src/live.ts",
			"packages/alerts/src/",
			"packages/skills/src/",
			"packages/evaluations/src/judge.ts",
			"packages/error-tracking/src/smcache.ts",
			"@cloudflare/puppeteer",
			"luxon",
			"acorn",
			"parse5",
		]) {
			expect(has(lazy), lazy).toBe(false);
		}
	});

	it("keep the SQL parser's WebAssembly and axe's script as modules of their own, out of the start", () => {
		const { chunks } = starting();
		const externals = (files: Iterable<string>) =>
			[...files].flatMap((file) =>
				(meta.outputs[file]?.imports ?? []).filter((one) => one.external).map((one) => one.path),
			);
		const all = externals(Object.keys(meta.outputs));
		expect(all.some((one) => one.endsWith("-sqlparser_rs_wasm_bg.wasm"))).toBe(true);
		expect(all.some((one) => one.endsWith("-axe.min.txt"))).toBe(true);
		const atStart = externals(chunks);
		expect(atStart.filter((one) => one.startsWith("./"))).toEqual([]);
		for (const one of all.filter((one) => one.startsWith("./"))) {
			expect(existsSync(path.join(out, "dist", one)), one).toBe(true);
		}
	});

	it("give the SQL parser its WebAssembly in every module loaded by `import()` that can parse", () => {
		// `useWorkerParser()` is the only work a module does on load (app.ts); the
		// workspace is built as without side effects, so a module that reaches the
		// parser without app.ts would find it with nothing to run, in an isolate
		// that has answered no API request yet.
		const reached = (output: string) => {
			const seen = new Set<string>();
			const visit = (file: string) => {
				if (seen.has(file)) return;
				seen.add(file);
				for (const one of meta.outputs[file]?.imports ?? []) {
					if (one.kind === "import-statement" && !one.external) visit(one.path);
				}
			};
			visit(output);
			return new Set([...seen].flatMap((file) => Object.keys(meta.outputs[file]?.inputs ?? {})));
		};
		const parsing = Object.keys(meta.outputs).filter((file) => {
			const sources = reached(file);
			return (
				meta.outputs[file]?.entryPoint !== undefined &&
				[...sources].some((source) => source.endsWith("packages/sql/src/parser.ts"))
			);
		});
		expect(parsing.length).toBeGreaterThan(0);
		for (const file of parsing) {
			expect({ file, setup: reached(file).has("src/app.ts") }).toEqual({ file, setup: true });
		}
	});

	it("make a module of every `import()`, there to be loaded", () => {
		for (const [file, output] of Object.entries(meta.outputs)) {
			for (const one of output.imports) {
				if (one.kind !== "dynamic-import" || one.external) continue;
				expect(meta.outputs[one.path], `${file} → ${one.path}`).toBeDefined();
			}
		}
	});

	it("export from the main module every class the config binds", () => {
		const { main } = starting();
		const exported = new Set(meta.outputs[main]?.exports);
		const classes = new Set([...config.matchAll(/"class_name":\s*"(\w+)"/g)].map((m) => m[1]));
		expect(classes.size).toBeGreaterThan(20);
		for (const name of classes) expect(exported.has(name as string), name).toBe(true);
		// And the entrypoints other Workers bind to.
		for (const name of ["Tokens", "Site", "AuthPages", "default"]) {
			expect(exported.has(name), name).toBe(true);
		}
	});

	it("are made again when any workspace package built in changes (`build.watch_dir`)", () => {
		const watched = new Set(
			[...config.matchAll(/"\.\.\/\.\.\/packages\/([\w-]+)\/src"/g)].map((m) => m[1]),
		);
		const built = new Set(
			Object.keys(meta.inputs)
				.map((file) => /^\.\.\/\.\.\/packages\/([\w-]+)\/src\//.exec(file)?.[1])
				.filter((name): name is string => name !== undefined),
		);
		expect([...built].filter((name) => !watched.has(name))).toEqual([]);
	});
});
