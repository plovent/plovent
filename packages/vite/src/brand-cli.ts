/**
 * `plovent brand`, the brand pack's commands (API.md §5.53), run in the
 * site's directory:
 *
 *     plovent brand extract [--css <file>]… [--file plovent/brand.json] [--check]
 *     plovent brand check [--file plovent/brand.json]
 *     plovent brand push [--file plovent/brand.json]
 *
 * `extract` reads the site's design tokens out of its stylesheets, Tailwind
 * 4's `@theme` blocks and `:root`'s custom properties, as DTCG 2025.10
 * (`@plovent/schema/brand`'s `extractTokens`), and writes them as the pack's
 * `tokens`, leaving the rest of it as it is: a new pack starts with the
 * package's name. Without `--css` it reads every `.css` file under the
 * directory that has an `@theme` or a `:root`, `node_modules` and build
 * output aside. `--check` writes nothing and fails where the tokens are not
 * current, for CI: the stylesheet is their source.
 *
 * `check` holds the pack to its format, as the deployment will, and prints
 * its hash. `push` checks it, then uploads it (`PUT /v0/brand`) from
 * `PLOVENT_HOST` with `PLOVENT_API_TOKEN`, which needs `project:write`;
 * `PLOVENT_PROJECT` for a deployment serving several projects.
 */

import { mkdir, readdir, readFile, writeFile } from "node:fs/promises";
import { basename, dirname, join, relative, resolve } from "node:path";
import { parseArgs } from "node:util";
import { brandHash, checkBrand, extractTokens } from "@plovent/schema/brand";
import { ploventEnv } from "./env.ts";

/** What the command runs with: `cli.ts`'s `CliIo`. */
export interface BrandIo {
	readonly cwd: string;
	readonly env: Record<string, string | undefined>;
	readonly fetch?: typeof fetch | undefined;
	readonly out: (line: string) => void;
	readonly err: (line: string) => void;
}

export const BRAND_USAGE = `Usage: plovent brand extract [--css <file>]... [--file <brand.json>] [--check]
       plovent brand check [--file <brand.json>]
       plovent brand push [--file <brand.json>]

extract  writes the site's design tokens, read from its stylesheets' @theme
         and :root, into the brand pack (default plovent/brand.json)
check    holds the pack to its format and prints its hash
push     uploads it to PLOVENT_HOST with PLOVENT_API_TOKEN (project:write)`;

const DEFAULT_FILE = "plovent/brand.json";

/** Directories never read for stylesheets: dependencies, build output, tools' caches. */
const SKIPPED_DIRS = new Set([
	"node_modules",
	".git",
	"dist",
	"build",
	".output",
	".astro",
	".wrangler",
	".vercel",
	".netlify",
	".next",
	".svelte-kit",
	".turbo",
	".cache",
	"coverage",
]);

const MAX_STYLESHEETS = 500;

/** Every stylesheet under `dir` that declares tokens, sorted, so the same tree reads the same. */
async function findStylesheets(dir: string, root = dir, depth = 0): Promise<string[]> {
	if (depth > 8) return [];
	const found: string[] = [];
	const entries = await readdir(dir, { withFileTypes: true }).catch(() => []);
	for (const entry of entries.toSorted((a, b) => (a.name < b.name ? -1 : 1))) {
		if (found.length >= MAX_STYLESHEETS) break;
		const path = join(dir, entry.name);
		if (entry.isDirectory()) {
			if (!SKIPPED_DIRS.has(entry.name) && !entry.name.startsWith(".")) {
				found.push(...(await findStylesheets(path, root, depth + 1)));
			}
		} else if (entry.isFile() && entry.name.endsWith(".css")) {
			const text = await readFile(path, "utf8");
			if (/@theme\b|:root\b/u.test(text)) found.push(relative(root, path));
		}
	}
	return found;
}

async function readPack(path: string): Promise<{ text: string; json: unknown } | null> {
	const text = await readFile(path, "utf8").catch(() => null);
	if (text === null) return null;
	return { text, json: JSON.parse(text) as unknown };
}

const isObject = (value: unknown): value is Record<string, unknown> =>
	typeof value === "object" && value !== null && !Array.isArray(value);

