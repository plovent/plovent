/**
 * Symbol sets found, fetched, saved and failed as cymbal's saving layer does
 * it, held to its tests (`symbol_store/saving.rs` at `6e7cc9f`), with the
 * issue store and R2 in memory and a server in memory. And frames kept: a
 * second batch reads what the first resolved.
 */

import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import type { FetchContext } from "./fetcher.ts";
import { PENDING_FAILURE, rawFrameHash, readRawFrame } from "./frames.ts";
import { sourceMapHosts } from "./hosts.ts";
import { pendingTranslator } from "./pending.ts";
import { processExceptions } from "./process.ts";
import { exceptionProcessor } from "./processor.ts";
import {
	frameCache,
	SYMBOL_SET_TTL_MS,
	type SymbolBucket,
	SymbolCaches,
	symbolResolver,
} from "./resolver.ts";
import { buildSourceMapCache } from "./smcache.ts";
import { memoryIssueStore } from "./store.ts";
import { writeSourceAndMap } from "./symboldata.ts";

const fixture = (name: string) =>
	readFileSync(new URL(`./fixtures/sourcemaps/${name}`, import.meta.url).pathname, "utf8");

const SOURCE = fixture("js-source-scopes/simple/minified.js");
const MAP = fixture("js-source-scopes/simple/minified.js.map");
const URL_ = "https://cdn.example.com/static/chunk.js";
const NOW = Date.parse("2026-10-02T12:00:00Z");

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

function server(routes: Record<string, { status?: number; body?: string }>) {
	const hits: string[] = [];
	const fetch: FetchContext = {
		fetch: async (request) => {
			hits.push(`${request.method} ${request.url}`);
			const route = routes[`${request.method} ${request.url}`];
			return route
				? new Response(route.body ?? "", { status: route.status ?? 200 })
				: new Response("", { status: 404 });
		},
	};
	return { hits, fetch };
}

const scriptAndMap = {
	[`GET ${URL_}`]: { body: `${SOURCE}\n//# sourceMappingURL=chunk.js.map\n` },
	[`GET ${URL_}.map`]: { body: MAP },
};

function setup(routes: Record<string, { status?: number; body?: string }> = scriptAndMap) {
	const store = memoryIssueStore();
	const r2 = bucket();
	const web = server(routes);
	const resolverOf = (caches = new SymbolCaches()) =>
		symbolResolver({ store, bucket: r2.symbols, fetch: web.fetch, caches, now: () => NOW });
	return { store, r2, web, resolverOf };
}

