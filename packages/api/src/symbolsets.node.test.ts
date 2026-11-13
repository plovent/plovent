/**
 * Symbol sets, releases and stack frames (API.md §5.22), held to PostHog's
 * tests of them at `6e7cc9f` (`products/error_tracking/backend/tests/api/
 * test_error_tracking_api.py`), R2 in memory. Not here: the legacy
 * `chunk_ids` start, the deprecated single-set endpoints, transfer
 * acceleration, and PostHog's analytics events; the presigned URLs are the
 * Worker's own, so their tests are of uploading through them.
 */

import { memoryIssueStore, type StoredSymbolSet, uuidV7 } from "@plovent/error-tracking";
import { describe, expect, it } from "vitest";
import { type ApiEnv, type ApiOptions, handleApi } from "./api.ts";
import { MemoryTokenStore } from "./tokens.ts";

const ADMIN = "admin-secret-for-tests";
const ENV: ApiEnv = { ADMIN_TOKEN: ADMIN, PROJECT_ID: "test" };

type Json = Record<string, unknown>;

/** R2, as much of it as the API uses. */
function bucket() {
	const objects = new Map<string, Uint8Array>();
	const r2 = {
		async put(key: string, value: ReadableStream | ArrayBuffer | Uint8Array | string) {
			const bytes =
				typeof value === "string"
					? new TextEncoder().encode(value)
					: value instanceof Uint8Array
						? value
						: value instanceof ArrayBuffer
							? new Uint8Array(value)
							: new Uint8Array(await new Response(value).arrayBuffer());
			objects.set(key, bytes);
			return { key, size: bytes.length };
		},
		async get(key: string) {
			const found = objects.get(key);
			if (!found) return null;
			return {
				size: found.length,
				body: new Response(found).body,
				arrayBuffer: async () => found.slice().buffer,
			};
		},
		async head(key: string) {
			const found = objects.get(key);
			return found ? { size: found.length } : null;
		},
		async delete(key: string) {
			objects.delete(key);
		},
	};
	return { objects, r2: r2 as unknown as R2Bucket };
}

function project(now = "2026-10-02T12:00:00Z") {
	const issues = memoryIssueStore();
	const tokens = new MemoryTokenStore();
	const clock = { now: Date.parse(now) };
	const { objects, r2 } = bucket();
	const send = async (request: Request) => {
		const response = await handleApi(request, ENV, {
			tokens,
			issues,
			symbolSets: r2,
			now: () => clock.now,
		});
		if (!response) throw new Error(`nothing answered ${request.method} ${request.url}`);
		const text = await response.text();
		let body: Json = {};
		try {
			body = (text ? JSON.parse(text) : {}) as Json;
		} catch {
			body = { text };
		}
		return { status: response.status, body, headers: response.headers };
	};
	const call = (method: string, path: string, body?: unknown, auth = `Bearer ${ADMIN}`) =>
		send(
			new Request(`https://example.com${path}`, {
				method,
				headers: { authorization: auth, "content-type": "application/json" },
				...(body === undefined ? {} : { body: JSON.stringify(body) }),
			}),
		);
	/** A symbol set row as PostHog's tests make them. */
	const makeSet = (fields: Partial<StoredSymbolSet> & { ref: string }): StoredSymbolSet => {
		const row: StoredSymbolSet = {
			id: uuidV7(clock.now),
			storage_key: null,
			content_hash: null,
			failure_reason: null,
			release_id: null,
			created_at: clock.now,
			last_used: null,
			upload_token: null,
			upload_expires: null,
			upload_length: null,
			download_token: null,
			download_expires: null,
			...fields,
		};
		clock.now += 1;
		issues.symbols.putSet(row);
		return row;
	};
	const makeRelease = async (fields: {
		hash_id: string;
		version?: string;
		project?: string;
		metadata?: unknown;
	}) => {
		const made = await issues.createRelease(
			{
				version: fields.version ?? "1.0.0",
				project: fields.project ?? "test",
				hash_id: fields.hash_id,
				metadata: fields.metadata ?? null,
			},
			clock.now,
		);
		clock.now += 1;
		if ("hash_in_use" in made) throw new Error("hash in use");
		return made;
	};
	const setOf = (ref: string) => issues.symbols.setByRef(ref);
	const SETS = "/v0/error_tracking/symbol_sets";
	return { call, send, issues, clock, objects, makeSet, makeRelease, setOf, SETS };
}

