/**
 * The install's engine: one step at a time, each run until it is done,
 * waiting on the person, or failed. Cloudflare busy is tried again, a little
 * later each time, and its rate limit waited out for as long as it says; a Worker not answering yet is asked
 * again until it does or the wait runs out; a refusal stops the install with
 * words to act on. Pure apart from the context it is handed, so every turn
 * of it is tested against a stand-in Cloudflare.
 */

import {
	type Install,
	partsOf,
	REMOVE_STEP_IDS,
	removeStepsOf,
	type RunStepId,
	STEP_IDS,
	type StepState,
	stepsOf,
	UPDATE_STEP_IDS,
	updateStepsOf,
} from "../install.ts";
import type { Location } from "../journey.ts";
import { ReleaseUnanswered } from "./release.ts";
import { ApiError } from "./rest.ts";
import {
	FixFirst,
	type Made,
	NeedsYou,
	NotYet,
	nothingMade,
	STEPS,
	type StepContext,
	WaitUntil,
} from "./steps.ts";
import { REMOVE_STEPS } from "./uninstall.ts";
import { UPDATE_STEPS } from "./update.ts";

/** An install as it is kept between its turns. */
export interface InstallState {
	id: string;
	/** An update of a deployment there already (update.ts), or its removal (uninstall.ts), rather than an install. */
	kind?: "update" | "remove";
	accountId: string;
	name: string;
	location: Location;
	/** Where its release is read from, fixed when it began. */
	release: string;
	steps: Partial<Record<RunStepId, { state: StepState; error?: string }>>;
	/** Tries of the current step that Cloudflare was busy for. */
	attempts: number;
	/** When the current step began, for how long a check may wait. */
	since: number;
	/** How long it has run, stops left out, before `runningSince`. */
	ranMs?: number;
	/** When it last began running, while it runs. */
	runningSince?: number;
	made: Made;
}

export function newInstall(input: {
	id: string;
	kind?: "update" | "remove";
	accountId: string;
	name: string;
	location: Location;
	release: string;
	made: Made;
	now: number;
}): InstallState {
	const { now, ...rest } = input;
	return {
		...rest,
		steps: Object.fromEntries(idsOf(input).map((id) => [id, { state: "waiting" }])),
		attempts: 0,
		since: now,
		ranMs: 0,
		runningSince: now,
	};
}

/** An install's steps, or an update's. */
const idsOf = (state: Pick<InstallState, "kind">): readonly RunStepId[] =>
	state.kind === "update" ? UPDATE_STEP_IDS : state.kind === "remove" ? REMOVE_STEP_IDS : STEP_IDS;

/** A step's state, waiting where it has none yet. */
export const stepOf = (state: InstallState, id: RunStepId) =>
	state.steps[id] ?? { state: "waiting" as const };

/** The step the install is on: the first not done, or none once all are. */
export const currentStep = (state: InstallState) =>
	idsOf(state).find((id) => stepOf(state, id).state !== "done");

/** Tries of a step Cloudflare is busy for before it fails. */
const TRIES = 6;
/** The longest wait between those tries. */
const MOST_MS = 60_000;
/**
 * How long a rate limit is waited out where Cloudflare doesn't say: its
 * API's limit is 1,200 calls in five minutes, and past it every call is
 * refused until the five are up. And the longest it is believed for.
 */
export const RATE_LIMIT_MS = 5 * 60_000;
const RATE_LIMIT_MOST_MS = 15 * 60_000;

/** When to try again after Cloudflare's rate limit: as long as it said, not counted as a try. */
export const afterRateLimit = (error: ApiError, now: number) =>
	now + Math.min(RATE_LIMIT_MOST_MS, error.retryAfterMs ?? RATE_LIMIT_MS);
/** How often a Worker not answering yet is asked again, and for how long. */
const ASK_EVERY_MS = 15_000;
const ASK_FOR_MS = 5 * 60_000;

/** Words for a refusal that say what to do. */
function explain(error: ApiError) {
	if (error.codes.includes(10042))
		return "R2 isn't turned on in this account: turn it on in the dashboard (R2), then try again";
	if (error.status === 403)
		return `Cloudflare refused it (${error.message}): your role in this account may not allow it`;
	return `Cloudflare refused it: ${error.message}`;
}

/**
 * Runs the current step once. Returns when to run again, in ms since the
 * epoch, or null where the install waits on the person, failed or is done.
 */
export async function advance(
	state: InstallState,
	context: Omit<StepContext, "made">,
	now: () => number,
): Promise<number | null> {
	const next = await turn(state, context, now);
	// Stopped or done, its clock stops too.
	if (next === null && state.runningSince !== undefined) {
		state.ranMs = (state.ranMs ?? 0) + (now() - state.runningSince);
		delete state.runningSince;
	}
	return next;
}

