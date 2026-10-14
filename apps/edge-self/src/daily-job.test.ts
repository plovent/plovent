/**
 * The daily job's object against a stand-in container: what it starts, that
 * one run goes at a time, how a run's end is logged, and the 30-minute cap.
 * A real container needs Cloudflare; this holds the object to the parts of
 * `ctx.container` it uses.
 */

import { afterEach, describe, expect, it, vi } from "vitest";
import { DailyJob, type DailyJobEnv } from "./daily-job.ts";

const ENV: DailyJobEnv = {
	R2_SQL_ACCOUNT_ID: "account",
	R2_SQL_BUCKET: "bucket",
	R2_CATALOG_TOKEN: "catalog-token",
	ERASURE_TOKEN: "erasure-token",
	PUBLIC_URL: "https://ingest.example.test/",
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
			setAlarm: async (at: number) => void alarms.push(at),
		},
		blockConcurrencyWhile: async <T>(work: () => Promise<T>) => work(),
		waitUntil: () => {},
	};
	const job = new DailyJob(ctx as unknown as DurableObjectState, env);
	return { job, stored, alarms };
}

const logged = () => vi.spyOn(console, "log").mockImplementation(() => {});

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
		await object(named, { ...ENV, PRODUCTS: " Tracing,logs " }).job.run();
		expect(named.started?.env?.PRODUCTS).toBe("logs,tracing");
		const all = standIn();
		await object(all, { ...ENV, PRODUCTS: "all" }).job.run();
		expect(all.started?.env?.PRODUCTS?.split(",")).toContain("batch_exports");
		expect(all.started?.env?.PRODUCTS?.split(",")).toContain("metrics");
	});

	it("runs one at a time", async () => {
		logged();
		const container = standIn();
		const { job } = object(container);
		await job.run();
		expect(await job.run()).toEqual({ started: false, reason: "a run is already going" });
	});

	it("logs a run that finished, and one that failed with its exit code", async () => {
		const log = logged();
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
			expect(log).toHaveBeenCalledWith(
				"daily job failed",
				JSON.stringify({ exitCode: 1, reason: "Error: exited with 1" }),
			),
		);
	});

	it("looks in each minute, and stops a run at 30 minutes", async () => {
		const log = logged();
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
		expect(log).toHaveBeenCalledWith(
			"daily job failed",
			JSON.stringify({ exitCode: null, reason: "Error: ran past 30 minutes" }),
		);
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
