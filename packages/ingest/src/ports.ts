/**
 * Ports: everything the ingest core needs from its host, and nothing about how
 * the host provides it. `edge-self` binds these to env vars and the
 * deployer's own projects; `edge-hosted` binds them to a tenant registry with
 * metering in the request path. The core never learns which it is running
 * under.
 */

import type {
	Event,
	HeatmapRow,
	IngestionWarning,
	PersonStep,
	Properties,
	RecordingRetention,
	RollupRow,
} from "@plovent/schema";
import type { WireEvent } from "@plovent/wire-posthog";

export interface Tenant {
	project_id: string;
	/** Rejected before any work is done when false. */
	enabled: boolean;
	/** Hosted only. `null` means unmetered (self-deploy). */
	quota: TenantQuota | null;
	/**
	 * PostHog's opt-in `$feature_flag_called` default: such an event is
	 * processed without a person unless its distinct id already has one, so
	 * server-side flag evaluation does not create a person for every id it
	 * sees. Off unless set, as in PostHog.
	 */
	flag_called_personless?: boolean;
	/**
	 * PostHog's per-project `person_processing_opt_out`: every event is
	 * processed as if the SDK had sent `$process_person_profile: false`. No
	 * person is created or updated, identity events are dropped, and an event
	 * whose distinct id already has a person takes that person's id but is
	 * never a `force_upgrade`. Off unless set, as in PostHog.
	 */
	person_processing_opt_out?: boolean;
	/**
	 * PostHog's `extra_settings.person_last_seen_at_enabled`: each event moves
	 * its person's `last_seen_at` forward to the event's hour, unless it says
	 * `$update_person_last_seen_at: false` — at most one person write an hour
	 * per active person. Without it, `last_seen_at` stays the hour the person
	 * was created. Off unless set, as in PostHog.
	 */
	person_last_seen_at_enabled?: boolean;
	/**
	 * Session replay (REPLAY.md): PostHog's `session_recording_opt_in`, with
	 * its `session_recording_retention_period` and `capture_console_log_opt_in`.
	 * Off unless set, as in PostHog.
	 */
	session_recording?: SessionRecordingSettings | null;
	/**
	 * PostHog's `heatmaps_opt_in` (API.md §5.17): posthog-js records heatmaps,
	 * and the points it sends, and page views' scroll depths, are kept. Off
	 * unless set: PostHog's SDK records none for a project that has not said,
	 * and here none are kept for it either.
	 */
	heatmaps_opt_in?: boolean;
	/**
	 * PostHog's `capture_dead_clicks`: remote config's `captureDeadClicks`,
	 * which turns posthog-js's `$dead_click` events on where the site has not
	 * said. Off unless set, as in PostHog.
	 */
	capture_dead_clicks?: boolean;
	/**
	 * The most events the project stores in a UTC day (API.md §3.10), past
	 * which it is answered as PostHog answers a project over its quota: null
	 * for none; absent for the deployment's default. `quota` is how much of it
	 * is left, where the host counts.
	 */
	daily_event_quota?: number | null;
	/**
	 * What the project's stored events may cost a calendar month (UTC), in US
	 * dollars, before its owner is told (API.md §3.10): null for none; absent
	 * for the deployment's default. Told, not refused: past it they are still
	 * stored.
	 */
	monthly_budget?: number | null;
	/**
	 * One visitor in how many the project keeps today, past its budget
	 * (API.md §3.10): each by its distinct id, whole, every event kept
	 * weighted this many (`sample_interval`). Absent, or 1, for all.
	 */
	sample?: number;
	/**
	 * The experiment arms, `<flag>\u0000<variant>`, that have had today's
	 * `RECORDINGS_PER_ARM` recordings (UTC; API.md §5.8): remote config asks
	 * the recorder for recordings of the rest. Absent for none full, or where
	 * the host does not count.
	 */
	recording_arms_full?: readonly string[];
	/**
	 * The requests a minute the project's capture, flags and replay take in
	 * each Cloudflare location (API.md §3.10), and from each client address:
	 * false for no limit; absent for the deployment's.
	 */
	rate_limit?: number | false;
	client_rate_limit?: number | false;
	/**
	 * What capture does with a bot's events (API.md §4.9): `drop` leaves out
	 * those of a visitor that says it is one and marks those that look like
	 * one; `mark` marks both; `off` neither. Absent for the deployment's
	 * default, `drop`.
	 */
	bot_filter?: BotFilter;
}

/** What capture does with a bot's events (API.md §4.9). */
export type BotFilter = "drop" | "mark" | "off";

