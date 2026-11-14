/**
 * Ingestion warnings: what ingest dropped or changed in what it was sent, as
 * PostHog records them, kept per project and listed by
 * `GET /v0/ingestion_warnings` (API.md §4.7).
 *
 * PostHog's shape, at 019dfc5109: a warning is a `type`, the `source` that
 * produced it, a `details` object and a `timestamp`
 * (`posthog/models/ingestion_warnings/sql.py`); each type has a fixed
 * category and severity, which its producer writes into `details` with the
 * pipeline step, after the type's own fields so none of them can override
 * them (`serializeIngestionWarning` in
 * `nodejs/src/ingestion/common/ingestion-warnings.ts`, from the registry in
 * `ingestion-warning-types.ts`).
 *
 * Plovent records the two it drops for size: a person's properties that
 * would pass 512 KB in all, PostHog's limit and its
 * `person_properties_size_violation`, and a count for a person's realtime
 * cohorts that would pass its tally's row, which PostHog has no tally to
 * drop, so no type for: `person_tally_size_violation`, named after it. And
 * the points of a heatmap left out past what an event, or its request, may
 * carry (`rejecting_heatmap_data_over_limit`, API.md §5.17), a limit PostHog
 * has none of. And
 * PostHog's cookieless mode's (API.md §5.46): an event sent cookieless that
 * cannot be counted, its project's mode off or what it is hashed from
 * missing, under PostHog's own types. And a batch the ingest queue gave up
 * on, kept to be sent again (`batch_dead_lettered`), which PostHog's
 * ingestion, stalling rather than giving up, never has. And a project's month
 * past a share of its budget (`budget_reached`), or on pace to pass it
 * (`budget_projected`), or keeping one visitor in so many past it
 * (`budget_sampling`), under PostHog's unused `quota` category: what is kept
 * standing for what is not, so "warning". And a live slot variant a deployed
 * catalogue was forced past (`slot_variant_incompatible`, API.md §5.52),
 * shown as its control until its experiment ends.
 */

export type IngestionWarningCategory =
	| "size"
	| "merge"
	| "event"
	| "transformation"
	| "replay"
	| "quota";
export type IngestionWarningSeverity = "info" | "warning" | "error";

/**
 * The types Plovent produces, each with its category and severity: PostHog's
 * own where it has the type, its convention where not ("error" when what was
 * sent is dropped).
 */
export const INGESTION_WARNING_TYPES = {
	person_properties_size_violation: { category: "size", severity: "error" },
	person_tally_size_violation: { category: "size", severity: "error" },
	// PostHog's `ingestion-warning-types.ts` at d89edf9d56.
	cookieless_team_disabled: { category: "event", severity: "error" },
	cookieless_timestamp_out_of_range: { category: "event", severity: "error" },
	cookieless_missing_user_agent: { category: "event", severity: "error" },
	cookieless_missing_ip: { category: "event", severity: "error" },
	cookieless_missing_host: { category: "event", severity: "error" },
	// Plovent's own, for a limit PostHog's heatmaps step has none of: an event's
	// points past what one may carry, or what its request had room for, left out.
	rejecting_heatmap_data_over_limit: { category: "size", severity: "error" },
	// Plovent's own: kept, and sent again, so "warning" until it can't be.
	batch_dead_lettered: { category: "event", severity: "warning" },
	budget_reached: { category: "quota", severity: "warning" },
	budget_projected: { category: "quota", severity: "warning" },
	budget_sampling: { category: "quota", severity: "warning" },
	// Plovent's own (API.md §5.52): a live slot variant a deployed catalogue was forced past,
	// which shows its control and reports no exposure until its experiment is ended.
	slot_variant_incompatible: { category: "transformation", severity: "warning" },
} as const satisfies Record<
	string,
	{ category: IngestionWarningCategory; severity: IngestionWarningSeverity }
>;

export type IngestionWarningType = keyof typeof INGESTION_WARNING_TYPES;

/** One warning as it is kept: PostHog's columns, `details` as its JSON. */
export interface IngestionWarning {
	type: string;
	/** What produced it: `person`, the person objects, for both types above. */
	source: string;
	/** JSON: the type's fields, then `category`, `severity` and `pipelineStep`. */
	details: string;
	/** Epoch ms. */
	timestamp: number;
}

/** PostHog's words for a person write dropped for size (`batch-writing-person-store.ts`). */
export const PERSON_PROPERTIES_TOO_LARGE = "Person properties exceeds size limit and was rejected";

/** The same for a tally's count, which PostHog has no words for. */
export const PERSON_TALLY_TOO_LARGE = "Person tally exceeds size limit and the count was dropped";

/** A warning of one of Plovent's types, as PostHog's producer serializes one. */
export function ingestionWarning(
	type: IngestionWarningType,
	fields: Record<string, unknown>,
	source: string,
	pipelineStep: string,
	timestamp: number,
): IngestionWarning {
	const { category, severity } = INGESTION_WARNING_TYPES[type];
	return {
		type,
		source,
		details: JSON.stringify({ ...fields, category, severity, pipelineStep }),
		timestamp,
	};
}

/**
 * PostHog's `IngestionWarningLimiter`: a token bucket per team, type and key,
 * holding one token and gaining one an hour, so a warning that keeps
 * happening is produced once an hour by each process — here each isolate
 * (`nodejs/src/common/utils/token-bucket.ts`, `shouldEmitWarning` in
 * `ingestion-warnings.ts`). Kept in whole milliseconds of refill rather than
 * PostHog's fractions of a token, so an hour is exactly an hour.
 */
export class IngestionWarningLimiter {
	/** Each key's refill saved, in ms, and when it was last topped up. */
	private readonly buckets = new Map<string, [saved: number, at: number]>();
	private readonly capacity: number;
	private readonly periodMs: number;

	constructor(capacity = 1, periodMs = 3_600_000) {
		this.capacity = capacity;
		this.periodMs = periodMs;
	}

	/** Whether a warning under `key` may be produced at `now`, taking its token if so. */
	admit(key: string, now: number): boolean {
		const full = this.capacity * this.periodMs;
		const bucket = this.buckets.get(key);
		if (!bucket) {
			// A key not seen holds its full bucket, as PostHog's `replenish` makes one.
			if (this.buckets.size >= LIMITER_KEYS) this.buckets.clear();
			this.buckets.set(key, [full - this.periodMs, now]);
			return this.capacity >= 1;
		}
		if (now > bucket[1]) {
			bucket[0] = Math.min(full, bucket[0] + (now - bucket[1]));
			bucket[1] = now;
		}
		if (bucket[0] < this.periodMs) return false;
		bucket[0] -= this.periodMs;
		return true;
	}
}

/** Keys a limiter holds before it starts over: projects times types, in one isolate. */
const LIMITER_KEYS = 10_000;
