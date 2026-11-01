/**
 * Carries out a load object's share of a run: starts visits at its share of
 * the stage's rate, makes each visit's sends when they fall due, retries as
 * the SDKs do, and records every answer (`Records`).
 *
 * It runs in ticks (`tick`), each bounded in wall time and requests, because
 * a Durable Object's alarm is one invocation, held to Workers' limits on
 * subrequests and time; a tick ends by waiting for what it has in flight, so
 * nothing outlives the invocation that sent it, and the next tick carries on
 * from memory. A WebSocket (arm g) is opened per visitor and page within a
 * tick and closed at its end, as a socket cannot outlive its invocation.
 *
 * The network is passed in (`Net`), so the same code runs in tests against a
 * stub.
 */

import type { WireEvent } from "@plovent/wire-posthog";
import { Pacer, type Slot, slotsOf, workerRate } from "./pacing.ts";
import type { Random } from "./random.ts";
import { Records, serverTimingOf } from "./records.ts";
import { type Plan, rowsOf, type Send, scenarioOf, visitorOf, visitorsFor } from "./scenarios.ts";
import type { Cell, RunConfig, SendKind } from "./summary.ts";

/** An answer over HTTP: its status, or how it failed; its `Server-Timing`; its body. */
export interface HttpAnswer {
	status: number | "timeout" | "network";
	serverTiming: string | null;
	body: string;
	error?: string;
}

/** A WebSocket the driver sends batches over, each answered by its id. */
export interface Channel {
	send(id: string, text: string): Promise<{ ok: boolean; retry?: boolean } | "closed" | "timeout">;
	close(): void;
}

export interface Net {
	http(
		url: string,
		init: { headers: Record<string, string>; body: string },
		timeoutMs: number,
	): Promise<HttpAnswer>;
	ws(url: string, timeoutMs: number): Promise<Channel>;
}

export interface Clock {
	now(): number;
	sleep(ms: number): Promise<void>;
}

/** The arm that speaks WebSockets. */
export const WS_ARM = "g";

/**
 * Connections an invocation may hold open at once: Workers allow 6, and
 * queue any more inside `fetch`, where the wait would count as the target's
 * latency. A request in flight holds one, as an open WebSocket does.
 */
export const MAX_OPEN = 6;

/** A tick with nothing to do for longer than this ends early, so its object can park. */
export const PARK_AFTER_MS = 30_000;

/** Visits a load object keeps going at once; past it, it stops starting more. */
const MAX_ACTIVE = 5_000;

/**
 * Events a load object holds in its visits' plans at once; past it, it
 * starts no more visits until some finish. A plan's events are kept until
 * its visit ends (a late resend sends them again 15 minutes on), so memory
 * grows with visits under way: at roughly a kilobyte or two each, this keeps
 * them to a few tens of megabytes of an invocation's 128. (At 40,000, the
 * busiest objects of a suite run held 40,000 when they restarted.)
 */
export const MAX_HELD_EVENTS = 15_000;

/** A WebSocket with nothing due on it within this long is closed, giving its connection back. */
const SOCKET_IDLE_MS = 2_000;

/** The SDKs' retries: 4 sends in all, from 3 s, doubling, jittered, at most 30 s. */
const ATTEMPTS = 4;
const BACKOFF_MS = 3_000;
const BACKOFF_MAX_MS = 30_000;

interface Active {
	/** Its place among this object's visits, in the order they are begun. */
	order: number;
	slot: Slot;
	plan: Plan;
	start: number;
	/** Each send's events as last sent, and whether it is in flight. */
	sent: (WireEvent[] | undefined)[];
	inFlight: boolean[];
	/** Sends and retries not yet answered or given up on. */
	open: number;
	/** Sends not yet made. */
	unsent: number;
	/** Sends and retries waiting in the queue. */
	queued: number;
	taken: Set<string>;
	requestIds: string[];
	channels: Map<number, Promise<Channel>>;
}

