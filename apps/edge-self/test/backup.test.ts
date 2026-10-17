/**
 * The daily backup (docs/recovery.md §6) over real R2 buckets in workerd:
 * what it copies and what it leaves, each object streamed whole with its
 * metadata, a copy made again only near its expiry, a run paged within its
 * subrequests, failures counted, and the live bucket refused as the backup.
 * Then the daily job's object running it from its alarm, and keeping its
 * heartbeat with what it copied (API.md §4.8).
 */

import { reset, runDurableObjectAlarm } from "cloudflare:test";
import { env } from "cloudflare:workers";
import { beforeEach, describe, expect, it, vi } from "vitest";
import {
	BACKUP_ALLOWANCE_MS,
	BACKUP_HEARTBEAT,
	BackupRefused,
	type BackupRun,
	backupPage,
	backupRun,
	type PageLimits,
	reportOf,
} from "../src/backup.ts";
import type { Beat } from "../src/health.ts";

const DAY = 86_400_000;

/** What the backup copies: the tables, whatever namespace, and the activity record's archive. */
const KEPT: Record<
	string,
	{ body: string; http?: R2HTTPMetadata; custom?: Record<string, string> }
> = {
	"__r2_data_catalog/0199-ns/0199-events/data/__ingest_ts_day=2026-10-15/00000-0-a.parquet": {
		body: "PAR1 a day's events PAR1",
		http: { contentType: "application/vnd.apache.parquet" },
	},
	"__r2_data_catalog/0199-ns/0199-events/metadata/00001-0199-b.gz.metadata.json": {
		body: "the table's metadata",
		http: { contentType: "application/json", cacheControl: "no-store" },
		custom: { written: "by the catalog" },
	},
	"__r2_data_catalog/0199-warehouse/0199-charges/metadata/snap-1-0-c.avro": {
		body: "Obj an import's manifest list",
	},
	"activity/default/0000000001-0000002000.ndjson": {
		body: '{"id":1,"scope":"FeatureFlag"}\n',
		http: { contentType: "application/x-ndjson" },
	},
};

/** What it never copies: recordings, exports, source maps, and what is staged for minutes. */
const LEFT_OUT = [
	"recordings/30d/default/session-1/0000000000001-0000000000002-ab",
	"exports/default/0199-q.csv",
	"symbolsets/0199-map",
	"evaluations/spill/default/e-1.json",
	"destinations/spill/default/i-1.json",
	"batch-exports/default/e-1/r-1/part-0.parquet",
];

async function seed(): Promise<void> {
	for (const [key, { body, http, custom }] of Object.entries(KEPT)) {
		await env.TABLES.put(key, body, {
			...(http ? { httpMetadata: http } : {}),
			...(custom ? { customMetadata: custom } : {}),
		});
	}
	for (const key of LEFT_OUT) await env.TABLES.put(key, "not backed up");
}

const limits = (over: Partial<PageLimits> = {}): PageLimits => ({
	now: Date.now(),
	subrequests: 10_000,
	until: Date.now() + 60_000,
	...over,
});

/** A run to its end, an invocation's page at a time: what it did, and in how many. */
async function whole(
	over: Partial<PageLimits> = {},
	live: R2Bucket = env.TABLES,
	backup: R2Bucket = env.BACKUP,
): Promise<{ run: BackupRun; invocations: number }> {
	const run = backupRun(Date.now());
	let invocations = 1;
	while (!(await backupPage(live, backup, run, limits(over)))) invocations++;
	return { run, invocations };
}

async function keys(bucket: R2Bucket): Promise<string[]> {
	const found: string[] = [];
	let cursor: string | undefined;
	do {
		const page = await bucket.list(cursor ? { cursor } : {});
		found.push(...page.objects.map((object) => object.key));
		cursor = page.truncated ? page.cursor : undefined;
	} while (cursor);
	return found;
}

beforeEach(async () => {
	await reset();
});

