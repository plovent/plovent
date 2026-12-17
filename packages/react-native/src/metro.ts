/**
 * `@plovent/react-native/metro`: Expo's Metro config with the chunk id an
 * app's errors are resolved by. Expo gives each release bundle a debug id
 * (a UUID of its code) and writes it into the bundle's source map as
 * `debugId`; Hermes bytecode keeps no comment, so the bundle is given a
 * first module that records the id at run time in `_ploventChunkIds`, keyed
 * by its own stack, as the browser's chunks record theirs
 * (`@plovent/cli`'s `createChunkIdSnippet`). The client reads the id from
 * there and sends it with each frame; `plovent-cli hermes upload` uploads the
 * map under the same id.
 *
 * The approach is posthog-react-native's and Sentry's before it
 * (`posthogMetroSerializer.ts` and `metroconfig.ts` in posthog-js, MIT,
 * derived from getsentry/sentry-react-native, MIT): Expo's
 * `unstable_beforeAssetSerializationPlugins`, which hands each asset's first
 * modules and its debug id to a plugin before the bundle and its map are
 * written, so both carry the module. A web bundle is left as it is, as
 * theirs are, and so is a development one, which Expo gives no debug id.
 */

import { createRequire } from "node:module";
import { join } from "node:path";
import { createChunkIdSnippet } from "@plovent/cli";

/** The module Plovent adds, by its path in the graph and the map's `sources`. */
export const CHUNK_ID_MODULE_PATH = "__plovent_chunk_id__";
const PRELUDE_MODULE_PATH = "__prelude__";

/** A Metro module, as much of one as a plugin reads and writes. */
export interface MetroModule {
	readonly path: string;
	readonly [key: string]: unknown;
}

/** What Expo hands each plugin. */
export interface BeforeAssetSerialization {
	readonly graph: { readonly transformOptions?: { readonly platform?: string | null } };
	readonly premodules: readonly MetroModule[];
	readonly debugId?: string | undefined;
}

export type BeforeAssetSerializationPlugin = (input: BeforeAssetSerialization) => MetroModule[];

/** Metro's set of inverse dependencies, `CountingSet`, from Expo's own Metro where it is there. */
function countingSet(): Set<string> {
	const require = createRequire(import.meta.url);
	for (const from of ["expo/package.json", "@expo/metro-config/package.json"]) {
		try {
			const expoRequire = createRequire(require.resolve(from, { paths: [process.cwd()] }));
			const CountingSet = (
				expoRequire("@expo/metro/metro/lib/CountingSet") as { default: new () => Set<string> }
			).default;
			return new CountingSet();
		} catch {
			// Not that one: the next, else a Set, which is all a first module's is read as.
		}
	}
	return new Set();
}

/** The module that records `chunkId` in `_ploventChunkIds` as the bundle starts. */
export function chunkIdModule(chunkId: string): MetroModule {
	const code = createChunkIdSnippet(chunkId);
	const lineCount = code.split("\n").length;
	return {
		path: CHUNK_ID_MODULE_PATH,
		dependencies: new Map(),
		inverseDependencies: countingSet(),
		getSource: () => Buffer.from(code),
		output: [{ type: "js/script/virtual", data: { code, lineCount, map: [] } }],
	};
}

/**
 * The bundle's first modules with Plovent's added: after Metro's prelude,
 * which must stay first, as it measures the bundle's start.
 */
export const ploventChunkIdPlugin: BeforeAssetSerializationPlugin = ({
	graph,
	premodules,
	debugId,
}) => {
	if (graph.transformOptions?.platform === "web" || !debugId) return [...premodules];
	if (premodules.some((module) => module.path === CHUNK_ID_MODULE_PATH)) return [...premodules];
	const added = chunkIdModule(debugId);
	const [first, ...rest] = premodules;
	return first?.path === PRELUDE_MODULE_PATH ? [first, added, ...rest] : [added, ...premodules];
};

export interface PloventExpoConfigOptions {
	/** Set `false` to leave Metro as Expo makes it. */
	readonly enabled?: boolean;
	/** Another `getDefaultConfig`, where the app wraps Expo's own. */
	readonly getDefaultConfig?: (projectRoot: string, options?: Record<string, unknown>) => unknown;
	/** Expo's own plugins, run before Plovent's. */
	readonly unstable_beforeAssetSerializationPlugins?: readonly BeforeAssetSerializationPlugin[];
	readonly [option: string]: unknown;
}

/**
 * Expo's Metro config, `getDefaultConfig(projectRoot, options)`, with
 * Plovent's chunk id in every native release bundle. In `metro.config.js`:
 *
 *     const { getPloventExpoConfig } = require("@plovent/react-native/metro");
 *     module.exports = getPloventExpoConfig(__dirname);
 */
export function getPloventExpoConfig<Config = unknown>(
	projectRoot: string,
	options: PloventExpoConfigOptions = {},
): Config {
	const { enabled = true, getDefaultConfig: given, ...rest } = options;
	const getDefaultConfig =
		given ??
		(
			createRequire(join(projectRoot, "package.json"))("expo/metro-config") as {
				getDefaultConfig: (projectRoot: string, options?: Record<string, unknown>) => unknown;
			}
		).getDefaultConfig;
	if (!enabled) return getDefaultConfig(projectRoot, rest) as Config;
	return getDefaultConfig(projectRoot, {
		...rest,
		unstable_beforeAssetSerializationPlugins: [
			...(options.unstable_beforeAssetSerializationPlugins ?? []),
			ploventChunkIdPlugin,
		],
	}) as Config;
}
