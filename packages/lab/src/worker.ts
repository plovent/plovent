/**
 * `plovent-lab-loadgen`: the ingest lab's load generator (research/ingest-lab.md).
 *
 * - `POST /runs` with a `RunConfig` starts a run: its `RunDO` places
 *   `workersPerRegion` load objects (`LoadDO`) in each of its regions, by
 *   location hint, so traffic reaches the target through many colos.
 * - Each load object runs its share (`Driver`) in ticks, one alarm each, and
 *   writes what it recorded to `LAB_RESULTS` at `runs/<run>/partials/`.
 * - When every object is done, the run object merges them into
 *   `runs/<run>/summary.json` (`Summary`). `GET /runs/<run>` says how far it
 *   is; `GET /runs/<run>/summary` gives the summary.
 *
 * **Limits a tick keeps to.** An alarm is one invocation: Workers allow it
 * 6 connections open at once (`MAX_OPEN`; more queue inside `fetch`, where
 * the wait would read as the target's latency), a limited number of
 * subrequests (1,000 on the Paid plan unless raised) and CPU
 * (`limits.cpu_ms`, 5 minutes here). A tick holds at most 6 requests or
 * sockets open, makes at most `LOAD_SUBREQUESTS` requests (900 unless set,
 * leaving room for its report and its writes) and runs at most `TICK_MS` of
 * wall time (25 s), then waits for what it has in flight and sets the next
 * alarm at once. At about 1.5 s an answer, an object makes about 4 requests
 * a second, so a run's object count follows from its rate (`plan.ts`): a
 * few hundred for a 20,000-events-a-second spike of browser traffic. The run
 * object starts them 6 at a time. Fetches to the target go out over the
 * public internet (`global_fetch_strictly_public`), as a Worker can't
 * otherwise reach another Worker's workers.dev address on the same account.
 *
 * **What a restart costs.** Cloudflare may evict a load object, or reset it
 * on a deploy of this Worker, losing what it holds in memory. Each tick it
 * notes what it holds (`lastTick`: visits under way, the events in their
 * plans, its scenario and stage), and it writes what it recorded to R2 every
 * `PARTIAL_EVERY_MS` (a minute), overwriting its one partial, as well as
 * when it parks or is done. Starting again, it takes that partial back,
 * plans again the visits it had begun since (a plan is the same from its
 * seed) to count their events, records them as cut off
 * (`orphanedEvents`), and records the restart with what it held just
 * before (`restarts`), so the summary can say whether memory or Cloudflare
 * was the cause. Memory is bounded by `MAX_HELD_EVENTS` (driver.ts).
 *
 * Every route but the WebSocket stub asks for `Authorization: Bearer
 * <LAB_KEY>`.
 */

import { DurableObject } from "cloudflare:workers";
import {
	type Channel,
	Driver,
	type HttpAnswer,
	MAX_OPEN,
	type Net,
	PARK_AFTER_MS,
} from "./driver.ts";
import { runConfigOf } from "./config.ts";
import { emptyHistogram, merge, quantile, record } from "./histogram.ts";
import { MAX_RESTARTS_KEPT, partialDue, restartWarnings } from "./lifecycle.ts";
import { mergeCells } from "./records.ts";
import {
	type Cell,
	QUEUE_LIMIT_MS,
	type Restart,
	type RunConfig,
	type Summary,
} from "./summary.ts";

export interface Env {
	RUNS: DurableObjectNamespace<RunDO>;
	LOAD: DurableObjectNamespace<LoadDO>;
	LAB_RESULTS: R2Bucket;
	LAB_KEY: string;
	LOAD_SUBREQUESTS?: string;
}

