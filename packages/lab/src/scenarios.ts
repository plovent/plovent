/**
 * The lab's scenarios: each a client model that plans one visitor's visit —
 * the events it makes, when, and how its SDK sends them — as a list of
 * `Send`s for the driver (`driver.ts`) to carry out.
 *
 * Browsers batch as plovent-browser does (packages/browser:
 * analytics-options.ts, lane.ts, capture-v1.ts): a send at 20 events queued
 * or 3 s after the first, over Capture V1; failures and timeouts retried 4
 * times from 3 s, jittered, doubling (the driver does that). A page that
 * closes sends what is queued and its `$pageleave`; in the bounce-heavy
 * scenarios it closes as the old SDK did, sending the batch still in flight
 * again with them, but only where that batch really is still in flight when
 * the page closes, so an arm that answers sooner draws fewer copies.
 *
 * Apps batch as PostHog's mobile SDKs do: 20 events or 30 s, at most 50 a
 * request, over `/batch`.
 */

import type { WireEvent } from "@plovent/wire-posthog";
import {
	autocapture,
	browserCommon,
	custom,
	exception,
	heatmap,
	makeEvent,
	pageleave,
	pageOf,
	pageview,
	sessionIdOf,
	type Visitor,
	webVitals,
} from "./events.ts";
import { exponential, pick, type Random, seededBy } from "./random.ts";
import type { SendKind } from "./summary.ts";

export type Transport = "v1" | "v0";

/** One request a visit makes, or, for arm g, one WebSocket message. */
export interface Send {
	/**
	 * When, ms after the visit starts; with `after`, after that send went out;
	 * with `afterAnswer`, after that send's first answer came back.
	 */
	at: number;
	after?: number;
	afterAnswer?: number;
	kind: SendKind;
	events: WireEvent[];
	/** Of `events`, those sent for the first time. */
	newEvents: number;
	/**
	 * A page closing: where the send at this index is still in flight when
	 * this one goes, its events go again with this one's, as `teardown`.
	 */
	resendIfInFlight?: number;
	/** The client gives up waiting after this long, and retries if it does. */
	timeoutMs: number;
	retries: boolean;
	/** For arm g: the page, whose WebSocket it goes over. */
	page: number;
	transport: Transport;
}

export interface Plan {
	visitor: Visitor;
	sends: Send[];
	/** Every event the visit made, once each. */
	made: number;
}

/**
 * Of a visit's events, those ingest should store as rows, and those sent
 * under cookieless mode. A `$$heatmap` event is points for the heatmaps
 * table, never a row (packages/ingest/src/heatmaps.ts); every other event
 * the lab makes is stored, cookieless ones included, as the default
 * cookieless mode (2, stateful) hashes and keeps them
 * (packages/cookieless/src/step.ts drops them only with the mode off, or
 * for `$create_alias`, `$merge_dangerously`, an `$identify` in stateless
 * mode, or a missing user agent, address or host, none of which the lab
 * sends).
 */
export function rowsOf(plan: Plan): { expected: number; cookieless: number } {
	const seen = new Set<string>();
	let expected = 0;
	let cookieless = 0;
	for (const send of plan.sends) {
		for (const event of send.events) {
			const uuid = event.uuid as string;
			if (seen.has(uuid)) continue;
			seen.add(uuid);
			if (event.event !== "$$heatmap") expected++;
			if (event.properties?.$cookieless_mode === true) cookieless++;
		}
	}
	return { expected, cookieless };
}

export interface Scenario {
	id: string;
	describe: string;
	client: "browser" | "server" | "app";
	/** Events a visit makes on average, which sizes the visitor count from a cell's events budget. */
	meanEvents: number;
	/** Its stages run at this many times the run's rates: the launch spike. */
	rateMultiplier?: number;
	plan(visitor: Visitor, start: number): Plan;
}

const BROWSER_TIMEOUT_MS = 10_000;
const FLUSH_AT = 20;
const FLUSH_INTERVAL_MS = 3_000;

/** Events in the order they were made, each with its time (epoch ms). */
type Timeline = { at: number; event: WireEvent }[];

/**
 * A page's events batched as plovent-browser batches them, then its close:
 * what is still queued and its `$pageleave` sent at `closeAt`, with the last
 * batch again where `closeAs` is `"resend"` and it is still in flight.
 */
