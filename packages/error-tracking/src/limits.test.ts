/**
 * What error tracking keeps of what events, servers and the CLI send, within
 * a Durable Object's row of 2 MB (`SQL_LIMITS`), cut as it is made: each
 * frame's text, JSON and context; a symbol set's failure; a release's
 * fields; an upload's ref and hash (Plovent's own: PostHog keeps them whole,
 * in Postgres). The tables here refuse what a Durable Object's would
 * (`nodeSql`).
 */

import { rowBytes, SQL_LIMITS } from "@plovent/schema";
import { describe, expect, it } from "vitest";
import { nodeSql } from "../../destinations/src/sql.fixture.ts";
import {
	keptFrames,
	MAX_CONTEXT_LINES,
	MAX_FRAME_JSON_BYTES,
	MAX_VALUE_BYTES,
} from "./exceptions.ts";
import { type Context, contextLine, type Frame, type ResolvedFrame } from "./frames.ts";
import { byteLength } from "./hash.ts";
import { SymbolCaches, symbolResolver } from "./resolver.ts";
import { memoryIssueStore } from "./store.ts";
import {
	checkUploads,
	createRelease,
	finishUploads,
	MAX_CONTENT_HASH_CHARS,
	MAX_RELEASE_METADATA_BYTES,
	MAX_RELEASE_TEXT_CHARS,
	SqlSymbolTables,
	startUploads,
	type StoredFrame,
	SYMBOL_SCHEMA,
	truncateRef,
	updateRelease,
} from "./symbolstore.ts";

const NOW = Date.parse("2026-10-07T12:00:00Z");

/** Symbol tables on `node:sqlite`, held to a Durable Object's limits. */
function tables(): SqlSymbolTables {
	const sql = nodeSql();
	sql.db.exec(SYMBOL_SCHEMA);
	return new SqlSymbolTables(sql as unknown as SqlStorage);
}

const frame = (fields: Partial<Frame> = {}): Frame => ({
	raw_id: "a1b2/0",
	mangled_name: "handleClick",
	line: 12,
	column: 4,
	source: "https://example.com/app.js",
	in_app: true,
	resolved_name: "handleClick",
	lang: "javascript",
	resolved: true,
	synthetic: false,
	suspicious: false,
	...fields,
});

/** `n` lines of context about line 100: before, nearest first as a client sends them, and after. */
const sentContext = (n: number, text = "line"): Context => ({
	before: Array.from({ length: n }, (_, i) => contextLine(99 - i, text)),
	line: contextLine(100, text),
	after: Array.from({ length: n }, (_, i) => contextLine(101 + i, text)),
});

const one = (resolved: ResolvedFrame) => keptFrames([resolved])[0] as ResolvedFrame;