async function extract(values: Values, io: BrandIo): Promise<number> {
	const file = resolve(io.cwd, values.file);
	const sheets = values.css.length > 0 ? values.css : await findStylesheets(io.cwd);
	if (sheets.length === 0) {
		io.err(
			"plovent brand extract: no stylesheet with an @theme or a :root here: name one with --css.",
		);
		return 1;
	}
	const css = await Promise.all(sheets.map((sheet) => readFile(resolve(io.cwd, sheet), "utf8")));
	const out = extractTokens(css);
	let existing: { text: string; json: unknown } | null;
	try {
		existing = await readPack(file);
	} catch {
		io.err(`plovent brand extract: ${values.file} is not JSON.`);
		return 1;
	}
	if (existing && !isObject(existing.json)) {
		io.err(`plovent brand extract: ${values.file} is not a JSON object.`);
		return 1;
	}
	const name = await readFile(resolve(io.cwd, "package.json"), "utf8")
		.then((text) => (JSON.parse(text) as { name?: unknown }).name)
		.catch(() => undefined);
	const pack = existing
		? { ...(existing.json as Record<string, unknown>), tokens: out.tokens }
		: {
				format: 1,
				name: typeof name === "string" && name !== "" ? name : basename(io.cwd),
				tokens: out.tokens,
			};
	const text = `${JSON.stringify(pack, null, "\t")}\n`;
	const current = existing
		? JSON.stringify((existing.json as Record<string, unknown>).tokens ?? null)
		: null;
	const same = current === JSON.stringify(out.tokens);
	if (values.check) {
		if (same) return 0;
		io.err(
			`plovent brand extract: ${values.file}'s tokens are not the stylesheets': run \`plovent brand extract\`.`,
		);
		return 1;
	}
	if (!same || !existing) {
		await mkdir(dirname(file), { recursive: true });
		await writeFile(file, text);
	}
	io.out(
		`plovent brand extract: ${out.count} tokens from ${sheets.join(", ")} into ${values.file}${same && existing ? " (current)" : ""}.`,
	);
	if (out.skipped.length > 0) {
		io.out(`Skipped ${out.skipped.length}, which DTCG cannot hold or this does not read:`);
		for (const skip of out.skipped) io.out(`  ${skip.name}: ${skip.reason}`);
	}
	return 0;
}

/** The pack read and checked: its problems said and 1, else its hash. */
async function checked(values: Values, io: BrandIo, command: string) {
	let read: { text: string; json: unknown } | null;
	try {
		read = await readPack(resolve(io.cwd, values.file));
	} catch (error) {
		io.err(
			`plovent brand ${command}: ${values.file} is not JSON: ${error instanceof Error ? error.message : String(error)}`,
		);
		return null;
	}
	if (!read) {
		io.err(
			`plovent brand ${command}: no ${values.file}: write it with the capturing-brand skill, or start it with \`plovent brand extract\`.`,
		);
		return null;
	}
	const result = checkBrand(read.json);
	for (const warning of result.warnings)
		io.err(`warning ${warning.path || "/"}: ${warning.message}`);
	if (!result.pack) {
		for (const problem of result.problems) io.err(`${problem.path || "/"}: ${problem.message}`);
		io.err(
			`plovent brand ${command}: ${values.file} is refused: ${result.problems.length} problem${result.problems.length === 1 ? "" : "s"}.`,
		);
		return null;
	}
	return { pack: result.pack, hash: await brandHash(result.pack) };
}

async function push(values: Values, io: BrandIo): Promise<number> {
	const pack = await checked(values, io, "push");
	if (!pack) return 1;
	const env = ploventEnv(io.cwd, values.mode, io.env);
	const host = env.PLOVENT_HOST?.trim().replace(/\/+$/u, "");
	const token = env.PLOVENT_API_TOKEN;
	if (!host || !token) {
		io.err(
			"plovent brand push: set PLOVENT_HOST, and PLOVENT_API_TOKEN (a token with project:write).",
		);
		return 1;
	}
	let response: Response;
	try {
		response = await (io.fetch ?? fetch)(`${host}/v0/brand`, {
			method: "PUT",
			headers: {
				authorization: `Bearer ${token}`,
				"content-type": "application/json",
				accept: "application/json",
				...(env.PLOVENT_PROJECT ? { "x-plovent-project": env.PLOVENT_PROJECT } : {}),
			},
			body: JSON.stringify(pack.pack),
			signal: AbortSignal.timeout(30_000),
		});
	} catch (error) {
		io.err(
			`plovent brand push: could not reach ${host}: ${error instanceof Error ? error.message : String(error)}`,
		);
		return 1;
	}
	const body = (await response.json().catch(() => ({}))) as Record<string, unknown>;
	if (!response.ok) {
		const why = typeof body.detail === "string" ? body.detail : `it answered ${response.status}`;
		io.err(
			`plovent brand push: ${host} refused the pack (${response.status}): ${why}${response.status === 403 ? " (the token needs project:write)" : ""}`,
		);
		return 1;
	}
	io.out(
		`plovent brand push: ${body.changed === false ? "current already" : "uploaded"}, ${typeof body.hash === "string" ? body.hash : pack.hash}.`,
	);
	return 0;
}

interface Values {
	file: string;
	css: string[];
	check: boolean;
	mode: string;
}

/** `plovent brand …`: its exit code. */
export async function runBrand(args: readonly string[], io: BrandIo): Promise<number> {
	const [command, ...rest] = args;
	if (command !== "extract" && command !== "check" && command !== "push") {
		io.err(BRAND_USAGE);
		return command === undefined || command === "--help" || command === "-h" ? 0 : 2;
	}
	let values: Values;
	try {
		const parsed = parseArgs({
			args: [...rest],
			options: {
				file: { type: "string", default: DEFAULT_FILE },
				css: { type: "string", multiple: true, default: [] },
				check: { type: "boolean", default: false },
				mode: { type: "string", default: "production" },
			},
		});
		values = parsed.values as Values;
	} catch (error) {
		io.err(`${error instanceof Error ? error.message : String(error)}\n\n${BRAND_USAGE}`);
		return 2;
	}
	if (command === "extract") return extract(values, io);
	if (command === "check") {
		const pack = await checked(values, io, "check");
		if (!pack) return 1;
		io.out(`plovent brand check: ${values.file} is a brand pack, ${pack.hash}.`);
		return 0;
	}
	return push(values, io);
}
