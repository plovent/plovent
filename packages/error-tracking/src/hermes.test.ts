/**
 * React Native's frames resolved through their composed Hermes maps, held to
 * the tests of what `hermesmap.ts` ports: rust-sourcemap 9.3.2's
 * `tests/test_hermes.rs`, and cymbal's (`langs/hermes.rs` and
 * `symbol_store/hermesmap.rs` at PostHog `91bf421`), with their fixtures in
 * `fixtures/sourcemaps/` byte for byte: `rust-sourcemap/react-native-*` and
 * `cymbal/hermes`, whose stack was thrown by a release build's bytecode and
 * whose `final_stack.txt` is Metro's own symbolication of it.
 */

import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import {
	type Frame,
	PENDING_FAILURE,
	readRawFrame,
	resolveFrame,
	type SourceMapResolver,
} from "./frames.ts";
import { decodeHermesMap, hermesScope, hermesToken, sourceViewLines } from "./hermesmap.ts";
import { processExceptions } from "./process.ts";
import { mobileReleaseHashId } from "./release.ts";
import { frameCache, type SymbolBucket, SymbolCaches, symbolResolver } from "./resolver.ts";
import { lookupToken, SourceMapError } from "./sourcemap.ts";
import { memoryIssueStore } from "./store.ts";
import type { StoredRelease } from "./symbolstore.ts";
import {
	readHermesMap,
	readSourceAndMap,
	symbolDataType,
	writeHermesMap,
	writeSourceAndMap,
} from "./symboldata.ts";

const fixture = (name: string) =>
	readFileSync(new URL(`./fixtures/sourcemaps/${name}`, import.meta.url).pathname, "utf8");

const NOW = Date.parse("2026-12-17T12:00:00Z");

/** A token's `to_tuple`: its source, 0-based line and column, and its name. */
const tuple = (map: ReturnType<typeof decodeHermesMap>, token: number) => [
	map.map.sources[map.map.srcId[token] as number],
	map.map.srcLine[token],
	map.map.srcCol[token],
];

describe("rust-sourcemap `tests/test_hermes.rs`", () => {
	it("test_react_native_hermes", () => {
		const map = decodeHermesMap(fixture("rust-sourcemap/react-native-hermes/output.map"));
		//    at foo (address at unknown:1:11939)
		expect(tuple(map, hermesToken(map, 11939))).toEqual(["module.js", 1, 10]);
		expect(hermesScope(map, hermesToken(map, 11939))).toBe("foo");
		// at anonymous (address at unknown:1:11857)
		expect(tuple(map, hermesToken(map, 11857))).toEqual(["input.js", 2, 0]);
		expect(hermesScope(map, hermesToken(map, 11857))).toBe("<global>");
		expect(tuple(map, hermesToken(map, 11947))).toEqual(["module.js", 1, 4]);
		expect(hermesScope(map, hermesToken(map, 11947))).toBe("foo");
	});

	it("test_react_native_metro", () => {
		// Metro's own map, before Hermes: its scopes read the same, line by line.
		const map = decodeHermesMap(fixture("rust-sourcemap/react-native-metro/output.js.map"));
		//    at foo (output.js:1289:11)
		const foo = lookupToken(map.map, 1288, 10);
		expect(tuple(map, foo)).toEqual(["module.js", 1, 10]);
		expect(hermesScope(map, foo)).toBe("foo");
		// at output.js:1280:19
		const global = lookupToken(map.map, 1279, 18);
		expect(tuple(map, global)).toEqual(["input.js", 2, 0]);
		expect(hermesScope(map, global)).toBe("<global>");
	});
});

