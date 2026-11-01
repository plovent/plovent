import { describe, expect, it } from "vitest";
import {
	type Channel,
	type Clock,
	Driver,
	type HttpAnswer,
	MAX_HELD_EVENTS,
	type Net,
} from "./driver.ts";
import { runConfigOf } from "./config.ts";
import { emptyHistogram, quantile } from "./histogram.ts";
import type { RunConfig } from "./summary.ts";

/** Virtual time: a sleep resolves when the clock is moved past it. */
class FakeClock implements Clock {
	at = Date.parse("2026-10-29T12:00:00Z");
	private timers: { at: number; wake: () => void }[] = [];

	now(): number {
		return this.at;
	}

	sleep(ms: number): Promise<void> {
		return new Promise((wake) => {
			this.timers.push({ at: this.at + Math.max(0, ms), wake });
			this.timers.sort((a, b) => a.at - b.at);
		});
	}

	/** Runs `work` to its end, moving time to each next timer whenever nothing else can run. */
	async drive<T>(work: Promise<T>): Promise<T> {
		const state = { finished: false };
		const result = work.finally(() => {
			state.finished = true;
		});
		while (!state.finished) {
			await new Promise((next) => setImmediate(next));
			if (state.finished) break;
			const timer = this.timers.shift();
			if (!timer) continue;
			this.at = Math.max(this.at, timer.at);
			timer.wake();
		}
		return result;
	}
}

/** A target answering after `latency` ms, as `answer` says; every request kept. */
function target(
	clock: FakeClock,
	latency: (attempt: number) => number,
	answer: (body: string, n: number) => Partial<HttpAnswer> = () => ({}),
) {
	const bodies: { url: string; uuids: string[]; arm: string; at: number }[] = [];
	const open = { now: 0, most: 0, sockets: 0, mostSockets: 0 };
	const net: Net = {
		async http(url, init, timeoutMs) {
			open.now++;
			open.most = Math.max(open.most, open.now);
			try {
				return await answerOf(url, init, timeoutMs);
			} finally {
				open.now--;
			}
		},
		async ws(): Promise<Channel> {
			open.sockets++;
			open.mostSockets = Math.max(open.mostSockets, open.sockets);
			let closed = false;
			return {
				async send(_id, text) {
					const parsed = JSON.parse(text) as { batch: { batch: { uuid: string }[] } };
					bodies.push({
						url: "ws",
						uuids: parsed.batch.batch.map((event) => event.uuid),
						arm: "g",
						at: clock.now(),
					});
					await clock.sleep(latency(bodies.length));
					return { ok: true };
				},
				close() {
					if (!closed) open.sockets--;
					closed = true;
				},
			};
		},
	};
	async function answerOf(
		url: string,
		init: { headers: Record<string, string>; body: string },
		timeoutMs: number,
	): Promise<HttpAnswer> {
		{
			const n = bodies.length;
			const parsed = JSON.parse(init.body) as { batch: { uuid: string }[] };
			bodies.push({
				url,
				uuids: parsed.batch.map((event) => event.uuid),
				arm: init.headers["x-plovent-lab-arm"] ?? "",
				at: clock.now(),
			});
			const wait = latency(n);
			if (wait > timeoutMs) {
				await clock.sleep(timeoutMs);
				return { status: "timeout", serverTiming: null, body: "" };
			}
			await clock.sleep(wait);
			const given = answer(init.body, n);
			const results = Object.fromEntries(
				parsed.batch.map((event) => [event.uuid, { result: "ok" }]),
			);
			return {
				status: 200,
				serverTiming: "dedupe;dur=12.5, sink;dur=800",
				body: url.endsWith("/batch") ? "{}" : JSON.stringify({ results }),
				...given,
			};
		}
	}
	return { net, bodies, open };
}