/**
 * What capture did with an event for being a bot's, or a rate limit's
 * (API.md §4.9): left it out, kept it marked, or refused its request.
 */
export type BotVerdict = "dropped" | "marked" | "refused";

/**
 * What capture left out, marked or refused, toward a project's audit
 * (API.md §4.9): each event counted once, under the first of its reasons.
 */
export interface BotTally {
	counts: Array<{ verdict: BotVerdict; reason: string; events: number }>;
	/**
	 * The same events by the bot that sent them: the name its user agent
	 * or Client Hints gave, or Cloudflare's verified bot's category, else
	 * its first reason; and that reason. Absent from a tally before names.
	 */
	names?: Array<{ verdict: BotVerdict; name: string; reason: string; events: number }>;
	/**
	 * The same events by the network they came from, its ASN and
	 * organisation; both null where capture had not the sender's own (a
	 * server's or an app's SDK, a proxy over the internet) or none.
	 */
	networks?: Array<{
		verdict: BotVerdict;
		asn: number | null;
		as_organization: string | null;
		events: number;
	}>;
	/** A few of them, as the audit shows them. */
	samples: BotSample[];
}

/**
 * One event capture left out, marked or refused, as the audit keeps it: what
 * it was and what was read of it, never its visitor's address or id.
 */
export interface BotSample {
	/** When capture took it, epoch ms. */
	at: number;
	verdict: BotVerdict;
	/** Why, the first the one it is counted under. */
	reasons: string[];
	event: string | null;
	lib: string | null;
	user_agent: string | null;
	host: string | null;
	country: string | null;
	asn: number | null;
	as_organization: string | null;
	/** Cloudflare Bot Management's score of the request, where its zone has it. */
	cloudflare_score: number | null;
}

export interface SessionRecordingSettings {
	/** How long recordings are kept; PostHog's default is 30 days. */
	retention: RecordingRetention;
	/** Console lines recorded and counted; PostHog's default is on. */
	console_logs: boolean;
}

export interface TenantQuota {
	events_remaining: number;
	/** When exhausted, the SDK is told so rather than being silently dropped. */
	over_limit: boolean;
}

export interface TenantResolver {
	/** Returns null for an unknown or revoked token. */
	byToken(token: string): Promise<Tenant | null>;
}

export interface PersonRef {
	person_id: string;
	properties: Properties;
	/** When the person was created, epoch ms. */
	created_at: number;
	/**
	 * The person's `last_seen_at` as stored, epoch ms, where known. The layer
	 * checks an event's against it to tell whether the event needs a write.
	 */
	last_seen_at?: number | null;
	/**
	 * Set on a person looked up whose properties are more than the caller had
	 * room for (`allow`): their length, and `properties` empty, not theirs.
	 */
	over?: number;
	/**
	 * What looking the person up read of them, as their JSON's length, where
	 * the layer says: none for one the isolate held already.
	 */
	bytes?: number;
	/**
	 * Set where the person was not looked up, the invocation having too few
	 * subrequests left to ask: no one's, with no id, and the event not stored
	 * now (`too_many`).
	 */
	later?: true;
}

export interface PersonOutcome {
	/**
	 * One per step, in order: the person each event belongs to, and the
	 * properties that event is stamped with — its snapshot.
	 */
	results: PersonRef[];
	/** Answered from cache, with no Durable Object touched. */
	cached: boolean;
	/**
	 * Set where the events' persons would be more than the caller had room
	 * for (`allow`): how much, and no results. The events are not stored now
	 * (`too_many`), and come again.
	 */
	over?: number;
	/** What the results hold of their persons, as the layer counts it, where it does. */
	bytes?: number;
	/**
	 * Set where the invocation had too few subrequests left to ask the
	 * events' persons, or to finish a merge it would have begun: no results,
	 * and the events come again (`too_many`).
	 */
	later?: true;
}

/**
 * The person layer, as the ingest core sees it.
 *
 * It gets one distinct id's personful events at a time, in order, because the
 * order is the semantics: a merge must land before the property writes that
 * follow it, and each event's snapshot is the person as of that event.
 *
 * Overrides do not pass through here. Each identity object writes an override
 * in the same write as the mapping change it records, and delivers it itself.
 */
/**
 * Where pre-aggregated rows go. Optional: a deployment without one still
 * ingests and still answers every dashboard, from raw events.
 *
 * Separate from `EventSink` because the two are sent in parallel and fail
 * independently — a rollup that does not land costs a slower dashboard, where
 * an event that does not land is gone.
 */