describe("cymbal `symbol_store/hermesmap.rs`", () => {
	it("parses_offsets_only_map_for_location_resolution", () => {
		const map = decodeHermesMap(fixture("cymbal/hermes/hermes_example.map"));
		expect(map.functionMaps).toBeNull();
		const token = hermesToken(map, 1000);
		expect(tuple(map, token)).toEqual(["./build/android/index.android.bundle", 49, 26]);
		expect(hermesScope(map, token)).toBeUndefined();
	});

	it("rejects_regular_map_without_hermes_marker", () => {
		expect(() =>
			decodeHermesMap('{"version":3,"sources":["index.js"],"names":[],"mappings":"AAAA"}'),
		).toThrow(new SourceMapError("encountered incompatible sourcemap format"));
	});

	it("takes the marker with any value, and refuses an index map", () => {
		const marked = decodeHermesMap(
			'{"version":3,"sources":["a.js"],"names":[],"mappings":"AAAA","x_hermes_function_offsets":null}',
		);
		expect(marked.functionMaps).toBeNull();
		expect(() =>
			decodeHermesMap(
				'{"version":3,"sections":[{"offset":{"line":0,"column":0},"map":{"version":3,"sources":["a.js"],"names":[],"mappings":"AAAA","x_facebook_sources":[null]}}]}',
			),
		).toThrow("encountered incompatible sourcemap format");
	});

	it("refuses Metro's scopes in a shape serde refuses", () => {
		expect(() =>
			decodeHermesMap(
				'{"version":3,"sources":["a.js"],"names":[],"mappings":"AAAA","x_facebook_sources":[[{"names":["<global>"]}]]}',
			),
		).toThrow("bad json: missing field `mappings`");
	});

	it("leaves a source whose function map does not read without one, as `decode_hermes`", () => {
		const map = decodeHermesMap(
			'{"version":3,"sources":["a.js","b.js"],"names":[],"mappings":"AAAA,CCAA","x_facebook_sources":[[{"names":["<global>","f"],"mappings":"AAA,ECC"}],[{"names":["g"],"mappings":"!"}]]}',
		);
		expect(map.functionMaps?.[0]).toEqual({
			names: ["<global>", "f"],
			lines: [1, 2],
			columns: [0, 2],
			nameIds: [0, 1],
		});
		expect(map.functionMaps?.[1]).toBeNull();
		expect(hermesScope(map, hermesToken(map, 1))).toBeUndefined();
	});
});

describe("rust-sourcemap's `SourceView` lines", () => {
	it("splits at \\r\\n, \\n or a lone \\r, an empty line after a final break", () => {
		expect(sourceViewLines("")).toEqual([""]);
		expect(sourceViewLines("a\nb")).toEqual(["a", "b"]);
		expect(sourceViewLines("a\r\nb\rc\n")).toEqual(["a", "b", "c", ""]);
	});
});

describe("Hermes symbol sets (`posthog-symbol-data`'s `HermesMap`)", () => {
	it("read back as written, and refused as another type", () => {
		const text = fixture("cymbal/hermes/hermes_example.map");
		const bytes = writeHermesMap(text);
		expect(symbolDataType(bytes)).toBe(3);
		expect(readHermesMap(bytes)).toBe(text);
		expect(() => readSourceAndMap(bytes)).toThrow("Invalid data type: 3 expected SourceAndMap");
		const js = writeSourceAndMap({ minifiedSource: "a", sourcemap: "{}" });
		expect(() => readHermesMap(js)).toThrow("Invalid data type: 2 expected HermesMap");
		expect(() => readHermesMap(bytes, 10)).toThrow(
			`Data too long, expected 10, got ${new TextEncoder().encode(text).length}`,
		);
	});
});

// ---------------------------------------------------------------------------
// Frames, as cymbal's `langs/hermes.rs` resolves them.

function bucket() {
	const objects = new Map<string, Uint8Array>();
	const symbols: SymbolBucket = {
		get: async (key) => {
			const found = objects.get(key);
			return found ? { size: found.length, read: async () => found } : null;
		},
		put: async (key, data) => {
			objects.set(key, data);
		},
		delete: async (key) => {
			objects.delete(key);
		},
	};
	return { objects, symbols };
}

/** A project with `bytes` uploaded under `chunkId`, and a resolver over it. */
function uploaded(chunkId: string, bytes?: Uint8Array) {
	const store = memoryIssueStore();
	const r2 = bucket();
	if (bytes) {
		store.symbols.putSet({
			id: "0192d0a8-0000-7000-8000-0000000000a1",
			ref: chunkId,
			storage_key: `symbolsets/${chunkId}`,
			content_hash: "hash",
			failure_reason: null,
			release_id: null,
			created_at: NOW,
			last_used: NOW,
			upload_token: null,
			upload_expires: null,
			upload_length: null,
			download_token: null,
			download_expires: null,
		});
		r2.objects.set(`symbolsets/${chunkId}`, bytes);
	}
	const resolver = (caches = new SymbolCaches()) =>
		symbolResolver({ store, bucket: r2.symbols, caches, now: () => NOW });
	return { store, r2, resolver };
}

