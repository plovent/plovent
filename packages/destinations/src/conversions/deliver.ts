/**
 * Sending one destination's conversions to its ad platform, a queue batch
 * at a time: each event checked against the visitor's consent and built
 * by the platform's own rules before anything is sent, then sent in the
 * platform's batches, and what came back read per event.
 *
 * - **Checked first.** Not the visitor's to share (`consentOf`), or their
 *   ad user data denied where the platform has no consent field to say so
 *   (Meta, OpenAI): skipped. Denied where it has one, sent saying so, with
 *   nothing that names them.
 *   Older than the platform takes, or too far ahead, or missing what it
 *   needs (an identifier, a value's currency): dropped, said in the
 *   destination's logs; sending it again could never help.
 * - **Near the age limit, alone.** Meta fails a whole request when any of
 *   its events is past 7 days, so an event within an hour of a platform's
 *   limit is sent in a request of its own, never beside others.
 * - **A batch's failure, per platform.** Where the platform names the bad
 *   events (Microsoft's and Google's indexes), those are rejected and the
 *   rest sent once more; where it fails the whole batch and names none
 *   (Google, OpenAI, Meta's error), the batch is halved until each bad
 *   event is alone. Meta keeps a batch's valid events even as it errors,
 *   and every platform dedupes by the event's key, so sending a valid event
 *   again is safe. A rejected event is the platform's verdict on it: kept
 *   with the deployment's dead letters (`ConsumerDeps.deadLetter`) and
 *   said in the logs, to be sent again once its destination is fixed.
 * - **Nothing to read of the events** (a refused credential, a rate limit,
 *   an outage): each waits for the queue to send it again, then the dead
 *   letters, which queue it again for 28 days.
 */

import { attemptFetch, type Fetcher } from "../fetch.ts";
import type { InvocationGlobals } from "../types.ts";
import {
	type AdConsentMode,
	type ConsentRequiredRule,
	consentOf,
	type Conversion,
	conversionOf,
} from "./conversion.ts";
import { parsed, type Platform, type TestMode, type Verdict } from "./platform.ts";

/** What became of one event. */
export type Outcome =
	| { kind: "sent"; name: string; key: string; warnings?: string[] }
	| { kind: "skipped"; reason: string }
	| { kind: "dropped"; reason: string }
	| { kind: "rejected"; reason: string }
	| { kind: "retry"; reason: string };

/** One request made, as `test_conversion` reports it. */
export interface Sent {
	url: string;
	events: number;
	status: number | null;
	body: unknown;
}

export interface DeliverDeps {
	fetch: Fetcher;
	now: () => number;
	test?: TestMode;
	/** Requests one delivery makes at most; past them, the rest wait for the queue. */
	maxRequests?: number;
	/** What the destination says of the site's consent to advertising: `prompt_countries` unless said. */
	adConsent?: AdConsentMode;
	/** Where the project asks its visitors for consent (`consent_required`): the law's map unless given. */
	consentRequired?: ConsentRequiredRule;
	timeoutMs?: number;
}

/** An event within this of its platform's age limit is sent alone. */
export const NEAR_LIMIT_MS = 3_600_000;
/** A batch upload's wait for its answer. */
export const UPLOAD_TIMEOUT_MS = 10_000;
const MAX_REQUESTS = 100;

const DAY_MS = 86_400_000;
const days = (ms: number) => `${Math.round(ms / DAY_MS)} days`;

interface Ready {
	index: number;
	event: Record<string, unknown>;
	name: string;
	key: string;
	alone: boolean;
}

/**
 * Each event's outcome, in the order given, and the requests made: each
 * conversion of `globals` checked, built and sent to `platform` under
 * `settings`.
 */