const TICK_MS = 25_000;
const REPORT_EVERY_MS = 15_000;
/** Time allowed to start each 6 load objects, and before the clock starts besides. */
const LAUNCH_BATCH_MS = 300;
const LAUNCH_SLACK_MS = 30_000;
/** An object parked with visits under way wakes at least this often, so Cloudflare keeps it, and them, in memory. */
const PARK_WITH_VISITS_MS = 60_000;
/** The network as a Worker has it. */
export const workerNet: Net = {
	async http(url, init, timeoutMs) {
		try {
			const response = await fetch(url, {
				method: "POST",
				headers: init.headers,
				body: init.body,
				signal: AbortSignal.timeout(timeoutMs),
			});
			const body = await response.text();
			return { status: response.status, serverTiming: response.headers.get("server-timing"), body };
		} catch (error) {
			const name = (error as Error)?.name;
			const status: HttpAnswer["status"] =
				name === "TimeoutError" || name === "AbortError" ? "timeout" : "network";
			return { status, serverTiming: null, body: "", error: String(error) };
		}
	},
	async ws(url, timeoutMs): Promise<Channel> {
		const response = await fetch(url.replace(/^ws/, "http"), {
			headers: { upgrade: "websocket" },
			signal: AbortSignal.timeout(timeoutMs),
		});
		const socket = response.webSocket;
		if (!socket) throw new Error(`no WebSocket: ${response.status}`);
		socket.accept();
		const waiting = new Map<string, (answer: Awaited<ReturnType<Channel["send"]>>) => void>();
		socket.addEventListener("message", (event) => {
			try {
				const answer = JSON.parse(String(event.data)) as {
					id?: string;
					ok?: boolean;
					retry?: boolean;
				};
				const done = answer.id ? waiting.get(answer.id) : undefined;
				if (done && answer.id) {
					waiting.delete(answer.id);
					done({ ok: answer.ok === true, ...(answer.retry ? { retry: true } : {}) });
				}
			} catch {
				// Not an answer: ignored.
			}
		});
		const closed = () => {
			for (const done of waiting.values()) done("closed");
			waiting.clear();
		};
		socket.addEventListener("close", closed);
		socket.addEventListener("error", closed);
		return {
			send(id, text) {
				return new Promise((resolve) => {
					const timer = setTimeout(() => {
						waiting.delete(id);
						resolve("timeout");
					}, timeoutMs);
					waiting.set(id, (answer) => {
						clearTimeout(timer);
						resolve(answer);
					});
					try {
						socket.send(text);
					} catch {
						waiting.delete(id);
						clearTimeout(timer);
						resolve("closed");
					}
				});
			},
			close() {
				closed();
				try {
					socket.close(1000, "tick over");
				} catch {
					// Already closed.
				}
			},
		};
	},
};

const workerClock = {
	now: () => Date.now(),
	sleep: (ms: number) => new Promise<void>((done) => setTimeout(done, ms)),
};

interface Progress {
	region: string;
	requests: number;
	events: number;
	started: number;
	ticks: number;
	lostState: number;
	done: boolean;
	at: number;
}

/** One run: places its load objects, follows them, and merges what they recorded. */
export class RunDO extends DurableObject<Env> {
	/**
	 * Takes the run, and launches its load objects from its alarm, so the
	 * request that started it is answered at once however many there are.
	 * The run's clock starts once they all can have been started.
	 */
	async start(config: RunConfig): Promise<{ workers: number; startAt: number }> {
		if (await this.ctx.storage.get("config")) throw new Error(`run ${config.run} exists`);
		const total = config.regions.length * config.workersPerRegion;
		const startAt = Date.now() + LAUNCH_SLACK_MS + Math.ceil(total / MAX_OPEN) * LAUNCH_BATCH_MS;
		await this.ctx.storage.put("config", { ...config, startAt });
		await this.ctx.storage.put("startedAt", new Date().toISOString());
		await this.ctx.storage.setAlarm(Date.now());
		return { workers: total, startAt };
	}

