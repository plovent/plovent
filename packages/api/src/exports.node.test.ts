/**
 * Exports through `handleApi`, into an R2 bucket kept in memory: every row
 * written once, a line each, in parts of one size past a part's worth; the
 * file handed back whole or by `Range`; gone after a day, and deleted by the
 * sweep; and what a dry run, a missing bucket and a missing scope answer.
 */

import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { LOCAL_CATALOG, type QueryEngine } from "@plovent/query";
import { DuckDbEngine } from "@plovent/query/duckdb";
import { useParser } from "@plovent/sql";
import * as v from "valibot";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { type ApiEnv, type ApiOptions, handleApi } from "./api.ts";
import { EXPORT_TTL_MS, PART_BYTES, sweepExports } from "./exports.ts";
import * as schema from "./schema.ts";
import { MemoryTokenStore } from "./tokens.ts";

useParser(
	readFileSync(
		createRequire(import.meta.url).resolve(
			"@guanmingchiu/sqlparser-ts/wasm/sqlparser_rs_wasm_bg.wasm",
		),
	),
);

function hasDuckDb(): boolean {
	try {
		execFileSync("duckdb", ["--version"], { stdio: "ignore" });
		return true;
	} catch {
		return false;
	}
}

const ADMIN = "admin-secret-for-tests";
const NOW = Date.parse("2026-09-24T12:00:00Z");
const ENV: ApiEnv = { ADMIN_TOKEN: ADMIN, PROJECT_ID: "test" };
const WINDOW = { from: "2026-09-24T09:00:00Z", to: "2026-09-24T11:00:00Z" };

interface Stored {
	bytes: Uint8Array;
	uploaded: Date;
	httpMetadata: R2HTTPMetadata;
	customMetadata: Record<string, string>;
}

/** R2 as the export code uses it: put, multipart, ranged get, list, delete. */
class MemoryBucket {
	readonly objects = new Map<string, Stored>();
	readonly partSizes: number[][] = [];
	now = NOW;

	private object(key: string, stored: Stored, body?: Uint8Array, range?: R2Range) {
		return {
			key,
			size: stored.bytes.length,
			uploaded: stored.uploaded,
			httpEtag: `"${key.length}-${stored.bytes.length}"`,
			httpMetadata: stored.httpMetadata,
			customMetadata: stored.customMetadata,
			...(range ? { range } : {}),
			...(body ? { body: new Response(body).body } : {}),
		};
	}

	async put(key: string, bytes: Uint8Array, options: R2PutOptions = {}) {
		this.objects.set(key, {
			bytes: new Uint8Array(bytes),
			uploaded: new Date(this.now),
			httpMetadata: (options.httpMetadata ?? {}) as R2HTTPMetadata,
			customMetadata: options.customMetadata ?? {},
		});
	}

	async createMultipartUpload(key: string, options: R2MultipartOptions = {}) {
		const parts = new Map<number, Uint8Array>();
		return {
			uploadPart: async (n: number, bytes: Uint8Array) => {
				parts.set(n, new Uint8Array(bytes));
				return { partNumber: n, etag: `p${n}` };
			},
			complete: async (uploaded: Array<{ partNumber: number }>) => {
				const ordered = uploaded.map((part) => parts.get(part.partNumber) as Uint8Array);
				this.partSizes.push(ordered.map((part) => part.length));
				const all = new Uint8Array(ordered.reduce((n, part) => n + part.length, 0));
				let at = 0;
				for (const part of ordered) {
					all.set(part, at);
					at += part.length;
				}
				await this.put(key, all, options);
			},
			abort: async () => undefined,
		};
	}

	async get(key: string, options: { range?: Headers } = {}) {
		const stored = this.objects.get(key);
		if (!stored) return null;
		const asked = /^bytes=(\d*)-(\d*)$/.exec(options.range?.get("range") ?? "");
		if (!asked) return this.object(key, stored, stored.bytes);
		const size = stored.bytes.length;
		if (asked[1] === "") {
			const suffix = Number(asked[2]);
			return this.object(key, stored, stored.bytes.slice(size - suffix), { suffix });
		}
		const offset = Number(asked[1]);
		const end = asked[2] === "" ? size - 1 : Math.min(Number(asked[2]), size - 1);
		return this.object(key, stored, stored.bytes.slice(offset, end + 1), {
			offset,
			length: end - offset + 1,
		});
	}

	async list(options: { prefix?: string }) {
		const objects = [...this.objects.entries()]
			.filter(([key]) => key.startsWith(options.prefix ?? ""))
			.map(([key, stored]) => this.object(key, stored));
		return { objects, truncated: false };
	}

	async delete(keys: string | string[]) {
		for (const key of Array.isArray(keys) ? keys : [keys]) this.objects.delete(key);
	}
}

