/**
 * Realistic PostHog-shaped traffic.
 *
 * The shape matters more than the volume. The Durable Object touch ratio — the
 * number this whole benchmark exists to find — is driven almost entirely by
 * three parameters: how many visitors are returning rather than new, how many
 * events a session contains, and how often identity operations occur. Feeding
 * the harness uniformly-random distinct_ids would produce a 100% touch ratio
 * and a cost model that is wrong by an order of magnitude in the pessimistic
 * direction.
 *
 * Deterministic by seed, so a run can be repeated exactly.
 */

import type { WireEvent } from "@plovent/wire-posthog";

export interface TrafficProfile {
	/** Total events to generate. */
	events: number;
	/** Share of sessions from a visitor seen before. Drives the cache hit rate. */
	returning_rate: number;
	/** Share of sessions that log in, producing an `$identify`. */
	identify_rate: number;
	/** Events per session, drawn from a long-tailed distribution around this. */
	mean_events_per_session: number;
	/** Events the SDK batches into one request. */
	batch_size: number;
	/** Extra custom properties per event, beyond the standard `$` ones. */
	custom_properties: number;
	/**
	 * posthog-js's `person_profiles`. `always` sends every event with a person.
	 * `identified_only` — posthog-js's default — sends an anonymous visitor's
	 * events personless, and switches to the user's id, with a person, once they
	 * identify; a visitor who identified before keeps sending as that user.
	 */
	person_profiles: "always" | "identified_only";
	/**
	 * How events become requests. `stream` — the default — slices every
	 * session's events, end to end, into requests of `batch_size`: a server SDK
	 * flushing many users' events at once. `session` sends each session's events
	 * as one request, as a client that flushes when it goes to the background
	 * does. `browser` sends each session a few events at a time, as posthog-js
	 * does, flushing every three seconds while a person clicks through a site:
	 * one or two events a request, now and then a burst.
	 *
	 * It matters to anything aggregated per request, which the rollup built at
	 * ingest is: a request carrying many people's events has almost nothing to
	 * group, and one carrying one person's session has the most.
	 */
	batching?: "stream" | "session" | "browser";
	seed: number;
}

export const DEFAULT_PROFILE: TrafficProfile = {
	events: 100_000,
	// A typical product analytics workload is dominated by returning users; this
	// is the single most consequential assumption in the model, and it should be
	// varied across runs rather than trusted.
	returning_rate: 0.7,
	identify_rate: 0.15,
	mean_events_per_session: 8,
	batch_size: 10,
	custom_properties: 5,
	person_profiles: "always",
	seed: 1,
};

/** mulberry32 — small, fast, and reproducible across runs and machines. */
function rng(seed: number): () => number {
	let a = seed >>> 0;
	return () => {
		a = (a + 0x6d2b79f5) | 0;
		let t = Math.imul(a ^ (a >>> 15), 1 | a);
		t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
		return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
	};
}

const PAGES = [
	"/",
	"/pricing",
	"/docs",
	"/docs/getting-started",
	"/blog/why-we-built-this",
	"/signup",
	"/app/dashboard",
	"/app/settings",
];

const EVENT_NAMES = ["$pageview", "$autocapture", "button_clicked", "form_submitted", "$pageleave"];

export interface GeneratedBatch {
	events: WireEvent[];
	/** For asserting the harness measured what it thinks it measured. */
	distinct_ids: string[];
}