interface Due {
	at: number;
	visit: Active;
	index: number;
	attempt: number;
	/** For a retry: only these. */
	events?: WireEvent[];
	kind?: SendKind;
}

export interface TickBudget {
	/** Stop starting work at this time (epoch ms). */
	until: number;
	/** Stop starting work after this many requests. */
	requests: number;
}

export interface TickResult {
	done: boolean;
	requests: number;
	events: number;
}

/**
 * An event as Capture V1 carries it, as the browser SDK builds it
 * (packages/browser/src/capture-v1.ts): its sentinel properties moved to
 * `options`. V1 reads cookieless mode only there, and drops an event under
 * the cookieless placeholder without it (`cookieless_mode_required`).
 */
export function captureV1Of(event: WireEvent): WireEvent {
	const properties: Record<string, unknown> = { ...event.properties };
	const options: Record<string, boolean> = {};
	for (const [property, option] of V1_OPTIONS) {
		if (typeof properties[property] === "boolean") options[option] = properties[property];
		delete properties[property];
	}
	return Object.keys(options).length > 0
		? { ...event, properties, options }
		: { ...event, properties };
}

/** The properties the browser SDK sends as Capture V1's options, and the option each is. */
const V1_OPTIONS = [
	["$cookieless_mode", "cookieless_mode"],
	["$ignore_sent_at", "disable_skew_correction"],
	["$process_person_profile", "process_person_profile"],
] as const;

export class Driver {
	readonly records = new Records();
	private readonly slots: Generator<Slot>;
	private next: Slot | undefined;
	private nextPlan: Plan | undefined;
	private readonly active = new Set<Active>();
	private readonly due: Due[] = [];
	private readonly pacer: Pacer;
	private stage = -1;
	private scenario = "";
	/** Connections held: requests in flight and WebSockets open. */
	private open = 0;
	private freed: (() => void) | undefined;
	private exhausted = false;
	requests = 0;
	events = 0;
	/** Visits begun, counting those `skip`ped: where a restarted load object carries on from. */
	started = 0;
	/** Events held in the plans of visits under way: what its memory grows with. */
	heldEvents = 0;
	/** When its last tick stopped making sends (epoch ms): from then until the next, due sends wait. */
	lastStopAt: number | undefined;

	private readonly config: RunConfig;
	private readonly net: Net;
	private readonly clock: Clock;

	constructor(
		config: RunConfig,
		worker: number,
		workers: number,
		net: Net,
		clock: Clock,
		/** Visits a load object that lost its memory had begun already: skipped, not run twice. */
		skip = 0,
		/**
		 * A load object starting again after losing its memory: what its last
		 * partial recorded, and which of the visits it had begun that partial
		 * doesn't account for (begun after it, or under way at it). Those are
		 * planned again, as they were (a plan is the same from its seed), to
		 * count their events made, and as cut off.
		 */
		restart?: { cells: readonly Cell[]; from: number; active: readonly number[] },
	) {
		this.config = config;
		this.net = net;
		this.clock = clock;
		const scenarios = config.scenarios.map((id) => ({
			id,
			visitors: visitorsFor(scenarioOf(id), config.eventsPerCell),
		}));
		// On a planned run, each stage starts on the run's clock, over the objects it needs.
		const plan = config.plan;
		const startAt = config.startAt;
		const schedule =
			plan && startAt !== undefined
				? (s: number, t: number) => {
						const stage = plan.needs[s * config.stages.length + t];
						return {
							startsAt: startAt + (stage?.startOffsetMs ?? 0),
							objects: stage?.objects ?? workers,
							offset: stage?.offset ?? 0,
							...(stage ? { eventsPerSecond: stage.reachesPerSecond } : {}),
						};
					}
				: undefined;
		this.slots = slotsOf(scenarios, config.arms, config.stages, worker, workers, schedule);
		this.pacer = new Pacer(1, clock.now());
		if (restart) this.records.restore(restart.cells);
		const cut = new Set(restart?.active ?? []);
		for (let i = 0; i < skip; i++) {
			const step = this.slots.next();
			if (step.done) break;
			if (!restart || (i < restart.from && !cut.has(i))) continue;
			const { arm, scenario } = step.value;
			const plan = this.planOf(step.value, clock.now());
			const made = plan.made;
			// Begun after the partial: its events were made, and never counted.
			if (i >= restart.from) this.records.begun(arm, scenario, made, rowsOf(plan));
			this.records.orphaned(arm, scenario, made);
		}
		this.started = skip;
		this.advance();
	}

