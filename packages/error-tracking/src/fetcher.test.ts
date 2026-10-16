/**
 * Finding a script's map from its URL, held to cymbal's tests of
 * `symbol_store/sourcemap.rs` and `common_dns`'s `is_global_ip` at
 * `6e7cc9f`, against a server in memory rather than httpmock. Two cases are
 * not here: `fetch_decompresses_gzip_source` and the gzip half of the size
 * limits, as a Worker's `fetch` decompresses before the body is read.
 */

import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import {
	chunkIdFromBody,
	dataUrlMap,
	type FetchContext,
	type FetchGuard,
	fetchableHost,
	fetchSourceMap,
	isGlobalIpv4,
} from "./fetcher.ts";

const fixture = (name: string) =>
	readFileSync(new URL(`./fixtures/sourcemaps/${name}`, import.meta.url).pathname, "utf8");

const MAP = JSON.stringify({ version: 3, sources: ["a.js"], names: [], mappings: "AAAA" });

interface Route {
	status?: number;
	body?: string;
	headers?: Record<string, string>;
}

/** A server answering by method and URL, keeping what it was asked. */
function server(routes: Record<string, Route>) {
	const asked: string[] = [];
	const ctx: FetchContext = {
		allowInternalIps: true,
		fetch: async (request) => {
			const key = `${request.method} ${request.url}`;
			asked.push(key);
			const route = routes[key];
			if (!route) return new Response("no", { status: 404 });
			return new Response(request.method === "HEAD" ? null : (route.body ?? ""), {
				status: route.status ?? 200,
				headers: route.headers ?? {},
			});
		},
	};
	return { asked, ctx };
}

const HOST = "http://127.0.0.1:8080";