function browserPage(
	timeline: Timeline,
	start: number,
	page: number,
	closeAt: number,
	leave: WireEvent,
	closeAs: "resend" | "keepalive",
	timeoutMs = BROWSER_TIMEOUT_MS,
	sendsSoFar = 0,
): Send[] {
	const sends: Send[] = [];
	let queue: WireEvent[] = [];
	let queuedAt = 0;
	const flush = (at: number) => {
		if (queue.length === 0) return;
		sends.push({
			at: at - start,
			kind: "first",
			events: queue,
			newEvents: queue.length,
			timeoutMs,
			retries: true,
			page,
			transport: "v1",
		});
		queue = [];
	};
	for (const { at, event } of timeline) {
		if (queue.length > 0 && at >= queuedAt + FLUSH_INTERVAL_MS) flush(queuedAt + FLUSH_INTERVAL_MS);
		if (queue.length === 0) queuedAt = at;
		queue.push(event);
		if (queue.length >= FLUSH_AT) flush(at);
	}
	if (queue.length > 0 && closeAt >= queuedAt + FLUSH_INTERVAL_MS)
		flush(queuedAt + FLUSH_INTERVAL_MS);
	const last = sends.length - 1;
	sends.push({
		at: closeAt - start,
		kind: "first",
		events: [...queue, leave],
		newEvents: queue.length + 1,
		...(closeAs === "resend" && last >= 0 ? { resendIfInFlight: sendsSoFar + last } : {}),
		timeoutMs,
		retries: false,
		page,
		transport: "v1",
	});
	return sends;
}

function browserVisitor(
	visitor: Visitor,
	start: number,
	extra: Record<string, unknown> = {},
): void {
	visitor.lib = "web";
	visitor.libVersion = "0.2.0";
	visitor.sessionId = sessionIdOf(visitor.random, start);
	visitor.common = { ...browserCommon(visitor.random), ...extra };
}

/** Multi-page visits, mostly one page and short, each page closing with its batch maybe in flight. */
function bounceVisit(
	visitor: Visitor,
	start: number,
	options: { errors?: boolean; timeoutMs?: () => number; common?: Record<string, unknown> } = {},
): Plan {
	browserVisitor(visitor, start, options.common);
	const r = visitor.random;
	const pages = r() < 0.6 ? 1 : 1 + Math.ceil(exponential(r, 1.5));
	const sends: Send[] = [];
	let made = 0;
	let at = start;
	for (let page = 0; page < pages; page++) {
		const url = pageOf(r);
		const timeline: Timeline = [{ at, event: pageview(visitor, at, url) }];
		const stay = exponential(r, 12_000, 800);
		let t = at;
		while (true) {
			t += exponential(r, options.errors ? 600 : 2_500, 50);
			if (t >= at + stay) break;
			const roll = r();
			const event =
				options.errors && roll < 0.6
					? exception(visitor, t, url)
					: roll < 0.85
						? autocapture(visitor, t, url)
						: webVitals(visitor, t, url);
			timeline.push({ at: t, event });
		}
		const closeAt = at + stay;
		const leave = pageleave(visitor, closeAt, url, Math.round(r() * 100));
		made += timeline.length + 1;
		sends.push(
			...browserPage(
				timeline,
				start,
				page,
				closeAt,
				leave,
				"resend",
				options.timeoutMs?.() ?? BROWSER_TIMEOUT_MS,
				sends.length,
			),
		);
		at = closeAt + exponential(r, 400, 50);
	}
	return { visitor, sends, made };
}

/** A late resend's kind, by its delay after the first answer. */
const LATE_RESENDS: { kind: SendKind; afterMs: number }[] = [
	{ kind: "resend-1m", afterMs: 60_000 },
	{ kind: "resend-5m", afterMs: 5 * 60_000 },
	{ kind: "resend-15m", afterMs: 15 * 60_000 },
];

/**
 * One page, closed as the new SDK closes it (no teardown resend), then each
 * of its batches sent again exactly as it was, at each delay after its first
 * answer: an SDK retrying an answer it never saw, a saved queue sent again.
 * So the report can count copies stored per delay, from the first answer
 * on, whatever the arm.
 */
