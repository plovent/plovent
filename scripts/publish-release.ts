/**
 * Publishes a release `pnpm release` built (scripts/build-release.ts) to the
 * R2 bucket the site's `RELEASES_URL` serves, as installer/release.ts reads
 * releases: `<version>/`, every file then its `release.json`, so a version
 * is only there once all of it is, then `latest.json` naming it, which
 * installs and updates begun after it take. Each run keeps the release it
 * began with, so publishing never changes one part way.
 *
 *   pnpm release:publish \
 *     --version <v> --bucket <bucket> [--from dist/release] [--not-latest] [--dry-run]
 *
 * A version is published once: one already in the bucket is refused, as
 * installs part way through it read it to their end. The infra/released-*.json
 * files the build added to must be committed first: the next release builds
 * on them, and an update compares a deployment with every value they hold.
 * `--not-latest` publishes it without naming it the newest, to try it first.
 * Signed in as wrangler always is; `--dry-run` says what it would upload.
 */

import { spawnSync } from "node:child_process";
import { mkdtempSync, readdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, relative } from "node:path";
import { fileURLToPath } from "node:url";

import { type Release, VERSION } from "../apps/site/src/features/start/installer/release.ts";

const ROOT = fileURLToPath(new URL("..", import.meta.url));

function option(name: string): string | undefined {
	const at = process.argv.indexOf(`--${name}`);
	return at >= 0 ? process.argv[at + 1] : undefined;
}

/** Every file under `dir`, by its path from it. */
function filesOf(dir: string, under = dir): string[] {
	return readdirSync(dir).flatMap((name) => {
		const path = join(dir, name);
		return statSync(path).isDirectory() ? filesOf(path, under) : [relative(under, path)];
	});
}

const wrangler = (args: string[]) => {
	const done = spawnSync("pnpm", ["exec", "wrangler", ...args], {
		cwd: ROOT,
		encoding: "utf8",
		env: { ...process.env, WRANGLER_SEND_METRICS: "false" },
	});
	return { code: done.status ?? 1, out: `${done.stdout ?? ""}${done.stderr ?? ""}` };
};

/** A version's files never change; which release is newest does, and is asked often. */
const IMMUTABLE = "public, max-age=31536000, immutable";
const LATEST = "public, max-age=60";

function main(): void {
	const version = option("version");
	const bucket = option("bucket");
	if (!version || !VERSION.test(version) || !bucket)
		throw new Error(
			"usage: scripts/publish-release.ts --version <v> --bucket <bucket> [--from dist/release] [--not-latest] [--dry-run]",
		);
	const dir = join(option("from") ?? join(ROOT, "dist/release"), version);
	const release = JSON.parse(readFileSync(join(dir, "release.json"), "utf8")) as Release;
	if (release.version !== version)
		throw new Error(`${relative(ROOT, dir)} holds release ${release.version}, not ${version}`);
	const dryRun = process.argv.includes("--dry-run");

	const uncommitted = spawnSync(
		"git",
		["status", "--porcelain", "--", "infra/released-columns.json", "infra/released-defaults.json"],
		{ cwd: ROOT, encoding: "utf8" },
	).stdout.trim();
	if (uncommitted)
		throw new Error(
			`Commit what the build added first, as the next release builds on it:\n${uncommitted}`,
		);

	// A dry run asks nothing of the bucket.
	if (!dryRun) {
		const held = wrangler([
			"r2",
			"object",
			"get",
			`${bucket}/${version}/release.json`,
			"--remote",
			"--pipe",
		]);
		if (held.code === 0)
			throw new Error(
				`${version} is published already, and stays as it is: build this one as another version`,
			);
		// A missing bucket answers the same; its first put then says so.
		if (!held.out.includes("The specified key does not exist"))
			throw new Error(`Couldn't tell whether ${version} is published:\n${held.out}`);
	}

	const put = (key: string, file: string, cache: string) => {
		const args = ["r2", "object", "put", `${bucket}/${key}`, "--remote", "--file", file];
		args.push("--cache-control", cache);
		if (key.endsWith(".json")) args.push("--content-type", "application/json");
		console.log(`${dryRun ? "would put" : "put"} ${key}`);
		if (dryRun) return;
		const done = wrangler(args);
		if (done.code !== 0) throw new Error(`Putting ${key} failed:\n${done.out}`);
	};
	// release.json last: until it's there, nothing reads the version.
	for (const file of filesOf(dir)
		.filter((one) => one !== "release.json")
		.toSorted())
		put(`${version}/${file}`, join(dir, file), IMMUTABLE);
	put(`${version}/release.json`, join(dir, "release.json"), IMMUTABLE);

	if (process.argv.includes("--not-latest")) {
		console.log(`${version} published, not named the newest`);
		return;
	}
	// Its own, not the build's latest.json, which names whatever was built last.
	const latest = join(mkdtempSync(join(tmpdir(), "plovent-release-")), "latest.json");
	writeFileSync(latest, `${JSON.stringify({ version })}\n`);
	put("latest.json", latest, LATEST);
	console.log(`${version} published, and named the newest`);
}

main();