describe("finding the map (`sourcemap.rs`)", () => {
	it("find_sourcemap_url_in_body_test: a relative reference, against the script", async () => {
		const { asked, ctx } = server({
			[`GET ${HOST}/static/chunk.js`]: { body: "f();\n//# sourceMappingURL=chunk.js.map\n" },
			[`GET ${HOST}/static/chunk.js.map`]: { body: MAP },
		});
		const got = await fetchSourceMap(new URL(`${HOST}/static/chunk.js`), ctx);
		expect(got).toMatchObject({ kind: "fetched", map: MAP });
		expect(asked).toEqual([`GET ${HOST}/static/chunk.js`, `GET ${HOST}/static/chunk.js.map`]);
	});

	for (const [name, comment, start] of [
		["keeps_query_on_absolute_path_ref", "/static/chunk.js.map?v=193bf1", "/static/chunk.js"],
		["keeps_query_on_bare_filename_ref", "chunk.js.map?v=193bf1", "/static/chunk.js"],
		["does_not_stack_queries", "/static/chunk.js.map?v=193bf1", "/static/chunk.js?v=193bf1"],
	] as const) {
		it(`find_sourcemap_url_${name}`, async () => {
			const { asked, ctx } = server({
				[`GET ${HOST}${start}`]: {
					body: `console.log('hello');\n//# sourceMappingURL=${comment}\n`,
				},
				[`GET ${HOST}/static/chunk.js.map?v=193bf1`]: { body: MAP },
			});
			expect(await fetchSourceMap(new URL(`${HOST}${start}`), ctx)).toMatchObject({
				kind: "fetched",
			});
			expect(asked[1]).toBe(`GET ${HOST}/static/chunk.js.map?v=193bf1`);
		});
	}

	it("find_sourcemap_url_keeps_query_from_header", async () => {
		const { asked, ctx } = server({
			[`GET ${HOST}/static/chunk.js?v=193bf1`]: {
				body: "console.log('hello');\n",
				headers: { SourceMap: "/static/chunk.js.map?v=193bf1" },
			},
			[`GET ${HOST}/static/chunk.js.map?v=193bf1`]: { body: MAP },
		});
		expect(await fetchSourceMap(new URL(`${HOST}/static/chunk.js?v=193bf1`), ctx)).toMatchObject({
			kind: "fetched",
		});
		expect(asked[1]).toBe(`GET ${HOST}/static/chunk.js.map?v=193bf1`);
	});

	it("find_sourcemap_url_resolves_dot_segments", async () => {
		const { asked, ctx } = server({
			[`GET ${HOST}/static/js/chunk.js`]: {
				body: "console.log('hello');\n//# sourceMappingURL=../maps/chunk.js.map\n",
			},
			[`GET ${HOST}/static/maps/chunk.js.map`]: { body: MAP },
		});
		await fetchSourceMap(new URL(`${HOST}/static/js/chunk.js`), ctx);
		expect(asked[1]).toBe(`GET ${HOST}/static/maps/chunk.js.map`);
	});

	it("find_sourcemap_url_keeps_absolute_cross_host_ref", async () => {
		const other = "http://127.0.0.1:9090/maps/chunk.js.map";
		const { asked, ctx } = server({
			[`GET ${HOST}/static/chunk.js`]: {
				body: `console.log('hello');\n//# sourceMappingURL=${other}\n`,
			},
			[`GET ${other}`]: { body: MAP },
		});
		await fetchSourceMap(new URL(`${HOST}/static/chunk.js`), ctx);
		expect(asked[1]).toBe(`GET ${other}`);
	});

	it("checks_dot_map_urls_test: nothing named, a HEAD beside the script", async () => {
		const { asked, ctx } = server({
			[`GET ${HOST}/static/chunk.js`]: { body: "f();\n" },
			[`HEAD ${HOST}/static/chunk.js.map`]: {},
			[`GET ${HOST}/static/chunk.js.map`]: { body: MAP },
		});
		expect(await fetchSourceMap(new URL(`${HOST}/static/chunk.js`), ctx)).toMatchObject({
			kind: "fetched",
		});
		expect(asked).toEqual([
			`GET ${HOST}/static/chunk.js`,
			`HEAD ${HOST}/static/chunk.js.map`,
			`GET ${HOST}/static/chunk.js.map`,
		]);
	});

	it("no map anywhere: `NoSourcemap`, which cymbal's frames read as maybe unminified", async () => {
		const { ctx } = server({ [`GET ${HOST}/static/chunk.js`]: { body: "f();\n" } });
		expect(await fetchSourceMap(new URL(`${HOST}/static/chunk.js`), ctx)).toEqual({
			kind: "no_sourcemap",
			url: `${HOST}/static/chunk.js`,
		});
	});

	it("data_url_test: an inline map, read in place", async () => {
		const { asked, ctx } = server({
			[`GET ${HOST}/static/inline_sourcemap_example.js`]: {
				body: fixture("cymbal/inline_sourcemap_example.js"),
			},
		});
		const got = await fetchSourceMap(new URL(`${HOST}/static/inline_sourcemap_example.js`), ctx);
		expect(got.kind).toBe("fetched");
		expect((got as { map: string }).map.trim()).toBe(
			fixture("cymbal/inline_sourcemap_example.js.map").trim(),
		);
		expect(asked).toHaveLength(1);
	});

	it("data_url_rejects_decoded_payload_over_limit", () => {
		expect(() =>
			dataUrlMap("https://example.com/chunk.js", "data:application/json;base64,eHh4eHh4eHg=", 4),
		).toThrow(/exceeded the 4 byte limit/u);
	});

	it("fetch_rejects_oversized_source and its map", async () => {
		const big = server({ [`GET ${HOST}/static/oversized.js`]: { body: "a".repeat(1024) } });
		expect(
			await fetchSourceMap(new URL(`${HOST}/static/oversized.js`), {
				...big.ctx,
				maxResponseBytes: 128,
			}),
		).toEqual({
			kind: "other",
			message: `Network error while fetching: Response from ${HOST}/static/oversized.js exceeded the 128 byte limit`,
		});
		const bigMap = server({
			[`GET ${HOST}/static/oversized.js`]: {
				body: "console.log('hello');\n//# sourceMappingURL=oversized.js.map\n",
			},
			[`GET ${HOST}/static/oversized.js.map`]: { body: "a".repeat(1024) },
		});
		const got = await fetchSourceMap(new URL(`${HOST}/static/oversized.js`), {
			...bigMap.ctx,
			maxResponseBytes: 128,
		});
		expect(got).toMatchObject({ message: expect.stringContaining("exceeded the 128 byte limit") });
		expect(bigMap.asked).toHaveLength(2);
	});

	it("answers a failed status in reqwest's words", async () => {
		const { ctx } = server({
			[`GET ${HOST}/static/chunk.js`]: { body: "f();\n//# sourceMappingURL=chunk.js.map\n" },
		});
		expect(await fetchSourceMap(new URL(`${HOST}/static/chunk.js`), ctx)).toEqual({
			kind: "other",
			message: `HTTP error 404 while fetching: HTTP status client error (404 Not Found) for url (${HOST}/static/chunk.js.map)`,
		});
	});

	it("follows redirects, vetting each hop, and at most ten", async () => {
		const hops: Record<string, Route> = {};
		for (let i = 0; i < 11; i++) {
			hops[`GET ${HOST}/r${i}`] = { status: 302, headers: { location: `/r${i + 1}` } };
		}
		const { ctx } = server(hops);
		expect(await fetchSourceMap(new URL(`${HOST}/r0`), ctx)).toEqual({
			kind: "other",
			message: "Redirect error while fetching: exceeded 10 redirects",
		});
		const blocked = server({
			"GET https://cdn.example.com/app.js": {
				status: 301,
				headers: { location: "http://169.254.169.254/latest/meta-data/" },
			},
		});
		expect(
			await fetchSourceMap(new URL("https://cdn.example.com/app.js"), {
				...blocked.ctx,
				allowInternalIps: false,
			}),
		).toEqual({
			kind: "other",
			message:
				"Refusing to fetch from non-public address: http://169.254.169.254/latest/meta-data/",
		});
	});

	it("fetch_refuses_ip_literal_that_bypasses_the_dns_resolver", async () => {
		const { asked, ctx } = server({ [`GET ${HOST}/static/chunk.js`]: { body: "f();" } });
		expect(
			await fetchSourceMap(new URL(`${HOST}/static/chunk.js`), { ...ctx, allowInternalIps: false }),
		).toEqual({
			kind: "other",
			message: `Refusing to fetch from non-public address: ${HOST}/static/chunk.js`,
		});
		expect(asked).toEqual([]);
	});

	it("chunk_id_rescue_short_circuits_when_map_url_is_404", async () => {
		const chunk = "019dfdfb-2ec9-7d71-84a2-6c269108158f";
		const saved = new Uint8Array([1, 2, 3]);
		const { asked, ctx } = server({
			[`GET ${HOST}/static/chunk.js`]: {
				body: `console.log('hello');\n//# sourceMappingURL=/static/chunk.js.map\n//# chunkId=${chunk}\n`,
			},
		});
		const got = await fetchSourceMap(new URL(`${HOST}/static/chunk.js`), {
			...ctx,
			rescue: async (id) => (id === chunk ? saved : undefined),
		});
		expect(got).toEqual({ kind: "rescued", data: saved });
		expect(asked).toEqual([`GET ${HOST}/static/chunk.js`]);
	});

	it("chunk_id_rescue_falls_through_when_no_db_record", async () => {
		const { asked, ctx } = server({
			[`GET ${HOST}/static/chunk.js`]: {
				body: "f();\n//# sourceMappingURL=/static/chunk.js.map\n//# chunkId=abc\n",
			},
			[`GET ${HOST}/static/chunk.js.map`]: { body: MAP },
		});
		const got = await fetchSourceMap(new URL(`${HOST}/static/chunk.js`), {
			...ctx,
			rescue: async () => undefined,
		});
		expect(got).toMatchObject({ kind: "fetched", map: MAP });
		expect(asked).toHaveLength(2);
	});
});