describe("checking uploads", () => {
	it("test_caps_the_symbol_sets_per_request", async () => {
		const { call, SETS } = project();
		const sets = (n: number) =>
			Array.from({ length: n }, (_, i) => ({ chunk_id: `chunk-${i}`, content_hash: "hash" }));
		expect(
			(await call("POST", `${SETS}/bulk_check_upload`, { symbol_sets: sets(1000) })).status,
		).toBe(200);
		const over = await call("POST", `${SETS}/bulk_check_upload`, { symbol_sets: sets(1001) });
		expect([over.status, over.body.attr]).toEqual([400, "symbol_sets"]);
	});

	const CASES: Array<
		[string, { content_hash: string | null; bound: boolean } | null, boolean, Json, boolean]
	> = [
		["missing", null, false, {}, true],
		["unchanged", { content_hash: "hash", bound: false }, false, {}, false],
		["pending", { content_hash: null, bound: false }, false, {}, true],
		["changed_with_force", { content_hash: "other", bound: false }, false, { force: true }, true],
		[
			"changed_with_skip_on_conflict",
			{ content_hash: "other", bound: false },
			false,
			{ skip_on_conflict: true },
			false,
		],
		["unchanged_needing_release_bound", { content_hash: "hash", bound: false }, true, {}, true],
		["unchanged_with_release_bound", { content_hash: "hash", bound: true }, true, {}, false],
	];
	for (const [name, existing, namesRelease, flags, toUpload] of CASES) {
		it(`test_bulk_check_upload_reports_chunks_bulk_start_upload_needs: ${name}`, async () => {
			const { call, makeSet, makeRelease, setOf, SETS } = project();
			const release = await makeRelease({ hash_id: "check-release" });
			const chunk = `chunk-${name}`;
			if (existing) {
				makeSet({
					ref: chunk,
					storage_key: "existing",
					content_hash: existing.content_hash,
					release_id: existing.bound ? release.id : null,
				});
			}
			const upload: Json = { chunk_id: chunk, content_hash: "hash" };
			if (namesRelease) upload.release_id = release.id;
			const response = await call("POST", `${SETS}/bulk_check_upload`, {
				symbol_sets: [upload],
				...flags,
			});
			expect([response.status, response.body]).toEqual([
				200,
				{ chunk_ids_to_upload: toUpload ? [chunk] : [] },
			]);
			const row = setOf(chunk);
			if (!existing) expect(row).toBeNull();
			else {
				expect(row).toMatchObject({
					storage_key: "existing",
					content_hash: existing.content_hash,
					release_id: existing.bound ? release.id : null,
				});
				expect(row?.last_used !== null).toBe(!toUpload);
			}
		});
	}

	for (const [name, hash, otherRelease, repeated, code] of [
		["content_mismatch", "other", false, false, "content_hash_mismatch"],
		["release_mismatch", "hash", true, false, "release_id_mismatch"],
		["duplicate_chunk_ids", "hash", false, true, "invalid_chunk_ids"],
	] as const) {
		it(`test_bulk_check_upload_rejects_conflicts_before_any_upload: ${name}`, async () => {
			const { call, makeSet, makeRelease, SETS } = project();
			const bound = await makeRelease({ hash_id: "bound-release" });
			const other = await makeRelease({ hash_id: "other-release", version: "1.0.1" });
			makeSet({
				ref: "chunk",
				storage_key: "existing",
				content_hash: "hash",
				release_id: bound.id,
			});
			const upload: Json = { chunk_id: "chunk", content_hash: hash };
			if (otherRelease) upload.release_id = other.id;
			const response = await call("POST", `${SETS}/bulk_check_upload`, {
				symbol_sets: repeated ? [upload, upload] : [upload],
			});
			expect([response.status, response.body.code]).toEqual([400, code]);
		});
	}
});

describe("a deployment of several sites (API.md §3.2)", () => {
	it("names the project in the URLs it gives out, which then need no token", async () => {
		const issues = memoryIssueStore();
		const { r2 } = bucket();
		const sites = [
			{ id: "main", token: "phc_main", name: "Main" },
			{ id: "site", token: "phc_site", name: "Site" },
		];
		const elsewhere = memoryIssueStore();
		const options: ApiOptions = {
			tokens: new MemoryTokenStore(),
			now: () => Date.parse("2026-10-02T12:00:00Z"),
			symbolSets: r2,
			projects: {
				list: () => sites,
				defaultProject: sites[0] as (typeof sites)[number],
				optionsFor: (site) => ({ issues: site.id === "site" ? issues : elsewhere }),
			},
		};
		const send = (url: string, init: RequestInit) =>
			handleApi(new Request(url, init), ENV, options);
		const started = await send(
			"https://example.com/v0/error_tracking/symbol_sets/bulk_start_upload",
			{
				method: "POST",
				headers: {
					authorization: `Bearer ${ADMIN}`,
					"content-type": "application/json",
					"x-plovent-project": "site",
				},
				body: JSON.stringify({ symbol_sets: [{ chunk_id: "c", content_length: 3 }] }),
			},
		);
		expect(started?.status).toBe(201);
		if (!started) throw new Error("nothing answered");
		const entry = ((await started.json()) as { id_map: Record<string, Json> }).id_map.c as Json;
		const url = new URL(entry.presigned_put_url as string);
		expect(url.searchParams.get("project")).toBe("site");
		const put = (at: URL) =>
			send(at.href, { method: "PUT", headers: { "content-length": "3" }, body: "abc" });
		// Without its project, the default's, which started no such upload.
		const bare = new URL(url);
		bare.searchParams.delete("project");
		expect((await put(bare))?.status).toBe(403);
		expect((await put(url))?.status).toBe(200);
	});
});