	/** Starts every load object, `MAX_OPEN` at a time: an invocation holds no more connections than that. */
	private async launch(config: RunConfig): Promise<void> {
		const total = config.regions.length * config.workersPerRegion;
		const objects: { name: string; region: string; index: number }[] = [];
		for (let i = 0; i < config.workersPerRegion; i++) {
			// Regions interleaved, so a stage over fewer objects than the run's still spans every region.
			for (const region of config.regions) {
				objects.push({ name: `${config.run}:${region}:${i}`, region, index: objects.length });
			}
		}
		const from = (await this.ctx.storage.get<number>("launched")) ?? 0;
		for (let at = from; at < objects.length; at += MAX_OPEN) {
			await Promise.all(
				objects.slice(at, at + MAX_OPEN).map(({ name, region, index }) =>
					this.env.LOAD.get(this.env.LOAD.idFromName(name), {
						locationHint: region as DurableObjectLocationHint,
					}).start(config, index, total, name, region),
				),
			);
			await this.ctx.storage.put("launched", Math.min(objects.length, at + MAX_OPEN));
		}
	}

	/**
	 * Ends a run early: each load object it launched stops, writes what it
	 * recorded and reports done, and the summary is built from that, within
	 * `STOP_WAIT_MS` whatever answers.
	 */
	async stop(): Promise<{ stopping: number }> {
		const { config, workers } = await this.status();
		if (!config) throw new Error("no such run");
		if ((await this.ctx.storage.get<number>("stoppedAt")) === undefined) {
			await this.ctx.storage.put("stoppedAt", Date.now());
		}
		await this.ctx.storage.put("stopped", 0);
		// Told from the alarm, `STOP_EACH_ALARM` at a time: thousands at once is past an invocation's budget.
		await this.ctx.storage.setAlarm(Date.now());
		return { stopping: Object.keys(workers).length };
	}

	async report(name: string, progress: Progress): Promise<void> {
		await this.ctx.storage.put(`progress:${name}`, progress);
	}

	async status(): Promise<{
		config: RunConfig | undefined;
		workers: Record<string, Progress>;
		summary: string | null;
	}> {
		const workers: Record<string, Progress> = {};
		for (const [key, value] of await this.ctx.storage.list<Progress>({ prefix: "progress:" })) {
			workers[key.slice("progress:".length)] = value;
		}
		return {
			config: await this.ctx.storage.get<RunConfig>("config"),
			workers,
			summary: (await this.ctx.storage.get<string>("summary")) ?? null,
		};
	}

