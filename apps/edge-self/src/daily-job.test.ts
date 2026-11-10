/**
 * The daily job's object against a stand-in container: what it starts, that
 * one run goes at a time, how a run's end is logged, the 30-minute cap, and
 * the backup waiting for a run to end. A real container needs Cloudflare;
 * this holds the object to the parts of `ctx.container` it uses. The backup's
 * copying is held to real buckets in workerd (`test/backup.test.ts`).
 */

import { afterEach, describe, expect, it, vi } from "vitest";
import { BACKUP_HEARTBEAT } from "./backup.ts";
import { DailyJob, type DailyJobEnv } from "./daily-job.ts";
import type { HealthNamespace, Outcome } from "./heartbeat.ts";

const ENV: DailyJobEnv = {
	R2_SQL_ACCOUNT_ID: "account",
	R2_SQL_BUCKET: "bucket",
	R2_CATALOG_TOKEN: "catalog-token",
	ERASURE_TOKEN: "erasure-token",
	PUBLIC_URL: "https://ingest.example.test/",
	PROJECT_TOKEN: "phc_default",
	PROJECT_ID: "default",
};

/** A container that runs until the test says how it ended. */
function standIn(running = false) {
	let end: { resolve: () => void; reject: (error: unknown) => void } | null = null;
	const container = {
		running,
		started: null as ContainerStartupOptions | null,
		timeout: 0,
		destroyed: null as unknown,
		start(options: ContainerStartupOptions) {
			container.running = true;
			container.started = options;
		},
		monitor() {
			return new Promise<void>((resolve, reject) => {
				end = {
					resolve: () => {
						container.running = false;
						resolve();
					},
					reject: (error) => {
						container.running = false;
						reject(error);
					},
				};
			});
		},
		async setInactivityTimeout(ms: number) {
			container.timeout = ms;
		},
		async destroy(error?: unknown) {
			container.destroyed = error;
			end?.reject(error);
		},
		exit(code: number) {
			if (code === 0) end?.resolve();
			else end?.reject(Object.assign(new Error(`exited with ${code}`), { exitCode: code }));
		},
	};
	return container;
}

function object(container: ReturnType<typeof standIn>, env: DailyJobEnv = ENV) {
	const stored = new Map<string, unknown>();
	const alarms: number[] = [];
	const ctx = {
		container,
		storage: {
			put: async (key: string, value: unknown) => void stored.set(key, value),
			get: async (key: string) => stored.get(key),
			delete: async (key: string) => stored.delete(key),
			setAlarm: async (at: number) => void alarms.push(at),
		},
		blockConcurrencyWhile: async <T>(work: () => Promise<T>) => work(),
		waitUntil: () => {},
	};
	const job = new DailyJob(ctx as unknown as DurableObjectState, env);
	return { job, stored, alarms };
}

const logged = () => vi.spyOn(console, "log").mockImplementation(() => {});
/** Errors: a failed run is one, so Workers Issues says so. */
const failures = () => vi.spyOn(console, "error").mockImplementation(() => {});

afterEach(() => vi.restoreAllMocks());

