/**
 * Whether the daily job's pushed image is older than what it is built from.
 *
 * apps/edge-self/wrangler.jsonc names a pushed image, which a deploy runs as
 * it is: it builds nothing (scripts/push-daily-image.sh). Its tag is the
 * commit it was built at, so every file the Dockerfile copies in, and the
 * Dockerfile itself, is compared with that commit, uncommitted changes
 * included. Changed since, the deploy would run the old scripts without a
 * word: this says which changed and how to rebuild.
 *
 *   node --experimental-strip-types scripts/check-daily-image.ts           # fails if stale
 *   node --experimental-strip-types scripts/check-daily-image.ts --warn    # says so, passes
 *   node --experimental-strip-types scripts/check-daily-image.ts --inputs  # the files, one a line
 *   node --experimental-strip-types scripts/check-daily-image.ts --commit  # the last commit to change them
 *   node --experimental-strip-types scripts/check-daily-image.ts --set-image <name>  # name it in the config
 *
 * PLOVENT_ALLOW_STALE_DAILY_IMAGE=1 passes a stale image on purpose.
 */

import { execFileSync } from "node:child_process";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { fileURLToPath } from "node:url";

const ROOT = fileURLToPath(new URL("..", import.meta.url));
const DOCKERFILE = "containers/daily/Dockerfile";
const CONFIG = "apps/edge-self/wrangler.jsonc";

/** What the image is built from: the Dockerfile and every file it copies from the context. */
export function dailyImageInputs(dockerfile: string): string[] {
	const inputs = new Set([DOCKERFILE]);
	for (const line of dockerfile.split("\n")) {
		const copy = /^COPY\s+(?!--from)(.+?)\s+\S+\s*$/.exec(line.trim());
		if (!copy?.[1]) continue;
		for (const source of copy[1].split(/\s+/)) inputs.add(source);
	}
	return [...inputs].sort();
}

/** The pushed image the config names, and the commit its tag says it was built at; null where it builds from the Dockerfile. */
export function pushedImageOf(config: string): { image: string; commit: string } | null {
	const match = /"image":\s*"(registry\.cloudflare\.com\/[^"]+:([0-9a-f]{7,40}))"/.exec(config);
	return match?.[1] && match[2] ? { image: match[1], commit: match[2] } : null;
}

/** The config with its container's `image` set: the value line only, never the comments that mention one. */
export function withImage(config: string, image: string): string {
	let replaced = 0;
	const lines = config.split("\n").map((line) => {
		if (!/^\s*"image":\s*"[^"]*",?\s*$/.test(line)) return line;
		replaced++;
		return line.replace(/"image":\s*"[^"]*"/, `"image": ${JSON.stringify(image)}`);
	});
	if (replaced !== 1)
		throw new Error(`expected one "image" value line in ${CONFIG}, found ${replaced}`);
	return lines.join("\n");
}

const git = (...args: string[]) =>
	execFileSync("git", args, { cwd: ROOT, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] });

function main(argv: string[]): number {
	const inputs = dailyImageInputs(readFileSync(`${ROOT}${DOCKERFILE}`, "utf8"));
	if (argv.includes("--inputs")) {
		process.stdout.write(`${inputs.join("\n")}\n`);
		return 0;
	}
	if (argv.includes("--commit")) {
		process.stdout.write(`${git("log", "-1", "--format=%h", "--", ...inputs).trim()}\n`);
		return 0;
	}
	const setting = argv.indexOf("--set-image");
	if (setting !== -1) {
		const image = argv[setting + 1];
		if (!image) {
			console.error("--set-image needs the image's name");
			return 1;
		}
		const path = `${ROOT}${CONFIG}`;
		writeFileSync(path, withImage(readFileSync(path, "utf8"), image));
		console.log(`daily image: ${CONFIG} names ${image}`);
		return 0;
	}
	// Written by `pnpm configure`, not in the repository: a fresh clone deploys nothing.
	if (!existsSync(`${ROOT}${CONFIG}`)) {
		console.log(`daily image: no ${CONFIG} here (pnpm configure writes it); nothing to check`);
		return 0;
	}
	const pushed = pushedImageOf(readFileSync(`${ROOT}${CONFIG}`, "utf8"));
	if (!pushed) {
		console.log(`daily image: ${CONFIG} builds it from the Dockerfile on deploy; nothing to check`);
		return 0;
	}
	try {
		git("cat-file", "-e", `${pushed.commit}^{commit}`);
	} catch {
		const message = `daily image: ${pushed.image} names commit ${pushed.commit}, which this repository does not have; rebuild it with sh scripts/push-daily-image.sh`;
		// Unknowable, so a deploy is refused, unless told to go on as with a stale one; verify only says so.
		if (argv.includes("--warn") || process.env.PLOVENT_ALLOW_STALE_DAILY_IMAGE === "1") {
			console.warn(message);
			return 0;
		}
		console.error(message);
		return 1;
	}
	// The commit against the working tree: committed and uncommitted changes alike.
	const changed = git("diff", "--name-only", pushed.commit, "--", ...inputs)
		.split("\n")
		.filter(Boolean);
	if (changed.length === 0) {
		console.log(`daily image: ${pushed.image} is current`);
		return 0;
	}
	const message = [
		`daily image: ${pushed.image} was built before these changed, so a deploy would run the old versions:`,
		...changed.map((file) => `  ${file}`),
		"Commit them, then rebuild and push with sh scripts/push-daily-image.sh, which names the new image in",
		`${CONFIG}, then deploy.`,
	].join("\n");
	if (argv.includes("--warn") || process.env.PLOVENT_ALLOW_STALE_DAILY_IMAGE === "1") {
		console.warn(message);
		return 0;
	}
	console.error(message);
	return 1;
}

if (import.meta.url === `file://${process.argv[1]}`) process.exit(main(process.argv.slice(2)));