describe("the saving layer (`saving.rs`)", () => {
	it("test_successful_lookup: fetched once, saved, then read from R2", async () => {
		const { store, r2, web, resolverOf } = setup();
		const first = await resolverOf().resolve({ url: URL_ }, 0, 10);
		expect(first).toMatchObject({ line: 1, column: 9, scope: { kind: "named", name: "abcd" } });
		expect(web.hits).toEqual([`GET ${URL_}`, `GET ${URL_}.map`]);
		const [row] = store.symbols.sets();
		expect(row).toMatchObject({ ref: URL_, failure_reason: null });
		expect(row?.storage_key).toMatch(/^symbolsets\//u);
		expect(r2.objects.get(row?.storage_key as string)).toEqual(
			writeSourceAndMap({
				minifiedSource: `${SOURCE}\n//# sourceMappingURL=chunk.js.map\n`,
				sourcemap: MAP,
			}),
		);
		// A new isolate: no fetch, the saved set read.
		expect(await resolverOf().resolve({ url: URL_ }, 0, 10)).toMatchObject({ line: 1 });
		expect(web.hits).toHaveLength(2);
	});

	it("test_symbol_set_404_handling: the failure is kept, and not fetched again for a day", async () => {
		const { store, web, resolverOf } = setup({ [`GET ${URL_}`]: { status: 404 } });
		const error = {
			kind: "other",
			message: `HTTP error 404 while fetching: HTTP status client error (404 Not Found) for url (${URL_})`,
		};
		expect(await resolverOf().resolve({ url: URL_ }, 0, 10)).toEqual(error);
		expect(await resolverOf().resolve({ url: URL_ }, 0, 10)).toEqual(error);
		expect(web.hits).toHaveLength(1);
		const [row] = store.symbols.sets();
		expect(row).toMatchObject({
			ref: URL_,
			storage_key: null,
			failure_reason: JSON.stringify(error),
		});
		// A day on, tried again.
		store.symbols.putSet({ ...(row as NonNullable<typeof row>), last_used: NOW - 25 * 3_600_000 });
		await resolverOf().resolve({ url: URL_ }, 0, 10);
		expect(web.hits).toHaveLength(2);
	});

	it("a fetch held back by the project's hosts or hour is said on the frame, never kept as a failure", async () => {
		const { store, web } = setup();
		let open = false;
		const guarded = (caches = new SymbolCaches()) =>
			symbolResolver({
				store,
				fetch: {
					...web.fetch,
					guard: {
						refuses: () => (open ? undefined : "cdn.example.com is not ours"),
						take: async () => Number.POSITIVE_INFINITY,
						spent: async () => undefined,
					},
				},
				caches,
				now: () => NOW,
			});
		expect(await guarded().resolve({ url: URL_ }, 0, 10)).toEqual({
			kind: "other",
			message: "Not fetched: cdn.example.com is not ours",
		});
		expect(web.hits).toEqual([]);
		expect(store.symbols.sets()).toEqual([]);
		// Allowed later, as when the project lists the host: fetched, the frame resolved.
		open = true;
		expect(await guarded().resolve({ url: URL_ }, 0, 10)).toMatchObject({ line: 1 });
		expect(web.hits).toHaveLength(2);
	});

	it("test_invalid_sourcemap_handling: a map that does not decode is a kept failure", async () => {
		const { store, web, resolverOf } = setup({
			[`GET ${URL_}`]: scriptAndMap[`GET ${URL_}`],
			[`GET ${URL_}.map`]: { body: "" },
		});
		const first = await resolverOf().resolve({ url: URL_ }, 0, 10);
		expect(first).toMatchObject({
			kind: "other",
			message: expect.stringMatching(/^Invalid source map: bad json/u),
		});
		expect(await resolverOf().resolve({ url: URL_ }, 0, 10)).toEqual(first);
		expect(web.hits).toHaveLength(2);
		expect(store.symbols.sets()[0]?.storage_key).toBeNull();
	});

	it("test_parse_failure_does_not_overwrite_existing_blob", async () => {
		const { store, r2, resolverOf } = setup();
		store.symbols.putSet({
			id: "0192d0a8-0000-7000-8000-000000000001",
			ref: URL_,
			storage_key: "symbolsets/existing",
			content_hash: "fake-hash",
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
		r2.objects.set("symbolsets/existing", new TextEncoder().encode("not a sourcemap"));
		expect(await resolverOf().resolve({ url: URL_ }, 0, 10)).toEqual({
			kind: "other",
			message: "JSDataError: Data too short, expected 26, got 15",
		});
		expect(store.symbols.sets()[0]).toMatchObject({
			storage_key: "symbolsets/existing",
			failure_reason: null,
		});
	});

	it("test_uploaded_chunk_id_data_wins_over_cached_url_failure", async () => {
		const { store, r2, resolverOf } = setup({});
		store.symbols.putSet({
			id: "0192d0a8-0000-7000-8000-000000000002",
			ref: "chunk-1",
			storage_key: "symbolsets/uploaded",
			content_hash: "fake-hash",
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
		r2.objects.set(
			"symbolsets/uploaded",
			writeSourceAndMap({ minifiedSource: SOURCE, sourcemap: MAP }),
		);
		const caches = new SymbolCaches();
		caches.keepFailure(URL_, { kind: "no_sourcemap", url: URL_ }, NOW);
		expect(
			await resolverOf(caches).resolve({ chunkId: "chunk-1", url: URL_ }, 0, 10),
		).toMatchObject({
			scope: { kind: "named", name: "abcd" },
		});
	});

	it("an upload whose bytes are gone: its row goes, and the frame says nothing was uploaded", async () => {
		const { store, resolverOf } = setup({});
		store.symbols.putSet({
			id: "0192d0a8-0000-7000-8000-000000000003",
			ref: "chunk-2",
			storage_key: "symbolsets/missing",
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
		expect(await resolverOf().resolve({ chunkId: "chunk-2" }, 0, 10)).toEqual({
			kind: "other",
			message: "No sourcemap uploaded for chunk id: chunk-2",
		});
		expect(store.symbols.sets()).toEqual([]);
	});

	it("a bare chunk id with nothing uploaded writes no failure; an unfinished upload is no upload", async () => {
		const { store, resolverOf } = setup({});
		store.symbols.putSet({
			id: "0192d0a8-0000-7000-8000-000000000004",
			ref: "pending",
			storage_key: "symbolsets/pending",
			content_hash: null,
			failure_reason: null,
			release_id: null,
			created_at: NOW,
			last_used: null,
			upload_token: null,
			upload_expires: null,
			upload_length: null,
			download_token: null,
			download_expires: null,
		});
		for (const chunk of ["nothing", "pending"]) {
			expect(await resolverOf().resolve({ chunkId: chunk }, 0, 10)).toEqual({
				kind: "other",
				message: `No sourcemap uploaded for chunk id: ${chunk}`,
			});
		}
		expect(store.symbols.sets()).toHaveLength(1);
	});

	it("a script naming an uploaded chunk id is read from the upload: the rescue", async () => {
		const { r2, store, web, resolverOf } = setup({
			[`GET ${URL_}`]: {
				body: `${SOURCE}\n//# sourceMappingURL=chunk.js.map\n//# chunkId=chunk-3\n`,
			},
		});
		store.symbols.putSet({
			id: "0192d0a8-0000-7000-8000-000000000005",
			ref: "chunk-3",
			storage_key: "symbolsets/chunk-3",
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
		r2.objects.set(
			"symbolsets/chunk-3",
			writeSourceAndMap({ minifiedSource: SOURCE, sourcemap: MAP }),
		);
		expect(await resolverOf().resolve({ url: URL_ }, 0, 10)).toMatchObject({ line: 1, column: 9 });
		expect(web.hits).toEqual([`GET ${URL_}`]);
	});
});

describe("the failures' throttle (`test_repeat_failure_only_writes_once_the_throttle_window_passes`)", () => {
	it("writes a repeated failure again only once 12 hours have passed", async () => {
		const store = memoryIssueStore();
		await store.saveSymbolSetFailure(URL_, '{"kind":"no_sourcemap"}', NOW);
		const [first] = store.symbols.sets();
		await store.saveSymbolSetFailure(URL_, '{"kind":"no_sourcemap"}', NOW + 1000);
		expect(store.symbols.sets()).toEqual([first]);
		await store.saveSymbolSetFailure(URL_, '{"kind":"no_sourcemap"}', NOW + 13 * 3_600_000);
		expect(store.symbols.sets()[0]?.last_used).toBe(NOW + 13 * 3_600_000);
		expect(store.symbols.sets()[0]?.id).toBe(first?.id);
	});
});

describe("frames kept (`symbol/local.rs`)", () => {
	const event = {
		$exception_list: [
			{
				type: "Error",
				value: "wat",
				stacktrace: {
					type: "raw",
					frames: [
						{
							platform: "web:javascript",
							filename: URL_,
							function: "t",
							lineno: 1,
							colno: 11,
							in_app: true,
						},
					],
				},
			},
		],
	};

	it("a second batch reads the frames the first resolved, and their set", async () => {
		const { store, web, resolverOf } = setup();
		const run = async () => {
			const caches = new SymbolCaches();
			const resolver = resolverOf(caches);
			const [one] = await processExceptions(
				[{ uuid: "0192d0a8-0000-7000-8000-0000000000a1", timestamp: NOW, properties: event }],
				{
					rules: [],
					resolver,
					link: (items) => store.link(items, NOW),
					now: NOW,
					frames: frameCache(store, caches, () => NOW),
					symbolSetIdOf: resolver.symbolSetIdOf,
				},
			);
			return one;
		};
		const first = await run();
		expect(first).toMatchObject({ kind: "processed" });
		const frames = (
			first as unknown as {
				properties: { $exception_list: Array<{ stacktrace: { frames: unknown[] } }> };
			}
		).properties.$exception_list[0]?.stacktrace.frames;
		expect(frames).toEqual([
			expect.objectContaining({ resolved_name: "abcd", line: 1, column: 9, resolved: true }),
		]);
		const [kept] = [...store.symbols.frameRows.values()];
		expect(kept).toMatchObject({
			part: 0,
			resolved: true,
			symbol_set_id: store.symbols.sets()[0]?.id,
			context: { line: { number: 2, line: "function abcd() {}" } },
		});
		expect(web.hits).toHaveLength(2);
		// A new isolate: the frame is read, nothing fetched or loaded.
		const second = await run();
		const framesOf = (one: unknown) =>
			(one as { properties: { $exception_list: Array<{ stacktrace: unknown }> } }).properties
				.$exception_list[0]?.stacktrace;
		expect(framesOf(second)).toEqual(framesOf(first));
		expect((second as { issueId: string }).issueId).toBe((first as { issueId: string }).issueId);
		expect(web.hits).toHaveLength(2);
	});
});

describe("retention (PostHog's symbol set cleanup)", () => {
	it("deletes sets unused for 30 days, or never used and 30 days old, keeping resolved frames unlinked", async () => {
		const store = memoryIssueStore();
		const day = 24 * 3_600_000;
		const row = (
			ref: string,
			created_at: number,
			last_used: number | null,
			storage_key: string | null,
		) => ({
			id: `0192d0a8-0000-7000-8000-${ref.padStart(12, "0")}`,
			ref,
			storage_key,
			content_hash: storage_key ? "h" : null,
			failure_reason: storage_key ? null : '{"kind":"other","message":"x"}',
			release_id: null,
			created_at,
			last_used,
			upload_token: null,
			upload_expires: null,
			upload_length: null,
			download_token: null,
			download_expires: null,
		});
		store.symbols.putSet(row("1", NOW - 40 * day, NOW - 31 * day, "symbolsets/old"));
		store.symbols.putSet(row("2", NOW - 40 * day, NOW - 29 * day, "symbolsets/used"));
		store.symbols.putSet(row("3", NOW - 31 * day, null, null));
		store.symbols.putSet(row("4", NOW - 29 * day, null, "symbolsets/new"));
		const frame = (raw_id: string, resolved: boolean) => ({
			id: `f-${raw_id}`,
			raw_id,
			part: 0,
			contents: {} as never,
			resolved,
			context: null,
			symbol_set_id: "0192d0a8-0000-7000-8000-000000000001",
			created_at: NOW,
		});
		await store.saveFrames([frame("resolved", true), frame("unresolved", false)]);
		expect(await store.sweepSymbolSets(NOW, 1000)).toEqual(["symbolsets/old"]);
		expect(
			store.symbols
				.sets()
				.map((one) => one.ref)
				.sort(),
		).toEqual(["2", "4"]);
		expect(
			[...store.symbols.frameRows.values()].map((one) => [one.raw_id, one.symbol_set_id]),
		).toEqual([["resolved", null]]);
	});
});

describe("what an isolate keeps from the project's object", () => {
	const raised = (colno: number) => ({
		$exception_list: [
			{
				type: "Error",
				value: "wat",
				stacktrace: {
					type: "raw",
					frames: [
						{
							platform: "web:javascript",
							filename: URL_,
							function: "t",
							lineno: 1,
							colno,
							in_app: true,
						},
					],
				},
			},
		],
	});

	it("asks no symbol set of a script whose map failed lately", async () => {
		const memory = memoryIssueStore();
		let lookups = 0;
		const store = {
			...memory,
			lookupSymbolSets: (refs: string[], now: number) => {
				lookups++;
				return memory.lookupSymbolSets(refs, now);
			},
		};
		const web = server({});
		const caches = new SymbolCaches();
		const run = (colno: number) => {
			const resolver = symbolResolver({ store, fetch: web.fetch, caches, now: () => NOW });
			return processExceptions(
				[{ uuid: crypto.randomUUID(), timestamp: NOW, properties: raised(colno) }],
				{
					rules: [],
					resolver,
					link: (items) => store.link(items, NOW),
					now: NOW,
					frames: frameCache(store, caches, () => NOW),
					symbolSetIdOf: resolver.symbolSetIdOf,
				},
			);
		};
		await run(11);
		expect(lookups).toBe(1);
		// Another frame of the same script, in a later batch of the same isolate.
		await run(12);
		expect(lookups).toBe(1);
		expect(web.hits).toHaveLength(1);
	});

	it("asks a release once a minute, found or not", async () => {
		const memory = memoryIssueStore();
		const asked: string[][] = [];
		const store = {
			...memory,
			prefetch: (
				hashes: string[],
				releases: { ids: string[]; hashes: string[]; refs: string[] },
			) => {
				asked.push(releases.refs);
				return memory.prefetch(hashes, releases);
			},
		};
		const caches = new SymbolCaches();
		let t = NOW;
		const asks = { ids: [], hashes: [], refs: ["chunk-1"] };
		await frameCache(store, caches, () => t).prefetch([], asks);
		const again = frameCache(store, caches, () => t);
		await again.prefetch([], asks);
		expect(asked).toEqual([["chunk-1"]]);
		expect(again.releases()).toEqual({ byId: {}, byHash: {}, byRef: {} });
		t += 61_000;
		await frameCache(store, caches, () => t).prefetch([], asks);
		expect(asked).toEqual([["chunk-1"], ["chunk-1"]]);
	});
});

describe("the batch's symbolication budget (the urgent errors path's G3)", () => {
	const raised = {
		$exception_list: [
			{
				type: "Error",
				value: "wat",
				stacktrace: {
					type: "raw",
					frames: [
						{
							platform: "web:javascript",
							filename: URL_,
							function: "t",
							lineno: 1,
							colno: 11,
							in_app: true,
						},
					],
				},
			},
		],
	};

	it("stores an exception whose map is slow minified, saying so, and resolves the next from the map loaded after", async () => {
		const store = memoryIssueStore();
		const r2 = bucket();
		let open: () => void = () => {};
		const gate = new Promise<void>((settle) => {
			open = settle;
		});
		const web = server(scriptAndMap);
		const slow: FetchContext = {
			fetch: async (request) => {
				if (request.url.endsWith(".map")) await gate;
				return (web.fetch.fetch as NonNullable<FetchContext["fetch"]>)(request);
			},
		};
		const caches = new SymbolCaches();
		const later: Array<Promise<unknown>> = [];
		const run = () => {
			const resolver = symbolResolver({
				store,
				bucket: r2.symbols,
				fetch: slow,
				caches,
				now: () => NOW,
				budget: { ms: 20, later: (work) => void later.push(work) },
			});
			return processExceptions(
				[{ uuid: crypto.randomUUID(), timestamp: NOW, properties: raised }],
				{
					rules: [],
					resolver,
					link: (items) => store.link(items, NOW),
					now: NOW,
					frames: frameCache(store, caches, () => NOW),
					symbolSetIdOf: resolver.symbolSetIdOf,
				},
			);
		};
		const [first] = await run();
		const frameOf = (one: typeof first) =>
			(
				(one as { properties: Record<string, unknown> }).properties.$exception_list as Array<{
					stacktrace: { frames: Array<Record<string, unknown>> };
				}>
			)[0]?.stacktrace.frames[0];
		expect(first).toMatchObject({
			kind: "processed",
			properties: { $exception_symbolication: "pending" },
		});
		expect(frameOf(first)).toMatchObject({
			resolved: false,
			resolve_failure: `${PENDING_FAILURE}${URL_}`,
		});
		// The map goes on loading after the batch, once: saved, and kept in the isolate.
		expect(later).toHaveLength(1);
		open();
		await Promise.all(later);
		expect(store.symbols.sets()).toHaveLength(1);
		const [second] = await run();
		expect((second as { properties: Record<string, unknown> }).properties).not.toHaveProperty(
			"$exception_symbolication",
		);
		expect(frameOf(second)).toMatchObject({ resolved: true, resolved_name: "abcd" });
		expect(web.hits).toEqual([`GET ${URL_}`, `GET ${URL_}.map`]);
	});

	it("serves a stack stored pending translated once its map is saved, fetching nothing", async () => {
		const store = memoryIssueStore();
		const r2 = bucket();
		let open: () => void = () => {};
		const gate = new Promise<void>((settle) => {
			open = settle;
		});
		const web = server(scriptAndMap);
		const later: Array<Promise<unknown>> = [];
		const resolver = symbolResolver({
			store,
			bucket: r2.symbols,
			fetch: {
				fetch: async (request) => {
					if (request.url.endsWith(".map")) await gate;
					return (web.fetch.fetch as NonNullable<FetchContext["fetch"]>)(request);
				},
			},
			caches: new SymbolCaches(),
			now: () => NOW,
			budget: { ms: 20, later: (work) => void later.push(work) },
		});
		const [stored] = await processExceptions(
			[{ uuid: crypto.randomUUID(), timestamp: NOW, properties: raised }],
			{ rules: [], resolver, link: (items) => store.link(items, NOW), now: NOW },
		);
		// As the events table holds it: JSON, read back.
		const properties = JSON.parse(
			JSON.stringify((stored as { properties: Record<string, unknown> }).properties),
		) as Record<string, unknown>;
		// Another isolate's reads, as the API's are.
		const translate = pendingTranslator({ store, bucket: r2.symbols, now: () => NOW });
		const frameOf = (read: Record<string, unknown>) =>
			(read.$exception_list as Array<{ stacktrace: { frames: Array<Record<string, unknown>> } }>)[0]
				?.stacktrace.frames[0];

		// Its map not saved yet: served as stored.
		expect(await translate(properties)).toBe(properties);

		open();
		await Promise.all(later);
		const read = await translate(properties);
		expect(read).toMatchObject({
			$exception_symbolication: "translated",
			$exception_functions: ["abcd"],
		});
		expect(frameOf(read)).toMatchObject({ resolved: true, resolved_name: "abcd" });
		expect(frameOf(read)).not.toHaveProperty("resolve_failure");
		expect(frameOf(read)?.raw_id).toBe(frameOf(properties)?.raw_id);
		// What it read the map for is kept, as an ingest keeps it; and nothing more was fetched.
		const hash = String(frameOf(properties)?.raw_id).split("/")[0] as string;
		expect(store.symbols.frames(hash)).toMatchObject([{ resolved: true }]);
		expect(web.hits).toEqual([`GET ${URL_}`, `GET ${URL_}.map`]);
		// The stored properties are left as they were.
		expect(properties.$exception_symbolication).toBe("pending");
	});

	it("translates no frame whose id is not its own raw frame's hash: none is kept under another's id", async () => {
		const { store, r2, resolverOf } = setup();
		// The script's set, saved.
		await resolverOf().resolve({ url: URL_ }, 0, 10);
		const victim = await rawFrameHash(
			readRawFrame({
				platform: "web:javascript",
				filename: URL_,
				function: "t",
				lineno: 1,
				colno: 11,
			}),
		);
		// As a table holds one stored before stacks sent resolved lost their marks: a frame
		// naming another frame's id, and a raw frame of its own choosing.
		const forged = {
			$exception_symbolication: "pending",
			$exception_list: [
				{
					type: "Error",
					value: "wat",
					stacktrace: {
						type: "resolved",
						frames: [
							{
								raw_id: `${victim}/0`,
								mangled_name: "x",
								in_app: true,
								lang: "javascript",
								resolved: false,
								resolve_failure: `${PENDING_FAILURE}${URL_}`,
								synthetic: false,
								suspicious: false,
								junk_drawer: {
									raw_frame: { filename: URL_, function: "x", lineno: 1, colno: 10 },
								},
							},
						],
					},
				},
			],
		};
		const translate = pendingTranslator({ store, bucket: r2.symbols, now: () => NOW });
		expect(await translate(forged)).toBe(forged);
		expect(store.symbols.frames(victim)).toEqual([]);
	});

	it("keeps none of the deployment's marks on a stack sent already resolved", async () => {
		const store = memoryIssueStore();
		const [stored] = await processExceptions(
			[
				{
					uuid: crypto.randomUUID(),
					timestamp: NOW,
					properties: {
						$exception_symbolication: "pending",
						$exception_list: [
							{
								type: "Error",
								value: "wat",
								stacktrace: {
									type: "resolved",
									frames: [
										{
											raw_id: `${"a".repeat(128)}/0`,
											mangled_name: "x",
											in_app: true,
											lang: "javascript",
											resolved: false,
											resolve_failure: `${PENDING_FAILURE}${URL_}`,
											junk_drawer: { raw_frame: { filename: URL_, function: "x" } },
										},
									],
								},
							},
						],
					},
				},
			],
			{
				rules: [],
				resolver: { resolve: async () => ({ kind: "token_not_found" }) },
				link: (items) => store.link(items, NOW),
				now: NOW,
			},
		);
		const properties = (stored as { properties: Record<string, unknown> }).properties;
		expect(properties).not.toHaveProperty("$exception_symbolication");
		const frame = (
			properties.$exception_list as Array<{ stacktrace: { frames: Record<string, unknown>[] } }>
		)[0]?.stacktrace.frames[0];
		expect(frame).toMatchObject({ mangled_name: "x", resolved: false });
		expect(frame).not.toHaveProperty("junk_drawer");
		expect(frame).not.toHaveProperty("resolve_failure");
	});
});

describe("what an isolate keeps is each project's own", () => {
	const uploaded = (
		store: ReturnType<typeof memoryIssueStore>,
		r2: ReturnType<typeof bucket>,
		ref: string,
	) => {
		const id = "0192d0a8-0000-7000-8000-0000000000f1";
		store.symbols.putSet({
			id,
			ref,
			storage_key: `symbolsets/${ref}`,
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
		r2.objects.set(
			`symbolsets/${ref}`,
			writeSourceAndMap({ minifiedSource: SOURCE, sourcemap: MAP }),
		);
		return id;
	};

	it("a chunk id uploaded to one project resolves nothing for another in the same isolate", async () => {
		const stores = { a: memoryIssueStore(), b: memoryIssueStore() };
		const r2 = bucket();
		uploaded(stores.a, r2, "chunk-a");
		const processor = exceptionProcessor({
			issues: (project) => stores[project as "a" | "b"],
			symbols: { bucket: () => r2.symbols },
			now: () => NOW,
		});
		const frameOf = async (project: string, name: string) => {
			const [one] = await processor.process(project, [
				{
					uuid: crypto.randomUUID(),
					timestamp: NOW,
					properties: {
						$exception_list: [
							{
								type: "Error",
								value: "wat",
								stacktrace: {
									type: "raw",
									frames: [
										{
											platform: "web:javascript",
											function: name,
											lineno: 1,
											colno: 11,
											chunk_id: "chunk-a",
											in_app: true,
										},
									],
								},
							},
						],
					},
				},
			]);
			return (
				(one as { properties: Record<string, unknown> }).properties.$exception_list as Array<{
					stacktrace: { frames: Array<Record<string, unknown>> };
				}>
			)[0]?.stacktrace.frames[0];
		};
		// The project's own exception: its map read, parsed and kept in the isolate, and its frame.
		expect(await frameOf("a", "t")).toMatchObject({ resolved: true, resolved_name: "abcd" });
		// Another project naming the same chunk id: the same frame, then one the isolate has not kept.
		for (const name of ["t", "u"]) {
			const frame = await frameOf("b", name);
			expect(frame).toMatchObject({
				resolved: false,
				resolve_failure: "No sourcemap uploaded for chunk id: chunk-a",
			});
			expect(frame).not.toHaveProperty("resolved_name");
			expect(frame).not.toHaveProperty("source");
		}
		// Nothing of the first project's source is kept for the second to read.
		expect(stores.b.symbols.allFrames(10).filter((row) => row.resolved || row.context)).toEqual([]);
		// And the first still reads its own, from the isolate.
		expect(await frameOf("a", "u")).toMatchObject({ resolved: true, resolved_name: "abcd" });
	});

	it("one project's caches are not another's: sets, frames, releases and failures", () => {
		const caches = new SymbolCaches();
		const [a, b] = [caches.of("a"), caches.of("b")];
		const set = buildSourceMapCache(SOURCE, MAP);
		a.keepSet("chunk-id:x", set, NOW);
		a.keepFrame("hash", [], NOW + 1);
		a.keepRelease("ref:x", null, NOW);
		a.keepFailure(URL_, { kind: "no_sourcemap", url: URL_ }, NOW);
		expect(b.set("chunk-id:x", NOW)).toBeUndefined();
		expect(b.frame("hash", NOW)).toBeUndefined();
		expect(b.release("ref:x", NOW)).toBeUndefined();
		expect(b.failure(URL_, NOW)).toBeUndefined();
		expect(a.set("chunk-id:x", NOW)).toBe(set);
		expect(a.frame("hash", NOW)).toEqual([]);
		expect(a.release("ref:x", NOW)).toBeNull();
		expect(a.failure(URL_, NOW)).toEqual({ kind: "no_sourcemap", url: URL_ });
	});

	it("a fetch held back for one page is not held back for another", async () => {
		const { store, web } = setup();
		const caches = new SymbolCaches();
		const from = (origin: string, refused: string | undefined) =>
			symbolResolver({
				store,
				fetch: {
					...web.fetch,
					guard: {
						refuses: () => refused,
						take: async () => Number.POSITIVE_INFINITY,
						spent: async () => undefined,
					},
				},
				caches,
				origin,
				now: () => NOW,
			});
		const held = { kind: "other", message: "Not fetched: not that page's site" };
		expect(
			await from("https://elsewhere.example", "not that page's site").resolve({ url: URL_ }, 0, 10),
		).toEqual(held);
		// Kept for that page a few minutes: its hosts and its hour are not asked again yet.
		expect(
			await from("https://elsewhere.example", undefined).resolve({ url: URL_ }, 0, 10),
		).toEqual(held);
		expect(web.hits).toEqual([]);
		// The site's own page is not answered with it: its map is fetched.
		expect(
			await from("https://cdn.example.com", undefined).resolve({ url: URL_ }, 0, 10),
		).toMatchObject({ line: 1 });
		expect(web.hits).toEqual([`GET ${URL_}`, `GET ${URL_}.map`]);
	});

	it("reads a parsed set again past ten minutes, counted once: one deleted resolves nothing more", async () => {
		const store = memoryIssueStore();
		const r2 = bucket();
		const id = uploaded(store, r2, "chunk-a");
		let at = NOW;
		const caches = new SymbolCaches();
		const resolve = () =>
			symbolResolver({ store, bucket: r2.symbols, caches, now: () => at }).resolve(
				{ chunkId: "chunk-a" },
				0,
				10,
			);
		// A batch's frames each keep the set they waited for: its bytes are counted once.
		const set = buildSourceMapCache(SOURCE, MAP);
		const small = new SymbolCaches({ maxSetBytes: set.bytes });
		small.keepSet("x", set, NOW);
		small.keepSet("x", set, NOW);
		expect(small.set("x", NOW)).toBe(set);

		expect(await resolve()).toMatchObject({ line: 1 });
		// Deleted, as `DELETE symbol_sets/{id}` deletes it: its row, and its file.
		expect(await store.deleteSymbolSet(id)).toBe("symbolsets/chunk-a");
		r2.objects.delete("symbolsets/chunk-a");
		at = NOW + SYMBOL_SET_TTL_MS - 1;
		expect(await resolve()).toMatchObject({ line: 1 });
		at = NOW + SYMBOL_SET_TTL_MS;
		expect(await resolve()).toEqual({
			kind: "other",
			message: "No sourcemap uploaded for chunk id: chunk-a",
		});
	});
});

describe("a source map is fetched only from a host the project names as its own", () => {
	const OWN = "https://cdn.example.com";

	/** A deployment's projects, each with the hosts it names and its own hour of fetches. */
	function deployment(
		projects: Record<string, { listed?: string[]; served?: string[]; fetches?: number }>,
	) {
		const web = server(scriptAndMap);
		const r2 = bucket();
		const stores = new Map(Object.keys(projects).map((id) => [id, memoryIssueStore()]));
		const left = new Map(Object.entries(projects).map(([id, one]) => [id, one.fetches ?? 100]));
		const processor = exceptionProcessor({
			issues: (project) => stores.get(project) as ReturnType<typeof memoryIssueStore>,
			symbols: {
				bucket: () => r2.symbols,
				fetch: web.fetch,
				// As the deployment's own guard: its hosts by project, its hour the project's own.
				guard: async (project, context) => ({
					refuses: sourceMapHosts(
						projects[project]?.listed,
						context.origin,
						projects[project]?.served,
					),
					take: async () => {
						const had = left.get(project) ?? 0;
						left.set(project, had - 1);
						return had > 0 ? 25_000_000 : null;
					},
					spent: async () => undefined,
				}),
			},
			now: () => NOW,
		});
		const frameOf = async (project: string, origin: string | null, url = URL_) => {
			const [one] = await processor.process(
				project,
				[
					{
						uuid: crypto.randomUUID(),
						timestamp: NOW,
						properties: {
							$exception_list: [
								{
									type: "Error",
									value: "wat",
									stacktrace: {
										type: "raw",
										frames: [
											{
												platform: "web:javascript",
												filename: url,
												function: "t",
												lineno: 1,
												colno: 11,
												in_app: true,
											},
										],
									},
								},
							],
						},
					},
				],
				{ origin },
			);
			return (
				(one as { properties: Record<string, unknown> }).properties.$exception_list as Array<{
					stacktrace: { frames: Array<Record<string, unknown>> };
				}>
			)[0]?.stacktrace.frames[0];
		};
		return { web, stores, frameOf };
	}

	it("a project that names no host fetches nothing, and its frame says why", async () => {
		const { web, stores, frameOf } = deployment({ shop: {} });
		for (const origin of [OWN, null]) {
			expect(await frameOf("shop", origin)).toMatchObject({
				resolved: false,
				resolve_failure:
					"Not fetched: this project names no host of its own, so no source map is fetched for it: list its scripts' hosts in its source_map_hosts setting, or upload its source maps",
			});
		}
		expect(web.hits).toEqual([]);
		// Said on the frame, never kept as the set's failure, nor as the frame's own: naming the
		// host is all it waits for.
		expect(stores.get("shop")?.symbols.sets()).toEqual([]);
		expect(stores.get("shop")?.symbols.allFrames(10)).toEqual([]);
	});

	it("a host the setting names is fetched from, for its own page and for a server's request", async () => {
		const { web, frameOf } = deployment({ shop: { listed: ["cdn.example.com"] } });
		expect(await frameOf("shop", OWN)).toMatchObject({ resolved: true, resolved_name: "abcd" });
		expect(web.hits).toEqual([`GET ${URL_}`, `GET ${URL_}.map`]);
		const server_ = deployment({ shop: { listed: ["*.example.com"] } });
		expect(await server_.frameOf("shop", null)).toMatchObject({ resolved: true });
	});

	it("the hosts its site is served on are enough, with no setting", async () => {
		const { web, frameOf } = deployment({ shop: { served: ["cdn.example.com"] } });
		expect(await frameOf("shop", OWN)).toMatchObject({ resolved: true, resolved_name: "abcd" });
		expect(web.hits).toHaveLength(2);
	});

	it("a forged Origin naming another site's host fetches nothing there, nor the project's own", async () => {
		const { web, frameOf } = deployment({ shop: { listed: ["cdn.example.com"] } });
		// Anyone holding the project's public token may say they came from anywhere.
		expect(
			await frameOf("shop", "https://victim.example", "https://victim.example/admin.js"),
		).toMatchObject({
			resolved: false,
			resolve_failure:
				"Not fetched: victim.example is not one of this project's hosts: list it in the project's source_map_hosts setting",
		});
		expect(await frameOf("shop", "https://victim.example")).toMatchObject({
			resolved: false,
			resolve_failure:
				"Not fetched: the exception came from a page on victim.example, which is not one of this project's hosts: list it in the project's source_map_hosts setting",
		});
		expect(web.hits).toEqual([]);
		// The site's own page is not held back by either.
		expect(await frameOf("shop", OWN)).toMatchObject({ resolved: true });
	});

	it("each project's hour of fetches is its own", async () => {
		const { web, frameOf } = deployment({
			spent: { listed: ["cdn.example.com"], fetches: 0 },
			shop: { listed: ["cdn.example.com"] },
		});
		expect(await frameOf("spent", OWN)).toMatchObject({
			resolved: false,
			resolve_failure:
				"Not fetched: this project's source map fetches are spent for this hour; tried again after it",
		});
		expect(web.hits).toEqual([]);
		expect(await frameOf("shop", OWN)).toMatchObject({ resolved: true });
		expect(web.hits).toHaveLength(2);
	});
});
