/**
 * What the plugin's tests check of a built site: the chunks as the browser
 * gets them, their snippets run as the browser runs them, and an exception
 * from one processed by Plovent's own error tracking, sent as posthog-js
 * sends one (frames with their chunk ids, the page's release as
 * `$release_id`), against what the build uploaded.
 */

import { readFile } from "node:fs/promises";
import { basename, join } from "node:path";
import { createContext, Script } from "node:vm";
import {
	frameCache,
	processExceptions,
	readSourceAndMap,
	SymbolCaches,
	symbolResolver,
} from "@plovent/error-tracking";
import { chunkIdOf } from "../chunk-ids.ts";
import type { TestDeployment } from "./deployment.ts";

export interface BuiltChunk {
	/** Relative to the client's output. */
	file: string;
	code: string;
	chunkId: string | undefined;
	/**
	 * The first line, where the snippet is: the chunk's first, or its second
	 * where Vite put its preload prelude first. A chunk whose dynamic imports
	 * have dependencies to preload starts with `const __vite__mapDeps=…`,
	 * which Vite adds after the plugins' banners, mapping it as it does.
	 */
	firstLine: string;
}

/** Vite's preload prelude, which it puts before everything in a chunk whose dynamic imports have dependencies. */
const VITE_PRELUDE = "const __vite__mapDeps=";

/**
 * Whether a built file is no chunk of code, only another's export passed on:
 * `import{o as e}from"./index-….js";export{e as FlagsRemote};`, or as Rolldown
 * writes it since 1.3, `export{o as FlagsRemote}from"./index-….js";`. A client that
 * takes `flags` from `@plovent/browser/flags` carries what asks `/flags` in
 * its own file, and the import that would load that half on demand, as
 * `@plovent/browser/on-demand`'s `flags` does, still names a file: this one,
 * which no page then loads. A bundler writes it no map, so the plugin gives it
 * no chunk id and has nothing of it to upload.
 */
export const passesOn = (code: string): boolean =>
	code.length < 256 &&
	/(?:import\{\w+ as \w+\}from"[^"]+";export\{\w+ as FlagsRemote\}|export\{\w+ as FlagsRemote\}from"[^"]+");?\s*$/u.test(
		code,
	);

/** The client's chunks, each with code of its own: not a file that only passes an export on (`passesOn`). */
export async function clientChunks(dir: string, files: string[]): Promise<BuiltChunk[]> {
	const out: BuiltChunk[] = [];
	for (const file of files.filter((name) => /\.m?js$/u.test(name))) {
		const code = await readFile(join(dir, file), "utf8");
		if (passesOn(code)) continue;
		const [first = "", second = ""] = code.split("\n", 2);
		out.push({
			file,
			code,
			chunkId: chunkIdOf(code),
			firstLine: first.startsWith(VITE_PRELUDE) ? second : first,
		});
	}
	return out;
}

/** The snippet run as a page runs it, loaded from `url`: what it leaves on the global. */
export function runSnippet(snippet: string, url: string) {
	const sandbox: Record<string, unknown> = createContext({});
	new Script(snippet, { filename: url }).runInContext(sandbox);
	return {
		chunkIds: sandbox._ploventChunkIds as Record<string, string> | undefined,
		releaseId: sandbox._ploventReleaseId as string | undefined,
	};
}

/** What autocapture's, heatmaps' and dead clicks' small entries keep of remote config, which starts them. */
export const CLICKS_ENTRIES = [
	"$autocapture_disabled_server_side",
	"$heatmaps_enabled_server_side",
	"$dead_clicks_enabled_server_side",
] as const;
/** What only their work sends, which loads once each is on: copied text, the points, swipes that changed nothing. */
export const CLICKS_WORK = ["$copy_autocapture", "$heatmap_data", "$dead_swipe"] as const;

/**
 * The chunks holding `marker`, and, where one does, whether a page loads it
 * only on demand: the chunks importing it statically, which should be none,
 * and whether another names it, as a dynamic import does.
 */
export function lazyChunk(chunks: BuiltChunk[], marker: string) {
	const holding = chunks.filter((chunk) => chunk.code.includes(marker));
	const [chunk] = holding;
	if (!chunk || holding.length > 1) return { holding: holding.map((one) => one.file) };
	const name = basename(chunk.file);
	const quoted = name.replace(/[.*+?^${}()|[\]\\]/gu, "\\$&");
	const statically = new RegExp(`(?:from|import)\\s*["'][^"']*${quoted}["']`, "u");
	const others = chunks.filter((one) => one !== chunk);
	return {
		holding: [chunk.file],
		importedStatically: others.filter((one) => statically.test(one.code)).map((one) => one.file),
		named: others.some((one) => one.code.includes(name)),
	};
}

/** Where `needle` first is in `code`: its line, 1-based, and column, 0-based. */
export function positionOf(code: string, needle: string) {
	const at = code.indexOf(needle);
	if (at === -1) throw new Error(`${needle} is not in the chunk`);
	const before = code.slice(0, at);
	const line = before.split("\n").length;
	const column = at - (before.lastIndexOf("\n") + 1);
	return { line, column };
}

/** What the deployment holds for a chunk id: the set's row and its bytes, read. */
export function uploaded(deployment: TestDeployment, chunkId: string) {
	const row = deployment.issues.symbols.sets().find((set) => set.ref === chunkId);
	const bytes = row?.storage_key ? deployment.objects.get(row.storage_key) : undefined;
	return { row, contents: bytes ? readSourceAndMap(bytes) : undefined };
}

/**
 * An exception thrown at `needle` in `chunk`, sent as posthog-js sends one:
 * its frame named by the chunk's URL and chunk id, and the release the page
 * pinned as `$release_id`. Processed by Plovent's error tracking against the
 * deployment's uploads.
 */
export async function processThrow(
	deployment: TestDeployment,
	chunk: BuiltChunk,
	url: string,
	needle: string,
	releaseId: string | undefined,
) {
	const { line, column } = positionOf(chunk.code, needle);
	const now = Date.now();
	const store = deployment.issues;
	const [one] = await processExceptions(
		[
			{
				uuid: "0192d0a8-0000-7000-8000-00000000f00d",
				timestamp: now,
				properties: {
					$exception_list: [
						{
							type: "Error",
							value: "plovent-fixture-boom: clicked",
							mechanism: { handled: false, synthetic: false },
							stacktrace: {
								type: "raw",
								frames: [
									{
										platform: "web:javascript",
										filename: url,
										function: "e",
										lineno: line,
										// A browser's column is 1-based.
										colno: column + 1,
										...(chunk.chunkId ? { chunk_id: chunk.chunkId } : {}),
										in_app: true,
									},
								],
							},
						},
					],
					...(releaseId ? { $release_id: releaseId } : {}),
				},
			},
		],
		{
			rules: [],
			resolver: symbolResolver({ store, bucket: deployment.symbols, now: () => now }),
			link: (items) => store.link(items, now),
			now,
			frames: frameCache(store, new SymbolCaches(), () => now),
		},
	);
	return one as { kind: string; properties: Record<string, unknown> };
}

/** The first frame of a processed exception. */
export function firstFrame(properties: Record<string, unknown>): Record<string, unknown> {
	const list = properties.$exception_list as Array<{ stacktrace?: { frames?: unknown[] } }>;
	return (list[0]?.stacktrace?.frames?.[0] ?? {}) as Record<string, unknown>;
}
