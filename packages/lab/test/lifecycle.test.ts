import { evictDurableObject, runDurableObjectAlarm, runInDurableObject } from "cloudflare:test";
import { env } from "cloudflare:workers";
import { describe, expect, it } from "vitest";
import { runConfigOf } from "../src/config.ts";
import type { Cell, RunConfig, Summary } from "../src/summary.ts";
import { type LoadDO, target } from "./worker.ts";

let serial = 0;
const runName = () => `t${Date.now().toString(36)}${serial++}`;

/** A run of server SDK batches, one request a visit, far more than a test gets through. */
function configOf(run: string, workersPerRegion = 1): RunConfig {
	return runConfigOf({
		target: "https://lab.example.test",
		token: "phc_lab",
		run,
		arms: ["a"],
		scenarios: ["server-sdk"],
		eventsPerCell: 1_000_000,
		stages: [{ name: "peak", eventsPerSecond: 100_000, share: 1 }],
		regions: ["wnam"],
		workersPerRegion,
	});
}

interface Partial {
	cells: Cell[];
	worker: Summary["workers"][string];
}

async function partialOf(run: string, name: string): Promise<Partial | null> {
	const object = await env.LAB_RESULTS.get(`runs/${run}/partials/${name}.json`);
	return object ? ((await object.json()) as Partial) : null;
}

/**
 * Waits for `ready`: the pool runs a scheduled alarm on its own as well, so
 * a test waits on what an alarm leaves, nudging it, not on running it.
 */
async function until<T>(
	ready: () => Promise<T | false | undefined | null>,
	ms = 20_000,
): Promise<T> {
	const end = Date.now() + ms;
	while (Date.now() < end) {
		const value = await ready();
		if (value) return value;
		await new Promise((done) => setTimeout(done, 20));
	}
	throw new Error("timed out waiting");
}

const storageOf = <T>(stub: DurableObjectStub, key: string) =>
	runInDurableObject(stub, (_, state) => state.storage.get<T>(key));

/** Ticks `count` more times, by its own alarms or nudged. */
async function ticks(stub: DurableObjectStub, count: number): Promise<void> {
	const from = (await storageOf<{ at: number }>(stub, "lastTick"))?.at ?? 0;
	let seen = 0;
	let last = from;
	await until(async () => {
		await runDurableObjectAlarm(stub);
		const at = (await storageOf<{ at: number }>(stub, "lastTick"))?.at ?? 0;
		if (at !== last) {
			seen++;
			last = at;
		}
		return seen >= count;
	});
}

async function stopped(stub: DurableObjectStub<LoadDO>): Promise<void> {
	await stub.stop();
	await until(async () => {
		await runDurableObjectAlarm(stub);
		return storageOf<boolean>(stub, "done");
	});
}