const hermesFrame = (fields: Record<string, unknown>) =>
	readRawFrame({ platform: "hermes", filename: "index.android.bundle", ...fields });

async function resolved(raw: Record<string, unknown>, resolver: SourceMapResolver) {
	const [one] = await resolveFrame(hermesFrame(raw), resolver);
	return one as { frame: Frame; context?: unknown };
}

/** cymbal's `raw_stack.txt`: each frame's name and bytecode offset. */
const RAW_STACK = [
	...fixture("cymbal/hermes/raw_stack.txt").matchAll(
		/at\s+(\S+)\s+\(address at\s+[^:]+:(\d+):(\d+)\)/gu,
	),
].map((found) => ({ name: found[1] as string, offset: Number(found[3]) }));

/** Metro's symbolication of it, `final_stack.txt`: each frame's file and line. */
const FINAL_STACK = [
	...fixture("cymbal/hermes/final_stack.txt").matchAll(
		/at\s+\S+\s+\(address at\s+(\S+?):(\w+):\w+\)/gu,
	),
].map((found) => ({ file: found[1] as string, line: found[2] as string }));

describe("cymbal `langs/hermes.rs`", () => {
	it("test_hermes_resolution: a release build's stack, its names and lines Metro's", async () => {
		const { resolver } = uploaded(
			"rn-chunk",
			writeHermesMap(fixture("cymbal/hermes/composed_example.map")),
		);
		const one = resolver();
		const names = [];
		expect(RAW_STACK).toHaveLength(7);
		for (const [i, { name, offset }] of RAW_STACK.entries()) {
			const { frame } = await resolved({ function: name, colno: offset, chunkId: "rn-chunk" }, one);
			expect(frame.resolved).toBe(true);
			expect(frame).not.toHaveProperty("resolve_failure");
			names.push(frame.resolved_name ?? null);
			const expected = FINAL_STACK[i] as { file: string; line: string };
			if (expected.file === "null") {
				expect(frame).not.toHaveProperty("source");
			} else {
				expect(frame.source).toBe(expected.file);
				expect(frame.line).toBe(Number(expected.line));
				expect(frame.in_app).toBe(!expected.file.includes("node_modules"));
			}
		}
		expect(names).toEqual([
			"c",
			"b",
			"a",
			"loadModuleImplementation",
			"guardedLoadModule",
			"metroRequire",
			null,
		]);
	});

	it("carries the original lines around a frame, from the map's own copy of its source", async () => {
		const { resolver } = uploaded(
			"rn-chunk",
			writeHermesMap(fixture("cymbal/hermes/composed_example.map")),
		);
		const first = RAW_STACK[0] as { name: string; offset: number };
		const { frame, context } = await resolved(
			{ function: first.name, colno: first.offset, chunkId: "rn-chunk" },
			resolver(),
		);
		expect(frame.source).toMatch(/mini-entry\.js$/u);
		expect(context).toMatchObject({ line: { number: 1 } });
	});

	it("test_offsets_only_hermes_resolution", async () => {
		const { resolver } = uploaded(
			"test-chunk",
			writeHermesMap(fixture("cymbal/hermes/hermes_example.map")),
		);
		const { frame } = await resolved(
			{ function: "anonymous", colno: 1000, chunkId: "test-chunk" },
			resolver(),
		);
		expect(frame).toMatchObject({
			resolved: true,
			source: "./build/android/index.android.bundle",
			line: 50,
			column: 27,
			mangled_name: "anonymous",
		});
		expect(frame).not.toHaveProperty("resolved_name");
		expect(frame).not.toHaveProperty("resolve_failure");
	});

	it("fails on line 1 without a chunk id, without its map, and past the map's first token", async () => {
		const none = uploaded("other");
		expect(
			(await resolved({ function: "onPress", colno: 11940 }, none.resolver())).frame,
		).toMatchObject({
			line: 1,
			column: 11940,
			source: "index.android.bundle",
			resolved: false,
			resolve_failure: "No chunk id sent with frame",
		});
		expect(
			(await resolved({ function: "onPress", colno: 11940, chunkId: "rn-1" }, none.resolver()))
				.frame.resolve_failure,
		).toBe("No sourcemap uploaded for chunk id: rn-1");
		const early = uploaded(
			"rn-2",
			writeHermesMap(
				'{"version":3,"sources":["a.js"],"names":[],"mappings":"KAAA","x_hermes_function_offsets":{}}',
			),
		);
		expect(
			(await resolved({ function: "f", colno: 3, chunkId: "rn-2" }, early.resolver())).frame
				.resolve_failure,
		).toBe("No token for column 3 on chunk rn-2");
	});

	it("says why a map did not read, in `HermesError`'s words", async () => {
		const js = uploaded("rn-3", writeSourceAndMap({ minifiedSource: "a", sourcemap: "{}" }));
		expect(
			(await resolved({ function: "f", colno: 3, chunkId: "rn-3" }, js.resolver())).frame
				.resolve_failure,
		).toBe("Data error: Invalid data type: 2 expected HermesMap");
		const plain = uploaded(
			"rn-4",
			writeHermesMap('{"version":3,"sources":["a.js"],"names":[],"mappings":"AAAA"}'),
		);
		expect(
			(await resolved({ function: "f", colno: 3, chunkId: "rn-4" }, plain.resolver())).frame
				.resolve_failure,
		).toBe("Invalid map: encountered incompatible sourcemap format");
	});

	it("passes a frame with no offset through as unminified, once its map reads", async () => {
		const { resolver } = uploaded(
			"rn-5",
			writeHermesMap(fixture("cymbal/hermes/hermes_example.map")),
		);
		const { frame } = await resolved({ function: "nativeCall", chunkId: "rn-5" }, resolver());
		expect(frame).toMatchObject({
			mangled_name: "nativeCall",
			resolved_name: "nativeCall",
			source: "index.android.bundle",
			resolved: true,
		});
		expect(frame).not.toHaveProperty("line");
		const anonymous = await resolved(
			{ function: "f", filename: "<anonymous>", chunkId: "rn-5", in_app: true },
			resolver(),
		);
		expect(anonymous.frame.in_app).toBe(false);
	});

	it("keeps a map parsed in the isolate, apart from a JavaScript set under the same chunk id", async () => {
		const { r2, resolver } = uploaded(
			"rn-6",
			writeHermesMap(fixture("cymbal/hermes/hermes_example.map")),
		);
		const caches = new SymbolCaches();
		await resolved({ function: "f", colno: 1000, chunkId: "rn-6" }, resolver(caches));
		r2.objects.clear();
		const again = await resolved({ function: "f", colno: 1000, chunkId: "rn-6" }, resolver(caches));
		expect(again.frame.line).toBe(50);
		// Read as a JavaScript set, the same chunk id finds nothing kept for it.
		expect(await resolver(caches).resolve({ chunkId: "rn-6" }, 0, 1000)).toEqual({
			kind: "other",
			message: "No sourcemap uploaded for chunk id: rn-6",
		});
	});

	it("leaves a frame minified, saying so, when its map is still loading past the budget", async () => {
		const { store, r2 } = uploaded(
			"rn-7",
			writeHermesMap(fixture("cymbal/hermes/hermes_example.map")),
		);
		const slow: SymbolBucket = {
			...r2.symbols,
			get: async (key) => {
				await new Promise((settle) => setTimeout(settle, 50));
				return r2.symbols.get(key);
			},
		};
		const later: Promise<unknown>[] = [];
		const caches = new SymbolCaches();
		const resolver = symbolResolver({
			store,
			bucket: slow,
			caches,
			now: () => NOW,
			budget: { ms: 0, later: (work) => later.push(work) },
		});
		const { frame } = await resolved({ function: "f", colno: 1000, chunkId: "rn-7" }, resolver);
		expect(frame.resolve_failure).toBe(`${PENDING_FAILURE}rn-7`);
		await Promise.all(later);
		expect(caches.hermesSet("hermes:rn-7", NOW)).toBeDefined();
	});
});