export interface RollupSink {
	emit(rows: RollupRow[]): Promise<void>;
}

/**
 * Where heatmap rows go (`heatmaps.ts`). Optional: without one, a project's
 * heatmaps are off whatever it says, and `$$heatmap` events are dropped.
 */
export interface HeatmapSink {
	emit(rows: HeatmapRow[]): Promise<void>;
}

/** One distinct id's person steps in a batch, as `PersonResolver.processAll` is given them. */
export interface PersonWork {
	distinctId: string;
	steps: PersonStep[];
}

export interface PersonResolver {
	/**
	 * `allow` is the most the outcome may hold of the events' persons, as
	 * their JSON's length, where the caller has room for only so much
	 * (`PersonGathering`): past it the outcome is `over`, nothing of the write
	 * that would pass it made.
	 */
	process(
		projectId: string,
		distinctId: string,
		steps: PersonStep[],
		allow?: number,
	): Promise<PersonOutcome>;
	/**
	 * Every distinct id's steps of one batch at once, each outcome in its
	 * place. Optional: without it, ingest calls `process` for each, one after
	 * another, in the batch's order. With it, the resolver decides how they
	 * run, as `PersonGathering` does to write a queue consumer's batch of
	 * messages a person once.
	 */
	processAll?(projectId: string, work: readonly PersonWork[]): Promise<PersonOutcome[]>;
	/**
	 * The person a distinct id already belongs to, if any — PostHog's
	 * `fetchForChecking`, for personless events. Creates nothing, and caches
	 * the answer either way.
	 */
	lookup(projectId: string, distinctId: string, allow?: number): Promise<PersonRef | null>;
	/**
	 * Durable Object touches this resolver has made, cumulative. A resolver is
	 * created per request. The ratio of this to events is the number the cost
	 * model hangs on, which is why every object call is counted — a merge fans
	 * out to several.
	 */
	readonly touches: number;
}

export interface EventSink {
	/**
	 * Hand canonical events to durable storage, in order. Implementations should
	 * batch.
	 *
	 * An event too big for the storage on its own can never be stored, so it is
	 * not sent: the sink names it in `too_big`, and it is dropped rather than
	 * handed back to an SDK that would only send it again.
	 *
	 * On failure, throw — with a numeric `delivered` on the error if some of the
	 * events, from the first, are settled (landed, or too big to send), and
	 * with `too_big` as above. Those not delivered go back to the SDK to be
	 * sent again.
	 */
	emit(events: Event[]): Promise<EmitReport | undefined>;
}

/** What a sink has to say about a batch besides that it landed. */
export interface EmitReport {
	/** The `event_id`s of events too big to ever store. They were not sent. */
	too_big?: ReadonlySet<string>;
}

/** No-op in self-deploy. In hosted, this is where usage becomes money. */
export interface Meter {
	record(projectId: string, usage: UsageRecord): void;
}

export interface UsageRecord {
	events: number;
	bytes_in: number;
	do_touches: number;
	/**
	 * The stored events' rows as sent to the stream, in bytes: each event's
	 * properties and its person's as stamped, and the heatmap points kept
	 * with them (`heatmapRowBytes`). What the daily quota's bytes hold
	 * (API.md §3.10).
	 */
	row_bytes?: number;
	/** A recording's blocks written (API.md §3.10). */
	recording_blocks?: number;
	/**
	 * The experiment arms the blocks were recorded in, each
	 * `<flag>\u0000<variant>\u0000<session>` (`recordingArms`): the sessions
	 * an arm's day of recordings counts, up to `RECORDINGS_PER_ARM` (API.md
	 * §5.8).
	 */
	recording_arms?: readonly string[];
	/** Their bytes as written times the months they are kept: what R2 bills them for. */
	recording_byte_months?: number;
	/** What AI evaluations' model calls cost the deployment, in US dollars: none on a project's own key. */
	ai_usd?: number;
	/**
	 * Events taken and dropped, their visitors sampled out past the budget:
	 * never stored, so never what the budget spends, but held to the day's
	 * quota with what was, as each cost a Worker. Counted where dropped, at
	 * capture or in ingest, once.
	 */
	sampled_out?: number;
	/**
	 * What capture left out, marked or refused as a bot's, or as over a rate
	 * limit (API.md §4.9), for the project's audit. Those left out are held
	 * to the day's quota as `sampled_out` is, as each cost a Worker; those
	 * marked are stored, and counted in `events` where they are; those
	 * refused never were taken, and are not.
	 */
	bots?: BotTally;
}