function lateRetryVisit(visitor: Visitor, start: number): Plan {
	browserVisitor(visitor, start);
	const r = visitor.random;
	const url = pageOf(r);
	const timeline: Timeline = [{ at: start, event: pageview(visitor, start, url) }];
	const stay = exponential(r, 9_000, 800);
	let t = start;
	while (true) {
		t += exponential(r, 2_500, 50);
		if (t >= start + stay) break;
		timeline.push({
			at: t,
			event: r() < 0.85 ? autocapture(visitor, t, url) : webVitals(visitor, t, url),
		});
	}
	const leave = pageleave(visitor, start + stay, url, Math.round(r() * 100));
	const sends = browserPage(timeline, start, 0, start + stay, leave, "keepalive");
	const firsts = sends.length;
	for (let index = 0; index < firsts; index++) {
		const original = sends[index] as Send;
		for (const { kind, afterMs } of LATE_RESENDS) {
			sends.push({
				at: afterMs,
				afterAnswer: index,
				kind,
				events: original.events,
				newEvents: 0,
				timeoutMs: BROWSER_TIMEOUT_MS,
				// Sent once each: its own retries would muddle which delay a copy came from.
				retries: false,
				page: 0,
				transport: "v1",
			});
		}
	}
	return { visitor, sends, made: timeline.length + 1 };
}

/**
 * A launch's arrival: a visitor lands, clicks once or twice or not at all,
 * and leaves within seconds, each event sent as it happens. One event a
 * request, so a burst of arrivals is a burst of requests, over within
 * seconds of the last arrival, where sessions' events trail for minutes.
 */
function arrivalVisit(visitor: Visitor, start: number): Plan {
	browserVisitor(visitor, start);
	const r = visitor.random;
	const url = pageOf(r);
	const timeline: Timeline = [{ at: start, event: pageview(visitor, start, url) }];
	let t = start;
	for (let clicks = Math.floor(r() * 3); clicks > 0; clicks--) {
		t += exponential(r, 1_500, 200);
		timeline.push({ at: t, event: autocapture(visitor, t, url) });
	}
	t += exponential(r, 1_500, 200);
	timeline.push({ at: t, event: pageleave(visitor, t, url, Math.round(r() * 100)) });
	const sends: Send[] = timeline.map(({ at, event }, index) => ({
		at: at - start,
		kind: "first",
		events: [event],
		newEvents: 1,
		timeoutMs: BROWSER_TIMEOUT_MS,
		// The leave goes with keepalive, never retried.
		retries: index < timeline.length - 1,
		page: 0,
		transport: "v1",
	}));
	return { visitor, sends, made: timeline.length };
}

/** One long single-page app session: navigations, clicks, heatmaps, web vitals, closed with keepalive. */
function spaVisit(visitor: Visitor, start: number, timeoutMs?: () => number): Plan {
	browserVisitor(visitor, start);
	const r = visitor.random;
	let url = pageOf(r);
	const length = exponential(r, 8 * 60_000, 60_000);
	const timeline: Timeline = [{ at: start, event: pageview(visitor, start, url) }];
	let t = start;
	while (true) {
		t += exponential(r, 6_000, 100);
		if (t >= start + length) break;
		const roll = r();
		if (roll < 0.15) {
			url = pageOf(r);
			timeline.push({ at: t, event: pageview(visitor, t, url) });
		} else if (roll < 0.7) timeline.push({ at: t, event: autocapture(visitor, t, url) });
		else if (roll < 0.9) timeline.push({ at: t, event: heatmap(visitor, t, url) });
		else timeline.push({ at: t, event: webVitals(visitor, t, url) });
	}
	const closeAt = start + length;
	const leave = pageleave(visitor, closeAt, url, Math.round(r() * 100));
	const sends = browserPage(
		timeline,
		start,
		0,
		closeAt,
		leave,
		"keepalive",
		timeoutMs?.() ?? BROWSER_TIMEOUT_MS,
	);
	if (timeoutMs) for (const send of sends) send.timeoutMs = timeoutMs();
	return { visitor, sends, made: timeline.length + 1 };
}

