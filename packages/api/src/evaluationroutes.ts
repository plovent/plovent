/**
 * AI evaluations' routes (API.md §5.43), as the router hands them over:
 * evaluations, their folders, backfills, one-off runs and Hog dry runs,
 * the project's provider keys and active key, the judge models and
 * templates, and scorers. Each handler is given one `EvaluationRoute`: the
 * request, the project's flags object (where evaluations are kept, beside
 * hog functions), what runs and seals for it, and a metered way to read
 * its events.
 */

import type { GenerationEvent, ModelTransport, StoredEvaluation } from "@plovent/evaluations";
import type { FlagStore } from "@plovent/flags";
import type { SecretBox } from "@plovent/secrets";
import { type ApiError, conflict, invalid } from "./errors.ts";
import type { Answering } from "./question.ts";
import type { Scope } from "./scopes.ts";

/**
 * A document's refusal as the API answers it: `limit_exceeded` (400) where
 * it would pass what one row of the flags object holds, `attr` its largest
 * field; a 409 where another write changed it first.
 */
export function docRefused(refused: { status: number; detail: string; attr?: string }): ApiError {
	return refused.status === 400
		? invalid("limit_exceeded", refused.detail, refused.attr)
		: conflict(refused.detail);
}

/** `EVALUATION_DAILY_RUNS` unless set: the judged runs a project may make a UTC day. */
export const DEFAULT_EVALUATION_DAILY_RUNS = 10_000;

/** What evaluations need besides the flags object. */
export interface EvaluationsDeps {
	/** What seals and opens provider keys: `ENCRYPTION_KEY`'s; null where it is not set. */
	box: SecretBox | null;
	/** Where model calls go: the network, the `AI` binding, and AI Gateway where named. */
	transport: ModelTransport;
	/** Whether what ingest samples is run: `EVALUATIONS_QUEUE` is bound. */
	queued: boolean;
	/** The judged runs a project may make a UTC day: `EVALUATION_DAILY_RUNS`. */
	dailyRuns: number;
	/**
	 * One generation judged now by the evaluation, enabled or not, as the
	 * queue's consumer judges one, its `$ai_evaluation` ingested
	 * (`POST /v0/evaluation_runs`): the event emitted, or null where the run
	 * turned the evaluation off instead. Throws what a run throws.
	 */
	runNow?(
		project: string,
		evaluation: StoredEvaluation,
		generation: GenerationEvent,
		runId: string,
	): Promise<{ uuid: string; properties: Record<string, unknown> } | null>;
	/** A backfill's Workflow instance, started and cancelled; without it, backfills are not configured. */
	backfills?: {
		start(project: string, evaluation: string, backfill: string): Promise<void>;
		cancel(project: string, backfill: string): Promise<void>;
	};
}

/** One request to an evaluations route, as its handler is given it. */
export interface EvaluationRoute {
	url: URL;
	method: string;
	/** The path's first placeholder, decoded; `ids` holds each. */
	id: string;
	ids: string[];
	/** The request's JSON body, read on asking. */
	body(): Promise<unknown>;
	/** The project's flags object, which keeps its evaluations' documents. */
	store: FlagStore;
	/** What evaluations need besides; null where the deployment has not set them up (scorers need none). */
	deps: EvaluationsDeps | null;
	project: { id: string; name: string; siteUrl: string };
	/** Who asks: a new document's `created_by`. */
	by: string;
	/**
	 * Whether the token asking holds a scope beside the route's own: what
	 * PostHog checks as access to evaluations where a key route changes them
	 * (making a key the active one, deleting one evaluations run on).
	 */
	holds(scope: Scope): boolean;
	/** Epoch ms, now. */
	now: number;
	/** A new document's id, time-ordered as PostHog's `UUIDTModel`'s. */
	newId(): string;
	/** How a read of the project's events is answered, metered to the token's hour. */
	answering(): Answering;
	/** Drops this location's definitions copies, after a change the copy carries. */
	forget(): Promise<void>;
}