export interface Clock {
	now(): number;
}

export const systemClock: Clock = { now: () => Date.now() };

/**
 * Where a `$groupidentify` goes: one cell per group, which merges what the
 * event set into the group's properties. Absent in a deployment that keeps no
 * group state, and then those events are stored like any other and nothing is
 * written about the group itself.
 */
export interface GroupResolver {
	identify(
		projectId: string,
		groupType: string,
		groupKey: string,
		set: Properties,
		timestamp: number,
	): Promise<void>;
}

/**
 * Where the group types events name go: the project's group type mapping,
 * which gives each an index, 0 to 4, on first sight, as PostHog's ingestion
 * does, so a group flag can name it (FLAGS.md §4). Told every batch's types,
 * it keeps its work off the response path.
 */
export interface GroupTypeRegistry {
	see(projectId: string, groupTypes: readonly string[]): void;
}

/**
 * Where stored events are counted for the realtime cohorts flags name
 * (FLAGS.md §5): each tally the project keeps, folded into the objects of the
 * people whose events it counts. Told every batch's stored events, it keeps
 * its work off the response path.
 */
export interface TallyCounter {
	count(projectId: string, events: readonly Event[]): void;
}

/**
 * Where stored events are matched to the project's destinations (API.md
 * §5.25): each match queued for the consumer that runs them. Told every
 * batch's stored events, it keeps its work off the response path.
 */
export interface DestinationDispatcher {
	dispatch(projectId: string, events: readonly Event[]): void;
}

/**
 * Where stored events that set a person's email are told, for the email
 * match of conversions sent by a server (API.md §5.61): each such event's
 * email kept, keyed per project, against its distinct id, where the project
 * turned matching on. Told every settled batch's stored events, it reads
 * only those that carry an email and keeps its work off the response path.
 */
export interface EmailMatchIndexer {
	see(projectId: string, events: readonly Event[]): void;
}

/**
 * Where stored generations are sampled for the project's AI evaluations
 * (API.md §5.43): each match queued for the consumer that judges it. Told
 * every batch's stored events, it keeps its work off the response path.
 */
export interface EvaluationDispatcher {
	dispatch(projectId: string, events: readonly Event[]): void;
}

/** An `$exception` event, as error tracking takes it. */
export interface ExceptionEvent {
	uuid: string;
	/** The event's time, epoch ms. */
	timestamp: number;
	properties: Record<string, unknown>;
	/** Who sent it: its issue's latest occurrence names them. */
	distinct_id?: string;
}

/**
 * An internal event error tracking emits as it processes an exception: an
 * issue made, a resolved one reopened, or one spiking (PostHog's
 * `$error_tracking_issue_*`), for the project's internal destinations.
 */
export interface IssueLifecycleEvent {
	event: string;
	uuid: string;
	distinct_id: string;
	timestamp: string;
	properties: Record<string, unknown>;
}

/**
 * What error tracking made of one: the properties to store — processed, or
 * as sent with why they did not read in `$cymbal_errors` — or dropped, by a
 * suppression rule or a suppressed issue, as PostHog drops it unstored; and
 * the internal events its issue's link set off.
 */
export type ExceptionOutcome =
	| {
			kind: "processed" | "failed";
			properties: Record<string, unknown>;
			lifecycle?: readonly IssueLifecycleEvent[];
	  }
	| { kind: "dropped" };

/**
 * Where error tracking's internal events go: the project's internal
 * destinations, off the response path, each once the sink stored the
 * exception that set it off. Absent: they are not sent.
 */
export interface IssueLifecycleDispatcher {
	/** Sent: each set off by an exception the sink stored. */
	dispatch(projectId: string, events: readonly IssueLifecycleEvent[]): void;
	/**
	 * Held for each exception's retry, as the sink did not take it or it was
	 * handed back to come again: error tracking answers the retry with them
	 * again, to be sent once stored.
	 */
	hold(projectId: string, held: readonly HeldIssueEvents[]): void;
	/** Let go unsent: set off by exceptions that will never be stored. */
	letGo(projectId: string, events: readonly IssueLifecycleEvent[]): void;
}

/** The internal events an exception the sink did not take set off. */
export interface HeldIssueEvents {
	exception: string;
	events: readonly IssueLifecycleEvent[];
}