export function* generateBatches(
	profile: TrafficProfile = DEFAULT_PROFILE,
): Generator<GeneratedBatch> {
	const random = rng(profile.seed);
	// The pool of visitors seen before. A returning session draws from it; a new
	// session adds to it. This is what produces a realistic cache hit rate.
	const seen: string[] = [];
	/** Under identified_only: the user each visitor became, once they identified. */
	const users = new Map<string, string>();
	let emitted = 0;
	let pending: WireEvent[] = [];
	let pendingIds: string[] = [];

	while (emitted < profile.events) {
		const isReturning = seen.length > 0 && random() < profile.returning_rate;
		const distinctId = isReturning
			? (seen[Math.floor(random() * seen.length)] as string)
			: newVisitor(seen, random);

		const sessionId = `sess_${Math.floor(random() * 1e9).toString(36)}`;
		const sessionLength = Math.max(
			1,
			Math.round(-Math.log(1 - random()) * profile.mean_events_per_session),
		);

		const identifies = random() < profile.identify_rate;
		const sessionEvents: WireEvent[] = [];
		const identifiedOnly = profile.person_profiles === "identified_only";
		let user = identifiedOnly ? users.get(distinctId) : undefined;

		for (let i = 0; i < sessionLength && emitted < profile.events; i++) {
			// The identify lands part-way through the session, as it does in life:
			// the visitor browses anonymously, then logs in.
			if (identifies && !user && i === Math.floor(sessionLength / 2)) {
				const identify = identifyEvent(distinctId, sessionId, random);
				sessionEvents.push(identify);
				if (identifiedOnly) {
					user = identify.properties?.distinct_id as string;
					users.set(distinctId, user);
				}
			} else {
				const event = pageEvent(user ?? distinctId, sessionId, profile, random);
				if (identifiedOnly && !user && event.properties)
					event.properties.$process_person_profile = false;
				sessionEvents.push(event);
			}
			emitted++;
		}

		if (profile.batching === "session") {
			yield { events: sessionEvents, distinct_ids: [distinctId] };
			continue;
		}
		if (profile.batching === "browser") {
			// One more event than an exponential draw of mean one: a request
			// carries one event 63% of the time, two 23%, three 9%, rarely more.
			for (let at = 0; at < sessionEvents.length;) {
				const size = 1 + Math.floor(-Math.log(1 - random()));
				yield { events: sessionEvents.slice(at, at + size), distinct_ids: [distinctId] };
				at += size;
			}
			continue;
		}

		pending.push(...sessionEvents);
		pendingIds.push(distinctId);

		while (pending.length >= profile.batch_size) {
			yield {
				events: pending.slice(0, profile.batch_size),
				distinct_ids: [...new Set(pendingIds)],
			};
			pending = pending.slice(profile.batch_size);
			pendingIds = [];
		}
	}

	if (pending.length > 0) {
		yield { events: pending, distinct_ids: [...new Set(pendingIds)] };
	}
}

function newVisitor(seen: string[], random: () => number): string {
	const id = `anon_${Math.floor(random() * 1e12).toString(36)}`;
	seen.push(id);
	return id;
}

function pageEvent(
	distinctId: string,
	sessionId: string,
	profile: TrafficProfile,
	random: () => number,
): WireEvent {
	const page = PAGES[Math.floor(random() * PAGES.length)] as string;
	const properties: Record<string, unknown> = {
		distinct_id: distinctId,
		$session_id: sessionId,
		$window_id: `win_${Math.floor(random() * 1e6).toString(36)}`,
		$device_id: distinctId,
		$current_url: `https://example.com${page}`,
		$referrer: random() < 0.3 ? "https://news.ycombinator.com/" : "$direct",
		$lib: "web",
		$lib_version: "1.200.0",
		$browser: "Chrome",
		$os: "Mac OS X",
		$screen_width: 1512,
		$screen_height: 982,
	};

	for (let i = 0; i < profile.custom_properties; i++) {
		properties[`prop_${i}`] = `value_${Math.floor(random() * 1000)}`;
	}

	return {
		event: EVENT_NAMES[Math.floor(random() * EVENT_NAMES.length)] as string,
		properties,
		timestamp: new Date().toISOString(),
		uuid: crypto.randomUUID(),
	};
}

function identifyEvent(distinctId: string, sessionId: string, random: () => number): WireEvent {
	const userId = `user_${Math.floor(random() * 1e9).toString(36)}`;
	return {
		event: "$identify",
		properties: {
			distinct_id: userId,
			$anon_distinct_id: distinctId,
			$session_id: sessionId,
			$lib: "web",
			$lib_version: "1.200.0",
			$set: { email: `${userId}@example.com`, plan: "pro" },
		},
		timestamp: new Date().toISOString(),
		uuid: crypto.randomUUID(),
	};
}