describe("starting uploads", () => {
	it("test_can_start_bulk_symbol_set_upload, its POST form keyed by the storage key", async () => {
		const { call, setOf, SETS } = project();
		const [one, two] = [uuidV7(), uuidV7()];
		const response = await call("POST", `${SETS}/bulk_start_upload`, {
			symbol_sets: [{ chunk_id: one }, { chunk_id: two }],
		});
		expect(response.status).toBe(201);
		const idMap = response.body.id_map as Record<string, Json>;
		expect(Object.keys(idMap).sort()).toEqual([one, two].sort());
		const row = setOf(one);
		expect(idMap[one]).toMatchObject({
			symbol_set_id: row?.id,
			presigned_url: { fields: { key: row?.storage_key } },
		});
		expect(idMap[one]).not.toHaveProperty("fallback_presigned_url");
		expect(row?.last_used).not.toBeNull();
	});

	it("test_bulk_start_upload_omits_presigned_put_without_content_length; signs one for a declared length", async () => {
		const { call, setOf, SETS } = project();
		const without = await call("POST", `${SETS}/bulk_start_upload`, {
			symbol_sets: [{ chunk_id: "a", content_hash: "hash" }],
		});
		expect((without.body.id_map as Record<string, Json>).a).not.toHaveProperty("presigned_put_url");
		const declared = await call("POST", `${SETS}/bulk_start_upload`, {
			symbol_sets: [{ chunk_id: "b", content_hash: "hash", content_length: 1234 }],
		});
		const entry = (declared.body.id_map as Record<string, Json>).b as Json;
		expect(entry.presigned_put_url).toMatch(
			new RegExp(
				`^https://example\\.com/v0/error_tracking/symbol_sets/${setOf("b")?.id}/upload\\?token=[0-9a-f]{64}$`,
				"u",
			),
		);
		expect(entry).not.toHaveProperty("fallback_presigned_put_url");
		expect(entry.presigned_url).toMatchObject({ fields: { key: setOf("b")?.storage_key } });
	});

	it("test_bulk_start_upload_rejects_oversized_content_length", async () => {
		const { call, setOf, SETS } = project();
		const response = await call("POST", `${SETS}/bulk_start_upload`, {
			symbol_sets: [
				{ chunk_id: "big", content_hash: "hash", content_length: 100 * 1024 * 1024 + 1 },
			],
		});
		expect([response.status, response.body.code]).toEqual([400, "file_too_large"]);
		expect(setOf("big")).toBeNull();
	});

	it("test_bulk_start_upload_skips_uploaded_symbol_sets", async () => {
		const { call, makeSet, makeRelease, setOf, SETS } = project();
		const release = await makeRelease({ hash_id: "test-release" });
		makeSet({
			ref: "existing",
			storage_key: "existing",
			content_hash: "already_uploaded",
			release_id: release.id,
		});
		const response = await call("POST", `${SETS}/bulk_start_upload`, {
			symbol_sets: [
				{ chunk_id: "existing", release_id: release.id, content_hash: "already_uploaded" },
				{ chunk_id: "new", release_id: release.id, content_hash: "new_hash" },
			],
		});
		expect(response.status).toBe(201);
		const idMap = response.body.id_map as Record<string, Json>;
		expect(Object.keys(idMap)).toEqual(["new"]);
		expect(setOf("existing")).toMatchObject({ storage_key: "existing", release_id: release.id });
		expect(setOf("existing")?.last_used).not.toBeNull();
		expect(setOf("new")).toMatchObject({ release_id: release.id });
		expect(idMap.new?.symbol_set_id).toBe(setOf("new")?.id);
	});

	for (const [name, ageHours, refreshed] of [
		["never_used", null, true],
		["used_before_the_refresh_interval", 13, true],
		["used_within_the_refresh_interval", 1, false],
	] as const) {
		it(`test_bulk_start_upload_marks_unchanged_symbol_sets_as_used: ${name}`, async () => {
			const { call, clock, makeSet, setOf, SETS } = project();
			const lastUsed = ageHours === null ? null : clock.now - ageHours * 3_600_000;
			makeSet({
				ref: "chunk",
				storage_key: "existing",
				content_hash: "already_uploaded",
				last_used: lastUsed,
			});
			const response = await call("POST", `${SETS}/bulk_start_upload`, {
				symbol_sets: [{ chunk_id: "chunk", content_hash: "already_uploaded" }],
			});
			expect([response.status, response.body]).toEqual([201, { id_map: {} }]);
			expect(setOf("chunk")?.last_used).toBe(refreshed ? clock.now : lastUsed);
		});
	}

	for (const [name, flags, status, code, outcome] of [
		["default_rejects", {}, 400, "content_hash_mismatch", "unchanged"],
		["skip_on_conflict", { skip_on_conflict: true }, 201, undefined, "unchanged"],
		["force", { force: true }, 201, undefined, "overwritten"],
		[
			"force_and_skip_rejected",
			{ force: true, skip_on_conflict: true },
			400,
			"invalid_conflict_handling",
			"unchanged",
		],
	] as const) {
		it(`test_bulk_start_upload_handles_content_mismatch: ${name}`, async () => {
			const { call, makeSet, setOf, SETS } = project();
			const row = makeSet({
				ref: "chunk",
				storage_key: "existing",
				content_hash: "already_uploaded",
			});
			const response = await call("POST", `${SETS}/bulk_start_upload`, {
				symbol_sets: [{ chunk_id: "chunk", content_hash: "different_hash" }],
				...flags,
			});
			expect(response.status).toBe(status);
			if (code) expect(response.body.code).toBe(code);
			if (outcome === "overwritten") {
				expect((response.body.id_map as Record<string, Json>).chunk?.symbol_set_id).toBe(row.id);
				expect(setOf("chunk")?.storage_key).not.toBe("existing");
				expect(setOf("chunk")?.content_hash).toBeNull();
			} else {
				expect(setOf("chunk")).toMatchObject({
					storage_key: "existing",
					content_hash: "already_uploaded",
				});
			}
		});
	}

	it("test_bulk_start_upload_fail_restart_with_no_content_hash", async () => {
		const { call, makeSet, SETS } = project();
		makeSet({ ref: "chunk", storage_key: "existing", content_hash: "already_uploaded" });
		const response = await call("POST", `${SETS}/bulk_start_upload`, {
			symbol_sets: [{ chunk_id: "chunk" }],
		});
		expect([response.status, response.body.code]).toEqual([400, "content_hash_required"]);
	});

	for (const [name, endpoint, releaseId] of [
		["start_upload_unknown", "bulk_start_upload", "01920000-0000-7000-8000-000000000000"],
		["start_upload_malformed", "bulk_start_upload", "not-a-uuid"],
		["check_upload_unknown", "bulk_check_upload", "01920000-0000-7000-8000-000000000000"],
		["check_upload_malformed", "bulk_check_upload", "not-a-uuid"],
	] as const) {
		it(`test_bulk_upload_rejects_bad_release: ${name}`, async () => {
			const { call, setOf, SETS } = project();
			const response = await call("POST", `${SETS}/${endpoint}`, {
				symbol_sets: [{ chunk_id: "chunk", release_id: releaseId, content_hash: "hash" }],
			});
			expect([response.status, response.body.code]).toEqual([400, "invalid_release_id"]);
			expect(setOf("chunk")).toBeNull();
		});
	}

	it("test_bulk_start_upload_allows_no_release", async () => {
		const { call, SETS } = project();
		const response = await call("POST", `${SETS}/bulk_start_upload`, {
			symbol_sets: [
				{ chunk_id: uuidV7(), release_id: null, content_hash: "hash" },
				{ chunk_id: uuidV7(), content_hash: "hash" },
				{ chunk_id: uuidV7(), content_hash: null },
				{ chunk_id: uuidV7() },
			],
		});
		expect(response.status).toBe(201);
	});

	it("test_bulk_start_upload_updates_release_for_pending_symbol_set; restarts a pending upload", async () => {
		const { call, makeRelease, setOf, SETS } = project();
		await call("POST", `${SETS}/bulk_start_upload`, { symbol_sets: [{ chunk_id: "chunk" }] });
		const first = setOf("chunk");
		const release = await makeRelease({ hash_id: "later-release", version: "1.0.1" });
		const response = await call("POST", `${SETS}/bulk_start_upload`, {
			symbol_sets: [{ chunk_id: "chunk", release_id: release.id, content_hash: "pending_hash" }],
		});
		expect(response.status).toBe(201);
		expect(setOf("chunk")).toMatchObject({ release_id: release.id, id: first?.id });
		expect(setOf("chunk")?.storage_key).not.toBe(first?.storage_key);
		expect((response.body.id_map as Record<string, Json>).chunk?.symbol_set_id).toBe(first?.id);
	});

	it("test_bulk_start_upload_updates_release_for_uploaded_symbol_set", async () => {
		const { call, makeSet, makeRelease, setOf, SETS } = project();
		makeSet({ ref: "chunk", storage_key: "uploaded_ptr", content_hash: "uploaded_hash" });
		const release = await makeRelease({ hash_id: "retro-release", version: "1.0.2" });
		const response = await call("POST", `${SETS}/bulk_start_upload`, {
			symbol_sets: [{ chunk_id: "chunk", release_id: release.id, content_hash: "uploaded_hash" }],
		});
		expect([response.status, response.body]).toEqual([201, { id_map: {} }]);
		expect(setOf("chunk")).toMatchObject({ release_id: release.id, storage_key: "uploaded_ptr" });
	});

	it("test_bulk_start_upload_rejects_release_change", async () => {
		const { call, makeSet, makeRelease, setOf, SETS } = project();
		const first = await makeRelease({ hash_id: "first-release" });
		const second = await makeRelease({ hash_id: "second-release", version: "1.0.1" });
		makeSet({ ref: "chunk", storage_key: "stored", content_hash: "hash", release_id: first.id });
		const response = await call("POST", `${SETS}/bulk_start_upload`, {
			symbol_sets: [{ chunk_id: "chunk", release_id: second.id, content_hash: "hash" }],
		});
		expect([response.status, response.body.code]).toEqual([400, "release_id_mismatch"]);
		expect(setOf("chunk")?.release_id).toBe(first.id);
	});
});