/** A visit in cookieless mode, a third of whom accept consent part way and carry on under an id of their own. */
function cookielessVisit(visitor: Visitor, start: number): Plan {
	const r = visitor.random;
	const consents = r() < 0.33;
	const own = visitor.distinctId;
	visitor.distinctId = "$posthog_cookieless";
	const plan = bounceVisit(visitor, start, { common: { $cookieless_mode: true } });
	if (!consents) return plan;
	// After the visit's pages, the visitor says yes: identified from here on.
	visitor.distinctId = own;
	const { $cookieless_mode: _, ...rest } = visitor.common;
	visitor.common = rest;
	const at = start + (plan.sends.at(-1)?.at ?? 0) + 500;
	const events = [
		custom(visitor, at, "$opt_in"),
		pageview(visitor, at + 200, pageOf(r)),
		autocapture(visitor, at + 2_000, pageOf(r)),
	];
	plan.sends.push({
		at: at + 3_000 - start,
		kind: "first",
		events,
		newEvents: events.length,
		timeoutMs: BROWSER_TIMEOUT_MS,
		retries: true,
		page: (plan.sends.at(-1)?.page ?? 0) + 1,
		transport: "v1",
	});
	plan.made += events.length;
	return plan;
}

const SERVER_EVENTS = ["order_placed", "invoice_paid", "api_call", "job_finished", "email_sent"];

/** A server SDK: a whole service under one distinct id, 100 events a request. */
function serverVisit(visitor: Visitor, start: number): Plan {
	visitor.lib = "posthog-node";
	visitor.libVersion = "5.52.4";
	visitor.sessionId = "";
	visitor.common = {};
	const r = visitor.random;
	const events = Array.from({ length: 100 }, (_, i) =>
		custom(visitor, start - 1_000 + i * 10, pick(r, SERVER_EVENTS), {
			amount: Math.round(r() * 500),
		}),
	);
	return {
		visitor,
		sends: [
			{
				at: 0,
				kind: "first",
				events,
				newEvents: 100,
				timeoutMs: 10_000,
				retries: true,
				page: 0,
				transport: "v1",
			},
		],
		made: 100,
	};
}

const APP_FLUSH_AT = 20;
const APP_FLUSH_INTERVAL_MS = 30_000;
const APP_MAX_BATCH = 50;

function appVisitor(visitor: Visitor, start: number, ios = visitor.random() < 0.5): void {
	visitor.lib = ios ? "posthog-ios" : "posthog-android";
	visitor.libVersion = ios ? "3.30.0" : "3.20.0";
	visitor.sessionId = sessionIdOf(visitor.random, start);
	visitor.common = {
		$os: ios ? "iOS" : "Android",
		$app_name: "Lab",
		$app_version: "2.9.0",
		$app_build: "1502",
		$device_type: "Mobile",
	};
}

/** An app session's events: screens and taps, every few seconds. */
function appTimeline(visitor: Visitor, start: number, length: number): Timeline {
	const r = visitor.random;
	const timeline: Timeline = [{ at: start, event: custom(visitor, start, "Application Opened") }];
	let t = start;
	while (true) {
		t += exponential(r, 5_000, 200);
		if (t >= start + length) break;
		timeline.push({
			at: t,
			event:
				r() < 0.4
					? custom(visitor, t, "$screen", {
							$screen_name: pick(r, ["Home", "Feed", "Profile", "Settings"]),
						})
					: custom(visitor, t, pick(r, ["tapped_post", "liked", "shared", "searched"])),
		});
	}
	timeline.push({
		at: start + length,
		event: custom(visitor, start + length, "Application Backgrounded"),
	});
	return timeline;
}

/** Batches of at most `APP_MAX_BATCH`, sent `gap` ms apart from `at`. */
function appFlush(events: WireEvent[], at: number, gap = 100): Send[] {
	const sends: Send[] = [];
	for (let i = 0; i < events.length; i += APP_MAX_BATCH) {
		const part = events.slice(i, i + APP_MAX_BATCH);
		sends.push({
			at: at + (i / APP_MAX_BATCH) * gap,
			kind: "first",
			events: part,
			newEvents: part.length,
			timeoutMs: 10_000,
			retries: true,
			page: 0,
			transport: "v0",
		});
	}
	return sends;
}

/** An app online: a send at 20 queued or 30 s, and the rest on backgrounding. */
function appSessionSends(timeline: Timeline, start: number): Send[] {
	const sends: Send[] = [];
	let queue: WireEvent[] = [];
	let queuedAt = 0;
	for (const { at, event } of timeline) {
		if (queue.length > 0 && at >= queuedAt + APP_FLUSH_INTERVAL_MS) {
			sends.push(...appFlush(queue, queuedAt + APP_FLUSH_INTERVAL_MS - start));
			queue = [];
		}
		if (queue.length === 0) queuedAt = at;
		queue.push(event);
		if (queue.length >= APP_FLUSH_AT) {
			sends.push(...appFlush(queue, at - start));
			queue = [];
		}
	}
	const end = timeline.at(-1)?.at ?? start;
	if (queue.length > 0) sends.push(...appFlush(queue, end - start));
	return sends;
}