describe("their events", () => {
	it("group into one issue, resolved, an occurrence after the map was uploaded", async () => {
		const { resolver } = uploaded(
			"rn-chunk",
			writeHermesMap(fixture("cymbal/hermes/composed_example.map")),
		);
		const store = memoryIssueStore();
		const frames = RAW_STACK.map(({ name, offset }) => ({
			platform: "hermes",
			filename: "index.android.bundle",
			function: name,
			colno: offset,
			chunkId: "rn-chunk",
			in_app: true,
		}));
		const [one] = await processExceptions(
			[
				{
					uuid: "0192d0a8-0000-7000-8000-0000000000e1",
					timestamp: NOW,
					properties: {
						$exception_list: [
							{
								type: "Error",
								value: "kaboom from Hermes",
								stacktrace: { type: "raw", frames },
							},
						],
					},
				},
			],
			{ rules: [], resolver: resolver(), link: (items) => store.link(items, NOW), now: NOW },
		);
		expect(one?.kind).toBe("processed");
		const stack = (
			one as unknown as {
				properties: { $exception_list: Array<{ stacktrace: { frames: Frame[] } }> };
			}
		).properties.$exception_list[0]?.stacktrace.frames;
		expect(stack?.map((frame) => frame.resolved_name ?? null)).toEqual([
			"c",
			"b",
			"a",
			"loadModuleImplementation",
			"guardedLoadModule",
			"metroRequire",
			null,
		]);
		expect(stack?.every((frame) => frame.resolved)).toBe(true);
	});

	it("name their release: the one their chunk's map was uploaded with, else the app's build", async () => {
		const map = writeHermesMap(fixture("cymbal/hermes/composed_example.map"));
		const frames = RAW_STACK.slice(0, 2).map(({ name, offset }) => ({
			platform: "hermes",
			filename: "index.android.bundle",
			function: name,
			colno: offset,
			chunkId: "rn-chunk",
		}));
		async function processed(
			properties: Record<string, unknown>,
			release: (store: ReturnType<typeof memoryIssueStore>) => Promise<StoredRelease>,
			bound: boolean,
		) {
			const store = memoryIssueStore();
			const r2 = bucket();
			const made = await release(store);
			store.symbols.putSet({
				id: "0192d0a8-0000-7000-8000-0000000000a2",
				ref: "rn-chunk",
				storage_key: "symbolsets/rn-chunk",
				content_hash: "hash",
				failure_reason: null,
				release_id: bound ? made.id : null,
				created_at: NOW,
				last_used: NOW,
				upload_token: null,
				upload_expires: null,
				upload_length: null,
				download_token: null,
				download_expires: null,
			});
			r2.objects.set("symbolsets/rn-chunk", map);
			const caches = new SymbolCaches();
			const [one] = await processExceptions(
				[
					{
						uuid: "0192d0a8-0000-7000-8000-0000000000e2",
						timestamp: NOW,
						properties: {
							$exception_list: [
								{ type: "Error", value: "kaboom", stacktrace: { type: "raw", frames } },
							],
							...properties,
						},
					},
				],
				{
					rules: [],
					resolver: symbolResolver({ store, bucket: r2.symbols, caches, now: () => NOW }),
					link: (items) => store.link(items, NOW),
					now: NOW,
					frames: frameCache(store, caches, () => NOW),
				},
			);
			return (one as { properties: Record<string, unknown> }).properties;
		}

		const viaUpload = await processed(
			{},
			async (store) =>
				(await store.createRelease(
					{ version: "1.4.0+42", project: "com.example.app" },
					NOW,
				)) as StoredRelease,
			true,
		);
		expect(viaUpload.$exception_release).toMatchObject({
			version: "1.4.0+42",
			project: "com.example.app",
		});
		expect([viaUpload.$app_namespace, viaUpload.$app_version, viaUpload.$app_build]).toEqual([
			"com.example.app",
			"1.4.0",
			"42",
		]);

		const viaBuild = await processed(
			{ $app_namespace: "com.example.app", $app_version: "1.4.0", $app_build: 42 },
			async (store) =>
				(await store.createRelease(
					{
						version: "1.4.0+42",
						project: "com.example.app",
						hash_id: await mobileReleaseHashId("com.example.app", "1.4.0", "42"),
					},
					NOW,
				)) as StoredRelease,
			false,
		);
		expect(viaBuild.$exception_release).toMatchObject({ version: "1.4.0+42" });
	});
});
