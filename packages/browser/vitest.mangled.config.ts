/**
 * The tests, with the classes' private names shortened as the build ships them
 * (scripts/private-names.mjs): a name read around its class, by a string say,
 * fails here where the build's own tests, which read the source as written,
 * pass. Every source and test file is transformed with one cache that already
 * names each shortened member, so a name is shortened alike in all of them.
 *
 *   pnpm test:mangled
 */

import { readFileSync } from "node:fs";
import * as esbuild from "esbuild";
import { defineConfig, mergeConfig } from "vitest/config";
import { packageFiles, privateNames } from "./scripts/private-names.mjs";
import base from "./vitest.config.ts";

const ROOT = import.meta.dirname;
const files = packageFiles(ROOT);
const names = await privateNames(ROOT, esbuild, {
	absWorkingDir: ROOT,
	bundle: true,
	platform: "browser",
	format: "esm",
	splitting: true,
	outdir: "dist",
	entryPoints: files.filter((file) => file.includes("/src/")),
});
const mangleProps = new RegExp(`^(?:${names.join("|")})$`);
const tsconfigRaw = readFileSync(`${ROOT}/tsconfig.json`, "utf8");
// A test's bracketed member names (`client["_state"]`) are shortened too, as the source's are.
const mangleQuoted = (file: string): boolean => file.includes("/tests/");
let mangleCache: Record<string, string | false> = {};
for (const file of files) {
	const result = await esbuild.transform(readFileSync(file, "utf8"), {
		loader: "ts",
		mangleProps,
		mangleQuoted: mangleQuoted(file),
		mangleCache,
		tsconfigRaw,
	});
	mangleCache = result.mangleCache ?? mangleCache;
}

export default mergeConfig(
	base,
	defineConfig({
		plugins: [
			{
				name: "plovent-private-names",
				enforce: "pre",
				async transform(code, id) {
					const file = id.split("?")[0] ?? id;
					if (!/\/packages\/browser\/(src|tests)\/.+\.ts$/.test(file)) return undefined;
					const result = await esbuild.transform(code, {
						loader: "ts",
						mangleProps,
						mangleQuoted: mangleQuoted(file),
						mangleCache,
						tsconfigRaw,
						sourcemap: true,
						sourcefile: file,
					});
					return { code: result.code, map: result.map };
				},
			},
		],
	}),
);