describe("hosts (`ensure_fetchable_host`, `common_dns`)", () => {
	it("ensure_fetchable_host_blocks_internal_ip_literals", () => {
		for (const raw of [
			"http://127.0.0.1/app.js",
			"http://127.0.0.1:6379/app.js",
			"http://169.254.169.254/latest/meta-data/",
			"http://10.0.0.5/app.js",
			"http://192.168.1.1/app.js",
			"http://172.16.0.1/app.js",
			"http://100.64.0.1/app.js",
			"http://[::1]/app.js",
			"http://www.example.com@127.0.0.1/app.js",
			// Obfuscated literals: the URL parser makes them plain addresses.
			"http://2130706433/app.js",
			"http://0177.0.0.1/app.js",
		]) {
			expect(fetchableHost(new URL(raw)), raw).toMatchObject({ kind: "other" });
			expect(fetchableHost(new URL(raw), true), raw).toBeUndefined();
		}
		for (const raw of [
			"http://8.8.8.8/app.js",
			"https://example.com/static/app.js",
			"http://localhost/app.js",
		]) {
			expect(fetchableHost(new URL(raw)), raw).toBeUndefined();
		}
	});

	it("is_global_ip_allows_public_ipv4 and rejects internal ranges", () => {
		const global = (ip: string) => isGlobalIpv4(ip.split(".").map(Number));
		for (const ip of [
			"8.8.8.8",
			"1.1.1.1",
			"93.184.216.34",
			"100.63.255.255",
			"100.128.0.0",
			"192.0.0.9",
			"192.0.0.10",
			"192.0.1.1",
			"198.17.255.255",
			"198.20.0.0",
			"223.255.255.255",
		]) {
			expect(global(ip), ip).toBe(true);
		}
		for (const ip of [
			"127.0.0.1",
			"0.0.0.0",
			"10.0.0.1",
			"172.16.5.4",
			"192.168.1.1",
			"100.64.0.1",
			"100.127.255.255",
			"169.254.0.1",
			"169.254.169.254",
			"192.0.0.1",
			"192.0.0.255",
			"192.0.2.1",
			"198.51.100.1",
			"203.0.113.1",
			"198.18.0.1",
			"198.19.255.255",
			"224.0.0.1",
			"239.255.255.255",
			"240.0.0.1",
			"255.255.255.255",
		]) {
			expect(global(ip), ip).toBe(false);
		}
	});

	it("extract_chunk_id_from_body_handles_known_prefixes", () => {
		expect(
			chunkIdFromBody(
				"/* code */\n//# sourceMappingURL=foo.map\n//# chunkId=019dfdfb-2ec9-7d71-84a2-6c269108158f\n",
			),
		).toBe("019dfdfb-2ec9-7d71-84a2-6c269108158f");
		expect(chunkIdFromBody("//@ chunkId=abc-123\n")).toBe("abc-123");
		expect(chunkIdFromBody("just some code")).toBeUndefined();
		expect(chunkIdFromBody("//# chunkId=\n")).toBeUndefined();
	});
});