	get done(): boolean {
		return this.exhausted && this.active.size === 0 && this.due.length === 0;
	}

	/**
	 * When this object next has something to do (epoch ms): a send due, or
	 * its next visit's stage starting. Infinity when it has nothing left.
	 */
	nextWorkAt(): number {
		const due = this.due[0]?.at ?? Number.POSITIVE_INFINITY;
		const next = this.next ? this.next.notBefore : Number.POSITIVE_INFINITY;
		return Math.min(due, next);
	}

	/** Whether it holds visits under way, which only its memory keeps. */
	get holdsVisits(): boolean {
		return this.active.size > 0;
	}

	/** Visits under way: their number. */
	get heldVisits(): number {
		return this.active.size;
	}

	/** The places (`order`) of the visits under way, for a partial to say which it can't account for. */
	activeOrders(): number[] {
		return [...this.active].map((visit) => visit.order);
	}

	/** The scenario and stage it is in, by its next visit, or its last. */
	get position(): { scenario: string; stage: number } {
		return {
			scenario: this.next?.scenario ?? this.scenario,
			stage: this.next?.stage ?? this.stage,
		};
	}

	/** Connections this load object may hold: its config's, never past `MAX_OPEN`. */
	get cap(): number {
		return Math.max(1, Math.min(this.config.concurrency, MAX_OPEN));
	}

	/** Whether `job` needs a connection of its own: an arm g send over a socket already open does not. */
	private needsConnection(job: Due): boolean {
		if (job.visit.slot.arm !== WS_ARM) return true;
		return !job.visit.channels.has((job.visit.plan.sends[job.index] as Send).page);
	}

	private hold(): void {
		this.open++;
	}

	private release(): void {
		this.open--;
		const freed = this.freed;
		this.freed = undefined;
		freed?.();
	}

	/** Runs until the budget is spent or the work is done, then waits for what is in flight. */
	async tick(budget: TickBudget): Promise<TickResult> {
		const pending = new Set<Promise<void>>();
		const startRequests = this.requests;
		const startEvents = this.events;
		const spent = () =>
			this.clock.now() >= budget.until || this.requests - startRequests >= budget.requests;
		while (!this.done && !spent()) {
			let acted = false;
			const now = this.clock.now();
			// Start visits while the rate allows. Their sends queue for a connection; how long
			// they wait is recorded (`queue`), so a load object that can't keep up shows it.
			while (
				this.nextPlan &&
				this.next &&
				this.active.size < MAX_ACTIVE &&
				this.heldEvents < MAX_HELD_EVENTS
			) {
				if (this.next.notBefore > now) break;
				this.retune(this.next);
				if (!this.pacer.take(this.nextPlan.made, now)) break;
				// Planned again from now: the same visit, its events made from when it starts.
				this.begin(this.next, this.planOf(this.next, now), now, this.started);
				this.started++;
				this.advance();
				acted = true;
			}
			// Make the sends that are due, as connections allow.
			let blocked = false;
			while (this.due.length > 0 && (this.due[0] as Due).at <= now && !spent()) {
				const job = this.due[0] as Due;
				const needs = this.needsConnection(job);
				if (needs && this.open >= this.cap) {
					blocked = true;
					break;
				}
				this.due.shift();
				job.visit.queued--;
				this.records.queued(job.visit.slot.arm, job.visit.slot.scenario, now - job.at);
				if (needs && job.visit.slot.arm !== WS_ARM) this.hold();
				const promise = this.fire(job).finally(() => pending.delete(promise));
				pending.add(promise);
				acted = true;
			}
			// Nothing to do for a while, and nothing in flight: the tick ends, so the object can park.
			if (!acted && pending.size === 0 && this.nextWorkAt() - now > PARK_AFTER_MS) break;
			if (!acted) {
				const wake = blocked
					? now + 50
					: Math.min(
							this.due[0]?.at ?? Number.POSITIVE_INFINITY,
							this.next && this.next.notBefore > now
								? this.next.notBefore
								: now + (this.nextPlan ? this.pacer.waitFor(this.nextPlan.made) : 50),
							now + 50,
						);
				const sleeping = this.clock.sleep(Math.max(1, wake - now));
				// Blocked on connections: wake as soon as one is given back.
				await (blocked
					? Promise.race([sleeping, new Promise<void>((done) => (this.freed = done))])
					: sleeping);
			}
		}
		this.lastStopAt = this.clock.now();
		await Promise.all(pending);
		// Sockets close with the tick: the next opens its own.
		for (const visit of this.active) {
			for (const page of visit.channels.keys()) this.closeChannel(visit, page);
		}
		return {
			done: this.done,
			requests: this.requests - startRequests,
			events: this.events - startEvents,
		};
	}

