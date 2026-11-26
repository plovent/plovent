/**
 * `plovent`, the command the skills run (`pnpm exec plovent types`, `plovent
 * brand …`), in a site that has `@plovent/astro` alone: a package manager
 * links only the commands of the packages a site names, so `@plovent/vite`'s
 * own is not on an Astro site's path. This package names the same command,
 * run by the same code, in the repository and as published.
 */

import { spawnSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

const PACKAGE = join(fileURLToPath(import.meta.url), "..", "..");

const manifestOf = (dir: string) =>
	JSON.parse(readFileSync(join(dir, "package.json"), "utf8")) as {
		bin?: Record<string, string>;
		publishConfig?: { bin?: Record<string, string>; exports?: Record<string, unknown> };
		exports?: Record<string, unknown>;
	};

describe("@plovent/astro's `plovent` command", () => {
	it("is named by the package, in the repository and as published, as @plovent/vite names its own", () => {
		const astro = manifestOf(PACKAGE);
		expect(astro.bin).toEqual({ plovent: "./src/bin.ts" });
		expect(astro.publishConfig?.bin).toEqual({ plovent: "./dist/bin.js" });
		expect(existsSync(join(PACKAGE, "src", "bin.ts"))).toBe(true);
		const vite = manifestOf(join(PACKAGE, "..", "vite"));
		expect(Object.keys(vite.bin ?? {})).toEqual(Object.keys(astro.bin ?? {}));
		// What it runs is @plovent/vite's, by an export a published install has too.
		expect(vite.exports?.["./cli"]).toBeDefined();
		expect(vite.publishConfig?.exports?.["./cli"]).toEqual({
			types: "./dist/cli.d.ts",
			default: "./dist/cli.js",
		});
	});

	it("runs @plovent/vite's command: its usage, its exit codes, and `types` as it says them", () => {
		const run = (...args: string[]) =>
			spawnSync(process.execPath, [join(PACKAGE, "src", "bin.ts"), ...args], {
				cwd: PACKAGE,
				encoding: "utf8",
				env: { PATH: process.env.PATH ?? "", PLOVENT_HOST: "", PLOVENT_API_TOKEN: "" },
			});
		const help = run("--help");
		expect(help.status).toBe(0);
		expect(help.stderr).toContain("Usage: plovent types [--out <file>] [--check]");
		expect(help.stderr).toContain("plovent brand");
		expect(run("nonsense").status).toBe(2);
		const types = run("types");
		expect(types.status).toBe(1);
		expect(types.stderr).toContain("plovent types: set PLOVENT_HOST");
	});
});