export async function deliver<S>(
	platform: Platform<S>,
	settings: S,
	globals: readonly InvocationGlobals[],
	deps: DeliverDeps,
): Promise<{ outcomes: Outcome[]; sent: Sent[] }> {
	const now = deps.now();
	const outcomes: Outcome[] = Array.from({ length: globals.length });
	const ready: Ready[] = [];
	for (const [index, one] of globals.entries()) {
		const consent = consentOf(one, deps.adConsent, deps.consentRequired);
		if (!consent.send) {
			outcomes[index] = { kind: "skipped", reason: consent.reason };
			continue;
		}
		if (consent.adUserData === "denied" && !platform.consentField) {
			outcomes[index] = {
				kind: "skipped",
				reason: `${consent.reason ?? "ad user data denied"}; ${platform.name} has no consent field to say so`,
			};
			continue;
		}
		const conversion: Conversion = conversionOf(one, consent.adUserData);
		if (Number.isNaN(conversion.time)) {
			outcomes[index] = { kind: "dropped", reason: "its time cannot be read" };
			continue;
		}
		const age = now - conversion.time;
		if (platform.maxAgeMs !== undefined && age > platform.maxAgeMs) {
			outcomes[index] = {
				kind: "dropped",
				reason: `it is older than ${platform.name} takes (${days(platform.maxAgeMs)})`,
			};
			continue;
		}
		if (platform.maxAheadMs !== undefined && -age > platform.maxAheadMs) {
			outcomes[index] = {
				kind: "dropped",
				reason: `its time is further ahead than ${platform.name} takes`,
			};
			continue;
		}
		const built = await platform.build(conversion, settings, now);
		if (!built.ok) {
			outcomes[index] = { kind: "dropped", reason: built.reason };
			continue;
		}
		ready.push({
			index,
			event: built.event,
			name: built.name,
			key: conversion.dedupeKey,
			alone: platform.maxAgeMs !== undefined && age > platform.maxAgeMs - NEAR_LIMIT_MS,
		});
	}

	const sent: Sent[] = [];
	let budget = deps.maxRequests ?? MAX_REQUESTS;
	const settle = (batch: readonly Ready[], outcome: (one: Ready) => Outcome) => {
		for (const one of batch) outcomes[one.index] = outcome(one);
	};
	const accepted = (one: Ready, warnings: string[]): Outcome => ({
		kind: "sent",
		name: one.name,
		key: one.key,
		...(warnings.length > 0 ? { warnings } : {}),
	});

	const send = async (batch: readonly Ready[], resends: number): Promise<void> => {
		if (batch.length === 0) return;
		if (budget <= 0) {
			settle(batch, () => ({ kind: "retry", reason: "this delivery's requests ran out" }));
			return;
		}
		budget--;
		const request = await platform.request(
			batch.map((one) => one.event),
			settings,
			{ fetch: deps.fetch, now: deps.now, ...(deps.test ? { test: deps.test } : {}) },
		);
		if ("retry" in request) {
			settle(batch, () => ({ kind: "retry", reason: request.retry }));
			return;
		}
		const fetched = await attemptFetch(
			deps.fetch,
			{ ...request, method: "POST" },
			undefined,
			deps.timeoutMs ?? UPLOAD_TIMEOUT_MS,
		);
		const body = parsed(fetched.text);
		sent.push({ url: request.url, events: batch.length, status: fetched.status, body });
		const verdict: Verdict = platform.verdict(fetched.status, body, batch.length, fetched.error);
		if (verdict.kind === "retry") {
			settle(batch, () => ({ kind: "retry", reason: verdict.detail }));
			return;
		}
		const rest = batch.filter((_one, at) => !verdict.rejected.has(at));
		for (const [at, one] of batch.entries()) {
			const reason = verdict.rejected.get(at);
			if (reason !== undefined) outcomes[one.index] = { kind: "rejected", reason };
		}
		if (verdict.kind === "accepted") {
			settle(rest, (one) => accepted(one, verdict.warnings));
			if (verdict.resend && resends > 0) await send(rest, resends - 1);
			return;
		}
		// Refused whole: what it named is out; the rest goes again, or is halved where none was named.
		if (verdict.rejected.size > 0) {
			if (resends > 0) await send(rest, resends - 1);
			else await halve(rest);
			return;
		}
		if (batch.length === 1) {
			settle(batch, () => ({ kind: "rejected", reason: verdict.detail }));
			return;
		}
		await halve(batch);
	};
	const halve = async (batch: readonly Ready[]) => {
		const middle = Math.ceil(batch.length / 2);
		await send(batch.slice(0, middle), 1);
		await send(batch.slice(middle), 1);
	};

	for (const one of ready.filter((item) => item.alone)) await send([one], 1);
	const together = ready.filter((item) => !item.alone);
	for (let start = 0; start < together.length; start += platform.maxBatch)
		await send(together.slice(start, start + platform.maxBatch), 1);
	return { outcomes, sent };
}