	private advance(): void {
		const step = this.slots.next();
		if (step.done) {
			this.next = undefined;
			this.nextPlan = undefined;
			this.exhausted = true;
			return;
		}
		this.next = step.value;
		this.nextPlan = this.planOf(step.value, this.clock.now());
	}

	/** A visit's plan from `start`: the same visit whenever it is planned, its times from `start`. */
	private planOf(slot: Slot, start: number): Plan {
		const visitor = visitorOf(this.config.run, this.config.seed, slot.arm, slot.scenario, slot.n);
		return scenarioOf(slot.scenario).plan(visitor, start);
	}

	/** `job` into the queue, kept in time order. */
	private schedule(job: Due): void {
		let low = 0;
		let high = this.due.length;
		while (low < high) {
			const mid = (low + high) >>> 1;
			if ((this.due[mid] as Due).at <= job.at) low = mid + 1;
			else high = mid;
		}
		this.due.splice(low, 0, job);
		job.visit.queued++;
	}

	/** The pacer's rate for a visit's scenario and stage. */
	private retune(slot: Slot): void {
		if (slot.stage === this.stage && slot.scenario === this.scenario) return;
		this.stage = slot.stage;
		this.scenario = slot.scenario;
		const stage = this.config.stages[slot.stage] ?? this.config.stages.at(-1);
		if (!stage) return;
		// A planned stage at what it can reach; else the asked rate, shared.
		this.pacer.setRate(
			slot.rate ?? workerRate(stage, scenarioOf(slot.scenario).rateMultiplier ?? 1, slot.objects),
		);
		// A new stage starts with a second's worth, at its own rate.
		this.pacer.restart(this.clock.now());
	}

	private begin(slot: Slot, plan: Plan, now: number, order: number): void {
		this.records.begun(slot.arm, slot.scenario, plan.made, rowsOf(plan));
		this.heldEvents += plan.made;
		const visit: Active = {
			order,
			slot,
			plan,
			start: now,
			sent: [],
			inFlight: [],
			open: 0,
			unsent: plan.sends.length,
			queued: 0,
			taken: new Set(),
			requestIds: plan.sends.map(() => crypto.randomUUID()),
			channels: new Map(),
		};
		this.active.add(visit);
		for (const [index, send] of plan.sends.entries()) {
			if (send.after === undefined && send.afterAnswer === undefined) {
				this.schedule({ at: now + send.at, visit, index, attempt: 1 });
			}
		}
		if (plan.sends.length === 0) this.finish(visit);
	}

