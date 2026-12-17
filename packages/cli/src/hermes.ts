/**
 * A React Native app's composed Hermes maps, found and made ready to upload,
 * as posthog-cli's `hermes clone` and `hermes upload` do
 * (`cli/src/sourcemaps/hermes/` and `content.rs` in PostHog's repository, MIT).
 *
 * A map names its chunk by `chunk_id`, else by the `debugId` Expo's Metro
 * writes in it: the id the app's bundle reports with each frame
 * (`_ploventChunkIds`, which `@plovent/react-native/metro` writes into the
 * bundle). React Native's composer, which joins Metro's map and the Hermes
 * compiler's into the map that resolves bytecode offsets, keeps neither, so
 * `cloneChunkId` copies it across, as `hermes clone` does. A map is a Hermes
 * one where it has `x_hermes_function_offsets`, which Plovent's reader
 * (`@plovent/error-tracking`'s `hermesmap.ts`) requires too.
 *
 * Its release is the app's own: the namespace, version and build its events
 * carry (`$app_namespace`, `$app_version`, `$app_build`), which the
 * deployment ties an exception to through the release made here, as
 * posthog-cli's default `event` mode does. The maps stay unbound to it, so a
 * bundle that does not change between releases is one set, kept once.
 */

import { createHash } from "node:crypto";
import { readdir, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import type { SymbolSet } from "./api.ts";
import { type GitInfo, gitInfo, packVersion, type ReleaseInfo, releaseHashId } from "./release.ts";
import { encodeHermesMap, MAX_SOURCE_AND_MAP_BYTES } from "./symbol-data.ts";

type Env = Record<string, string | undefined>;

/** Why a map found is not uploaded. */
export type HermesSkip =
	| { path: string; reason: "unreadable"; detail: string }
	| { path: string; reason: "not_hermes" }
	| { path: string; reason: "no_chunk_id" }
	| { path: string; reason: "empty" }
	| { path: string; reason: "too_large"; bytes: number };

export interface HermesFound {
	sets: SymbolSet[];
	/** Each set's file, in the same order. */
	paths: string[];
	skipped: HermesSkip[];
}

const nonEmpty = (value: unknown): string | undefined =>
	typeof value === "string" && value.trim() !== "" ? value.trim() : undefined;

/** The chunk a map names: `chunk_id`, else `chunkId`, else its `debugId`. */
export function chunkIdOfMap(map: Record<string, unknown>): string | undefined {
	return nonEmpty(map.chunk_id) ?? nonEmpty(map.chunkId) ?? nonEmpty(map.debugId);
}

const isObject = (value: unknown): value is Record<string, unknown> =>
	typeof value === "object" && value !== null && !Array.isArray(value);

/** posthog-cli's `is_empty`: no mappings, sources or names, as a bundler misconfigured writes. */
function isEmpty(map: Record<string, unknown>): boolean {
	const none = (value: unknown) =>
		value === undefined || value === "" || (Array.isArray(value) && value.length === 0);
	return none(map.mappings) && none(map.sources) && none(map.names);
}

/** One file read as a Hermes map: its symbol set, or why it is not one. */
export function hermesSetOf(path: string, text: string): SymbolSet | HermesSkip {
	let map: unknown;
	try {
		map = JSON.parse(text);
	} catch (error) {
		return { path, reason: "unreadable", detail: (error as Error).message };
	}
	if (!isObject(map) || !Object.hasOwn(map, "x_hermes_function_offsets")) {
		return { path, reason: "not_hermes" };
	}
	const chunkId = chunkIdOfMap(map);
	if (chunkId === undefined) return { path, reason: "no_chunk_id" };
	if (isEmpty(map)) return { path, reason: "empty" };
	const bytes = Buffer.byteLength(text);
	if (bytes > MAX_SOURCE_AND_MAP_BYTES) return { path, reason: "too_large", bytes };
	return {
		chunkId,
		data: encodeHermesMap(text),
		contentHash: createHash("sha512").update(text).digest("hex"),
	};
}

/** Every `.map` file under `dir`, in a stable order. */
export async function mapFilesUnder(dir: string): Promise<string[]> {
	const entries = await readdir(dir, { recursive: true, withFileTypes: true });
	return entries
		.filter((entry) => entry.isFile() && entry.name.endsWith(".map"))
		.map((entry) => join(entry.parentPath, entry.name))
		.sort();
}

/** The Hermes maps among `paths`, read; the rest, and why. */
export async function readHermesMaps(paths: readonly string[]): Promise<HermesFound> {
	const found: HermesFound = { sets: [], paths: [], skipped: [] };
	for (const path of paths) {
		let text: string;
		try {
			text = await readFile(path, "utf8");
		} catch (error) {
			found.skipped.push({ path, reason: "unreadable", detail: (error as Error).message });
			continue;
		}
		const read = hermesSetOf(path, text);
		if ("reason" in read) found.skipped.push(read);
		else {
			found.sets.push(read);
			found.paths.push(path);
		}
	}
	return found;
}

/**
 * The packager map's chunk id, written into the composed map as `chunk_id`:
 * `hermes clone`. The composed map is left as it is where it already names
 * the same chunk. Undefined where the packager map names none.
 */
export async function cloneChunkId(
	minifiedPath: string,
	composedPath: string,
): Promise<string | undefined> {
	const minified = JSON.parse(await readFile(minifiedPath, "utf8")) as unknown;
	if (!isObject(minified)) throw new Error(`${minifiedPath} is not a source map`);
	const chunkId = chunkIdOfMap(minified);
	if (chunkId === undefined) return undefined;
	const composed = JSON.parse(await readFile(composedPath, "utf8")) as unknown;
	if (!isObject(composed)) throw new Error(`${composedPath} is not a source map`);
	if (composed.chunk_id !== chunkId) {
		await writeFile(composedPath, JSON.stringify({ ...composed, chunk_id: chunkId }));
	}
	return chunkId;
}

export interface AppRelease {
	/** The app's bundle identifier or application id: `$app_namespace`. */
	name?: string | undefined;
	/** Its version: `$app_version`. */
	version?: string | undefined;
	/** Its build number: `$app_build`. */
	build?: string | undefined;
}

/**
 * The app's release, as `hermes upload` makes it: named after the app and
 * versioned `version+build`, so its `hash_id` is the one the deployment works
 * out from an event's `$app_namespace`, `$app_version` and `$app_build`.
 * Undefined without a name and a version. Never from git or package.json,
 * which no event of the app's would name.
 */
export function appRelease(
	app: AppRelease,
	root: string,
	env: Env,
): (ReleaseInfo & { complete: boolean }) | undefined {
	const name = nonEmpty(app.name);
	const version = nonEmpty(app.version);
	const build = nonEmpty(app.build);
	if (name === undefined || version === undefined) return undefined;
	const packed = packVersion(version, build) as string;
	const git: GitInfo | undefined = gitInfo(root, env);
	return {
		name,
		version: packed,
		hashId: releaseHashId(name, packed),
		...(git ? { git } : {}),
		complete: build !== undefined,
	};
}