	override async alarm(): Promise<void> {
		const { config, workers } = await this.status();
		if (!config) return;
		const total = config.regions.length * config.workersPerRegion;
		const stoppedAt = await this.ctx.storage.get<number>("stoppedAt");
		const told = await this.ctx.storage.get<number>("stopped");
		if (stoppedAt !== undefined && told !== undefined && told < Object.keys(workers).length) {
			const names = Object.keys(workers).slice(told, told + STOP_EACH_ALARM);
			for (let at = 0; at < names.length; at += STOP_FAN_OUT) {
				await Promise.all(
					names
						.slice(at, at + STOP_FAN_OUT)
						.map((name) => this.env.LOAD.get(this.env.LOAD.idFromName(name)).stop()),
				);
			}
			await this.ctx.storage.put("stopped", told + names.length);
			if (told + names.length >= Object.keys(workers).length) {
				await this.ctx.storage.put("toldAt", Date.now());
			}
			await this.ctx.storage.setAlarm(Date.now());
			return;
		}
		if (stoppedAt !== undefined) {
			const done = Object.values(workers).filter((one) => one.done).length;
			const since = (await this.ctx.storage.get<number>("toldAt")) ?? stoppedAt;
			if (done < Object.keys(workers).length && Date.now() - since < STOP_WAIT_MS) {
				await this.ctx.storage.setAlarm(Date.now() + REPORT_EVERY_MS);
				return;
			}
		} else if (((await this.ctx.storage.get<number>("launched")) ?? 0) < total) {
			await this.launch(config);
			await this.ctx.storage.setAlarm(Date.now() + REPORT_EVERY_MS);
			return;
		}
		const done = Object.values(workers).filter((one) => one.done).length;
		if (stoppedAt === undefined && done < total) {
			await this.ctx.storage.setAlarm(Date.now() + REPORT_EVERY_MS);
			return;
		}
		let cells: Cell[] = [];
		const summaryWorkers: Summary["workers"] = {};
		const queue = emptyHistogram();
		const gaps = emptyHistogram();
		const partials = `runs/${config.run}/partials/`;
		for (const name of Object.keys(workers)) {
			const object = await this.env.LAB_RESULTS.get(partialKey(config.run, name));
			if (!object) continue;
			const partial = (await object.json()) as {
				cells: Cell[];
				worker: Summary["workers"][string];
			};
			// Merged as it goes, so a run of thousands of objects never holds them all at once.
			cells = mergeCells([...cells, ...partial.cells], partials);
			summaryWorkers[name] = partial.worker;
			for (const cell of partial.cells) if (cell.queue) merge(queue, cell.queue);
			if (partial.worker.tickGaps) merge(gaps, partial.worker.tickGaps);
			// The summary keeps each object's gaps only as the run's.
			delete summaryWorkers[name]?.tickGaps;
		}
		const queueP95Ms = quantile(queue, 0.95);
		const saturated = queueP95Ms !== null && queueP95Ms > QUEUE_LIMIT_MS;
		const warnings: string[] = [];
		if (saturated) {
			warnings.push(
				`LOAD GENERATOR SATURATED: sends waited ${Math.round(queueP95Ms)} ms at p95 for a connection (limit ${QUEUE_LIMIT_MS} ms). Latencies are partly the generator's; run again with more load objects (a higher assumedLatencyMs, or workersPerRegion).`,
			);
		}
		const tickGapP95Ms = quantile(gaps, 0.95);
		if (saturated && tickGapP95Ms !== null && tickGapP95Ms > QUEUE_LIMIT_MS) {
			warnings.push(
				`Load objects' gaps between ticks were ${Math.round(tickGapP95Ms)} ms at p95: sends due while one waited for what it had in flight, wrote and reported waited for the next tick, which is part of the queue above.`,
			);
		}
		if (config.plan?.limitedTo) {
			warnings.push(
				`Load objects held to ${config.plan.limitedTo}: the run fell short of its rate in its busiest stage.`,
			);
		}
		warnings.push(...restartWarnings(summaryWorkers));
		if (stoppedAt !== undefined) {
			warnings.push(
				`Stopped early at ${new Date(stoppedAt).toISOString()}: scenarios after then ran partly or not at all, and visits under way were cut off.`,
			);
		}

		const summary: Summary = {
			version: 1,
			config,
			startedAt: (await this.ctx.storage.get<string>("startedAt")) ?? "",
			finishedAt: new Date().toISOString(),
			stages: config.stages.map((stage) => ({
				name: stage.name,
				startedAt: null,
				endedAt: null,
				eventsSent: 0,
			})),
			cells,
			generator: { queueP95Ms, saturated, tickGapP95Ms },
			warnings,
			workers: summaryWorkers,
		};
		const key = `runs/${config.run}/summary.json`;
		await this.env.LAB_RESULTS.put(key, JSON.stringify(summary), {
			httpMetadata: { contentType: "application/json" },
		});
		await this.ctx.storage.put("summary", key);
	}
}

/** How many load objects a stop tells at once, and in one alarm. */
const STOP_FAN_OUT = 50;
const STOP_EACH_ALARM = 200;

/** The longest a stopped run waits for its load objects before summing what it has. */
const STOP_WAIT_MS = 3 * 60_000;

/** One load object: its share of a run, a tick an alarm. */
export class LoadDO extends DurableObject<Env> {
	/** The network it loads the target over: the Worker's, or a test's stand-in. */
	protected net(): Net {
		return workerNet;
	}

	private driver: Driver | undefined;
	private ticks = 0;
	private heldVisitsMax = 0;
	private heldEventsMax = 0;
	private tickGaps = emptyHistogram();
	/** Whether its last alarm went straight on to this one, not parking: its gap counts. */
	private continuing = false;

	async start(
		config: RunConfig,
		index: number,
		total: number,
		name: string,
		region: string,
	): Promise<void> {
		await this.ctx.storage.put("job", { config, index, total, name, region });
		await this.ctx.storage.put("started", 0);
		await this.ctx.storage.setAlarm(Date.now());
	}