function setup(
	engine: QueryEngine,
	bucket?: MemoryBucket,
	now = NOW,
	extra: Partial<ApiOptions> = {},
) {
	const options: ApiOptions = {
		tokens: new MemoryTokenStore(),
		now: () => now,
		engine,
		build: { catalog: LOCAL_CATALOG, dialect: "duckdb" },
		...(bucket ? { exports: bucket as unknown as R2Bucket } : {}),
		...extra,
	};
	const call = async (
		method: string,
		path: string,
		body?: unknown,
		token = ADMIN,
		headers: Record<string, string> = {},
	) => {
		const response = await handleApi(
			new Request(`https://example.com${path}`, {
				method,
				headers: {
					authorization: `Bearer ${token}`,
					"content-type": "application/json",
					...headers,
				},
				...(body === undefined ? {} : { body: JSON.stringify(body) }),
			}),
			ENV,
			options,
		);
		if (!response) throw new Error("not an API path");
		return { status: response.status, headers: response.headers, text: await response.text() };
	};
	return { call };
}

const bodyOf = (text: string) => JSON.parse(text) as Record<string, unknown>;

describe.skipIf(!hasDuckDb())("exports", () => {
	let dir = "";
	let engine: DuckDbEngine;

	beforeAll(() => {
		dir = mkdtempSync(join(tmpdir(), "api-exports-"));
		const at = (minutes: string) => `TIMESTAMP '2026-09-24 09:00:00' + to_minutes(${minutes})`;
		execFileSync("duckdb", [
			"-c",
			`COPY (SELECT printf('%032x', i) AS event_id, 'test' AS project_id,
			              CASE i % 2 WHEN 0 THEN '$pageview' ELSE 'click' END AS event,
			              ${at("i * 3")} AS timestamp, ${at("i * 3 + 1")} AS ingested_at, ${at("i * 3 + 2")} AS __ingest_ts,
			              'd' || (i % 3) AS distinct_id, 'p' || (i % 3) AS person_id, 'k' || (i % 3) AS person_key,
			              CAST(NULL AS VARCHAR) AS browser, CAST(NULL AS VARCHAR) AS os,
			              CAST(NULL AS VARCHAR) AS device_type,
			              '{"n": ' || i || '}' AS properties, '{}' AS person_properties, 'full' AS person_mode,
			              '{}' AS groups, CAST(NULL AS VARCHAR) AS session_id, CAST(NULL AS VARCHAR) AS window_id,
			              CAST(NULL AS VARCHAR) AS elements_chain, 'web' AS lib, CAST(NULL AS VARCHAR) AS lib_version,
			              'https://ex.com/' || (i % 5) AS url, 'ex.com' AS host, '/' || (i % 5) AS pathname,
			              CAST(NULL AS VARCHAR) AS referring_domain, CAST(NULL AS VARCHAR) AS utm_source, CAST(NULL AS VARCHAR) AS utm_medium, CAST(NULL AS VARCHAR) AS utm_campaign, CAST(NULL AS VARCHAR) AS utm_term, CAST(NULL AS VARCHAR) AS utm_content,
			              CAST(NULL AS VARCHAR) AS referrer,
			              CAST(NULL AS VARCHAR) AS decision_id, CAST(NULL AS INTEGER) AS sample_interval, CAST(NULL AS VARCHAR) AS country,
			              CAST(NULL AS VARCHAR) AS region, CAST(NULL AS VARCHAR) AS city
			       FROM range(0, 40) t(i))
			 TO '${join(dir, "events.parquet")}' (FORMAT PARQUET);`,
		]);
		engine = new DuckDbEngine({ tables: { events: join(dir, "events.parquet") } });
	});
	afterAll(() => {
		if (dir) rmSync(dir, { recursive: true, force: true });
	});

	it("writes every row, a line each, and hands the file back whole or by Range", async () => {
		const bucket = new MemoryBucket();
		const { call } = setup(engine, bucket);
		const made = await call("POST", "/v0/exports", {
			query: "SELECT uuid, properties.n AS n FROM events ORDER BY uuid",
			window: WINDOW,
		});
		expect(made.status, made.text).toBe(201);
		const answer = bodyOf(made.text);
		expect(v.is(schema.ExportAnswer, answer)).toBe(true);
		const file = answer.export as Record<string, unknown>;
		expect(file).toMatchObject({
			format: "ndjson",
			rows: 40,
			columns: ["uuid", "n"],
			types: ["string", "string"],
			expires_at: new Date(NOW + EXPORT_TTL_MS).toISOString(),
		});
		// Every row, once, whatever the page size would have been.
		const whole = await call("GET", file.url as string);
		expect(whole.status).toBe(200);
		expect(whole.headers.get("content-type")).toBe("application/x-ndjson");
		expect(Number(whole.headers.get("content-length"))).toBe(file.bytes);
		const lines = whole.text
			.trimEnd()
			.split("\n")
			.map((line) => JSON.parse(line));
		expect(lines).toEqual(
			Array.from({ length: 40 }, (_, i) => ({
				uuid: i.toString(16).padStart(32, "0"),
				n: String(i),
			})),
		);
		const part = await call("GET", file.url as string, undefined, ADMIN, { range: "bytes=10-19" });
		expect(part.status).toBe(206);
		expect(part.headers.get("content-range")).toBe(`bytes 10-19/${file.bytes}`);
		expect(part.text).toBe(whole.text.slice(10, 20));
		const last = await call("GET", file.url as string, undefined, ADMIN, { range: "bytes=-5" });
		expect(last.text).toBe(whole.text.slice(-5));
	});

	it("reads a window's late arrivals too, each row once, where the late index found them", async () => {
		const bucket = new MemoryBucket();
		const { call } = setup(engine, bucket, NOW, {
			late_index: async (asks) =>
				asks.map(() => [
					{ from: new Date("2026-09-24T10:00:00Z"), to: new Date("2026-09-24T13:00:00Z") },
				]),
		});
		const made = await call("POST", "/v0/exports", {
			query: "SELECT uuid FROM events",
			window: WINDOW,
		});
		expect(made.status, made.text).toBe(201);
		const answer = bodyOf(made.text);
		expect((answer.export as Record<string, unknown>).rows).toBe(40);
		expect(JSON.stringify(answer.meta)).toContain(
			"OR (e.__ingest_ts >= TIMESTAMP '2026-09-24 09:55:00.000' AND e.__ingest_ts < TIMESTAMP '2026-09-24 13:05:00.000')",
		);
	});

	it("keeps an export a day, and the sweep deletes it after", async () => {
		const bucket = new MemoryBucket();
		const { call } = setup(engine, bucket);
		const made = await call("POST", "/v0/exports", {
			query: "SELECT uuid FROM events",
			window: WINDOW,
		});
		const url = (bodyOf(made.text).export as { url: string }).url;
		const later = setup(engine, bucket, NOW + EXPORT_TTL_MS);
		expect((await later.call("GET", url)).status).toBe(404);
		expect(await sweepExports(bucket as unknown as R2Bucket, NOW + EXPORT_TTL_MS - 1)).toBe(0);
		expect(await sweepExports(bucket as unknown as R2Bucket, NOW + EXPORT_TTL_MS)).toBe(1);
		expect(bucket.objects.size).toBe(0);
		expect((await call("GET", "/v0/exports/not-an-id")).status).toBe(404);
	});

	it("prices a dry run, and needs a bucket and `sql:read`", async () => {
		const bucket = new MemoryBucket();
		const { call } = setup(engine, bucket);
		// Pricing needs the manifests, which this test has not: said, not guessed.
		const dry = await call("POST", "/v0/exports", {
			query: "SELECT uuid FROM events",
			window: WINDOW,
			dry_run: true,
		});
		expect(bodyOf(dry.text)).toMatchObject({ code: "not_configured" });
		expect(bucket.objects.size).toBe(0);
		expect(
			bodyOf(
				(
					await setup(engine).call("POST", "/v0/exports", {
						query: "SELECT 1 FROM events",
						window: WINDOW,
					})
				).text,
			),
		).toMatchObject({ code: "not_configured", detail: expect.stringContaining("EXPORTS") });
		const reader = bodyOf(
			(await call("POST", "/v0/tokens", { label: "t", scopes: ["event:read"] })).text,
		).token as string;
		expect(
			(await call("POST", "/v0/exports", { query: "SELECT 1 FROM events", window: WINDOW }, reader))
				.status,
		).toBe(403);
		expect(
			bodyOf(
				(
					await call("POST", "/v0/exports", {
						query: "SELECT 1 FROM events",
						window: WINDOW,
						limit: 5,
					})
				).text,
			),
		).toMatchObject({ code: "unknown_field", attr: "limit" });
	});
});