async function turn(
	state: InstallState,
	context: Omit<StepContext, "made">,
	now: () => number,
): Promise<number | null> {
	const id = currentStep(state);
	if (!id) return null;
	const step = stepOf(state, id);
	if (step.state === "failed" || step.state === "needs-you") return null;
	if (step.state === "waiting") {
		state.steps[id] = { state: "running" };
		state.attempts = 0;
		state.since = now();
	}
	try {
		const run =
			state.kind === "update"
				? UPDATE_STEPS[id as keyof typeof UPDATE_STEPS]
				: state.kind === "remove"
					? REMOVE_STEPS[id as keyof typeof REMOVE_STEPS]
					: STEPS[id as keyof typeof STEPS];
		await run({ ...context, made: state.made, now });
	} catch (error) {
		// A wait the step keeps the clock on itself, as for what drains.
		if (error instanceof WaitUntil) return Math.max(error.at, now() + 1000);
		if (error instanceof NeedsYou) {
			state.steps[id] = { state: "needs-you", error: error.message };
			return null;
		}
		if (error instanceof NotYet) {
			if (now() - state.since < ASK_FOR_MS) return now() + ASK_EVERY_MS;
			state.steps[id] = { state: "failed", error: `${error.message}, after five minutes` };
			return null;
		}
		if (error instanceof ApiError && error.status === 401) {
			state.steps[id] = {
				state: "needs-you",
				error: "Cloudflare's sign-in has lapsed: sign in again to carry on",
			};
			return null;
		}
		// Rate limited: waited out, however often, rather than counted as a try, as the tries
		// together are shorter than Cloudflare's limit lasts. The sign-in's own day ends it.
		if (error instanceof ApiError && error.status === 429) return afterRateLimit(error, now());
		const passing =
			(error instanceof ApiError && error.passing) || error instanceof ReleaseUnanswered;
		if (passing && state.attempts < TRIES) {
			state.attempts += 1;
			return now() + Math.min(MOST_MS, 1000 * 2 ** state.attempts);
		}
		state.steps[id] = {
			state: "failed",
			error:
				error instanceof ApiError
					? explain(error)
					: error instanceof FixFirst
						? error.message
						: `Something went wrong: ${error instanceof Error ? error.message : String(error)}`,
		};
		return null;
	}
	state.steps[id] = { state: "done" };
	state.attempts = 0;
	state.since = now();
	return currentStep(state) ? now() : null;
}

/**
 * Carries on an install that stopped: waiting on the person, who has now
 * given what it asked, or failed, now put right. Whether there was one to.
 */
export function carryOn(state: InstallState, now: number): boolean {
	const id = currentStep(state);
	if (!id) return false;
	const step = stepOf(state, id);
	if (step.state !== "needs-you" && step.state !== "failed") return false;
	state.steps[id] = { state: "running" };
	state.attempts = 0;
	state.since = now;
	if (state.ranMs !== undefined) state.runningSince = now;
	return true;
}

/**
 * Begins a stopped install again from its first step, as carrying on after
 * a removal that took part of what it made must: what it noted as made may
 * be gone, and a step whose note says done would never make it again, while
 * a later one asked Cloudflare for a queue or a token by an id that is no
 * more. Every step runs again, finding by its name what is still there and
 * making what is not, as a run from nothing noted makes nothing twice. Kept
 * of what it noted: what was there before it (`kept`), which removing left
 * and installing must not take for its own, and the tokens it began
 * (`tokensBegun`), so one of those still there is known for its own.
 */
export function beginAgain(state: InstallState, now: number): void {
	const { kept, tokensBegun } = state.made;
	state.made = {
		...nothingMade(),
		...(kept ? { kept } : {}),
		...(tokensBegun ? { tokensBegun } : {}),
	};
	state.steps = Object.fromEntries(idsOf(state).map((id) => [id, { state: "waiting" }]));
	state.attempts = 0;
	state.since = now;
	if (state.ranMs !== undefined) state.runningSince = now;
}

/** The install as its screen shows it. */
export function installOf(state: InstallState): Install {
	const subdomain = state.made.subdomain;
	return {
		id: state.id,
		accountId: state.accountId,
		name: state.name,
		location: state.location,
		...(state.ranMs !== undefined ? { ranMs: state.ranMs } : {}),
		...(state.runningSince !== undefined ? { runningSince: state.runningSince } : {}),
		url: subdomain
			? `https://${state.name}.${subdomain}.workers.dev`
			: `https://dash.cloudflare.com/${state.accountId}/workers/services/view/${state.name}`,
		...(subdomain
			? { dashboard: `https://${partsOf(state.name).worker}.${subdomain}.workers.dev/` }
			: {}),
		...(state.kind === "update"
			? {
					update: {
						...(state.made.updating?.from ? { from: state.made.updating.from } : {}),
						to: state.made.updating?.to ?? "",
					},
				}
			: {}),
		...(state.kind === "remove" ? { removal: { data: state.made.removal?.data === true } } : {}),
		...(state.kind === undefined && (state.made.kept?.bucket || state.made.kept?.database)
			? { keptData: true }
			: {}),
		steps: (state.kind === "update"
			? updateStepsOf(state.name)
			: state.kind === "remove"
				? removeStepsOf(state.name, state.made.removal?.data === true)
				: stepsOf(state.name)
		).map((step) => {
			const kept = stepOf(state, step.id);
			const note =
				step.id === "updates"
					? state.made.updatesNote
					: step.id === "tokens"
						? (state.made.analyticsNote ??
							(state.made.analyticsZonesNote
								? `its read of the account's zones, for the AI bots report (${state.made.analyticsZonesNote})`
								: undefined))
						: undefined;
			return {
				...step,
				state: kept.state,
				...(kept.error ? { error: kept.error } : {}),
				// Done without the one thing it could go on without: said, not hidden.
				...(kept.state === "done" && note ? { detail: `${step.detail}. Not made: ${note}` } : {}),
				...(kept.state === "done" &&
				step.id === "workers" &&
				state.kind === "update" &&
				state.made.updating?.customized?.length
					? {
							detail: `${step.detail}. Kept as you set them: ${state.made.updating.customized.join(", ")}`,
						}
					: {}),
				...(kept.state === "done" && step.id === "tables" && state.made.adopted?.length
					? { detail: `${step.detail}. Its history, kept from before, carries on` }
					: {}),
			};
		}),
	};
}