describe("uploading and finishing", () => {
	it("a file PUT to its upload URL, then finished: posthog-cli's whole upload", async () => {
		const { call, send, objects, setOf, SETS } = project();
		const file = new TextEncoder().encode("posthog_error_tracking-file-bytes");
		const started = await call("POST", `${SETS}/bulk_start_upload`, {
			symbol_sets: [{ chunk_id: "chunk", content_hash: "the-hash", content_length: file.length }],
		});
		const entry = (started.body.id_map as Record<string, Json>).chunk as Json;
		const put = await send(
			new Request(entry.presigned_put_url as string, {
				method: "PUT",
				headers: { "content-length": String(file.length) },
				body: file,
			}),
		);
		expect(put.status).toBe(200);
		expect(objects.get(setOf("chunk")?.storage_key as string)).toEqual(file);
		// Not usable until finished.
		expect(setOf("chunk")?.content_hash).toBeNull();
		const finished = await call("POST", `${SETS}/bulk_finish_upload`, {
			content_hashes: { [entry.symbol_set_id as string]: "the-hash" },
		});
		expect([finished.status, finished.body]).toEqual([201, { success: true }]);
		expect(setOf("chunk")?.content_hash).toBe("the-hash");
		// The URL is spent: the set is no longer pending.
		const again = await send(
			new Request(entry.presigned_put_url as string, {
				method: "PUT",
				headers: { "content-length": String(file.length) },
				body: file,
			}),
		);
		expect(again.status).toBe(403);
	});

	it("refuses a PUT whose secret is wrong or lapsed, or whose length is not the declared one", async () => {
		const { call, send, clock, SETS } = project();
		const started = await call("POST", `${SETS}/bulk_start_upload`, {
			symbol_sets: [{ chunk_id: "chunk", content_hash: "h", content_length: 3 }],
		});
		const url = ((started.body.id_map as Record<string, Json>).chunk as Json)
			.presigned_put_url as string;
		const put = (target: string, body: string) =>
			send(
				new Request(target, {
					method: "PUT",
					headers: { "content-length": String(body.length) },
					body,
				}),
			);
		expect((await put(url.replace(/token=[0-9a-f]+/u, "token=nope"), "abc")).status).toBe(403);
		expect((await put(url, "abcd")).body.code).toBe("content_length_mismatch");
		clock.now += 301_000;
		expect((await put(url, "abc")).status).toBe(403);
		// A form POST is AWS's alone.
		expect((await send(new Request(url, { method: "POST", body: "x" }))).status).toBe(405);
	});

	it("test_can_finish_bulk_symbol_set_upload", async () => {
		const { call, makeSet, objects, setOf, SETS } = project();
		const one = makeSet({ ref: "one", storage_key: "file/name1" });
		const two = makeSet({ ref: "two", storage_key: "file/name2" });
		objects.set("file/name1", new Uint8Array(1000));
		objects.set("file/name2", new Uint8Array(1000));
		const response = await call("POST", `${SETS}/bulk_finish_upload`, {
			content_hashes: { [one.id]: "hash_one", [two.id]: "hash_two" },
		});
		expect(response.status).toBe(201);
		expect([setOf("one")?.content_hash, setOf("two")?.content_hash]).toEqual([
			"hash_one",
			"hash_two",
		]);
	});

	it("test_bulk_finish_upload_rejects_unknown_symbol_set_ids", async () => {
		const { call, SETS } = project();
		const response = await call("POST", `${SETS}/bulk_finish_upload`, {
			content_hashes: { [uuidV7()]: "hash" },
		});
		expect([response.status, response.body.code]).toEqual([400, "symbol_set_not_found"]);
	});

	it("test_bulk_finish_upload_preserves_pending_symbol_set_when_file_is_not_found", async () => {
		const { call, makeSet, objects, setOf, SETS } = project();
		const row = makeSet({ ref: "pending", storage_key: "file/name" });
		const body = { content_hashes: { [row.id]: "hash" } };
		const missing = await call("POST", `${SETS}/bulk_finish_upload`, body);
		expect([missing.status, missing.body.code]).toEqual([400, "file_not_found"]);
		expect(setOf("pending")?.content_hash).toBeNull();
		objects.set("file/name", new Uint8Array(1000));
		expect((await call("POST", `${SETS}/bulk_finish_upload`, body)).status).toBe(201);
		expect(setOf("pending")?.content_hash).toBe("hash");
	});

	it("a finished file that is empty deletes its set; an empty finish is done at once", async () => {
		const { call, makeSet, objects, setOf, SETS } = project();
		const row = makeSet({ ref: "empty", storage_key: "file/empty" });
		objects.set("file/empty", new Uint8Array(0));
		const response = await call("POST", `${SETS}/bulk_finish_upload`, {
			content_hashes: { [row.id]: "h" },
		});
		expect([response.status, response.body.code]).toEqual([400, "file_too_large"]);
		expect(setOf("empty")).toBeNull();
		expect(objects.has("file/empty")).toBe(false);
		expect((await call("POST", `${SETS}/bulk_finish_upload`, { content_hashes: {} })).status).toBe(
			201,
		);
	});
});