describe("the backup's copy", () => {
	it("copies the tables and the activity record's archive, each to its own key, and nothing else", async () => {
		await seed();
		const { run } = await whole();
		expect((await keys(env.BACKUP)).sort()).toEqual(Object.keys(KEPT).sort());
		const bytes = Object.values(KEPT).reduce((sum, { body }) => sum + body.length, 0);
		expect(reportOf(run)).toEqual({
			files_copied: 4,
			bytes_copied: bytes,
			files_skipped: 0,
			errors: 0,
		});
		// The live bucket is as it was.
		expect((await keys(env.TABLES)).length).toBe(Object.keys(KEPT).length + LEFT_OUT.length);
	});

	it("keeps each object's bytes and metadata", async () => {
		await seed();
		await whole();
		for (const [key, { body, http, custom }] of Object.entries(KEPT)) {
			const copy = await env.BACKUP.get(key);
			expect(await copy?.text()).toBe(body);
			expect(copy?.httpMetadata).toEqual(http ?? {});
			expect(copy?.customMetadata).toEqual(custom ?? {});
		}
	});

	it("streams an object of many megabytes through whole", async () => {
		const key = "__r2_data_catalog/0199-ns/0199-events/data/compacted-00000-big.parquet";
		const bytes = new Uint8Array(12 * 1024 * 1024);
		for (let at = 0; at < bytes.length; at += 65_536)
			crypto.getRandomValues(bytes.subarray(at, at + 65_536));
		await env.TABLES.put(key, bytes);
		const { run } = await whole();
		expect(run.bytes_copied).toBe(bytes.length);
		const digest = async (body: ArrayBuffer) =>
			new Uint8Array(await crypto.subtle.digest("SHA-256", body));
		const copy = await env.BACKUP.get(key);
		expect(await digest(await (copy as R2ObjectBody).arrayBuffer())).toEqual(
			await digest(bytes.buffer),
		);
	});

	it("copies a file again once its copy is six days old, or gone", async () => {
		await seed();
		await whole();
		// The next day: every copy fresh.
		const next = await whole({ now: Date.now() + DAY });
		expect(reportOf(next.run)).toMatchObject({ files_copied: 0, files_skipped: 4 });
		// Just short of six days on, still; just past, every one again, so a
		// file that then leaves the bucket keeps its copy 14 days of 21 at least.
		expect((await whole({ now: Date.now() + 6 * DAY - 60_000 })).run.files_copied).toBe(0);
		expect((await whole({ now: Date.now() + 6 * DAY + 60_000 })).run.files_copied).toBe(4);
		// A copy the lifecycle rule has deleted is missing, and is made again at once.
		const gone = Object.keys(KEPT)[0] as string;
		await env.BACKUP.delete(gone);
		const again = await whole();
		expect(reportOf(again.run)).toMatchObject({ files_copied: 1, files_skipped: 3 });
		expect(await env.BACKUP.head(gone)).not.toBeNull();
	});

	it("leaves the copies of files gone from the live bucket for their lifecycle rule", async () => {
		await seed();
		await whole();
		const departed = Object.keys(KEPT)[1] as string;
		await env.TABLES.delete(departed);
		const before = await env.BACKUP.head(departed);
		await whole({ now: Date.now() + 20 * DAY });
		const after = await env.BACKUP.head(departed);
		// Neither deleted nor made again: it expires as it was.
		expect(after?.uploaded.getTime()).toBe(before?.uploaded.getTime());
	});

	it("goes a page at a time within an invocation's subrequests, and does nothing twice", async () => {
		const live: string[] = [];
		for (let n = 0; n < 23; n++)
			live.push(`__r2_data_catalog/ns/t/data/f-${String(n).padStart(3, "0")}.parquet`);
		for (let n = 0; n < 7; n++) live.push(`activity/default/chunk-${n}.ndjson`);
		for (const key of live) await env.TABLES.put(key, key);
		// Copies of files gone from the live bucket, between the live ones: listed past, never copied.
		for (let n = 0; n < 23; n += 2)
			await env.BACKUP.put(
				`__r2_data_catalog/ns/t/data/f-${String(n).padStart(3, "0")}.parquet.gone`,
				"old",
			);
		const small = { page: 4, subrequests: 12, concurrency: 3 };
		const first = await whole(small);
		expect(first.invocations).toBeGreaterThan(5);
		expect(reportOf(first.run)).toEqual({
			files_copied: 30,
			bytes_copied: live.reduce((sum, key) => sum + key.length, 0),
			files_skipped: 0,
			errors: 0,
		});
		for (const key of live) expect(await (await env.BACKUP.get(key))?.text()).toBe(key);
		// And again: every copy fresh, each counted once.
		const second = await whole(small);
		expect(second.invocations).toBeGreaterThan(1);
		expect(reportOf(second.run)).toMatchObject({ files_copied: 0, files_skipped: 30 });
	});

	it("stops at its time, where it got to", async () => {
		await seed();
		const run = backupRun(Date.now());
		expect(await backupPage(env.TABLES, env.BACKUP, run, limits({ until: Date.now() - 1 }))).toBe(
			false,
		);
		expect(run).toMatchObject({ prefix: 0, after: null, files_copied: 0 });
		expect(await backupPage(env.TABLES, env.BACKUP, run, limits())).toBe(true);
		expect(run.files_copied).toBe(4);
	});

	it("counts a copy that fails and goes on; the next run makes it", async () => {
		await seed();
		const refused = Object.keys(KEPT)[2] as string;
		const errors = vi.spyOn(console, "error").mockImplementation(() => {});
		const failing = {
			list: (options?: R2ListOptions) => env.BACKUP.list(options),
			put: (key: string, value: ReadableStream, options?: R2PutOptions) =>
				key === refused
					? Promise.reject(new TypeError("the bucket refused it"))
					: env.BACKUP.put(key, value, options),
		} as unknown as R2Bucket;
		const { run } = await whole({}, env.TABLES, failing);
		expect(reportOf(run)).toMatchObject({ files_copied: 3, errors: 1 });
		expect(run.error).toBe("TypeError");
		expect(errors).toHaveBeenCalledWith("backup: not copied", refused, "TypeError");
		errors.mockRestore();
		const next = await whole();
		expect(reportOf(next.run)).toMatchObject({ files_copied: 1, files_skipped: 3, errors: 0 });
	});

	it("passes over what left the live bucket after it was listed", async () => {
		await seed();
		const expired = Object.keys(KEPT)[0] as string;
		const expiring = {
			list: (options?: R2ListOptions) => env.TABLES.list(options),
			get: async (key: string) => {
				if (key !== expired) return env.TABLES.get(key);
				await env.TABLES.delete(key);
				return null;
			},
		} as unknown as R2Bucket;
		const { run } = await whole({}, expiring);
		expect(reportOf(run)).toMatchObject({ files_copied: 3, files_skipped: 1, errors: 0 });
		expect(await env.BACKUP.head(expired)).toBeNull();
	});

	it("refuses the live bucket as the backup, before it writes anything", async () => {
		await seed();
		const run = backupRun(Date.now());
		await expect(backupPage(env.TABLES, env.TABLES_AGAIN, run, limits())).rejects.toThrow(
			BackupRefused,
		);
		expect(run.files_copied).toBe(0);
		expect((await keys(env.TABLES)).length).toBe(Object.keys(KEPT).length + LEFT_OUT.length);
	});
});