	/** Stops at its next alarm, which is now: what it recorded is written, and it reports done. */
	async stop(): Promise<void> {
		await this.ctx.storage.put("stop", true);
		await this.ctx.storage.setAlarm(Date.now());
	}

	override async alarm(): Promise<void> {
		const job = await this.ctx.storage.get<{
			config: RunConfig;
			index: number;
			total: number;
			name: string;
			region: string;
		}>("job");
		if (!job || (await this.ctx.storage.get<boolean>("done"))) return;
		const now = Date.now();
		let lostState = (await this.ctx.storage.get<number>("lostState")) ?? 0;
		const restarts = (await this.ctx.storage.get<Restart[]>("restarts")) ?? [];
		if (!this.driver) {
			const started = (await this.ctx.storage.get<number>("started")) ?? 0;
			const parked = (await this.ctx.storage.get<boolean>("parked")) ?? false;
			const saved = await this.env.LAB_RESULTS.get(partialKey(job.config.run, job.name));
			const partial = saved ? ((await saved.json()) as Partial) : undefined;
			if (started > 0 && !parked) {
				// Lost its memory with visits under way: what it was doing just before, for finding why.
				lostState++;
				const last = await this.ctx.storage.get<LastTick>("lastTick");
				const restart: Restart = {
					at: now,
					lastTickAt: last?.at ?? null,
					scenario: last?.scenario ?? "",
					stage: last?.stage ?? -1,
					heldVisits: last?.heldVisits ?? 0,
					heldEvents: last?.heldEvents ?? 0,
				};
				restarts.push(restart);
				if (restarts.length > MAX_RESTARTS_KEPT) restarts.shift();
				console.warn("lab load object restarted", job.name, JSON.stringify(restart));
				await this.ctx.storage.put({ lostState, restarts });
			}
			this.driver = new Driver(
				job.config,
				job.index,
				job.total,
				this.net(),
				workerClock,
				started,
				started > 0
					? {
							cells: partial?.cells ?? [],
							from: (await this.ctx.storage.get<number>("partialStarted")) ?? 0,
							active: (await this.ctx.storage.get<number[]>("partialActive")) ?? [],
						}
					: undefined,
			);
			if (partial) {
				this.driver.requests = partial.worker.requests;
				this.driver.events = partial.worker.events;
				this.ticks = partial.worker.ticks;
				this.heldVisitsMax = partial.worker.heldVisitsMax ?? 0;
				this.heldEventsMax = partial.worker.heldEventsMax ?? 0;
				if (partial.worker.tickGaps) this.tickGaps = partial.worker.tickGaps;
			}
		}
		await this.ctx.storage.delete("parked");
		const driver = this.driver;
		const stopping = (await this.ctx.storage.get<boolean>("stop")) ?? false;
		if (!stopping) {
			// The gap since its last tick stopped sending, where it went straight on.
			if (this.continuing && driver.lastStopAt !== undefined) {
				record(this.tickGaps, Date.now() - driver.lastStopAt);
			}
			const budget = Number(this.env.LOAD_SUBREQUESTS ?? 900);
			await driver.tick({ until: Date.now() + TICK_MS, requests: budget });
			this.ticks++;
		}
		const at = Date.now();
		this.heldVisitsMax = Math.max(this.heldVisitsMax, driver.heldVisits);
		this.heldEventsMax = Math.max(this.heldEventsMax, driver.heldEvents);
		const { scenario, stage } = driver.position;
		await this.ctx.storage.put({
			started: driver.started,
			lastTick: {
				at,
				scenario,
				stage,
				heldVisits: driver.heldVisits,
				heldEvents: driver.heldEvents,
			} satisfies LastTick,
		});
		const done = stopping || driver.done;
		const worker: Summary["workers"][string] = {
			region: job.region,
			requests: driver.requests,
			events: driver.events,
			ticks: this.ticks,
			lostState,
			restarts,
			heldVisitsMax: this.heldVisitsMax,
			heldEventsMax: this.heldEventsMax,
			tickGaps: this.tickGaps,
		};
		const gap = driver.nextWorkAt() - at;
		const parks = !done && gap > PARK_AFTER_MS;
		// What it recorded goes to R2, where a restart finds it: when done or parking, and
		// every `PARTIAL_EVERY_MS` while it runs, so a restart loses at most that much.
		const partialAt = (await this.ctx.storage.get<number>("partialAt")) ?? 0;
		if (done || parks || partialDue(partialAt, at)) {
			await this.writePartial(job.config.run, job.name, driver, worker);
			await this.ctx.storage.put({
				partialAt: at,
				partialStarted: driver.started,
				partialActive: driver.activeOrders(),
			});
		}
		if (done) await this.ctx.storage.put("done", true);
		await this.env.RUNS.get(this.env.RUNS.idFromName(job.config.run)).report(job.name, {
			...worker,
			started: driver.started,
			done,
			at,
		});
		this.continuing = !done && !parks;
		if (done) return;
		if (!parks) {
			await this.ctx.storage.setAlarm(Date.now());
		} else if (driver.holdsVisits) {
			// Visits under way live only in memory: woken often enough that Cloudflare keeps it.
			await this.ctx.storage.setAlarm(Math.min(at + gap - 2_000, at + PARK_WITH_VISITS_MS));
		} else {
			// Nothing under way: it may be evicted while parked, and starts again from its partial.
			await this.ctx.storage.put("parked", true);
			await this.ctx.storage.setAlarm(at + gap - 5_000);
		}
	}