describe("DailyJob", () => {
	it("starts nothing without what a run needs", async () => {
		const container = standIn();
		const { job } = object(container, { ...ENV, ERASURE_TOKEN: undefined });
		const outcome = await job.run();
		expect(outcome.started).toBe(false);
		expect(outcome.reason).toContain("ERASURE_TOKEN");
		expect(container.started).toBeNull();
	});

	it("starts the container with the tokens and internet, capped at 30 minutes", async () => {
		logged();
		const container = standIn();
		const { job, stored, alarms } = object(container);
		expect(await job.run()).toEqual({ started: true });
		expect(container.started).toEqual({
			enableInternet: true,
			env: {
				ACCOUNT_ID: "account",
				BUCKET: "bucket",
				CATALOG_TOKEN: "catalog-token",
				ERASURE_TOKEN: "erasure-token",
				QUEUE_URL: "https://ingest.example.test/_plovent/erase",
				COPIES_URL: "https://ingest.example.test/_plovent/copies",
				SPARK_DRIVER_MEMORY: "2g",
				// No parked product offered: run.sh runs the loop's parts alone.
				PRODUCTS: "",
			},
		});
		expect(container.timeout).toBe(30 * 60_000);
		expect(typeof stored.get("started_at")).toBe("number");
		expect(alarms).toHaveLength(1);
	});

	it("tells the container the parked products the deployment offers, `all` spelled out", async () => {
		logged();
		const named = standIn();
		await object(named, { ...ENV, PRODUCTS: " Surveys,batch_exports " }).job.run();
		expect(named.started?.env?.PRODUCTS).toBe("batch_exports,surveys");
		const all = standIn();
		await object(all, { ...ENV, PRODUCTS: "all" }).job.run();
		expect(all.started?.env?.PRODUCTS?.split(",")).toContain("batch_exports");
		expect(all.started?.env?.PRODUCTS?.split(",")).toContain("warehouse");
	});

	it("runs a token's projects' erasures alone, and nobody's for no project", async () => {
		logged();
		const some = standIn();
		expect(await object(some).job.run({ erasures: { projects: ["shop", "blog"] } })).toEqual({
			started: true,
		});
		expect(some.started?.env).toMatchObject({ ERASURES_ONLY: "1", ERASURE_PROJECTS: "shop,blog" });
		const every = standIn();
		await object(every).job.run({ erasures: { projects: null } });
		expect(every.started?.env).toMatchObject({ ERASURES_ONLY: "1", ERASURE_PROJECTS: "" });
		// The whole job says neither.
		const whole = standIn();
		await object(whole).job.run();
		expect(whole.started?.env).not.toHaveProperty("ERASURES_ONLY");
		expect(whole.started?.env).not.toHaveProperty("ERASURE_PROJECTS");
		// No project is never every project.
		const none = standIn();
		expect((await object(none).job.run({ erasures: { projects: [] } })).started).toBe(false);
		expect(none.started).toBeNull();
	});

	it("tells a whole run the days heatmaps and each project's events are kept, and an erasures-only run neither", async () => {
		logged();
		const env: DailyJobEnv = {
			...ENV,
			PROJECT_TOKEN: undefined,
			PROJECT_ID: undefined,
			HEATMAPS_RETENTION_DAYS: 60,
			DEDUPE_LOOKBACK_DAYS: 3,
			EVENTS_RETENTION_DAYS: "365",
			PROJECTS: [
				{ id: "shop", token: "phc_shop" },
				{ id: "blog", token: "phc_blog", events_retention_days: 30 },
				{ id: "docs", token: "phc_docs", events_retention_days: false },
			],
		};
		const whole = standIn();
		await object(whole, env).job.run();
		expect(whole.started?.env).toMatchObject({
			HEATMAPS_RETENTION_DAYS: "60",
			DEDUPE_LOOKBACK_DAYS: "3",
		});
		expect(whole.started?.env).not.toHaveProperty("DEDUPE_THRESHOLD");
		expect(JSON.parse(String(whole.started?.env?.EVENTS_RETENTION))).toEqual({
			shop: 365,
			blog: 30,
			docs: null,
		});
		const erasing = standIn();
		await object(erasing, env).job.run({ erasures: { projects: ["shop"] } });
		expect(erasing.started?.env).not.toHaveProperty("EVENTS_RETENTION");
		expect(erasing.started?.env).not.toHaveProperty("HEATMAPS_RETENTION_DAYS");
		expect(erasing.started?.env).not.toHaveProperty("DEDUPE_LOOKBACK_DAYS");
	});

	it("expires no events where every project keeps them, or the projects cannot be read", async () => {
		logged();
		const keeping = standIn();
		await object(keeping).job.run();
		expect(keeping.started?.env).not.toHaveProperty("EVENTS_RETENTION");
		const error = vi.spyOn(console, "error").mockImplementation(() => {});
		const mistaken = standIn();
		await object(mistaken, {
			...ENV,
			PROJECTS: [{ id: "shop", token: "phc_shop", events_retention_days: "forever" }],
		}).job.run();
		expect(mistaken.started).not.toBeNull();
		expect(mistaken.started?.env).not.toHaveProperty("EVENTS_RETENTION");
		expect(error).toHaveBeenCalledWith(
			"events' retention unread: none expired",
			expect.stringContaining("events_retention_days"),
		);
	});

	it("runs one at a time", async () => {
		logged();
		const container = standIn();
		const { job } = object(container);
		await job.run();
		expect(await job.run()).toEqual({ started: false, reason: "a run is already going" });
	});

	it("logs a run that finished, and one that failed as an error with its exit code", async () => {
		const log = logged();
		const failed = failures();
		const container = standIn();
		const { job } = object(container);
		await job.run();
		container.exit(0);
		await vi.waitFor(() =>
			expect(log).toHaveBeenCalledWith("daily job finished", JSON.stringify({ exitCode: 0 })),
		);

		await job.run();
		container.exit(1);
		await vi.waitFor(() =>
			expect(failed).toHaveBeenCalledWith(
				"daily job failed",
				JSON.stringify({ exitCode: 1, reason: "Error: exited with 1" }),
			),
		);
	});

	it("keeps its last run, when it started and how it ended, for the health check", async () => {
		logged();
		failures();
		const container = standIn();
		const { job } = object(container);
		expect(await job.lastRun()).toBeNull();
		const before = Date.now();
		await job.run();
		const started = await job.lastRun();
		expect(started).toMatchObject({ ended_at: null, exit_code: null, reason: null });
		expect(started?.started_at).toBeGreaterThanOrEqual(before);
		container.exit(0);
		await vi.waitFor(async () => expect((await job.lastRun())?.exit_code).toBe(0));
		expect((await job.lastRun())?.started_at).toBe(started?.started_at);

		await job.run();
		container.exit(3);
		await vi.waitFor(async () =>
			expect(await job.lastRun()).toMatchObject({ exit_code: 3, reason: "Error: exited with 3" }),
		);
		expect((await job.lastRun())?.ended_at).toBeGreaterThanOrEqual(
			(await job.lastRun())?.started_at as number,
		);
	});

	it("looks in each minute, and stops a run at 30 minutes", async () => {
		logged();
		const failed = failures();
		const container = standIn();
		const { job, stored, alarms } = object(container);
		await job.run();

		await job.alarm();
		expect(alarms).toHaveLength(2);
		expect(container.destroyed).toBeNull();

		stored.set("started_at", Date.now() - 30 * 60_000);
		await job.alarm();
		expect(alarms).toHaveLength(2);
		expect(container.destroyed).toBeInstanceOf(Error);
		expect(failed).toHaveBeenCalledWith(
			"daily job failed",
			JSON.stringify({ exitCode: null, reason: "Error: ran past 30 minutes" }),
		);
		expect(await job.lastRun()).toMatchObject({
			exit_code: null,
			reason: "Error: ran past 30 minutes",
		});
	});

	it("does nothing at an alarm once the run is over", async () => {
		const { job, alarms } = object(standIn());
		await job.alarm();
		expect(alarms).toHaveLength(0);
	});

	it("restarted mid-run, sets the timeout again and watches the run", async () => {
		const log = logged();
		const container = standIn(true);
		object(container);
		await vi.waitFor(() => expect(container.timeout).toBe(30 * 60_000));
		container.exit(0);
		await vi.waitFor(() =>
			expect(log).toHaveBeenCalledWith("daily job finished", JSON.stringify({ exitCode: 0 })),
		);
	});
});