/** The deployment's backup heartbeat, as the health object keeps it. */
async function backupBeat(): Promise<Beat | undefined> {
	const beats = await env.HEALTH.getByName("health").heartbeats();
	return beats.find((beat) => beat.name === BACKUP_HEARTBEAT);
}

/** Runs a job's alarms until none is set, then waits for its backup's heartbeat to say it ended. */
async function settle(job: DurableObjectStub): Promise<Beat> {
	for (let n = 0; n < 50 && (await runDurableObjectAlarm(job)); n++);
	let beat: Beat | undefined;
	await vi.waitFor(async () => {
		beat = await backupBeat();
		expect(beat?.ok_at ?? beat?.failed_at).toEqual(expect.any(Number));
	});
	return beat as Beat;
}

describe("the daily job's backup", () => {
	it("starts at once where the day's run cannot, and keeps its heartbeat with what it copied", async () => {
		await seed();
		const job = env.DAILY_JOB.getByName("daily");
		const outcome = await job.daily();
		// No container here, nor its settings: no run to wait for.
		expect(outcome.started).toBe(false);
		const beat = await settle(job);
		expect(beat).toMatchObject({
			error: null,
			failed_at: null,
			report: { files_copied: 4, files_skipped: 0, errors: 0 },
		});
		// Late two days after a run that went well, as the check reads it.
		expect(
			Math.abs((beat.due_at as number) - ((beat.ok_at as number) + BACKUP_ALLOWANCE_MS)),
		).toBeLessThan(1_000);
		expect((await keys(env.BACKUP)).sort()).toEqual(Object.keys(KEPT).sort());
		// The next day's copies only what is new.
		await env.TABLES.put("__r2_data_catalog/0199-ns/0199-events/data/new.parquet", "new");
		await job.daily();
		await vi.waitFor(async () => {
			for (let n = 0; n < 50 && (await runDurableObjectAlarm(job)); n++);
			expect((await backupBeat())?.report).toEqual({
				files_copied: 1,
				bytes_copied: 3,
				files_skipped: 4,
				errors: 0,
			});
		});
	});

	it("without a backup bucket bound, copies nothing and forgets the backup's heartbeat", async () => {
		await seed();
		const health = env.HEALTH.getByName("health");
		await health.beat(
			BACKUP_HEARTBEAT,
			{ ok: true, due_at: Date.now() - DAY },
			Date.now() - 3 * DAY,
		);
		const job = env.UNBACKED_DAILY_JOB.getByName("daily");
		await job.daily();
		expect(await runDurableObjectAlarm(job)).toBe(false);
		expect(await backupBeat()).toBeUndefined();
		expect(await keys(env.BACKUP)).toEqual([]);
	});

	it("refuses copies that would outlast 21 days, its heartbeat failing until the setting is mended", async () => {
		await seed();
		const job = env.OVERKEPT_DAILY_JOB.getByName("daily");
		await job.daily();
		const beat = await settle(job);
		expect(beat).toMatchObject({ ok_at: null, error: "RangeError", report: { files_copied: 0 } });
		// Never gone well: due two days after it first started, so late then.
		expect(beat.due_at).toEqual(expect.any(Number));
		expect(await keys(env.BACKUP)).toEqual([]);
	});
});