	private async fire(job: Due): Promise<void> {
		const { visit, index } = job;
		const send = visit.plan.sends[index] as Send;
		const visitor = visit.plan.visitor;
		let events = job.events ?? send.events;
		let kind: SendKind = job.kind ?? send.kind;
		if (job.attempt === 1) {
			visit.unsent--;
			// A page closing with a batch still in flight sends it again, as the old SDK did.
			const again = send.resendIfInFlight;
			if (again !== undefined && visit.inFlight[again]) {
				events = [...(visit.sent[again] ?? []), ...events];
				kind = "teardown";
			}
			for (const [later, other] of visit.plan.sends.entries()) {
				if (other.after === index) {
					this.schedule({ at: this.clock.now() + other.at, visit, index: later, attempt: 1 });
				}
			}
		}
		visit.sent[index] = events;
		visit.inFlight[index] = true;
		visit.open++;
		this.requests++;
		this.events += events.length;
		const sentAt = this.clock.now();
		const deviceNow = new Date(sentAt + visitor.skewMs).toISOString();
		let retry: WireEvent[] = [];
		try {
			if (visit.slot.arm === WS_ARM) {
				retry = await this.overSocket(visit, send, events, kind, deviceNow, sentAt);
			} else {
				retry = await this.overHttp(
					visit,
					index,
					send,
					events,
					kind,
					deviceNow,
					sentAt,
					job.attempt,
				);
			}
		} finally {
			visit.inFlight[index] = false;
			visit.open--;
			if (visit.slot.arm !== WS_ARM) this.release();
		}
		if (job.attempt === 1) {
			// Sends waiting on this one's first answer: due that long after it.
			for (const [later, other] of visit.plan.sends.entries()) {
				if (other.afterAnswer === index) {
					this.schedule({ at: this.clock.now() + other.at, visit, index: later, attempt: 1 });
				}
			}
		}
		if (retry.length > 0 && send.retries && job.attempt < ATTEMPTS) {
			const backoff = Math.min(
				BACKOFF_MAX_MS,
				BACKOFF_MS * 2 ** (job.attempt - 1) * (0.5 + (visitor.random as Random)()),
			);
			this.schedule({
				at: this.clock.now() + backoff,
				visit,
				index,
				attempt: job.attempt + 1,
				events: retry,
				kind: "retry",
			});
		} else if (visit.open === 0 && visit.unsent === 0 && visit.queued === 0) {
			this.finish(visit);
		}
	}

	private async overHttp(
		visit: Active,
		index: number,
		send: Send,
		events: WireEvent[],
		kind: SendKind,
		deviceNow: string,
		sentAt: number,
		attempt: number,
	): Promise<WireEvent[]> {
		const { arm, scenario } = visit.slot;
		const visitor = visit.plan.visitor;
		const target = this.config.target.replace(/\/$/, "");
		const headers: Record<string, string> = {
			"content-type": "application/json",
			"user-agent": `Mozilla/5.0 (plovent-lab; ${visitor.lib}; ${visitor.id})`,
			"x-plovent-lab-arm": arm,
		};
		let url: string;
		let body: string;
		if (send.transport === "v1") {
			// PostHog's paths are served under /posthog; only /batch is served at the root too.
			url = `${target}/posthog/i/v1/analytics/events`;
			Object.assign(headers, {
				authorization: `Bearer ${this.config.token}`,
				"posthog-sdk-info": `${visitor.lib === "web" ? "posthog-js" : visitor.lib}/${visitor.libVersion}`,
				"posthog-attempt": String(attempt),
				"posthog-request-id": visit.requestIds[index] as string,
				"posthog-request-timestamp": deviceNow,
			});
			body = JSON.stringify({ created_at: deviceNow, batch: events.map(captureV1Of) });
		} else {
			url = `${target}/batch`;
			body = JSON.stringify({ api_key: this.config.token, batch: events, sent_at: deviceNow });
		}
		const answer = await this.net.http(url, { headers, body }, send.timeoutMs);
		const latency = this.clock.now() - sentAt;
		const status = String(answer.status);
		this.records.sent(
			arm,
			scenario,
			kind,
			events.length,
			status,
			latency,
			serverTimingOf(answer.serverTiming),
		);
		if (typeof answer.status !== "number") {
			this.records.error(arm, scenario, status, answer.error ?? status);
			return events;
		}
		if (answer.status >= 500 || answer.status === 429 || answer.status === 408) {
			this.records.error(arm, scenario, `http ${answer.status}`, answer.body);
			return events;
		}
		if (answer.status >= 400) {
			this.records.error(arm, scenario, `http ${answer.status}`, answer.body);
			return [];
		}
		if (send.transport === "v1") {
			// Capture V1 answers for each event: `retry` ones go again, the rest were taken.
			let results: Record<string, { result?: string }> = {};
			try {
				results = (JSON.parse(answer.body) as { results?: typeof results }).results ?? {};
			} catch {
				this.records.error(arm, scenario, "v1 body", answer.body);
			}
			const retry = events.filter((event) => results[event.uuid as string]?.result === "retry");
			for (const event of events) if (!retry.includes(event)) visit.taken.add(event.uuid as string);
			return retry;
		}
		for (const event of events) visit.taken.add(event.uuid as string);
		return [];
	}