/**
 * What error tracking is told of the request a batch came in: the page that
 * sent it, by the `Origin` a browser sets and a page cannot change. It only
 * narrows where source maps may be fetched from, the hosts the project names
 * as its own (API.md §5.22): any other sender writes whatever `Origin` it
 * likes. Null for a server's request, which has none.
 */
export interface ExceptionContext {
	origin: string | null;
	/** A queue consumer's batch: ingests given the same object may have their issues linked together. */
	batch?: object;
	/** Where work that may finish after the batch goes: a source map still loading past its budget. */
	waitUntil?: (work: Promise<unknown>) => void;
}

/**
 * Error tracking (`@plovent/error-tracking`): each `$exception` processed as
 * PostHog's cymbal processes it, its issue found or made. Absent: exceptions
 * are stored as sent.
 */
export interface ExceptionProcessor {
	process(
		projectId: string,
		events: readonly ExceptionEvent[],
		context?: ExceptionContext,
	): Promise<ExceptionOutcome[]>;
}

/**
 * What PostHog's cookieless mode made of an event (API.md §5.46): kept —
 * as it was, for one not sent cookieless, or under its daily hash, with
 * what it was hashed from taken off; dropped, as PostHog drops it, with the
 * ingestion warning PostHog records where it records one; or unsent, where
 * the state it needs could not be read or written, for the client to send
 * again, where PostHog's goes to its dead letter queue.
 */
export type CookielessOutcome =
	| { kind: "kept"; event: WireEvent }
	| {
			kind: "dropped";
			reason: string;
			warning?: { type: string; details: Record<string, unknown> };
	  }
	| { kind: "unsent"; reason: string };

/**
 * PostHog's cookieless mode (`@plovent/cookieless`): every event a batch
 * holds, each answered in order. The ingest core calls it only for a batch
 * with an event sent cookieless (`$cookieless_mode`), and before anything
 * else reads the batch, as PostHog's pipeline does. Absent, such an event is
 * dropped: stored, it would be every cookieless visitor at once.
 */
export interface CookielessProcessor {
	process(
		tenant: Tenant,
		events: readonly WireEvent[],
		sentAt: string | number | null,
		now: number,
	): Promise<CookielessOutcome[]>;
}

/**
 * What the deduplicator says of a batch's events (`Deduplicator`): which
 * were already taken by an earlier request, and how to tell it the fate of
 * the rest once the sink has answered.
 */
export interface DedupeClaim {
	/** The events already taken, each by its index in the events claimed. */
	copies: ReadonlySet<number>;
	/**
	 * The events another request is still storing, past the wait: neither
	 * stored nor claimed by this one, and unsent, so sent again they are
	 * asked about again. Only where the deduplicator was asked to hold them.
	 */
	held?: ReadonlySet<number>;
	/**
	 * After the sink: the claimed events it did not take, each by its index,
	 * are let go, so a send of them again is stored; the rest are taken.
	 * Never throws.
	 */
	settle(released: ReadonlySet<number>): Promise<void>;
}

/**
 * Drops an event an earlier request already took: the same event sent again,
 * as a browser does when a page closes with its batch in flight, as any SDK
 * does retrying an answer that came too late, and as a mobile SDK does
 * sending its saved queue again. Before anything is made of the event, so
 * nothing downstream sees it twice. Where it cannot answer it throws, having
 * let go of what it claimed, and ingest takes every event as new: it fails
 * open, as PostHog's deduplicator does.
 */
export interface Deduplicator {
	claim(tenant: Tenant, events: readonly WireEvent[]): Promise<DedupeClaim>;
	/**
	 * The subrequests claiming `events` and settling the claim take between
	 * them, where it knows: an invocation that counts its own
	 * (`IngestDeps.calls`) takes them before it claims, and stores nothing of a
	 * request it cannot claim.
	 */
	cost?(tenant: Tenant, events: readonly WireEvent[]): number;
}

/** What an invocation has left of its subrequests (`@plovent/person`'s `Allowance`). */
export interface CallsLeft {
	readonly left: number;
	/** Takes `n` where they are left, and says so; takes nothing where not. */
	take(n: number): boolean;
	/** Counts `n` made whether or not they were left. */
	spend(n: number): void;
}

/**
 * Which of a project's distinct ids were erased, and when (`requestErasure`
 * in @plovent/person). A batch can wait in the ingest queue past its
 * person's erasure, and stored then it would make them again, a new person,
 * so an event captured before the erasure of an id it names is dropped.
 * Throws where it can't tell, so the batch is tried again rather than stored.
 */
