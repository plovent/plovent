/**
 * `plovent`, `@plovent/vite`'s command, run in the site's directory:
 *
 *     plovent types [--out src/plovent-flags.d.ts] [--check]
 *     plovent brand extract|check|push
 *
 * `types` writes the project's flags and their variants as a declaration
 * file (`flag-types.ts`), which the site's tsconfig includes as it includes
 * its other sources. `--check` writes nothing, and fails where the file is
 * not current: for CI. The deployment and the token come from the site's
 * environment as the plugin reads it (`PLOVENT_*`, from the process and the
 * `.env` files): `PLOVENT_HOST`, and a token holding `feature_flag:read`,
 * `PLOVENT_FLAGS_TOKEN` (the one a site's Worker decides its flags with)
 * else `PLOVENT_API_TOKEN`; `PLOVENT_PROJECT` for a deployment serving
 * several projects.
 *
 * `brand` extracts, checks and uploads the site's brand pack,
 * `plovent/brand.json` (`brand-cli.ts`).
 */

import { mkdir, readFile, writeFile } from "node:fs/promises";
import { dirname, resolve } from "node:path";
import { parseArgs } from "node:util";
import { BRAND_USAGE, runBrand } from "./brand-cli.ts";
import { ploventEnv } from "./env.ts";
import { flagTypes, listFlags } from "./flag-types.ts";

const USAGE = `Usage: plovent types [--out <file>] [--check]

Writes the project's flags and their variants as types (default
src/plovent-flags.d.ts), from PLOVENT_HOST with PLOVENT_FLAGS_TOKEN or
PLOVENT_API_TOKEN (feature_flag:read).

${BRAND_USAGE}`;

export interface CliIo {
	readonly cwd: string;
	readonly env: Record<string, string | undefined>;
	readonly fetch?: typeof fetch | undefined;
	readonly out: (line: string) => void;
	readonly err: (line: string) => void;
}

/** Runs the command; its exit code. */
export async function run(args: readonly string[], io: CliIo): Promise<number> {
	const [command, ...rest] = args;
	if (command === "brand") return runBrand(rest, io);
	if (command !== "types") {
		io.err(USAGE);
		return command === undefined || command === "--help" || command === "-h" ? 0 : 2;
	}
	let parsed;
	try {
		parsed = parseArgs({
			args: [...rest],
			options: {
				out: { type: "string", default: "src/plovent-flags.d.ts" },
				check: { type: "boolean", default: false },
				mode: { type: "string", default: "production" },
			},
		});
	} catch (error) {
		io.err(`${error instanceof Error ? error.message : String(error)}\n\n${USAGE}`);
		return 2;
	}
	const env = ploventEnv(io.cwd, parsed.values.mode, io.env);
	const host = env.PLOVENT_HOST?.trim();
	const token = env.PLOVENT_FLAGS_TOKEN ?? env.PLOVENT_API_TOKEN;
	if (!host || !token) {
		io.err(
			"plovent types: set PLOVENT_HOST, and PLOVENT_FLAGS_TOKEN or PLOVENT_API_TOKEN (a token with feature_flag:read).",
		);
		return 1;
	}
	let text: string;
	try {
		const flags = await listFlags({
			host,
			token,
			project: env.PLOVENT_PROJECT,
			fetch: io.fetch,
		});
		text = flagTypes(flags);
	} catch (error) {
		io.err(`plovent types: ${error instanceof Error ? error.message : String(error)}`);
		return 1;
	}
	const out = resolve(io.cwd, parsed.values.out);
	const current = await readFile(out, "utf8").catch(() => undefined);
	if (parsed.values.check) {
		if (current === text) return 0;
		io.err(`plovent types: ${parsed.values.out} is not current: run \`plovent types\`.`);
		return 1;
	}
	if (current !== text) {
		await mkdir(dirname(out), { recursive: true });
		await writeFile(out, text);
	}
	io.out(`plovent types: ${parsed.values.out}${current === text ? " is current" : " written"}.`);
	return 0;
}
