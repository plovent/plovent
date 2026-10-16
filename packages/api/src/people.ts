/**
 * What the API is given to reach people, by the deployment that has them:
 * the person objects, and erasure. API.md §7. The objects hold a person as
 * they are this second, every distinct id theirs included, and reading them
 * scans nothing.
 */

/** A person as the API shows one. */
export interface PersonView {
	id: string;
	distinct_ids: string[];
	properties: Record<string, unknown>;
	/** Epoch ms. */
	created_at: number;
	is_identified: boolean;
	/** The hour of their latest event, epoch ms; null before one moved them. */
	last_seen_at: number | null;
}

export interface People {
	/** The person a distinct id belongs to now, merges followed; null for none. */
	byDistinctId(distinctId: string): Promise<PersonView | null>;
	/** A person by id; one merged away is the person it was merged into. Null for none. */
	byId(id: string): Promise<PersonView | null>;
	/** Erases the person a distinct id belongs to: what `requestErasure` answers. */
	erase(distinctId: string): Promise<Record<string, unknown>>;
	/**
	 * What is owed to the tables, in counts: these projects' erasures, or
	 * every one's where null (API.md §7.5); null where nothing queues them.
	 */
	erasures(projects: readonly string[] | null): Promise<Owed | null>;
	/**
	 * Starts the daily job now, where the deployment has one: the whole job
	 * where `projects` is null, else its erasures alone, these projects'.
	 */
	runErasures?(projects: readonly string[] | null): Promise<{ started: boolean; reason?: string }>;
	/**
	 * Adds a person to a static cohort, or takes them out, on their own
	 * object (FLAGS.md §5), whoever they are now: the id changed, merges
	 * followed; null for no such person.
	 */
	cohortMembership?(personId: string, cohortId: number, member: boolean): Promise<string | null>;
}

/** What erasure owes the tables, naming nobody. Times are epoch ms. */
export interface Owed {
	/** Waiting for the job, or claimed by one that has not reported yet. */
	pending: number;
	claimed: number;
	oldest_pending_at: number | null;
	recent: Array<{ id: string; requested_at: number; completed_at: number; report: unknown }>;
	/** The oldest requests whose person objects are still being wiped, and how far each has got. */
	wiping?: Array<{ id: string; requested_at: number; objects: number; wiped: number }>;
}

/** What is owed as JSON: times as RFC 3339. */
export function owedJson(owed: Owed): Record<string, unknown> {
	const at = (ms: number) => new Date(ms).toISOString();
	return {
		pending: owed.pending,
		claimed: owed.claimed,
		oldest_pending_at: owed.oldest_pending_at === null ? null : at(owed.oldest_pending_at),
		recent: owed.recent.map((done) => ({
			id: done.id,
			requested_at: at(done.requested_at),
			completed_at: at(done.completed_at),
			report: done.report,
		})),
		...(owed.wiping?.length
			? {
					wiping: owed.wiping.map((going) => ({
						id: going.id,
						requested_at: at(going.requested_at),
						objects: going.objects,
						wiped: going.wiped,
					})),
				}
			: {}),
	};
}

/** A person's view as JSON: times as RFC 3339. */
export function personJson(person: PersonView): Record<string, unknown> {
	return {
		id: person.id,
		distinct_ids: person.distinct_ids,
		properties: person.properties,
		created_at: new Date(person.created_at).toISOString(),
		is_identified: person.is_identified,
		last_seen_at: person.last_seen_at === null ? null : new Date(person.last_seen_at).toISOString(),
	};
}