function appVisit(
	visitor: Visitor,
	start: number,
	kind: "background" | "offline" | "restart" | "skew",
): Plan {
	if (kind === "skew") {
		visitor.skewMs = (visitor.random() < 0.5 ? -1 : 1) * (2 + visitor.random() * 8) * 60_000;
	}
	appVisitor(visitor, start);
	const r = visitor.random;
	const length = exponential(r, kind === "offline" ? 6 * 60_000 : 3 * 60_000, 20_000);
	const timeline = appTimeline(visitor, start, length);
	const made = timeline.length;
	if (kind === "offline") {
		// Nothing goes while offline; once back online, the whole queue, 50 a request.
		const online = length + exponential(r, 30_000, 2_000);
		return {
			visitor,
			sends: appFlush(
				timeline.map((one) => one.event),
				online,
			),
			made,
		};
	}
	const sends = appSessionSends(timeline, start);
	if (kind === "restart" && sends.length > 0) {
		// Killed with its last send in flight: the saved queue goes again when the app next opens.
		const lost = sends.at(-1) as Send;
		const reopen = lost.at + exponential(r, 120_000, 60_000);
		visitor.sessionId = sessionIdOf(r, start + reopen);
		const opened = custom(visitor, start + reopen, "Application Opened");
		sends.push({
			at: reopen,
			kind: "resend",
			events: [...lost.events, opened],
			newEvents: 1,
			timeoutMs: 10_000,
			retries: true,
			page: 1,
			transport: "v0",
		});
		return { visitor, sends, made: made + 1 };
	}
	return { visitor, sends, made };
}

export const SCENARIOS: Scenario[] = [
	{
		id: "browser-bounce",
		describe:
			"Multi-page visits, mostly one short page, each closing with its batch maybe in flight (old SDK teardown)",
		client: "browser",
		meanEvents: 12,
		plan: (visitor, start) => bounceVisit(visitor, start),
	},
	{
		id: "browser-spa",
		describe: "One long single-page app session: navigations, clicks, heatmaps, web vitals",
		client: "browser",
		meanEvents: 82,
		plan: (visitor, start) => spaVisit(visitor, start),
	},
	{
		id: "browser-spike",
		describe: "Bounce-heavy visits at 10x the run's rates: a launch",
		client: "browser",
		meanEvents: 12,
		rateMultiplier: 10,
		plan: (visitor, start) => bounceVisit(visitor, start),
	},
	{
		id: "browser-arrivals",
		describe:
			"A launch's arrivals: land, click up to twice, leave within seconds, each event sent at once",
		client: "browser",
		meanEvents: 3,
		plan: (visitor, start) => arrivalVisit(visitor, start),
	},
	{
		id: "browser-errors",
		describe: "An error storm: bounce visits throwing $exception every half second or so",
		client: "browser",
		meanEvents: 40,
		plan: (visitor, start) => bounceVisit(visitor, start, { errors: true }),
	},
	{
		id: "browser-flaky",
		describe:
			"Single-page sessions on a bad network: the client gives up after 0.3-1.5 s and retries what may be stored",
		client: "browser",
		meanEvents: 82,
		plan: (visitor, start) => spaVisit(visitor, start, () => 300 + visitor.random() * 1_200),
	},
	{
		id: "browser-cookieless",
		describe:
			"Cookieless visits under the sentinel id, a third of whom consent and carry on identified",
		client: "browser",
		meanEvents: 13,
		plan: (visitor, start) => cookielessVisit(visitor, start),
	},
	{
		id: "server-sdk",
		describe: "A server SDK: one distinct id for the whole service, 100 events a request",
		client: "server",
		meanEvents: 100,
		plan: (visitor, start) => serverVisit(visitor, start),
	},
	{
		id: "app-background",
		describe: "A mobile app session: 20 events or 30 s a send, the rest on backgrounding",
		client: "app",
		meanEvents: 37,
		plan: (visitor, start) => appVisit(visitor, start, "background"),
	},
	{
		id: "app-offline",
		describe: "A mobile app offline for its session, then its whole queue in batches of 50",
		client: "app",
		meanEvents: 73,
		plan: (visitor, start) => appVisit(visitor, start, "offline"),
	},
	{
		id: "app-restart",
		describe:
			"A mobile app killed with its last send in flight: its saved queue sent again minutes later",
		client: "app",
		meanEvents: 38,
		plan: (visitor, start) => appVisit(visitor, start, "restart"),
	},
	{
		id: "app-skew",
		describe: "A mobile app whose clock is 2-10 minutes off",
		client: "app",
		meanEvents: 37,
		plan: (visitor, start) => appVisit(visitor, start, "skew"),
	},
	{
		id: "late-retry",
		describe:
			"One-page browser visits whose stored batches are each sent again unchanged 1, 5 and 15 minutes after their first answer",
		client: "browser",
		meanEvents: 8,
		plan: (visitor, start) => lateRetryVisit(visitor, start),
	},
];

