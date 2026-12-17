/**
 * What an app's native release build runs, once `@plovent/react-native`'s
 * config plugin has added it (`expo.ts`): Hermes source maps composed with
 * their chunk id, and uploaded by `plovent-cli hermes upload` (`@plovent/cli`).
 *
 * In Xcode, React Native's bundling script composes Metro's map with the
 * Hermes compiler's through the script `COMPOSE_SOURCEMAP_PATH` names, then
 * deletes Metro's. The plugin points that at `composeSourceMaps`, which runs
 * the composer it replaced and copies the chunk id across before Metro's map
 * is gone; `uploadFromXcode` then uploads the composed map, the release named
 * from the app's Info.plist. In Gradle, Metro's map is kept, so
 * `uploadFromGradle` copies the id once the bundle is made, then uploads, the
 * release named from the variant's application id, version name and version
 * code.
 *
 * A build is never failed here: a map that cannot be uploaded is said in the
 * build's log and the build goes on, as `@plovent/vite` leaves a site's build.
 * Without `PLOVENT_API_TOKEN` nothing is uploaded.
 */

import { execFileSync } from "node:child_process";
import { existsSync } from "node:fs";
import { createRequire } from "node:module";
import { dirname, join, resolve } from "node:path";
import { parseArgs } from "node:util";
import { cloneChunkId, run } from "@plovent/cli";

type Env = Record<string, string | undefined>;

export interface BuildIo {
	readonly env: Env;
	readonly fetch?: typeof fetch | undefined;
	readonly out: (line: string) => void;
	readonly err: (line: string) => void;
}

/**
 * The composer `COMPOSE_SOURCEMAP_PATH` named before the plugin's
 * (`PLOVENT_COMPOSE_SOURCEMAP_PATH`), else React Native's own.
 */
export function originalComposer(env: Env, projectRoot: string): string {
	const named = env.PLOVENT_COMPOSE_SOURCEMAP_PATH?.trim();
	if (named) return named;
	const require = createRequire(join(projectRoot, "package.json"));
	return join(
		dirname(require.resolve("react-native/package.json")),
		"scripts",
		"compose-source-maps.js",
	);
}

/** Where an Xcode build's Expo project is: `PROJECT_ROOT`, which Expo's phase sets, else the folder above `ios`. */
function xcodeProjectRoot(env: Env): string {
	if (env.PROJECT_ROOT) return resolve(env.PROJECT_ROOT);
	if (env.PROJECT_DIR) return resolve(env.PROJECT_DIR, "..");
	return process.cwd();
}

/**
 * `node compose-source-maps.js <metro map> <compiler map> -o <composed map>`:
 * the composer run as React Native runs it, then the chunk id copied from
 * Metro's map into the composed one. The composer's own failure is the
 * script's; the copy's is said and passed over.
 */
export async function composeSourceMaps(args: readonly string[], io: BuildIo): Promise<number> {
	const composer = originalComposer(io.env, xcodeProjectRoot(io.env));
	try {
		execFileSync(process.execPath, [composer, ...args], { stdio: "inherit" });
	} catch (error) {
		const status = (error as { status?: unknown }).status;
		return typeof status === "number" && status !== 0 ? status : 1;
	}
	const output = args.indexOf("-o");
	const composed = output === -1 ? undefined : args[output + 1];
	const metro = args.find((_, index) => index !== output && index !== output + 1);
	if (composed === undefined || metro === undefined) return 0;
	try {
		const chunkId = await cloneChunkId(metro, composed);
		if (chunkId === undefined) {
			io.err(
				`Plovent: ${metro} names no chunk, so this build's errors will not resolve: is metro.config.js Plovent's (getPloventExpoConfig)?`,
			);
		}
	} catch (error) {
		io.err(`Plovent: the chunk id was not copied into ${composed}: ${(error as Error).message}`);
	}
	return 0;
}

const quietly = async (step: () => Promise<number>, io: BuildIo): Promise<number> => {
	const code = await step();
	if (code !== 0) io.err("Plovent: source maps not uploaded, as said above; the build goes on.");
	return 0;
};

/** After React Native's bundling in Xcode: the composed map uploaded, named from the Info.plist. */
export async function uploadFromXcode(io: BuildIo): Promise<number> {
	const env = io.env;
	if (env.SKIP_BUNDLING) return 0;
	const map = env.SOURCEMAP_FILE;
	if (!map || !existsSync(map)) {
		io.err(
			`Plovent: no source map at ${map ?? "SOURCEMAP_FILE"}, so none was uploaded: was the bundle made with Hermes?`,
		);
		return 0;
	}
	const args = ["hermes", "upload", "--file", map];
	if (env.SRCROOT && env.INFOPLIST_FILE) {
		args.push("--info-plist", resolve(env.SRCROOT, env.INFOPLIST_FILE));
	}
	return quietly(() => run(args, { cwd: xcodeProjectRoot(env), ...io }), io);
}

/**
 * After a Gradle bundle task: Metro's map's chunk id into the composed map,
 * then the composed map uploaded under the variant's release, unless
 * `PLOVENT_RELEASE_*` names another.
 */
export async function uploadFromGradle(args: readonly string[], io: BuildIo): Promise<number> {
	const { values } = parseArgs({
		args: [...args],
		options: {
			"project-root": { type: "string" },
			composed: { type: "string" },
			packager: { type: "string" },
			"application-id": { type: "string" },
			"version-name": { type: "string" },
			"version-code": { type: "string" },
		},
	});
	const composed = values.composed;
	if (!composed || !existsSync(composed)) {
		io.err(
			`Plovent: no source map at ${composed ?? "the bundle's"}, so none was uploaded: is the variant's hermesFlags missing -output-source-map?`,
		);
		return 0;
	}
	const cwd = values["project-root"] ?? process.cwd();
	return quietly(async () => {
		if (values.packager && existsSync(values.packager)) {
			const cloned = await run(
				[
					"hermes",
					"clone",
					"--minified-map-path",
					values.packager,
					"--composed-map-path",
					composed,
				],
				{ cwd, ...io },
			);
			if (cloned !== 0) return cloned;
		}
		const upload = ["hermes", "upload", "--file", composed];
		const release: Array<[string, string | undefined, string | undefined]> = [
			["--release-name", io.env.PLOVENT_RELEASE_NAME, values["application-id"]],
			["--release-version", io.env.PLOVENT_RELEASE_VERSION, values["version-name"]],
			["--build", io.env.PLOVENT_RELEASE_BUILD, values["version-code"]],
		];
		for (const [flag, fromEnv, fromGradle] of release) {
			const value = fromEnv?.trim() || fromGradle?.trim();
			if (value) upload.push(flag, value);
		}
		return run(upload, { cwd, ...io });
	}, io);
}

/** `node build-step.js xcode` or `node build-step.js gradle …`. */
export async function buildStep(args: readonly string[], io: BuildIo): Promise<number> {
	const [step, ...rest] = args;
	if (step === "xcode") return uploadFromXcode(io);
	if (step === "gradle") return uploadFromGradle(rest, io);
	io.err("Usage: build-step.js xcode | gradle --composed <map> [--packager <map>] …");
	return 2;
}