describe("symbol sets", () => {
	it("test_can_bulk_delete_symbol_sets; test_bulk_delete_requires_ids", async () => {
		const { call, makeSet, setOf, SETS } = project();
		const [a, b] = [makeSet({ ref: "source_1" }), makeSet({ ref: "source_2" })];
		makeSet({ ref: "source_3" });
		const response = await call("POST", `${SETS}/bulk_delete`, { ids: [a.id, b.id] });
		expect([response.status, response.body]).toEqual([200, { deleted: 2 }]);
		expect([setOf("source_1"), setOf("source_2"), setOf("source_3")?.ref]).toEqual([
			null,
			null,
			"source_3",
		]);
		expect((await call("POST", `${SETS}/bulk_delete`, {})).status).toBe(400);
	});

	it("test_fetching_symbol_sets_filters_by_status_ref_and_order", async () => {
		const { call, makeSet, SETS } = project();
		makeSet({ ref: "source_b", storage_key: "symbolsets/source_b", content_hash: "h" });
		makeSet({ ref: "source_a", failure_reason: "Source map not found" });
		const valid = await call("GET", `${SETS}?status=valid&order_by=ref`);
		const results = valid.body.results as Json[];
		expect(results.map((one) => [one.ref, one.has_uploaded_file])).toEqual([["source_b", true]]);
		expect(results[0]).not.toHaveProperty("storage_ptr");
		expect(results[0]).not.toHaveProperty("content_hash");
		const byRef = await call("GET", `${SETS}?ref=source_a`);
		expect((byRef.body.results as Json[]).map((one) => one.ref)).toEqual(["source_a"]);
	});

	it("test_fetching_symbol_sets_defaults_to_newest_first", async () => {
		const { call, makeSet, SETS } = project();
		for (const index of [0, 1, 2]) {
			makeSet({
				ref: `source_${index}`,
				storage_key: `symbolsets/source_${index}`,
				created_at: Date.parse(`2026-01-0${index + 1}T00:00:00Z`),
			});
		}
		const response = await call("GET", SETS);
		expect((response.body.results as Json[]).map((one) => one.ref)).toEqual([
			"source_2",
			"source_1",
			"source_0",
		]);
		expect(response.body).toMatchObject({ count: 3, next: null, previous: null });
	});

	for (const [name, search, expected] of [
		["ref_substring", "chunk-abc123", ["frontend-chunk-abc123"]],
		["release_version", "special", ["set_b"]],
		["release_project", "checkout", ["set_c"]],
		["release_commit_sha", "feedface", ["set_d"]],
		["case_insensitive", "CHECKOUT", ["set_c"]],
		["no_match", "zzznope", []],
	] as const) {
		it(`test_fetching_symbol_sets_search: ${name}`, async () => {
			const { call, makeSet, makeRelease, SETS } = project();
			const b = await makeRelease({
				hash_id: "hash_b",
				version: "9.9.9-special",
				project: "proj_b",
			});
			const c = await makeRelease({
				hash_id: "hash_c",
				version: "1.0.0",
				project: "checkout-service",
			});
			const d = await makeRelease({
				hash_id: "hash_d",
				version: "2.0.0",
				project: "proj_d",
				metadata: { git: { commit_id: "feedface999abc" } },
			});
			makeSet({ ref: "frontend-chunk-abc123", storage_key: "symbolsets/a" });
			makeSet({ ref: "set_b", storage_key: "symbolsets/b", release_id: b.id });
			makeSet({ ref: "set_c", storage_key: "symbolsets/c", release_id: c.id });
			makeSet({ ref: "set_d", storage_key: "symbolsets/d", release_id: d.id });
			const response = await call("GET", `${SETS}?search=${encodeURIComponent(search)}`);
			expect((response.body.results as Json[]).map((one) => one.ref).sort()).toEqual(
				[...expected].sort(),
			);
		});
	}

	it("test_fetching_symbol_set_by_id; test_symbol_set_list_query_validation_does_not_apply_to_retrieve", async () => {
		const { call, makeSet, SETS } = project();
		const row = makeSet({ ref: "source_1" });
		const found = await call("GET", `${SETS}/${row.id}`);
		expect(found.body).toMatchObject({ id: row.id, ref: "source_1", has_uploaded_file: false });
		expect(found.body).not.toHaveProperty("storage_ptr");
		expect((await call("GET", `${SETS}/${uuidV7()}`)).status).toBe(404);
		expect((await call("GET", `${SETS}?order_by=storage_ptr`)).status).toBe(400);
		expect((await call("GET", `${SETS}/${row.id}?order_by=storage_ptr`)).status).toBe(200);
	});

	it("test_symbol_set_storage_ptr_is_read_only", async () => {
		const { call, makeSet, setOf, SETS } = project();
		const row = makeSet({ ref: "source_1", storage_key: "symbolsets/source_1" });
		const response = await call("PATCH", `${SETS}/${row.id}`, {
			storage_ptr: "symbolsets/other_team_file",
		});
		expect(response.status).toBe(200);
		expect(setOf("source_1")?.storage_key).toBe("symbolsets/source_1");
	});

	it("test_download_symbol_set, its URL an hour long; without a file, 404", async () => {
		const { call, send, clock, makeSet, objects, SETS } = project();
		const row = makeSet({ ref: "source_1", storage_key: "symbolsets/source_1", content_hash: "h" });
		objects.set("symbolsets/source_1", new TextEncoder().encode("the map"));
		const response = await call("GET", `${SETS}/${row.id}/download`);
		expect(response.status).toBe(200);
		const url = response.body.url as string;
		expect(url).toMatch(
			new RegExp(
				`^https://example\\.com/v0/error_tracking/symbol_sets/${row.id}/file\\?token=`,
				"u",
			),
		);
		const file = await send(new Request(url));
		expect([file.status, file.body.text]).toEqual([200, "the map"]);
		clock.now += 3_600_001;
		expect((await send(new Request(url))).status).toBe(403);
		const none = makeSet({ ref: "source_2" });
		const missing = await call("GET", `${SETS}/${none.id}/download`);
		expect([missing.status, missing.body]).toEqual([
			404,
			{ detail: "Symbol set has no uploaded file." },
		]);
	});
});