/**
 * The browser scenarios a soak mixes, and each one's share of its visitors.
 * The spike is left out: it is bounce traffic at ten times the rate, and a
 * soak's rate is steady.
 */
export const BROWSER_MIX: readonly { id: string; share: number }[] = [
	{ id: "browser-bounce", share: 0.35 },
	{ id: "browser-spa", share: 0.15 },
	{ id: "browser-errors", share: 0.1 },
	{ id: "browser-flaky", share: 0.1 },
	{ id: "browser-cookieless", share: 0.15 },
	{ id: "late-retry", share: 0.15 },
];

/** The browser scenario a mixed visitor is, by its own random: the same in every run. */
export function mixOf(visitor: Visitor): string {
	const roll = visitor.random();
	let at = 0;
	for (const one of BROWSER_MIX) {
		at += one.share;
		if (roll < at) return one.id;
	}
	return (BROWSER_MIX.at(-1) as { id: string }).id;
}

SCENARIOS.push({
	id: "browser-mix",
	describe:
		"Every browser scenario at once (bounce, single-page, errors, flaky, cookieless, late-retry), each visitor one of them by share: a soak",
	client: "browser",
	meanEvents: Math.round(
		BROWSER_MIX.reduce(
			(n, one) => n + one.share * (SCENARIOS.find((other) => other.id === one.id)?.meanEvents ?? 0),
			0,
		),
	),
	plan(visitor, start) {
		const mix = mixOf(visitor);
		const plan = scenarioOf(mix).plan(visitor, start);
		// Which it was, beside `lab_scenario`'s browser-mix: the report can split a soak by it.
		const seen = new Set<object>();
		for (const send of plan.sends) {
			for (const event of send.events) {
				if (seen.has(event)) continue;
				seen.add(event);
				event.properties = { ...event.properties, lab_mix: mix };
			}
		}
		return plan;
	},
});

/**
 * The suite's scenarios: every one but the soak's mix, which repeats them,
 * and the launch's arrivals, a burst's load rather than a case.
 */
export const SUITE_SCENARIOS: readonly string[] = SCENARIOS.map((one) => one.id).filter(
	(id) => id !== "browser-mix" && id !== "browser-arrivals",
);

export function scenarioOf(id: string): Scenario {
	const scenario = SCENARIOS.find((one) => one.id === id);
	if (!scenario) throw new Error(`no scenario ${id}: ${SCENARIOS.map((one) => one.id).join(", ")}`);
	return scenario;
}

/** The visitor numbered `n` of an arm in a scenario, with its own random. */
export function visitorOf(
	run: string,
	seed: number,
	arm: string,
	scenario: string,
	n: number,
): Visitor {
	const id = `${run}-${arm}-${scenario}-${n}`;
	return {
		run,
		arm,
		scenario,
		id,
		// A server SDK's whole service is one distinct id.
		distinctId: scenario === "server-sdk" ? `${run}-${arm}-${scenario}-backend` : id,
		seq: 0,
		random: seededBy(seed, id),
		lib: "web",
		libVersion: "0.2.0",
		skewMs: 0,
		sessionId: "",
		common: {},
	};
}

/** Visitors an arm runs in a scenario to send about `events` events. */
export function visitorsFor(scenario: Scenario, events: number): number {
	return Math.max(1, Math.round(events / scenario.meanEvents));
}

export { makeEvent };
export type { Random };