	/** What it recorded, every visitor's last `lab_seq` with it, at `runs/<run>/partials/<name>.json`. */
	private async writePartial(
		run: string,
		name: string,
		driver: Driver,
		worker: Summary["workers"][string],
	): Promise<void> {
		await this.env.LAB_RESULTS.put(
			partialKey(run, name),
			JSON.stringify({ cells: [...driver.records.cells.values()], worker }),
			{ httpMetadata: { contentType: "application/json" } },
		);
	}
}

/** What a load object writes to R2 as it goes. */
interface Partial {
	cells: Cell[];
	worker: Summary["workers"][string];
}

/** What a load object was doing at its last tick: what a restart records. */
interface LastTick {
	at: number;
	scenario: string;
	stage: number;
	heldVisits: number;
	heldEvents: number;
}

function partialKey(run: string, name: string): string {
	return `runs/${run}/partials/${name}.json`;
}

function unauthorized(request: Request, env: Env): boolean {
	return !env.LAB_KEY || request.headers.get("authorization") !== `Bearer ${env.LAB_KEY}`;
}

export default {
	async fetch(request: Request, env: Env): Promise<Response> {
		const url = new URL(request.url);
		if (unauthorized(request, env)) return new Response("unauthorized", { status: 401 });
		const run = /^\/runs\/([a-z0-9-]{1,40})(\/summary|\/stop)?$/.exec(url.pathname);
		if (run?.[2] === "/stop" && request.method === "POST") {
			return Response.json(await env.RUNS.get(env.RUNS.idFromName(run[1] as string)).stop());
		}
		if (url.pathname === "/runs" && request.method === "POST") {
			try {
				const config = runConfigOf((await request.json()) as Parameters<typeof runConfigOf>[0]);
				const started = await env.RUNS.get(env.RUNS.idFromName(config.run)).start(config);
				return Response.json({ run: config.run, ...started, plan: config.plan ?? null });
			} catch (error) {
				return Response.json({ error: String(error) }, { status: 400 });
			}
		}
		if (run && request.method === "GET" && !run[2]) {
			return Response.json(await env.RUNS.get(env.RUNS.idFromName(run[1] as string)).status());
		}
		if (run && request.method === "GET" && run[2] === "/summary") {
			const object = await env.LAB_RESULTS.get(`runs/${run[1]}/summary.json`);
			return object
				? new Response(object.body, { headers: { "content-type": "application/json" } })
				: new Response("not yet", { status: 404 });
		}
		return new Response("not found", { status: 404 });
	},
};