const config = (overrides: Partial<RunConfig> = {}): RunConfig => ({
	run: "t",
	target: "https://lab.example.test",
	token: "phc_lab",
	arms: ["a", "b"],
	scenarios: ["browser-bounce"],
	eventsPerCell: 600,
	stages: [{ name: "peak", eventsPerSecond: 2_000, share: 1 }],
	regions: ["wnam"],
	workersPerRegion: 1,
	concurrency: 64,
	seed: 1,
	...overrides,
});

async function runAll(driver: Driver, clock: FakeClock): Promise<void> {
	for (let tick = 0; tick < 2_000 && !driver.done; tick++) {
		await clock.drive(driver.tick({ until: clock.now() + 25_000, requests: 900 }));
		// A tick that ended early parks its object until its next work, as its alarm would.
		const next = driver.nextWorkAt();
		if (!driver.done && Number.isFinite(next)) clock.at = Math.max(clock.at, next);
	}
	expect(driver.done).toBe(true);
}

describe("the driver", () => {
	it("runs every visit of every arm, each event sent and taken, labelled by its arm", async () => {
		const clock = new FakeClock();
		const { net, bodies } = target(clock, () => 50);
		const driver = new Driver(config(), 0, 1, net, clock);
		await runAll(driver, clock);
		const cells = [...driver.records.cells.values()];
		expect(cells.map((cell) => cell.arm).sort()).toEqual(["a", "b"]);
		for (const cell of cells) {
			expect(cell.visitors).toBe(Math.round(600 / 12));
			expect(cell.abandonedEvents).toBe(0);
			expect(cell.server.dedupe?.n).toBeGreaterThan(0);
			const sent = new Set(
				bodies.filter((body) => body.arm === cell.arm).flatMap((body) => body.uuids),
			);
			expect(sent.size).toBe(cell.distinctEvents);
			expect(Object.keys(cell.lastSeq ?? {})).toHaveLength(cell.visitors);
		}
	});

	it("sends a closing page's batch again only where it is still in flight", async () => {
		const slow = new FakeClock();
		const slowRun = target(slow, () => 4_000);
		const a = new Driver(config({ arms: ["a"] }), 0, 1, slowRun.net, slow);
		await runAll(a, slow);
		const fast = new FakeClock();
		const fastRun = target(fast, () => 20);
		const b = new Driver(config({ arms: ["a"] }), 0, 1, fastRun.net, fast);
		await runAll(b, fast);
		const teardowns = (driver: Driver) =>
			[...driver.records.cells.values()][0]?.requests.teardown ?? 0;
		expect(teardowns(a)).toBeGreaterThan(0);
		expect(teardowns(b)).toBe(0);
	});

	it("retries a failed send as the SDK does, until it is taken", async () => {
		const clock = new FakeClock();
		const { net } = target(
			clock,
			() => 30,
			(_body, n) => (n % 3 === 0 ? { status: 503, body: "busy" } : {}),
		);
		const driver = new Driver(
			config({ arms: ["a"], scenarios: ["app-background"], eventsPerCell: 400 }),
			0,
			1,
			net,
			clock,
		);
		await runAll(driver, clock);
		const cell = [...driver.records.cells.values()][0];
		expect(cell?.requests.retry).toBeGreaterThan(0);
		expect(cell?.statuses["503"]).toBeGreaterThan(0);
		expect(cell?.errors["http 503"]?.count).toBeGreaterThan(0);
	});

	it("counts events never taken, where every send of them failed", async () => {
		const clock = new FakeClock();
		const { net } = target(
			clock,
			() => 30,
			() => ({ status: 503, body: "down" }),
		);
		const driver = new Driver(config({ arms: ["a"], eventsPerCell: 100 }), 0, 1, net, clock);
		await runAll(driver, clock);
		const cell = [...driver.records.cells.values()][0];
		expect(cell?.abandonedEvents).toBe(cell?.distinctEvents);
	});

	it("speaks WebSockets for arm g", async () => {
		const clock = new FakeClock();
		const { net, bodies } = target(clock, () => 5);
		const driver = new Driver(config({ arms: ["g"], eventsPerCell: 120 }), 0, 1, net, clock);
		await runAll(driver, clock);
		expect(bodies.every((body) => body.url === "ws")).toBe(true);
		expect([...driver.records.cells.values()][0]?.statuses["ws:ok"]).toBeGreaterThan(0);
	});

	it("keeps to a stage's rate", async () => {
		const clock = new FakeClock();
		const { net } = target(clock, () => 10);
		const started = clock.now();
		const driver = new Driver(
			config({
				arms: ["a"],
				scenarios: ["server-sdk"],
				eventsPerCell: 5_000,
				stages: [{ name: "peak", eventsPerSecond: 500, share: 1 }],
			}),
			0,
			1,
			net,
			clock,
		);
		await runAll(driver, clock);
		// 5,000 events at 500 a second, with a second's worth to start: about 9 s.
		expect(clock.now() - started).toBeGreaterThan(8_000);
		expect(clock.now() - started).toBeLessThan(12_000);
	});

	it("carries on after a restart from the visits it had begun", () => {
		const clock = new FakeClock();
		const { net } = target(clock, () => 10);
		const fresh = new Driver(config(), 0, 1, net, clock, 0);
		const resumed = new Driver(config(), 0, 1, net, clock, 30);
		expect(fresh.started).toBe(0);
		expect(resumed.started).toBe(30);
	});

	it("holds an invocation to 6 connections, however much is due", async () => {
		const clock = new FakeClock();
		const { net, open } = target(clock, () => 2_000);
		const driver = new Driver(
			config({ arms: ["a"], scenarios: ["server-sdk"], eventsPerCell: 3_000, concurrency: 64 }),
			0,
			1,
			net,
			clock,
		);
		await runAll(driver, clock);
		expect(driver.cap).toBe(6);
		expect(open.most).toBe(6);
	});

	it("counts an open WebSocket as a connection, and gives it back when its page goes quiet", async () => {
		const clock = new FakeClock();
		const { net, open } = target(clock, () => 50);
		const driver = new Driver(config({ arms: ["g"], eventsPerCell: 3_000 }), 0, 1, net, clock);
		await runAll(driver, clock);
		expect(open.mostSockets).toBeLessThanOrEqual(6);
		expect(open.sockets).toBe(0);
	});

	it("records how long due sends waited for a connection, apart from their latency", async () => {
		const run = async (latencyMs: number, eventsPerSecond: number) => {
			const clock = new FakeClock();
			const { net } = target(clock, () => latencyMs);
			const driver = new Driver(
				config({
					arms: ["a"],
					scenarios: ["server-sdk"],
					eventsPerCell: 4_000,
					stages: [{ name: "peak", eventsPerSecond, share: 1 }],
				}),
				0,
				1,
				net,
				clock,
			);
			await runAll(driver, clock);
			return [...driver.records.cells.values()][0];
		};
		// 2,000 events a second of 100-event requests is 20 a second: 6 connections at 1 s an answer can't keep up.
		const swamped = await run(1_000, 2_000);
		expect(quantile(swamped?.queue ?? emptyHistogram(), 0.95)).toBeGreaterThan(50);
		// Latency is the target's alone: within a bucket of its 1 s.
		expect(quantile(swamped?.latency.first ?? emptyHistogram(), 0.5)).toBeLessThanOrEqual(1_100);
		const easy = await run(100, 200);
		expect(quantile(easy?.queue ?? emptyHistogram(), 0.95)).toBeLessThanOrEqual(1);
	});

	it("sends Capture V1 under the target's /posthog prefix, and a mobile batch to /batch", async () => {
		const clock = new FakeClock();
		const { net, bodies } = target(clock, () => 10);
		const driver = new Driver(
			config({ arms: ["a"], scenarios: ["server-sdk", "app-background"], eventsPerCell: 200 }),
			0,
			1,
			net,
			clock,
		);
		await runAll(driver, clock);
		const urls = new Set(bodies.map((body) => body.url));
		expect(urls).toEqual(
			new Set([
				"https://lab.example.test/posthog/i/v1/analytics/events",
				"https://lab.example.test/batch",
			]),
		);
	});

	it("sends a cookieless event over Capture V1 with cookieless_mode in its options, as the browser SDK does", async () => {
		const clock = new FakeClock();
		const sent: {
			event: string;
			distinct_id?: string;
			properties: Record<string, unknown>;
			options?: Record<string, unknown>;
		}[] = [];
		const { net } = target(
			clock,
			() => 10,
			(body) => {
				sent.push(...(JSON.parse(body) as { batch: typeof sent }).batch);
				return {};
			},
		);
		const driver = new Driver(
			config({ arms: ["a"], scenarios: ["browser-cookieless"], eventsPerCell: 300 }),
			0,
			1,
			net,
			clock,
		);
		await runAll(driver, clock);
		const placeholder = sent.filter((event) => event.distinct_id === "$posthog_cookieless");
		expect(placeholder.length).toBeGreaterThan(0);
		for (const event of placeholder) {
			expect(event.options?.cookieless_mode).toBe(true);
			expect(event.properties.$cookieless_mode).toBeUndefined();
		}
	});

	it("sends late-retry's batches again 1, 5 and 15 minutes after their answers, each counted by its delay", async () => {
		const clock = new FakeClock();
		const { net, bodies } = target(clock, () => 400);
		const started = clock.now();
		const driver = new Driver(
			config({ arms: ["a"], scenarios: ["late-retry"], eventsPerCell: 80 }),
			0,
			1,
			net,
			clock,
		);
		await runAll(driver, clock);
		const cell = [...driver.records.cells.values()][0];
		const firsts = cell?.requests.first ?? 0;
		expect(firsts).toBeGreaterThan(0);
		expect(cell?.requests["resend-1m"]).toBe(firsts);
		expect(cell?.requests["resend-5m"]).toBe(firsts);
		expect(cell?.requests["resend-15m"]).toBe(firsts);
		// Every uuid sent four times, and the run lasted past the 15-minute resends.
		const times = new Map<string, number>();
		for (const body of bodies)
			for (const uuid of body.uuids) times.set(uuid, (times.get(uuid) ?? 0) + 1);
		expect(new Set(times.values())).toEqual(new Set([4]));
		expect(clock.now() - started).toBeGreaterThan(15 * 60_000);
	});

	it("begins a planned stage's visits no earlier than its start on the run's clock", async () => {
		const clock = new FakeClock();
		const { net, bodies } = target(clock, () => 20);
		const startAt = clock.now() + 120_000;
		const planned = runConfigOf({
			target: "https://lab.example.test",
			token: "phc_lab",
			arms: ["a"],
			scenarios: ["server-sdk"],
			eventsPerCell: 600,
			stages: [{ name: "peak", eventsPerSecond: 200, share: 1 }],
			regions: ["wnam"],
		});
		const driver = new Driver({ ...planned, startAt }, 0, planned.plan?.objects ?? 1, net, clock);
		expect(driver.nextWorkAt()).toBe(startAt);
		await runAll(driver, clock);
		const first = [...driver.records.cells.values()][0];
		expect(first?.visitors).toBeGreaterThan(0);
		expect(Math.min(...bodies.map((body) => body.at))).toBeGreaterThanOrEqual(startAt);
	});

	it("counts again, from their plans, the visits a restart lost since its last partial", async () => {
		const clock = new FakeClock();
		const { net, bodies } = target(clock, () => 300);
		// Slow enough that visits are still starting after the partial.
		const run = config({
			arms: ["a", "b"],
			scenarios: ["browser-bounce"],
			eventsPerCell: 3_000,
			stages: [{ name: "peak", eventsPerSecond: 100, share: 1 }],
		});
		const before = new Driver(run, 0, 1, net, clock);
		// A few ticks, then a partial: what it had recorded, where it had got to.
		for (let i = 0; i < 3; i++) {
			await clock.drive(before.tick({ until: clock.now() + 2_000, requests: 900 }));
		}
		const partial = {
			cells: structuredClone([...before.records.cells.values()]),
			from: before.started,
			active: before.activeOrders(),
		};
		// More visits begun after the partial; then it loses its memory.
		for (let i = 0; i < 3; i++) {
			await clock.drive(before.tick({ until: clock.now() + 2_000, requests: 900 }));
		}
		const after = new Driver(run, 0, 1, net, clock, before.started, partial);
		expect(before.started).toBeGreaterThan(partial.from);
		for (const arm of ["a", "b"]) {
			const was = before.records.cell(arm, "browser-bounce");
			const now = after.records.cell(arm, "browser-bounce");
			// Exactly what it had made, though the last of it was never written down.
			expect(now.distinctEvents).toBe(was.distinctEvents);
			expect(now.visitors).toBe(was.visitors);
			expect(now.orphanedEvents ?? 0).toBeGreaterThan(0);
		}
		expect(bodies.length).toBeGreaterThan(0);
	});

	it("holds no more than MAX_HELD_EVENTS in its visits' plans, starting no more until some end", async () => {
		const clock = new FakeClock();
		const { net } = target(clock, () => 200);
		const driver = new Driver(
			config({
				arms: ["a"],
				scenarios: ["late-retry"],
				eventsPerCell: 60_000,
				stages: [{ name: "peak", eventsPerSecond: 50_000, share: 1 }],
			}),
			0,
			1,
			net,
			clock,
		);
		let most = 0;
		for (let tick = 0; tick < 400 && !driver.done; tick++) {
			await clock.drive(driver.tick({ until: clock.now() + 25_000, requests: 5_000 }));
			most = Math.max(most, driver.heldEvents);
			const next = driver.nextWorkAt();
			if (!driver.done && Number.isFinite(next)) clock.at = Math.max(clock.at, next);
		}
		expect(most).toBeGreaterThan(MAX_HELD_EVENTS * 0.5);
		// Past the cap by at most the visit that crossed it.
		expect(most).toBeLessThan(MAX_HELD_EVENTS + 200);
	}, 120_000);

	it("counts the rows its visits should make, apart from those they send", async () => {
		const clock = new FakeClock();
		const { net } = target(clock, () => 10);
		const driver = new Driver(
			config({ arms: ["a"], scenarios: ["browser-spa"], eventsPerCell: 400 }),
			0,
			1,
			net,
			clock,
		);
		await runAll(driver, clock);
		const cell = [...driver.records.cells.values()][0];
		expect(cell?.expectedEvents).toBeGreaterThan(0);
		expect(cell?.expectedEvents).toBeLessThan(cell?.distinctEvents ?? 0);
		expect(driver.lastStopAt).toBeTypeOf("number");
	});

	it("paces a stage held short of its objects at what it reaches, not at what it asks", async () => {
		const clock = new FakeClock();
		const { net } = target(clock, () => 10);
		const startAt = clock.now();
		const planned = runConfigOf({
			target: "https://lab.example.test",
			token: "phc_lab",
			arms: ["a"],
			scenarios: ["server-sdk"],
			eventsPerCell: 2_000,
			stages: [{ name: "peak", eventsPerSecond: 20_000, share: 1 }],
			regions: ["wnam"],
		});
		const stage = planned.plan?.needs[0];
		if (!planned.plan || !stage) throw new Error("no plan");
		// As if held to one object, reaching a hundredth of what it asks.
		stage.objects = 1;
		stage.reachesPerSecond = 200;
		const driver = new Driver({ ...planned, startAt }, 0, 1, net, clock);
		await runAll(driver, clock);
		// 2,000 events at 200 a second, over its objects, with a second's worth to start: about 9 s.
		expect(clock.now() - startAt).toBeGreaterThan(8_000);
	});
});