	private async overSocket(
		visit: Active,
		send: Send,
		events: WireEvent[],
		kind: SendKind,
		deviceNow: string,
		sentAt: number,
	): Promise<WireEvent[]> {
		const { arm, scenario } = visit.slot;
		const visitor = visit.plan.visitor;
		let channel = visit.channels.get(send.page);
		if (!channel) {
			const target = this.config.target.replace(/\/$/, "").replace(/^http/, "ws");
			const url = `${target}/lab/ws?token=${encodeURIComponent(this.config.token)}&distinct_id=${encodeURIComponent(visitor.distinctId)}`;
			this.requests++;
			this.hold();
			channel = this.net.ws(url, send.timeoutMs);
			visit.channels.set(send.page, channel);
		}
		let answer: Awaited<ReturnType<Channel["send"]>>;
		try {
			const open = await channel;
			const id = crypto.randomUUID();
			answer = await open.send(
				id,
				JSON.stringify({
					id,
					batch: { api_key: this.config.token, batch: events, sent_at: deviceNow },
				}),
			);
		} catch (error) {
			this.closeChannel(visit, send.page);
			answer = "closed";
			this.records.error(arm, scenario, "ws:open", String(error));
		}
		const latency = this.clock.now() - sentAt;
		const status =
			answer === "closed" || answer === "timeout"
				? `ws:${answer}`
				: answer.ok
					? "ws:ok"
					: "ws:retry";
		this.records.sent(arm, scenario, kind, events.length, status, latency);
		if (answer !== "closed" && answer !== "timeout" && answer.ok) {
			for (const event of events) visit.taken.add(event.uuid as string);
			// Nothing more on this page soon: its connection goes back.
			const soon = this.clock.now() + SOCKET_IDLE_MS;
			const more = this.due.some(
				(job) =>
					job.visit === visit && job.at <= soon && visit.plan.sends[job.index]?.page === send.page,
			);
			if (!more) this.closeChannel(visit, send.page);
			return [];
		}
		this.closeChannel(visit, send.page);
		return events;
	}

	/** Closes a visit's socket for a page, giving its connection back. */
	private closeChannel(visit: Active, page: number): void {
		const channel = visit.channels.get(page);
		if (!channel) return;
		visit.channels.delete(page);
		void channel.then(
			(open) => open.close(),
			() => {},
		);
		this.release();
	}

	private finish(visit: Active): void {
		if (!this.active.delete(visit)) return;
		const { plan, slot } = visit;
		this.heldEvents -= plan.made;
		this.records.visited(
			slot.arm,
			slot.scenario,
			plan.visitor.id,
			Math.max(0, plan.made - visit.taken.size),
			plan.visitor.seq - 1,
		);
	}
}
