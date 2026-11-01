/**
 * Events as the SDKs make them, carrying the lab's own properties so every
 * row in the table says which run, arm, scenario and visitor sent it, and in
 * what order: `lab_run`, `lab_arm`, `lab_scenario`, `lab_visitor` (the
 * virtual client, which survives a cookieless distinct id), `lab_seq` (its
 * events' order, from 0) and `lab_sent_at` (when the client made it).
 */

import type { WireEvent } from "@plovent/wire-posthog";
import { pick, type Random, uuid4, uuid7 } from "./random.ts";

export interface Visitor {
	run: string;
	arm: string;
	scenario: string;
	/** The virtual client: `<run>-<arm>-<scenario>-<n>`. */
	id: string;
	/** The distinct id its events carry now. */
	distinctId: string;
	/** Its next `lab_seq`. */
	seq: number;
	random: Random;
	/** Its library, as `$lib`. */
	lib: string;
	libVersion: string;
	/** Its device clock's error, ms: an app's events and `sent_at` carry it. */
	skewMs: number;
	sessionId: string;
	/** Properties every event of this visitor carries: its browser, its app. */
	common: Record<string, unknown>;
}

const PAGES = [
	"/",
	"/pricing",
	"/docs",
	"/docs/install",
	"/blog/launch",
	"/signup",
	"/app",
	"/app/settings",
];
const ELEMENTS = [
	'button.btn-primary:text="Get started"nth-child="1"',
	'a.nav-link:href="/pricing"text="Pricing"',
	'input#email:attr__type="email"',
	'button:text="Sign up"',
	'div.card > a:href="/docs"',
];

/** One event at `at` (epoch ms, the true time) made by `visitor`. */
export function makeEvent(
	visitor: Visitor,
	event: string,
	at: number,
	properties: Record<string, unknown> = {},
): WireEvent {
	const device = at + visitor.skewMs;
	return {
		event,
		uuid: visitor.lib.startsWith("posthog-ios")
			? uuid4(visitor.random)
			: uuid7(visitor.random, device),
		distinct_id: visitor.distinctId,
		timestamp: new Date(device).toISOString(),
		properties: {
			$lib: visitor.lib,
			$lib_version: visitor.libVersion,
			$session_id: visitor.sessionId,
			...visitor.common,
			...properties,
			lab_run: visitor.run,
			lab_arm: visitor.arm,
			lab_scenario: visitor.scenario,
			lab_visitor: visitor.id,
			lab_seq: visitor.seq++,
			lab_sent_at: new Date(at).toISOString(),
		},
	};
}

export function browserCommon(random: Random): Record<string, unknown> {
	const mobile = random() < 0.4;
	return {
		$browser: pick(
			random,
			mobile ? ["Mobile Safari", "Chrome"] : ["Chrome", "Safari", "Firefox", "Edge"],
		),
		$os: pick(random, mobile ? ["iOS", "Android"] : ["Mac OS X", "Windows", "Linux"]),
		$device_type: mobile ? "Mobile" : "Desktop",
		$screen_width: mobile ? 390 : 1512,
		$screen_height: mobile ? 844 : 982,
		$viewport_width: mobile ? 390 : 1440,
		$viewport_height: mobile ? 700 : 820,
		$referrer: random() < 0.3 ? "https://news.ycombinator.com/" : "$direct",
	};
}

export function pageOf(random: Random): string {
	return `https://lab.plovent.test${pick(random, PAGES)}`;
}

export function pageview(visitor: Visitor, at: number, url: string): WireEvent {
	return makeEvent(visitor, "$pageview", at, {
		$current_url: url,
		$pathname: new URL(url).pathname,
	});
}

export function pageleave(visitor: Visitor, at: number, url: string, scroll: number): WireEvent {
	return makeEvent(visitor, "$pageleave", at, {
		$current_url: url,
		$prev_pageview_pathname: new URL(url).pathname,
		$prev_pageview_max_scroll: scroll,
	});
}

export function autocapture(visitor: Visitor, at: number, url: string): WireEvent {
	return makeEvent(visitor, "$autocapture", at, {
		$current_url: url,
		$event_type: "click",
		$elements_chain: pick(visitor.random, ELEMENTS),
	});
}

export function webVitals(visitor: Visitor, at: number, url: string): WireEvent {
	const r = visitor.random;
	return makeEvent(visitor, "$web_vitals", at, {
		$current_url: url,
		$web_vitals_LCP_value: Math.round(800 + r() * 3000),
		$web_vitals_CLS_value: Math.round(r() * 300) / 1000,
		$web_vitals_INP_value: Math.round(40 + r() * 400),
		$web_vitals_FCP_value: Math.round(300 + r() * 1500),
	});
}

/** posthog-js's heatmap points: a `$$heatmap` event carrying clicks and moves on the page. */
export function heatmap(visitor: Visitor, at: number, url: string): WireEvent {
	const r = visitor.random;
	const points = Array.from({ length: 1 + Math.floor(r() * 8) }, () => ({
		x: Math.round(r() * 1400),
		y: Math.round(r() * 3000),
		target_fixed: false,
		type: r() < 0.7 ? "click" : "mousemove",
	}));
	return makeEvent(visitor, "$$heatmap", at, {
		$current_url: url,
		$heatmap_data: { [url]: points },
	});
}

const ERRORS = [
	{
		type: "TypeError",
		value: "Cannot read properties of undefined (reading 'map')",
		fn: "renderList",
		colno: 2_317,
	},
	{ type: "ReferenceError", value: "checkout is not defined", fn: "onSubmit", colno: 6_902 },
	{ type: "Error", value: "Request failed with status 502", fn: "fetchPlans", colno: 9_144 },
];

/** A `$exception` as plovent-browser sends one: its type, message and stack. */
export function exception(visitor: Visitor, at: number, url: string): WireEvent {
	const r = visitor.random;
	const error = pick(r, ERRORS);
	return makeEvent(visitor, "$exception", at, {
		$current_url: url,
		$exception_list: [
			{
				type: error.type,
				value: error.value,
				mechanism: { handled: r() < 0.3, synthetic: false, type: "onerror" },
				stacktrace: {
					type: "raw",
					frames: [
						{
							platform: "web:javascript",
							filename: "https://lab.plovent.test/assets/vendor-3f2a.js",
							function: "invoke",
							lineno: 1,
							colno: 48_211,
							in_app: false,
						},
						{
							platform: "web:javascript",
							filename: "https://lab.plovent.test/assets/app-9c1d.js",
							function: error.fn,
							lineno: 1,
							// A bug throws from one place: a storm's frames are few, as a real one's.
							colno: error.colno,
							in_app: true,
						},
					],
				},
			},
		],
	});
}

export function custom(
	visitor: Visitor,
	at: number,
	name: string,
	properties: Record<string, unknown> = {},
): WireEvent {
	return makeEvent(visitor, name, at, properties);
}

/** A fresh session id, as the SDKs draw one. */
export function sessionIdOf(random: Random, at: number): string {
	return uuid7(random, at);
}