describe("a frame, as it is kept and fingerprinted", () => {
	it("is the same frame within its caps", () => {
		const resolved = {
			frame: frame({ code_variables: { a: "1" }, junk_drawer: { raw_frame: { fn_name: "f" } } }),
			context: sentContext(MAX_CONTEXT_LINES),
		};
		expect(one(resolved)).toEqual(resolved);
	});

	it("cuts each text field to 10,000 bytes, as cymbal cuts an exception's value", () => {
		for (const field of [
			"mangled_name",
			"source",
			"module",
			"resolved_name",
			"resolve_failure",
		] as const) {
			const at = "a".repeat(MAX_VALUE_BYTES);
			expect(one({ frame: frame({ [field]: at }) }).frame[field], field).toBe(at);
			const cut = one({ frame: frame({ [field]: `${at}a` }) }).frame[field] as string;
			expect(cut, field).toBe(`${"a".repeat(MAX_VALUE_BYTES - 3)}...`);
		}
	});

	it("keeps the JSON entries that fit, and none of one that cannot", () => {
		// Exactly the budget, as JSON: kept whole; a byte more, cut.
		const filler = (bytes: number) => ({ v: "x".repeat(bytes - '{"v":""}'.length) });
		expect(byteLength(JSON.stringify(filler(MAX_FRAME_JSON_BYTES)))).toBe(MAX_FRAME_JSON_BYTES);
		const whole = filler(MAX_FRAME_JSON_BYTES);
		expect(one({ frame: frame({ code_variables: whole }) }).frame.code_variables).toBe(whole);
		const past = filler(MAX_FRAME_JSON_BYTES + 1);
		expect(one({ frame: frame({ code_variables: past }) }).frame).not.toHaveProperty(
			"code_variables",
		);
		const over = { ...filler(MAX_FRAME_JSON_BYTES + 1), small: "kept" };
		expect(one({ frame: frame({ code_variables: over }) }).frame.code_variables).toEqual({
			small: "kept",
		});
		// Nothing fits: the field goes.
		const kept = one({
			frame: frame({ junk_drawer: { raw_frame: { source_url: "u".repeat(600_000) } } }),
		}).frame;
		expect(kept).not.toHaveProperty("junk_drawer");
		expect(one({ frame: frame({ code_variables: "v".repeat(600_000) }) }).frame).not.toHaveProperty(
			"code_variables",
		);
	});

	it("keeps 15 lines of context a side, those nearest its line, however they are ordered", () => {
		const sent = one({ frame: frame(), context: sentContext(MAX_CONTEXT_LINES + 1) }).context;
		expect(sent?.before.map((line) => line.number)).toEqual(
			Array.from({ length: MAX_CONTEXT_LINES }, (_, i) => 99 - i),
		);
		expect(sent?.after.map((line) => line.number)).toEqual(
			Array.from({ length: MAX_CONTEXT_LINES }, (_, i) => 101 + i),
		);
		// A source map's lines come in order: the nearest are the last.
		const mapped: Context = {
			before: Array.from({ length: 20 }, (_, i) => contextLine(80 + i, "x")),
			line: contextLine(100, "x"),
			after: [],
		};
		expect(one({ frame: frame(), context: mapped }).context?.before.map((l) => l.number)).toEqual(
			Array.from({ length: MAX_CONTEXT_LINES }, (_, i) => 85 + i),
		);
	});

	it("fits the worst an event can send into one row, which it would not fit whole", () => {
		// Control characters: six bytes each as JSON, the most any character takes.
		const text = "\u0001".repeat(3 * MAX_VALUE_BYTES);
		const blob = Object.fromEntries(
			Array.from({ length: 200 }, (_, i) => [`k${i}`, "\u0001".repeat(10_000)]),
		);
		const worst: ResolvedFrame = {
			frame: frame({
				mangled_name: text,
				source: text,
				module: text,
				resolved_name: text,
				resolve_failure: text,
				code_variables: blob,
				junk_drawer: blob,
			}),
			context: sentContext(10_000, "\u0001".repeat(1_000)),
		};
		const row = (resolved: ResolvedFrame): StoredFrame => ({
			id: "f1",
			raw_id: resolved.frame.raw_id,
			part: 0,
			contents: resolved.frame,
			resolved: true,
			context: resolved.context ?? null,
			symbol_set_id: null,
			created_at: NOW,
		});
		expect(() => tables().putFrame(row(worst))).toThrow(/SQLITE_TOOBIG/);
		const kept = one(worst);
		const size = rowBytes(JSON.stringify(kept.frame), JSON.stringify(kept.context));
		expect(size).toBeLessThan(1_400_000);
		expect(size).toBeLessThan(SQL_LIMITS.rowBytes);
		const kept_ = tables();
		kept_.putFrame(row(kept));
		expect(kept_.frames(kept.frame.raw_id)).toHaveLength(1);
	});
});

