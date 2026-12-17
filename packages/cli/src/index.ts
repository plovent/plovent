/**
 * `@plovent/cli`: what a build tells a Plovent deployment, its release and
 * the symbol sets that resolve its frames, for `@plovent/vite`'s plugin and
 * `plovent-cli` alike.
 */

export {
	CALL_TIMEOUT_MS,
	call,
	type Deployment,
	DeploymentError,
	refused,
	resolveRelease,
	type SymbolSet,
	type UploadSummary,
	uploadSymbolSets,
} from "./api.ts";
export { type CliIo, run } from "./cli.ts";
export {
	chunkIdOf,
	createChunkIdComment,
	createChunkIdSnippet,
	createStableChunkId,
} from "./chunk-ids.ts";
export { type Env, parseDotenv, ploventEnv, readEnvFile } from "./env.ts";
export {
	type AppRelease,
	appRelease,
	chunkIdOfMap,
	cloneChunkId,
	type HermesFound,
	type HermesSkip,
	hermesSetOf,
	mapFilesUnder,
	readHermesMaps,
} from "./hermes.ts";
export { type PlistRelease, PlistError, plistRelease } from "./plist.ts";
export {
	type GitInfo,
	gitInfo,
	packVersion,
	type ReleaseInfo,
	type ReleaseOptions,
	releaseHashId,
	releaseInfo,
	stripCredentials,
} from "./release.ts";
export {
	COMPRESSES,
	encodeHermesMap,
	encodeSourceAndMap,
	MAX_SOURCE_AND_MAP_BYTES,
} from "./symbol-data.ts";