describe("a load object", () => {
	it("writes its partial as it runs, once a minute, overwriting the one object", async () => {
		const run = runName();
		const name = `${run}:wnam:0`;
		const stub = env.LOAD.get(env.LOAD.idFromName(name));
		await stub.start(configOf(run), 0, 1, name, "wnam");
		const first = await until(() => partialOf(run, name));
		expect(first.cells[0]?.distinctEvents).toBeGreaterThan(0);
		// Written a moment ago: not again within the minute, however many ticks.
		await runInDurableObject(stub, (_, state) => state.storage.put("partialAt", Date.now()));
		const written = (await partialOf(run, name))?.worker.ticks ?? 0;
		await ticks(stub, 3);
		expect((await partialOf(run, name))?.worker.ticks).toBe(written);
		// A minute on: written again, in place.
		await runInDurableObject(stub, (_, state) =>
			state.storage.put("partialAt", Date.now() - 61_000),
		);
		await until(async () => ((await partialOf(run, name))?.worker.ticks ?? 0) > written);
		const listed = await env.LAB_RESULTS.list({ prefix: `runs/${run}/partials/` });
		expect(listed.objects.map((one) => one.key)).toEqual([`runs/${run}/partials/${name}.json`]);
		await stopped(stub);
	});

	it("starting again after losing its memory, counts what it had made and says why it may have", async () => {
		const run = runName();
		const name = `${run}:wnam:0`;
		const stub = env.LOAD.get(env.LOAD.idFromName(name));
		await stub.start(configOf(run), 0, 1, name, "wnam");
		await ticks(stub, 3);
		await evictDurableObject(stub);
		await stopped(stub);
		const done = (await partialOf(run, name)) as Partial;
		const cell = done.cells[0];
		expect(done.worker.lostState).toBeGreaterThanOrEqual(1);
		// What it held at its last tick: none, at times, where the target answers at once.
		expect(done.worker.restarts?.[0]).toMatchObject({
			scenario: "server-sdk",
			stage: 0,
			heldVisits: expect.any(Number),
			heldEvents: expect.any(Number),
		});
		expect(cell?.orphanedEvents ?? 0).toBeGreaterThan(0);
		// Every event the target saw was made by a visit it counted: none lost to the restart.
		const seen = target.byRun.get(run)?.size ?? 0;
		expect(seen).toBeGreaterThan(0);
		expect(cell?.distinctEvents).toBeGreaterThanOrEqual(seen);
	});

	it("stopped, finishes at its next alarm: writes its partial and reports done", async () => {
		const run = runName();
		const name = `${run}:wnam:0`;
		const stub = env.LOAD.get(env.LOAD.idFromName(name));
		await stub.start(configOf(run), 0, 1, name, "wnam");
		await ticks(stub, 2);
		await stopped(stub);
		expect((await partialOf(run, name))?.cells[0]?.distinctEvents).toBeGreaterThan(0);
		expect(await runInDurableObject(stub, (_, state) => state.storage.getAlarm())).toBeNull();
		const status = await env.RUNS.get(env.RUNS.idFromName(run)).status();
		expect(status.workers[name]?.done).toBe(true);
	});
});

describe("a run's stop", () => {
	it("tells its load objects 200 an alarm, every one of them", async () => {
		const run = runName();
		const config = configOf(run, 450);
		const stub = env.RUNS.get(env.RUNS.idFromName(run));
		const names = Array.from({ length: 450 }, (_, i) => `${run}:wnam:${i}`);
		await runInDurableObject(stub, async (_, state) => {
			await state.storage.put("config", config);
			await state.storage.put("launched", 450);
			for (const name of names) {
				await state.storage.put(`progress:${name}`, {
					region: "wnam",
					requests: 0,
					events: 0,
					started: 0,
					ticks: 0,
					lostState: 0,
					done: false,
					at: Date.now(),
				});
			}
		});
		expect(await stub.stop()).toEqual({ stopping: 450 });
		const told = new Set<number>();
		await until(async () => {
			await runDurableObjectAlarm(stub);
			const count = (await storageOf<number>(stub, "stopped")) ?? 0;
			told.add(count);
			return count === 450;
		});
		// Told 200 an alarm: the count only ever stands at a whole number of alarms' worth.
		for (const count of told) expect([0, 200, 400, 450]).toContain(count);
		await until(() => storageOf<number>(stub, "toldAt"));
		for (const name of [names[0], names[449]] as string[]) {
			expect(await storageOf<boolean>(env.LOAD.get(env.LOAD.idFromName(name)), "stop")).toBe(true);
		}
	}, 60_000);

	it("builds the summary from what its stopped objects wrote, saying it stopped early", async () => {
		const run = runName();
		const stub = env.RUNS.get(env.RUNS.idFromName(run));
		await stub.start(configOf(run, 2));
		const loads = [0, 1].map((i) => env.LOAD.get(env.LOAD.idFromName(`${run}:wnam:${i}`)));
		// Launched, then running a little.
		await until(async () => {
			await runDurableObjectAlarm(stub);
			return storageOf<number>(loads[1] as DurableObjectStub, "started");
		});
		await stub.stop();
		const status = await until(async () => {
			await runDurableObjectAlarm(stub);
			for (const load of loads) await runDurableObjectAlarm(load);
			const now = await stub.status();
			return now.summary ? now : false;
		}, 60_000);
		expect(status.summary).toBe(`runs/${run}/summary.json`);
		const summary = (await (
			await env.LAB_RESULTS.get(status.summary as string)
		)?.json()) as Summary;
		expect(summary.warnings.some((one) => one.startsWith("Stopped early"))).toBe(true);
		expect(summary.cells[0]?.distinctEvents).toBeGreaterThan(0);
		expect(Object.keys(summary.workers)).toHaveLength(2);
	}, 90_000);
});