describe("a symbol set's failure, as it is kept", () => {
	/** The failure kept for a script at a URL of 3 MB, whose server answers `answer`. */
	async function failureFor(answer: (request: Request) => Response) {
		const store = memoryIssueStore();
		const url = `https://cdn.example.com/${"a".repeat(3_000_000)}.js`;
		const resolver = symbolResolver({
			store,
			fetch: { fetch: async (request) => answer(request) },
			caches: new SymbolCaches(),
			now: () => NOW,
		});
		const failed = await resolver.resolve({ url }, 0, 0);
		expect("kind" in failed).toBe(true);
		const [set] = store.symbols.sets();
		expect(set?.ref).toBe(truncateRef(url));
		return JSON.parse(set?.failure_reason as string) as {
			kind: string;
			url?: string;
			message?: string;
		};
	}

	it("names a URL of any length within an exception value's bytes, under a ref cut as refs are", async () => {
		// Its words name it…
		const refused = await failureFor(() => new Response("", { status: 404 }));
		expect(refused.kind).toBe("other");
		expect(refused.message).toContain("https://cdn.example.com/aaa");
		expect(byteLength(refused.message ?? "")).toBe(MAX_VALUE_BYTES);
		expect(refused.message?.endsWith("...")).toBe(true);
		// …or it is the URL itself: a script that names no map, and none beside it.
		const mapless = await failureFor((request) =>
			request.method === "GET"
				? new Response("console.log(1)\n", { status: 200 })
				: new Response("", { status: 404 }),
		);
		expect(mapless.kind).toBe("no_sourcemap");
		expect(byteLength(mapless.url ?? "")).toBe(MAX_VALUE_BYTES);
		expect(mapless.url?.endsWith("aaa...")).toBe(true);
	});
});

describe("releases and uploads, from bodies of 4 MiB", () => {
	it("keeps a release's version and project to 255 characters, and no metadata past 8 KiB", () => {
		const kept = tables();
		const big = "v".repeat(3_000_000);
		const release = createRelease(
			kept,
			{ version: big, project: `p${big}`, metadata: { notes: big } },
			NOW,
		);
		expect(release.version).toBe("v".repeat(MAX_RELEASE_TEXT_CHARS));
		expect(release.project).toBe(`p${"v".repeat(MAX_RELEASE_TEXT_CHARS - 1)}`);
		expect(release.metadata).toBeNull();
		expect(kept.release(release.id)).toMatchObject({ version: release.version, metadata: null });
		// At the cap, metadata is kept; past it, an update keeps what was there.
		const fits = { notes: "n".repeat(MAX_RELEASE_METADATA_BYTES - '{"notes":""}'.length) };
		expect(updateRelease(kept, release.id, { metadata: fits })?.metadata).toEqual(fits);
		const changed = updateRelease(kept, release.id, {
			project: big,
			metadata: { notes: `${fits.notes}n` },
		});
		expect(changed?.project).toBe("v".repeat(MAX_RELEASE_TEXT_CHARS));
		expect(changed?.metadata).toEqual(fits);
	});

	it("keeps an upload's chunk id as every ref is, and its hash to a SHA-512's 128 characters", () => {
		const kept = tables();
		const chunk = `c${"h".repeat(3_000_000)}`;
		const started = startUploads(kept, [{ chunk_id: chunk }], false, false, NOW, () => ({
			storageKey: "symbolsets/1",
			tokenHash: "t",
		}));
		expect("code" in started).toBe(false);
		const [set] = kept.sets();
		expect(set?.ref).toBe(truncateRef(chunk));
		const hash = "f".repeat(3_000_000);
		expect(finishUploads(kept, { [set?.id as string]: hash }, { [set?.id as string]: 10 })).toEqual(
			{},
		);
		expect(kept.set(set?.id as string)?.content_hash).toBe("f".repeat(MAX_CONTENT_HASH_CHARS));
		// The CLI asking again with what it sent finds it unchanged.
		expect(
			checkUploads(kept, [{ chunk_id: chunk, content_hash: hash }], false, false, NOW),
		).toEqual({
			chunk_ids_to_upload: [],
		});
	});
});