describe("an export past a part's worth", () => {
	it("is written in parts of one size, the last smaller, and read back whole", async () => {
		// 30,000 rows of about 400 bytes: two parts and a bit.
		const filler = "x".repeat(380);
		const engine: QueryEngine = {
			run: async () => ({ rows: [] }),
			streamText: async () => ({
				rows: (async function* () {
					for (let i = 0; i < 30_000; i++) yield JSON.stringify({ i, filler });
				})(),
				columns: () => [
					{ name: "i", type: "int64" },
					{ name: "filler", type: "string" },
				],
				tail: () => ({ scanned_bytes: 1 }),
			}),
		};
		const bucket = new MemoryBucket();
		const { call } = setup(engine, bucket);
		const made = await call("POST", "/v0/exports", {
			query: "SELECT uuid FROM events",
			window: WINDOW,
		});
		expect(made.status, made.text).toBe(201);
		const file = bodyOf(made.text).export as { url: string; rows: number; bytes: number };
		expect(file.rows).toBe(30_000);
		const [sizes] = bucket.partSizes;
		expect(sizes?.slice(0, -1).every((size) => size === PART_BYTES)).toBe(true);
		expect(sizes?.length).toBe(Math.ceil(file.bytes / PART_BYTES));
		const whole = await call("GET", file.url);
		const lines = whole.text.trimEnd().split("\n");
		expect(lines).toHaveLength(30_000);
		expect(JSON.parse(lines[29_999] as string)).toEqual({ i: 29_999, filler });
	});
});