describe("stack frames", () => {
	it("test_fetching_stack_frames", async () => {
		const { call, issues, makeSet, clock } = project();
		const set = makeSet({ ref: "source_1" });
		const other = makeSet({ ref: "source_2" });
		const frame = (rawId: string, setId: string) => ({
			id: uuidV7(clock.now),
			raw_id: rawId,
			part: 0,
			contents: {} as never,
			resolved: true,
			context: null,
			symbol_set_id: setId,
			created_at: clock.now,
		});
		await issues.saveFrames([frame("raw_id", set.id), frame("other_raw_id", other.id)]);
		const path = "/v0/error_tracking/stack_frames/batch_get";
		expect(((await call("POST", path)).body.results as Json[]).length).toBe(2);
		expect(
			((await call("POST", path, { raw_ids: ["raw_id"] })).body.results as Json[]).length,
		).toBe(1);
		const bySet = await call("POST", path, { symbol_set: set.id });
		expect((bySet.body.results as Json[]).map((one) => [one.raw_id, one.symbol_set_ref])).toEqual([
			["raw_id/0", "source_1"],
		]);
		const malformed = await call("POST", path, { raw_ids: ["abc/not-an-int"] });
		expect([malformed.status, malformed.body.results]).toEqual([200, []]);
	});
});