/** A guard over a fixed budget, keeping what it was asked and told. */
function guard(
	hosts: (url: URL) => string | undefined,
	budget: { fetches: number; bytes: number },
) {
	const log: string[] = [];
	let fetches = 0;
	let bytes = 0;
	const held: FetchGuard = {
		refuses: (url) => hosts(url),
		take: async () => {
			if (fetches >= budget.fetches || bytes >= budget.bytes) return null;
			fetches++;
			return budget.bytes - bytes;
		},
		spent: async (read) => {
			bytes += read;
			log.push(`spent ${read}`);
		},
	};
	return { held, log, used: () => ({ fetches, bytes }) };
}

describe("held to the project (API.md §5.22)", () => {
	const onHost = (url: URL) =>
		url.host === "127.0.0.1:8080" ? undefined : `${url.host} is not ours`;

	it("fetches from the project's hosts, each request taken from its hour, what it read told", async () => {
		const script = "f();\n//# sourceMappingURL=chunk.js.map\n";
		const { ctx } = server({
			[`GET ${HOST}/static/chunk.js`]: { body: script },
			[`GET ${HOST}/static/chunk.js.map`]: { body: MAP },
		});
		const { held, used } = guard(onHost, { fetches: 10, bytes: 1_000_000 });
		const got = await fetchSourceMap(new URL(`${HOST}/static/chunk.js`), { ...ctx, guard: held });
		expect(got).toMatchObject({ kind: "fetched", map: MAP });
		expect(used()).toEqual({ fetches: 2, bytes: script.length + MAP.length });
	});

	it("holds back a script on another host, unfetched, as a frame's error to try again", async () => {
		const { asked, ctx } = server({});
		const { held } = guard(onHost, { fetches: 10, bytes: 1_000 });
		const got = await fetchSourceMap(new URL("https://victim.example/app.js"), {
			...ctx,
			guard: held,
		});
		expect(got).toEqual({
			kind: "held",
			error: { kind: "other", message: "Not fetched: victim.example is not ours" },
		});
		expect(asked).toEqual([]);
	});

	it("holds back a map, or a redirect, that leaves the project's hosts", async () => {
		const { asked, ctx } = server({
			[`GET ${HOST}/static/chunk.js`]: {
				body: "f();\n//# sourceMappingURL=https://elsewhere.example/chunk.js.map\n",
			},
			[`GET ${HOST}/moved.js`]: {
				status: 302,
				headers: { location: "https://elsewhere.example/app.js" },
			},
		});
		const { held } = guard(onHost, { fetches: 10, bytes: 1_000_000 });
		expect(
			await fetchSourceMap(new URL(`${HOST}/static/chunk.js`), { ...ctx, guard: held }),
		).toMatchObject({ kind: "held" });
		expect(
			await fetchSourceMap(new URL(`${HOST}/moved.js`), { ...ctx, guard: held }),
		).toMatchObject({ kind: "held" });
		expect(asked).toEqual([`GET ${HOST}/static/chunk.js`, `GET ${HOST}/moved.js`]);
	});

	it("holds back what the hour has no fetches left for, the probe beside a script among them", async () => {
		const { asked, ctx } = server({
			[`GET ${HOST}/static/chunk.js`]: { body: "f();\n" },
			[`HEAD ${HOST}/static/chunk.js.map`]: {},
		});
		const { held } = guard(onHost, { fetches: 1, bytes: 1_000_000 });
		const got = await fetchSourceMap(new URL(`${HOST}/static/chunk.js`), { ...ctx, guard: held });
		// Not "no map": the probe was held, so it is tried again rather than kept as a failure.
		expect(got).toMatchObject({
			kind: "held",
			error: { message: expect.stringMatching(/spent for this hour/) },
		});
		expect(asked).toEqual([`GET ${HOST}/static/chunk.js`]);
	});

	it("reads no more than the hour's bytes left, and tells what it read", async () => {
		const { ctx } = server({
			[`GET ${HOST}/static/chunk.js`]: { body: "x".repeat(500) },
		});
		const { held, log } = guard(onHost, { fetches: 10, bytes: 100 });
		const got = await fetchSourceMap(new URL(`${HOST}/static/chunk.js`), { ...ctx, guard: held });
		expect(got).toMatchObject({ kind: "other", message: expect.stringMatching(/100 byte limit/) });
		expect(log.at(-1)).toMatch(/^spent \d+$/);
	});
});