/** An empty bucket, as far as the backup lists one: a run over it ends at once. */
const EMPTY = {
	list: async () => ({ objects: [], truncated: false, delimitedPrefixes: [] }),
} as unknown as R2Bucket;

/** The health object, recording what the job tells it. */
function healthStandIn() {
	const beats: Array<{ name: string; outcome: Outcome }> = [];
	const expected: Array<{ name: string; due_at: number }> = [];
	const forgotten: string[] = [];
	const object = {
		beat: async (name: string, outcome: Outcome) => void beats.push({ name, outcome }),
		expect: async (name: string, due_at: number) => void expected.push({ name, due_at }),
		forget: async (name: string) => void forgotten.push(name),
	};
	const namespace = { getByName: () => object } as unknown as HealthNamespace;
	return { namespace, beats, expected, forgotten };
}

describe("the day's run, and its backup", () => {
	const backed = (health: HealthNamespace): DailyJobEnv => ({
		...ENV,
		TABLES: EMPTY,
		BACKUP: EMPTY,
		HEALTH: health,
	});

	it("backs up once the container's run has ended, however it ended", async () => {
		logged();
		failures();
		const health = healthStandIn();
		const container = standIn();
		const { job, alarms } = object(container, backed(health.namespace));
		expect(await job.daily()).toEqual({ started: true });
		// While the run goes, the alarm is the watch's, and the backup waits.
		await job.alarm();
		expect(health.beats).toEqual([]);
		const watched = alarms.length;
		container.exit(1);
		// The run's end gives the alarm to the backup, at once.
		await vi.waitFor(() => expect(alarms.length).toBe(watched + 1));
		await job.alarm();
		expect(health.expected).toEqual([{ name: BACKUP_HEARTBEAT, due_at: expect.any(Number) }]);
		expect(health.beats).toEqual([
			{
				name: BACKUP_HEARTBEAT,
				outcome: {
					ok: true,
					due_at: expect.any(Number),
					report: { files_copied: 0, bytes_copied: 0, files_skipped: 0, errors: 0 },
				},
			},
		]);
		// Once a day: the next alarm, or the next run's end, backs up nothing more.
		await job.alarm();
		expect(health.beats).toHaveLength(1);
	});

	it("starts at once where the day's run cannot start", async () => {
		logged();
		failures();
		const health = healthStandIn();
		const { job, alarms } = object(standIn(), {
			...backed(health.namespace),
			ERASURE_TOKEN: undefined,
		});
		expect((await job.daily()).started).toBe(false);
		expect(alarms).toHaveLength(1);
		await job.alarm();
		expect(health.beats.map((beat) => [beat.name, beat.outcome.ok])).toEqual([
			[BACKUP_HEARTBEAT, true],
		]);
	});

	it("waits for a run already going, started by `POST /v0/erasures/run` say", async () => {
		logged();
		failures();
		const health = healthStandIn();
		const container = standIn(true);
		const { job, alarms, stored } = object(container, backed(health.namespace));
		stored.set("started_at", Date.now());
		await vi.waitFor(() => expect(container.timeout).toBe(30 * 60_000));
		expect(await job.daily()).toEqual({ started: false, reason: "a run is already going" });
		expect(alarms).toHaveLength(0);
		// The watch's alarm, a minute on: the run is not stopped, and the backup waits.
		await job.alarm();
		expect(container.destroyed).toBeNull();
		expect(alarms).toHaveLength(1);
		expect(health.beats).toEqual([]);
		container.exit(0);
		await vi.waitFor(() => expect(alarms.length).toBeGreaterThan(0));
		await job.alarm();
		expect(health.beats.map((beat) => beat.name)).toEqual([BACKUP_HEARTBEAT]);
	});

	it("without a backup bucket, runs the job as before and forgets the backup's heartbeat", async () => {
		logged();
		const health = healthStandIn();
		const container = standIn();
		const { job, stored } = object(container, { ...ENV, HEALTH: health.namespace });
		expect(await job.daily()).toEqual({ started: true });
		expect(health.forgotten).toEqual([BACKUP_HEARTBEAT]);
		expect([...stored.keys()]).not.toContain("backup_due");
		container.exit(0);
		await vi.waitFor(async () => expect((await job.lastRun())?.exit_code).toBe(0));
		await job.alarm();
		expect(health.beats).toEqual([]);
	});

	it("fails the backup's heartbeat where the copies would outlast 21 days, copying nothing", async () => {
		logged();
		const errors = failures();
		const health = healthStandIn();
		const { job } = object(standIn(), {
			...backed(health.namespace),
			ERASURE_TOKEN: undefined,
			BACKUP_RETENTION_DAYS: 30,
		});
		await job.daily();
		await job.alarm();
		expect(health.beats).toEqual([
			{
				name: BACKUP_HEARTBEAT,
				outcome: {
					ok: false,
					error: "RangeError",
					report: { files_copied: 0, bytes_copied: 0, files_skipped: 0, errors: 0 },
				},
			},
		]);
		expect(errors).toHaveBeenCalledWith(
			"backup not run",
			expect.stringContaining("BACKUP_RETENTION_DAYS is 30"),
		);
	});
});
