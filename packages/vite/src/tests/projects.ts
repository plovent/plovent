/**
 * Real sites for the plugin's tests, built as an app builds: in a directory of
 * their own, by Vite's or Astro's own CLI, in a child process whose
 * environment holds what a build machine's would, and none of the test
 * runner's. The site's `node_modules` is a link to a package's own, so it
 * builds against the versions the repository pins.
 */

import { execFileSync, spawn } from "node:child_process";
import { existsSync, readdirSync, statSync } from "node:fs";
import { mkdir, mkdtemp, readdir, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join, relative } from "node:path";
import { fileURLToPath } from "node:url";

const HERE = dirname(fileURLToPath(import.meta.url));
/** packages/vite */
export const VITE_PACKAGE = join(HERE, "..", "..");
export const PLUGIN_ENTRY = join(VITE_PACKAGE, "src", "index.ts");
/** The TanStack Start request middleware, as a site imports `@plovent/vite/tanstack-start`. */
export const TANSTACK_START_ENTRY = join(VITE_PACKAGE, "src", "tanstack-start.ts");
/** Variants, consent and the notice in React, as a site imports `@plovent/vite/react`. */
export const REACT_ENTRY = join(VITE_PACKAGE, "src", "react.ts");
/** The compatibility date every Worker config in the repository has. */
export const COMPATIBILITY_DATE = "2026-08-15";

const BROWSER_PACKAGE = join(VITE_PACKAGE, "..", "browser");

/** The newest modification time among a directory's files, however deep. */
function newestUnder(dir: string): number {
	let newest = 0;
	for (const entry of readdirSync(dir, { withFileTypes: true })) {
		const path = join(dir, entry.name);
		newest = Math.max(newest, entry.isDirectory() ? newestUnder(path) : statSync(path).mtimeMs);
	}
	return newest;
}

/**
 * `@plovent/browser` built, as the sites import it from its `dist/`: built
 * here if it never was, or if its source or build script changed since, so a
 * site never builds against a library older than the tests'.
 */
export function ensureBrowserBuilt(): void {
	const built = join(BROWSER_PACKAGE, "dist", "index.mjs");
	if (
		existsSync(built) &&
		statSync(built).mtimeMs >=
			Math.max(
				newestUnder(join(BROWSER_PACKAGE, "src")),
				statSync(join(BROWSER_PACKAGE, "scripts", "build.mjs")).mtimeMs,
				statSync(join(BROWSER_PACKAGE, "package.json")).mtimeMs,
			)
	) {
		return;
	}
	execFileSync(process.execPath, [join(BROWSER_PACKAGE, "scripts", "build.mjs")], {
		cwd: BROWSER_PACKAGE,
		stdio: "ignore",
	});
}

/** A site's files written to a fresh directory, its `node_modules` linked. */
export async function writeProject(
	files: Record<string, string>,
	nodeModules: string,
): Promise<string> {
	const dir = await mkdtemp(join(tmpdir(), "plovent-site-"));
	for (const [path, content] of Object.entries(files)) {
		await mkdir(dirname(join(dir, path)), { recursive: true });
		await writeFile(join(dir, path), content);
	}
	await symlink(nodeModules, join(dir, "node_modules"), "dir");
	return dir;
}

export const removeProject = (dir: string) => rm(dir, { recursive: true, force: true });

/** git in a site's directory, as a person with no global config would run it. */
export function git(dir: string, ...args: string[]): string {
	return execFileSync(
		"git",
		[
			"-c",
			"user.email=builds@example.com",
			"-c",
			"user.name=Builds",
			"-c",
			"commit.gpgsign=false",
			"-c",
			"init.defaultBranch=main",
			...args,
		],
		{ cwd: dir, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] },
	).trim();
}

/** The site made a repository with one commit, and an `origin` with a credential in it. */
export function commit(dir: string): string {
	git(dir, "init", "--quiet");
	git(
		dir,
		"remote",
		"add",
		"origin",
		"https://x-access-token:ghs_notasecret@github.com/acme/fixture-site.git",
	);
	git(dir, "add", "--all");
	git(dir, "commit", "--quiet", "-m", "fixture");
	return git(dir, "rev-parse", "HEAD");
}

export interface BuildRun {
	code: number | null;
	output: string;
}

/** A CLI run by Node in the site's directory, with only these variables, and a PATH and HOME. */
export function runNode(script: string, args: string[], cwd: string, env: Record<string, string>) {
	return new Promise<BuildRun>((done) => {
		const child = spawn(process.execPath, [script, ...args], {
			cwd,
			env: {
				PATH: process.env.PATH ?? "",
				HOME: process.env.HOME ?? cwd,
				...(process.env.TMPDIR ? { TMPDIR: process.env.TMPDIR } : {}),
				...env,
			},
			stdio: ["ignore", "pipe", "pipe"],
		});
		let output = "";
		child.stdout.on("data", (data: Buffer) => {
			output += data.toString();
		});
		child.stderr.on("data", (data: Buffer) => {
			output += data.toString();
		});
		child.on("close", (code) => done({ code, output }));
	});
}

/** Every file under a directory, by its path relative to it. */
export async function filesUnder(dir: string): Promise<string[]> {
	const out: string[] = [];
	const walk = async (at: string) => {
		for (const entry of await readdir(at, { withFileTypes: true })) {
			const path = join(at, entry.name);
			if (entry.isDirectory()) await walk(path);
			else out.push(relative(dir, path));
		}
	};
	await walk(dir);
	return out.sort();
}
