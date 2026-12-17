/**
 * `plovent-cli`, run in the app's directory:
 *
 *     plovent-cli hermes upload (--directory <dir> | --file <map>…) [release]
 *     plovent-cli hermes clone --minified-map-path <map> --composed-map-path <map>
 *
 * `hermes upload` sends a React Native app's composed Hermes maps to the
 * deployment (`hermes.ts`): every one under `--directory`, as `expo export`
 * and `eas update` leave them, or the files named. The release is the app's:
 * `--release-name` (its bundle identifier or application id),
 * `--release-version` and `--build`, else `PLOVENT_RELEASE_NAME`,
 * `PLOVENT_RELEASE_VERSION` and `PLOVENT_RELEASE_BUILD`, else an iOS
 * Info.plist's (`--info-plist`). `hermes clone` copies a chunk's id from
 * Metro's map into the composed one, which React Native's composer leaves
 * without it.
 *
 * The deployment and the token come from the environment as `@plovent/vite`
 * reads a build's (`PLOVENT_*`, from the process and the `.env` files):
 * `PLOVENT_HOST`, `PLOVENT_API_TOKEN` (a token holding `error_tracking:write`),
 * and `PLOVENT_PROJECT` for a deployment serving several projects. Without a
 * token nothing is uploaded and the command still succeeds, so a build with no
 * deployment set passes; with one, a map that cannot be uploaded fails it.
 */

import { stat } from "node:fs/promises";
import { resolve } from "node:path";
import { parseArgs } from "node:util";
import { type Deployment, resolveRelease, uploadSymbolSets } from "./api.ts";
import { type Env, ploventEnv } from "./env.ts";
import {
	type AppRelease,
	appRelease,
	cloneChunkId,
	type HermesSkip,
	mapFilesUnder,
	readHermesMaps,
} from "./hermes.ts";
import { plistRelease } from "./plist.ts";
import { COMPRESSES } from "./symbol-data.ts";

export interface CliIo {
	readonly cwd: string;
	readonly env: Env;
	readonly fetch?: typeof fetch | undefined;
	readonly out: (line: string) => void;
	readonly err: (line: string) => void;
}

const USAGE = `Usage: plovent-cli hermes upload (--directory <dir> | --file <map>...) [options]
       plovent-cli hermes clone --minified-map-path <map> --composed-map-path <map>

hermes upload   Uploads a React Native app's composed Hermes source maps
                to PLOVENT_HOST with PLOVENT_API_TOKEN (error_tracking:write).
  --directory <dir>          every map under it, as expo export leaves them
  --file <map>               one map; may be given more than once
  --release-name <name>      the app's bundle identifier or application id
  --release-version <ver>    its version
  --build <number>           its build number
  --info-plist <path>        the three above from an iOS Info.plist
  --mode <mode>              which .env files to read (default production)

hermes clone    Copies the chunk id from Metro's map into the composed map.
  --minified-map-path <map>  the map Metro wrote
  --composed-map-path <map>  the map composed with the Hermes compiler's`;

/** Runs the command; its exit code. */
export async function run(args: readonly string[], io: CliIo): Promise<number> {
	const [group, command, ...rest] = args;
	if (group === "hermes" && command === "upload") return upload(rest, io);
	if (group === "hermes" && command === "clone") return clone(rest, io);
	io.err(USAGE);
	return group === undefined || group === "--help" || group === "-h" || group === "help" ? 0 : 2;
}

/** The arguments read, or undefined once what was wrong with them is said. */
function tried<T>(io: CliIo, read: () => T): T | undefined {
	try {
		return read();
	} catch (error) {
		io.err(`plovent-cli: ${(error as Error).message}\n\n${USAGE}`);
		return undefined;
	}
}

const REASONS: Record<HermesSkip["reason"], string> = {
	unreadable: "it does not read as JSON",
	not_hermes: "it is not a Hermes map (no x_hermes_function_offsets)",
	no_chunk_id: "it names no chunk (no chunk_id or debugId)",
	empty: "it is empty (no mappings, sources or names), as a misconfigured bundler writes",
	too_large: "it is past what Plovent reads (16 MB), so its frames will not resolve",
};