export interface ErasedIds {
	/** Of `distinctIds`, those erased, each with when, epoch milliseconds. */
	erasedAt(tenant: Tenant, distinctIds: readonly string[]): Promise<ReadonlyMap<string, number>>;
}

export interface IngestDeps {
	tenants: TenantResolver;
	people: PersonResolver;
	groups?: GroupResolver;
	groupTypes?: GroupTypeRegistry;
	tallies?: TallyCounter;
	/** Destinations, if the deployment runs them. */
	destinations?: DestinationDispatcher;
	/** AI evaluations, if the deployment runs them. */
	evaluations?: EvaluationDispatcher;
	/**
	 * Live alerts (API.md §5.29), if the deployment keeps them: told each
	 * settled batch's stored events, as destinations are, to count and judge
	 * off the response path.
	 */
	live?: DestinationDispatcher;
	/** Conversions' email match (API.md §5.61), if the deployment keeps one. */
	matches?: EmailMatchIndexer;
	/**
	 * Set by `POST /v0/conversions` alone (API.md §5.61), never by capture: its
	 * events may carry the conversions endpoint's marks (`$lib` of
	 * `plovent-conversions` and the `$conversion_*` properties), which any other
	 * caller's are stripped of, so an ad platform's destination can trust them
	 * (§5.63); and each only reads its person, as an AI event does, so the
	 * person's email, phone and first click ids go with it to the destinations
	 * and nothing is created or changed.
	 */
	serverConversions?: boolean;
	/**
	 * Set by the deployment's link redirect alone (API.md §5.71), never by
	 * capture: its events may carry a link click's marks (`$lib` of
	 * `plovent-links` and the `$link_*` properties), which any other caller's
	 * are stripped of, so a click counted is one the deployment redirected:
	 * an event named `$link_click` sent with the project's public token
	 * names no link, and counts for none.
	 */
	serverLinks?: boolean;
	sink: EventSink;
	/**
	 * Where pre-aggregated rows go, if the deployment has a rollup table.
	 * Without one, dashboards read raw events — slower, and correct.
	 */
	rollup?: RollupSink;
	/** Where heatmap rows go, if the deployment has the table. */
	heatmaps?: HeatmapSink;
	/** Error tracking, if the deployment keeps issues. */
	exceptions?: ExceptionProcessor;
	/** PostHog's cookieless mode, if the deployment keeps its salts (API.md §5.46). */
	cookieless?: CookielessProcessor;
	/** Drops events an earlier request already took, if the deployment has one. */
	dedupe?: Deduplicator;
	/** Drops events captured before their person was erased, where batches wait in a queue. */
	erased?: ErasedIds;
	/** Where error tracking's internal events go, if the deployment runs destinations. */
	issueEvents?: IssueLifecycleDispatcher;
	/**
	 * The invocation's subrequests, where it counts them: an ingest queue's
	 * consumer, whose batch of messages share one invocation's 10,000 (API.md
	 * §3.10). The deduplicator's calls and each group's are taken from it
	 * before they are made, while more than `keep` are left: without them a
	 * request is left whole, or an event of a group, to come again
	 * (`too_many`). The person layer spends from the same.
	 */
	calls?: { allowance: CallsLeft; keep: number };
	/**
	 * Where ingest's own ingestion warnings go (API.md §4.7), off the response
	 * path: a heatmap's points left out past what an event or its request may
	 * carry. Without it they are said in the log alone.
	 */
	warn?: (project: string, warnings: IngestionWarning[]) => void;
	meter: Meter;
	clock: Clock;
	/** Geo from the Cloudflare request object. Absent in tests and in Node. */
	geo?: GeoContext;
	/**
	 * For work that must finish but need not finish first — `ctx.waitUntil` in
	 * a Worker. The rollup uses it. Without one, that work is awaited, which is
	 * what the tests want and what a Node caller gets.
	 */
	waitUntil?: (promise: Promise<unknown>) => void;
	/**
	 * How many person reads a batch may have in flight. Defaults to 32, capped
	 * at 256 — a Durable Object call is a subrequest, and a Worker has a budget
	 * of them.
	 *
	 * **Raising it is not known to help.** Measured against a real deployment,
	 * 500 brand-new visitors took 17.3 s at 128 and 16.1 s at 32: the limit is
	 * how fast Durable Objects can be created, not how many reads are queued.
	 * Returning visitors come from the colo cache and never queue at all. The
	 * knob is here to be re-measured, not because it is a lever.
	 */
	lookup_concurrency?: number;
}

export interface GeoContext {
	country: string | null;
	region: string | null;
	city: string | null;
}