describe("releases", () => {
	it("test_release_writes_strip_credentials_from_remote_url", async () => {
		const { call, issues } = project();
		const created = await call("POST", "/v0/error_tracking/releases", {
			version: "1.0.0",
			project: "my-project",
			hash_id: "test-hash-123",
			metadata: {
				git: {
					commit_id: "abc123",
					remote_url: "https://user:password@example.com/repository.git?token=query#token=fragment",
				},
			},
		});
		expect(created.status).toBe(201);
		const release = await issues.releaseByHash("test-hash-123");
		expect(release?.metadata).toEqual({
			git: { commit_id: "abc123", remote_url: "https://example.com/repository.git" },
		});
		const patched = await call("PATCH", `/v0/error_tracking/releases/${release?.id}`, {
			metadata: {
				git: {
					commit_id: "def456",
					remote_url:
						"//x-access-token:secret@example.com/repository.git?access_token=query-secret",
				},
			},
		});
		expect(patched.status).toBe(204);
		expect((await issues.release(release?.id as string))?.metadata).toEqual({
			git: { commit_id: "def456", remote_url: "//example.com/repository.git" },
		});
	});

	it("test_fetch_release_by_hash_id; not found", async () => {
		const { call, makeRelease } = project();
		const release = await makeRelease({
			hash_id: "test-hash-123",
			version: "1.0.0",
			project: "my-project",
			metadata: { commit: "abc123" },
		});
		const found = await call("GET", "/v0/error_tracking/releases/hash/test-hash-123");
		expect(found.body).toMatchObject({
			id: release.id,
			hash_id: "test-hash-123",
			version: "1.0.0",
			project: "my-project",
			metadata: { commit: "abc123" },
		});
		expect((await call("GET", "/v0/error_tracking/releases/hash/nonexistent-hash")).status).toBe(
			404,
		);
	});

	it("test_releases_list_paginates; a hash in use is PostHog's `release_hash_in_use`", async () => {
		const { call, makeRelease } = project();
		for (let i = 0; i < 5; i++)
			await makeRelease({ hash_id: `hash-${i}`, version: `1.0.${i}`, project: "proj" });
		const page = await call("GET", "/v0/error_tracking/releases?limit=2&offset=1");
		expect(page.body.count).toBe(5);
		expect((page.body.results as Json[]).map((one) => one.hash_id)).toEqual(["hash-3", "hash-2"]);
		const taken = await call("POST", "/v0/error_tracking/releases", {
			version: "2",
			project: "proj",
			hash_id: "hash-0",
		});
		expect([taken.status, taken.body.code]).toEqual([400, "release_hash_in_use"]);
		expect(
			(await call("POST", "/v0/error_tracking/releases", { project: "proj" })).body.detail,
		).toBe("Version is required");
	});
});