async function upload(rest: readonly string[], io: CliIo): Promise<number> {
	const parsed = tried(io, () =>
		parseArgs({
			args: [...rest],
			options: {
				directory: { type: "string", short: "d" },
				file: { type: "string", multiple: true },
				"release-name": { type: "string" },
				"release-version": { type: "string" },
				build: { type: "string" },
				"info-plist": { type: "string" },
				mode: { type: "string", default: "production" },
			},
		}),
	);
	if (!parsed) return 2;
	const { values } = parsed;
	const files = values.file ?? [];
	if ((values.directory === undefined) === (files.length === 0)) {
		io.err(`plovent-cli: give --directory or --file, one of the two\n\n${USAGE}`);
		return 2;
	}
	const env = ploventEnv(io.cwd, values.mode ?? "production", io.env);
	const host = env.PLOVENT_HOST?.replace(/\/+$/u, "");
	const token = env.PLOVENT_API_TOKEN;
	if (!token) {
		io.out(
			"Plovent: PLOVENT_API_TOKEN is not set, so no source maps were uploaded and this app's frames will not resolve to its source.",
		);
		return 0;
	}
	if (!host) {
		io.err(
			"plovent-cli: PLOVENT_API_TOKEN is set but PLOVENT_HOST is not: where should the maps go?",
		);
		return 1;
	}
	const deployment: Deployment = {
		host,
		token,
		...(env.PLOVENT_PROJECT ? { project: env.PLOVENT_PROJECT } : {}),
		...(io.fetch ? { fetch: io.fetch } : {}),
	};

	let paths: string[];
	const directory = values.directory === undefined ? undefined : resolve(io.cwd, values.directory);
	try {
		if (directory !== undefined) {
			if (!(await stat(directory)).isDirectory()) throw new Error("not a directory");
			paths = await mapFilesUnder(directory);
		} else paths = files.map((file) => resolve(io.cwd, file));
	} catch (error) {
		io.err(`plovent-cli: ${directory} cannot be read: ${(error as Error).message}`);
		return 1;
	}

	let app: AppRelease = {
		name: values["release-name"] ?? env.PLOVENT_RELEASE_NAME,
		version: values["release-version"] ?? env.PLOVENT_RELEASE_VERSION,
		build: values.build ?? env.PLOVENT_RELEASE_BUILD,
	};
	if (values["info-plist"] !== undefined) {
		try {
			const plist = plistRelease(resolve(io.cwd, values["info-plist"]), io.env);
			app = {
				name: app.name ?? plist.name,
				version: app.version ?? plist.version,
				build: app.build ?? plist.build,
			};
		} catch (error) {
			io.err(`plovent-cli: ${(error as Error).message}`);
			return 1;
		}
	}

	const found = await readHermesMaps(paths);
	for (const skip of found.skipped) {
		// A directory holds other maps, a web build's among them: only a Hermes map named by hand is a mistake.
		if (skip.reason === "not_hermes" && directory !== undefined) continue;
		io.err(`Plovent: ${skip.path} is not uploaded: ${REASONS[skip.reason]}.`);
	}
	if (found.sets.length === 0) {
		// Run right after bundling: none found means the maps or their ids went missing,
		// and a build that passed would ship frames that never resolve.
		io.err(
			`plovent-cli: no Hermes source maps with a chunk id found ${
				directory !== undefined ? `under ${directory}` : "in the files named"
			}, so nothing was uploaded. Was the bundle built with source maps, and Plovent's Metro config (getPloventExpoConfig)?`,
		);
		return 1;
	}

	const release = appRelease(app, io.cwd, io.env);
	if (!release || !release.complete) {
		io.err(
			"Plovent: an exception's release is the app's own namespace, version and build: pass --release-name, --release-version and --build as the app has them (or --info-plist), or its exceptions will name no release.",
		);
	}
	if (!COMPRESSES) {
		io.out(
			"Plovent: this Node has no zstd (Node 22.15 and later have it), so source maps are uploaded uncompressed.",
		);
	}
	try {
		if (release) await resolveRelease(deployment, release);
		const summary = await uploadSymbolSets(deployment, found.sets);
		const named = release ? ` for ${release.name}@${release.version}` : "";
		io.out(
			`Plovent: Hermes source maps${named}: ${summary.uploaded} uploaded, ${summary.present} already held.`,
		);
		return 0;
	} catch (error) {
		io.err(`plovent-cli: source maps not uploaded: ${(error as Error).message}`);
		return 1;
	}
}

async function clone(rest: readonly string[], io: CliIo): Promise<number> {
	const parsed = tried(io, () =>
		parseArgs({
			args: [...rest],
			options: {
				"minified-map-path": { type: "string", short: "m" },
				"composed-map-path": { type: "string", short: "c" },
			},
		}),
	);
	if (!parsed) return 2;
	const minified = parsed.values["minified-map-path"];
	const composed = parsed.values["composed-map-path"];
	if (minified === undefined || composed === undefined) {
		io.err(`plovent-cli: give --minified-map-path and --composed-map-path\n\n${USAGE}`);
		return 2;
	}
	try {
		const chunkId = await cloneChunkId(resolve(io.cwd, minified), resolve(io.cwd, composed));
		if (chunkId === undefined) {
			io.err(
				`plovent-cli: ${minified} names no chunk (no chunk_id or debugId), so ${composed} is left as it is: was it bundled for release, with Plovent's Metro config (getPloventExpoConfig)?`,
			);
			return 1;
		}
		io.out(`Plovent: ${composed} names chunk ${chunkId}.`);
		return 0;
	} catch (error) {
		io.err(`plovent-cli: ${(error as Error).message}`);
		return 1;
	}
}
