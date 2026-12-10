/**
 * The issues objects' calls that are safe to run again, and the caller's
 * own retry of them. The runtime retries a call marked `retryable()` only
 * after a disconnect it cannot place; a fault inside the object ("Internal
 * error in Durable Object storage caused object to be reset", "internal
 * error", "Network connection lost.") still reaches the caller, with
 * `retryable` set. A list asks all 32 shards and the project's object at
 * once, so one such fault anywhere failed the page: plovent-test answered
 * the issues list 500 three times in two hours of probing. These calls are
 * tried again on a fresh stub, as Cloudflare's guide to a Durable Object's
 * errors has it, a few times with a jittered wait; an `overloaded` object is
 * not asked again, which would only add to its load.
 */

import type { IssuesDO } from "./store.ts";

/**
 * Safe to run again where the call may have arrived: `link`, which answers
 * an event it linked before with its issue, counting nothing again, and
 * reads. Not the claims (a diagnosis's, a Cloudflare delivery's), whose
 * second run would find the first's claim and refuse. The object marks
 * these `retryable()` for the runtime; the stubs retry them here.
 */
export const REPEATABLE_CALLS = [
	"link",
	"projectBuckets",
	"issueOfFingerprint",
	"getIssue",
	"listIssues",
	"fingerprints",
	"overrides",
	"live",
	"incidents",
	"issueHour",
	"drift",
	"spikeEvents",
	"activitySessions",
	"occurrenceSessions",
	"spikeConfig",
	"thresholdConfig",
	"rules",
	"framesFor",
	"symbolSets",
	"symbolSet",
	"releases",
	"release",
	"releaseByHash",
	"batchGetFrames",
	"cloudflareConnection",
	"diagnosisConfig",
	"diagnosis",
	"diagnosisDay",
	"alertException",
	"cloudflareOccurrences",
] as const satisfies readonly (keyof IssuesDO)[];

const REPEATABLE: ReadonlySet<string> = new Set(REPEATABLE_CALLS);

/** The most times a call is made, the first among them. */
export const CALL_ATTEMPTS = 3;
/** The first wait's ceiling; each after doubles it. */
const BASE_WAIT_MS = 100;

/** Whether a call's failure is one Cloudflare says may pass if asked again: not an overloaded object's. */
export function isTransient(error: unknown): boolean {
	if (typeof error !== "object" || error === null) return false;
	const { retryable, overloaded } = error as { retryable?: unknown; overloaded?: unknown };
	return retryable === true && overloaded !== true;
}

const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

/**
 * A call made again while it fails transiently, up to `CALL_ATTEMPTS` in
 * all, waiting a random time up to 100 ms, then 200 ms, between; `attempt`
 * says which try this is, from 0. Any other failure, or the last, is thrown.
 * A call that succeeds after a fault says so in the Worker's log, with the
 * fault, so the logs show what the retry saved a page from.
 */
export async function again<T>(
	call: (attempt: number) => Promise<T>,
	wait: (ms: number) => Promise<void> = sleep,
	random: () => number = Math.random,
): Promise<T> {
	const faults: string[] = [];
	for (let attempt = 0; ; attempt++) {
		try {
			const answer = await call(attempt);
			if (faults.length > 0) {
				console.warn(`issues call recovered on try ${attempt + 1}`, faults);
			}
			return answer;
		} catch (error) {
			if (attempt + 1 >= CALL_ATTEMPTS || !isTransient(error)) throw error;
			faults.push(error instanceof Error ? error.message : String(error));
			await wait(Math.floor(random() * BASE_WAIT_MS * 2 ** attempt));
		}
	}
}

/**
 * An issues object's stub whose repeatable calls are tried again, each on a
 * stub opened afresh, as a stub that saw such a fault may be broken; every
 * other call, and property, the first stub's own.
 */
export function repeating<T extends object>(
	open: () => T,
	wait?: (ms: number) => Promise<void>,
): T {
	type Call = (...args: unknown[]) => Promise<unknown>;
	// Called as `stub.name(...)` is: a stub answers every name, `bind` too, as a remote call.
	const call = (stub: T, name: string | symbol, args: unknown[]) =>
		Reflect.apply(Reflect.get(stub, name) as Call, stub, args) as Promise<unknown>;
	const first = open();
	return new Proxy(first, {
		get(target, name) {
			const own: unknown = Reflect.get(target, name);
			if (typeof own !== "function") return own;
			if (typeof name !== "string" || !REPEATABLE.has(name)) {
				return (...args: unknown[]) => call(target, name, args);
			}
			return (...args: unknown[]) =>
				again((attempt) => call(attempt === 0 ? target : open(), name, args), wait);
		},
	});
}