describe("PostHog's paths, as posthog-cli calls them", () => {
	it("answers `/api/projects/{id}/error_tracking/…`, under `/posthog` or not, a `phx_` token as its own", async () => {
		const { call, makeRelease } = project();
		await makeRelease({ hash_id: "cli-hash" });
		for (const prefix of ["/posthog/api/projects/1", "/api/environments/1", "/api/projects/42"]) {
			const found = await call(
				"GET",
				`${prefix}/error_tracking/releases/hash/cli-hash/`,
				undefined,
				`Bearer phx_${ADMIN}`,
			);
			expect([prefix, found.status, found.body.hash_id]).toEqual([prefix, 200, "cli-hash"]);
		}
		const checked = await call(
			"POST",
			"/posthog/api/projects/1/error_tracking/symbol_sets/bulk_check_upload",
			{ symbol_sets: [{ chunk_id: "c", content_hash: "h" }] },
			`Bearer phx_${ADMIN}`,
		);
		expect(checked.body).toEqual({ chunk_ids_to_upload: ["c"] });
		expect(
			(await call("GET", "/api/projects/1/error_tracking/releases", undefined, "Bearer phx_wrong"))
				.status,
		).toBe(401);
	});

	it("refuses a NUL in a body sent to PostHog's paths as to the API's own (§3.6)", async () => {
		const { call } = project();
		for (const prefix of ["/posthog/api/projects/1", "/api/environments/1", "/v0"]) {
			const refused = await call(
				"POST",
				`${prefix}/error_tracking/symbol_sets/bulk_check_upload`,
				{ symbol_sets: [{ chunk_id: "c\u0000", content_hash: "h" }] },
				prefix === "/v0" ? undefined : `Bearer phx_${ADMIN}`,
			);
			expect([prefix, refused.status]).toEqual([prefix, 400]);
			expect(refused.body).toMatchObject({
				type: "validation_error",
				code: "invalid_value",
				attr: "symbol_sets[0].chunk_id",
			});
		}
	});

	it("reads nothing of a body before its credential is checked", async () => {
		const { send } = project();
		// A body with no end and no `Content-Length`, counted as it is read.
		let read = 0;
		const endless = () =>
			new ReadableStream<Uint8Array>(
				{
					pull(controller) {
						read += 1024;
						controller.enqueue(new Uint8Array(1024));
					},
				},
				{ highWaterMark: 0 },
			);
		for (const auth of ["Bearer phx_wrong", ""]) {
			const refused = await send(
				new Request(
					"https://example.com/api/projects/1/error_tracking/symbol_sets/bulk_start_upload",
					{
						method: "POST",
						headers: { authorization: auth, "content-type": "application/json" },
						body: endless(),
						duplex: "half",
					} as RequestInit,
				),
			);
			expect([auth, refused.status, read]).toEqual([auth, 401, 0]);
		}
	});
});
