/**
 * The Worker's bindings and vars, as wrangler.jsonc gives them.
 */

import type {
	ConsoleLogRecord,
	EventRecord,
	HeatmapRecord,
	RecordingRecord,
	RollupRecord,
	UsageDO,
} from "@plovent/adapters";
import type {
	CloudflareReadJob,
	DiagnosisParams,
	FindingsParams,
	SlotRenderParams,
	TokenDO,
} from "@plovent/api";
import type { CookielessDO } from "@plovent/cookieless";
import type { ConversionsDO, DedupeDO } from "@plovent/dedupe";
import type { RateLimitBinding } from "@plovent/edge";
import type { GroupDO, GroupStream } from "@plovent/group";
import type {
	AlertCheckParams,
	LiveNoticeMessage,
	SubscriptionDeliveryParams,
} from "@plovent/library";
import type { ModelRunParams, SyncParams } from "@plovent/warehouse";
import type { AdReadParams } from "@plovent/warehouse/ads";
import type { DestinationMessage, DestinationsDO } from "@plovent/destinations";
import type {
	AiBinding,
	EvaluationBackfillParams,
	EvaluationRunMessage,
	UnitParams,
} from "@plovent/evaluations";
import type { ErasureDO, OverrideStream, DistinctIdStream, PersonStream } from "@plovent/person";
import type { CountsStream, FirstsStream, RevenueStream } from "@plovent/rollup";
import type { PointParams } from "@plovent/flags";
import type { IssueNoticeMessage, IssuesDO } from "@plovent/error-tracking";
import type { DailyJob } from "./daily-job.ts";
import type { EmailEnv } from "./email.ts";
import type { HealthDO } from "./health.ts";
import type { BrowserWorker } from "@cloudflare/puppeteer";
import type { CaptureMessage } from "./ingest-queue.ts";
import type { K2Producer } from "./lab-k2.ts";
import type {
	FlagsDO,
	LabBufferDO,
	LabK2ConsumerDO,
	RollupDO,
	BatchExportsDO,
	WarehouseDO,
	AdsDO,
	LibraryDO,
	PlacedFormsDO,
} from "./objects.ts";
import type { PersonDO } from "./capture.ts";
import type { REHIDE_MESSAGE } from "./app.ts";

export interface Env {
	PERSON: DurableObjectNamespace<PersonDO>;
	/** Groups, many to an object in each project's pools, written by `$groupidentify`. */
	GROUP: DurableObjectNamespace<GroupDO>;
	STREAM: { send(records: EventRecord[]): Promise<void> };
	/**
	 * Where each merged distinct id's events belong: the `person_overrides`
	 * table. Read by PersonDO, which delivers overrides itself, from an alarm.
	 */
	OVERRIDES: OverrideStream;
	/** People's current properties: the `persons` table. Also PersonDO's. */
	PERSONS: PersonStream;
	/**
	 * Which person each distinct id belongs to: the `person_distinct_ids`
	 * table, which a persons batch export reads (API.md §5.26). Also
	 * PersonDO's; without it, each id's latest home waits in its object.
	 */
	PERSON_DISTINCT_IDS?: DistinctIdStream;
	/** Groups' current properties: the `groups` table. Read by GroupDO. */
	GROUPS: GroupStream;
	/** The project token you put in your SDK's `api_key`. Not a secret. */
	PROJECT_TOKEN?: string;
	/** The project's id: with `PROJECTS`, the one a request that names none acts on. */
	PROJECT_ID?: string;
	/**
	 * Several sites in one deployment (API.md §3.2): a JSON array, each entry
	 * `{"id", "token", "name"?, "timezone"?, "week_start"?}` and any of the
	 * person and recording switches below, by their lower-case names. Unset,
	 * the deployment has one project, `PROJECT_TOKEN`'s.
	 */
	PROJECTS?: string | readonly object[];
	/**
	 * The parked products this deployment offers (API.md §3.12): a
	 * comma-separated list of their names, or `all`. Unset, none: the loop
	 * alone — capture, persons and groups, product and web analytics, saved
	 * insights and dashboards, annotations, replay, error tracking, flags and
	 * experiments, insight alerts and destinations, MCP and Skills. A name that
	 * is no product is thrown on the first request.
	 */
	PRODUCTS?: string | readonly string[];
	/**
	 * The pre-aggregated table and the object that remembers how far the
	 * rollup job has got. Both optional: without them the deployment still
	 * ingests and still answers every dashboard, from raw events — the rollup
	 * makes a trend ~25x cheaper to read, it is not required to read one.
	 */
	ROLLUP?: { send(records: RollupRecord[]): Promise<void> };
	ROLLUP_CURSOR?: DurableObjectNamespace<RollupDO>;
	/**
	 * Session replay's summary rows (REPLAY.md §4). With `TABLES`, where the
	 * blocks go under `recordings/`, what hiding rows takes (`R2_CATALOG_TOKEN`
	 * and R2 SQL's settings), and `SESSION_RECORDING` set, the project
	 * records: only where a recording can be deleted and erased too. Without
	 * them, `/s/` tells SDKs to pause, and remote config says recording is off.
	 */
	RECORDINGS?: { send(records: RecordingRecord[]): Promise<void> };
	/**
	 * Recordings' console lines, which a recordings question searches
	 * (REPLAY.md §4). Without it, lines are counted and not kept.
	 */
	CONSOLE_LOGS?: { send(records: ConsoleLogRecord[]): Promise<void> };
	/** How long recordings are kept: 30d, 90d, 1y, 5y, true, or false for none. */
	SESSION_RECORDING?: string | boolean;
	/** Console lines in recordings: on unless false, as in PostHog. */
	SESSION_RECORDING_CONSOLE_LOGS?: string | boolean;
	/**
	 * Heatmaps' points (API.md §5.17). With `HEATMAPS_OPT_IN` set, posthog-js
	 * records heatmaps and the points are kept: only where they can be.
	 */
	HEATMAPS?: { send(records: HeatmapRecord[]): Promise<void> };
	/** PostHog's `heatmaps_opt_in`: off unless true. */
	HEATMAPS_OPT_IN?: string | boolean;
	/**
	 * Cookieless mode (API.md §5.46): the daily salts, and stateful mode's
	 * sessions and identifies. Without it, cookieless events are dropped and
	 * `/flags` evaluates the sentinel, as PostHog does with the mode off.
	 */
	COOKIELESS?: DurableObjectNamespace<CookielessDO>;
	/**
	 * Ingest's deduplicator (`@plovent/dedupe`): an event an earlier request
	 * already took is dropped before anything is made of it. Without it, a
	 * copy is stored, sent on and counted.
	 */
	DEDUPE?: DurableObjectNamespace<DedupeDO>;
	/** Which object a visitor's events are claimed in: a pool of `pool:<n>` a project (64 unset), or one each (`visitor`). */
	DEDUPE_OBJECTS?: string;
	/**
	 * Conversions from a server (`POST /v0/conversions`, API.md §5.61): each
	 * project's conversions taken in the last week, its email match and its
	 * settings and signing secrets, in objects of its own (`@plovent/dedupe`'s
	 * `ConversionsDO`). Without it, `/v0/conversions` says it is not set up.
	 */
	CONVERSIONS?: DurableObjectNamespace<ConversionsDO>;
	/**
	 * Forms (API.md §5.65): one object a project, `FormsDO`, its form
	 * definitions, their submissions sealed by ENCRYPTION_KEY, the counts that
	 * hold each sender to its rate, and the addresses confirmed for email.
	 * Without it, `/v0/forms` says it is not set up and no form takes any.
	 */
	FORMS?: DurableObjectNamespace<InstanceType<typeof PlacedFormsDO>>;
	/** `1`: each capture answer says where its time went, in `Server-Timing`. For measuring. */
	SERVER_TIMING?: string;
	/** `1`: a capture request sent with `X-Plovent-Dedupe: off` skips the deduplicator. For measuring only. */
	DEDUPE_BYPASS?: string;
	/**
	 * Capture's queue (ingest-queue.ts, ARCHITECTURE.md §2): each capture
	 * request's batch is sent here and answered once it is; this Worker
	 * consumes it and ingests them. Its shards, past 5,000 messages a second,
	 * are `INGEST_QUEUE_1`, `INGEST_QUEUE_2`…, each consumed as it is:
	 *
	 *   wrangler queues create <name>-ingest [--jurisdiction <JURISDICTION>]
	 *   wrangler queues create <name>-ingest-dlq [--jurisdiction <JURISDICTION>] \
	 *     --message-retention-period-secs 1209600
	 */
	INGEST_QUEUE: Queue<CaptureMessage>;
	/**
	 * Where a capture batch's exceptions go ahead of the rest (ingest-queue.ts,
	 * the urgent errors path's G4), and the events its project's live alerts
	 * watch (API.md §5.29), consumed as the ingest queue is, in smaller
	 * batches waiting less. Unbound, they go with the rest:
	 *
	 *   wrangler queues create <name>-ingest-urgent [--jurisdiction <JURISDICTION>]
	 */
	INGEST_URGENT?: Queue<CaptureMessage>;
	/**
	 * Each project's exceptions counted into Workers Analytics Engine, for a
	 * Cloudflare Monitor to alert on should Plovent's own path stall (§5.22):
	 * optional, and unbound unless the deployment wants that backstop.
	 */
	ERROR_COUNTS?: AnalyticsEngineDataset;
	/**
	 * What each ingest queue batch stored, counted into Workers Analytics
	 * Engine by project, event, host, SDK, release, flag and variant
	 * (`@plovent/ingest`'s `product-metrics.ts`, API.md "Product metrics at
	 * Cloudflare"), for Cloudflare's Monitors and Custom Dashboards: optional.
	 */
	PRODUCT_METRICS?: AnalyticsEngineDataset;
	/**
	 * Where each page a site's own server served is counted (API.md §5.46):
	 * index the project, blobs its host, path and the visitor's country,
	 * double 1; agents' requests, search crawls and pages not found beside
	 * them, told apart by `blob4` (§5.49). Read back by
	 * `PAGE_TALLIES_DATASET`'s name, with `ACCOUNT_ANALYTICS_TOKEN`. Unbound,
	 * pages served are counted nowhere.
	 */
	PAGE_TALLIES?: AnalyticsEngineDataset;
	/** `PAGE_TALLIES`' dataset, by name, for the SQL API that reads it. */
	PAGE_TALLIES_DATASET?: string;
	/** `1`: the ingest lab's arms, named by `X-Plovent-Lab-Arm` (lab.ts). Never on a real deployment. */
	LAB_ARMS?: string;
	/** The ingest lab's buffer, for arms f and g (lab-buffer.ts). */
	LAB_BUFFER?: DurableObjectNamespace<LabBufferDO>;
	/** The ingest lab's K2 stream, for arm e (lab-k2.ts); its consumers; their subscription. */
	LAB_K2?: K2Producer;
	LAB_K2_CONSUMERS?: DurableObjectNamespace<LabK2ConsumerDO>;
	LAB_K2_ENDPOINT?: string;
	LAB_K2_SUBSCRIPTION?: string;
	LAB_K2_TOKEN?: string;
	/**
	 * Where the deployment's data is kept, in words, for the privacy notice
	 * (API.md §5.46): its bucket's location and its objects' jurisdiction,
	 * such as `the EU (R2 location hint eeur)`. Unset, the notice says it is
	 * not stated.
	 */
	DATA_LOCATION?: string;
	/**
	 * The jurisdiction every Durable Object is kept in, `eu`, `us` or
	 * `fedramp` (jurisdiction.ts): Cloudflare's guarantee that people, flags,
	 * tokens and saved things never leave it. Unset, none. Set it before the
	 * first deploy and never change it: changed, every object starts empty.
	 * Anything else fails every request.
	 */
	JURISDICTION?: string;
	/**
	 * Who runs the site, and how to reach them about their data, an email
	 * address or an http(s) URL, as the privacy notice names them (API.md
	 * §5.46): for every project whose entry in `PROJECTS` and whose settings
	 * (`privacy_controller`, `privacy_contact`) say nothing. Unset, the notice
	 * says `the site`, and its facts say what is missing.
	 */
	PRIVACY_CONTROLLER?: string;
	PRIVACY_CONTACT?: string;
	/** `off`: no agent writes flags or experiments anywhere here, whatever a project says (§5.45). */
	AGENT_WRITES?: string;
	/** How many days heatmaps' points are kept from the day they arrived: 90 unless set, PostHog's. */
	HEATMAPS_RETENTION_DAYS?: string | number;
	/**
	 * How many days each project's events, and what is made from them, are
	 * kept from the day they arrived, where its entry in `PROJECTS` says
	 * nothing (API.md §3.10): the daily job deletes them after. Unset, until
	 * they are deleted.
	 */
	EVENTS_RETENTION_DAYS?: string | number | boolean;
	/**
	 * The count table's stream: events per quarter hour, which reconciliation
	 * writes and mends (`packages/rollup/src/counts.ts`). Optional: without it,
	 * a count of events in a zone other than UTC, or by the hour, reads raw
	 * events.
	 */
	COUNTS?: CountsStream;
	/**
	 * The first-seen table's stream: each person's first event of each name,
	 * which reconciliation writes and mends (`packages/rollup/src/firsts.ts`).
	 * Optional: without it, a first-time question reads every event there is.
	 */
	FIRSTS?: FirstsStream;
	/**
	 * The revenue table's stream: each of the project's revenue events once,
	 * which reconciliation writes and mends (`packages/rollup/src/revenue.ts`).
	 * Optional: without it, a person's revenue reads every event there is
	 * (API.md §5.35).
	 */
	REVENUE_EVENTS?: RevenueStream;
	/** R2 SQL, where the rollup's aggregate runs. A read-only token is enough. */
	R2_SQL_ACCOUNT_ID?: string;
	R2_SQL_BUCKET?: string;
	R2_SQL_TOKEN?: string;
	/** How far back a first rollup run reaches. Default an hour; see `tick`. */
	ROLLUP_START_BEHIND_MS?: string | number;
	/**
	 * Enables the rollup admin paths. A secret of its own — never
	 * `PROJECT_TOKEN`, which ships in the page and grants only writing events.
	 * Unset, those paths 404.
	 *
	 *   wrangler secret put ROLLUP_ADMIN_TOKEN
	 */
	ROLLUP_ADMIN_TOKEN?: string;
	/**
	 * Runs the backfill job on the cron as well as reconciliation. Off by
	 * default: the rollup is built at ingest, and the job is only for events
	 * ingested before it existed. See `scheduled` below.
	 */
	ROLLUP_BACKFILL?: boolean | string;
	/** Fraction of settled cache hits to check against R2 SQL. Default 0. */
	QUERY_CACHE_VERIFY_FRACTION?: string | number;
	/**
	 * Switches on the API (`/v0`, see API.md): every scope, and the token
	 * that issues the rest. A secret of its own. Unset, `/v0` says it is off.
	 * Break-glass only (API.md §3.2): it issues scoped tokens, and the auth
	 * Worker refuses it.
	 *
	 *   wrangler secret put ADMIN_TOKEN
	 */
	ADMIN_TOKEN?: string;
	/**
	 * What signs a change request's request state at `/v0/mcp` (API.md
	 * §5.45), a secret of its own: `ADMIN_TOKEN` until it is set.
	 *
	 *   openssl rand -base64 32 | wrangler secret put MCP_STATE_SECRET
	 */
	MCP_STATE_SECRET?: string;
	/**
	 * Tool calls to `/v0/mcp`, counted per token: the MCP spec asks a server to
	 * rate limit them. Without it, the API's hourly budget still limits what
	 * they read.
	 */
	MCP_RATE?: RateLimit;
	/**
	 * Capture, flags and replay's rate limits (API.md §3.10), per project in
	 * each location and per client address, counted in the binding's own
	 * limit, a unit of 100 requests a minute (`@plovent/edge`'s `limits.ts`).
	 * Without it, none.
	 */
	INGEST_RATE?: RateLimitBinding;
	/** Requests a minute a project takes in one location, where its entry says nothing: 12,000 unless set; false for none. */
	INGEST_RATE_LIMIT?: string | number | boolean;
	/** Requests a minute one client address may send a project in one location: 1,200 unless set; false for none. */
	INGEST_CLIENT_RATE_LIMIT?: string | number | boolean;
	/**
	 * What capture does with a bot's events where a project's entry says
	 * nothing (API.md §4.9): `drop` unless set, `mark`, or `off` (false).
	 */
	BOT_FILTER?: string | boolean;
	/**
	 * Share links' rates (API.md §5.47), counted on `INGEST_RATE` under keys
	 * of their own: views a minute of one link in each location, 1,200 unless
	 * set, and from one client address, 120; false for none. Without the
	 * binding, none is held, and the links' hourly budget alone holds what
	 * they read.
	 */
	SHARE_RATE_LIMIT?: string | number | boolean;
	SHARE_CLIENT_RATE_LIMIT?: string | number | boolean;
	/** What one share link's questions may read an hour, in bytes: a token's hour unless set (§5.47). */
	SHARE_HOURLY_BYTES?: string | number;
	/**
	 * Each project's usage (API.md §3.10, §5.22): its days' stored events,
	 * which its daily quota is held to, and its hours' source map fetches.
	 * Without it, no quota is held and fetches have no budget.
	 */
	USAGE?: DurableObjectNamespace<UsageDO>;
	/** Events a project takes a UTC day, where its entry says nothing: else three times its budget's daily share; false for none. */
	DAILY_EVENT_QUOTA?: string | number | boolean;
	/** What a project's events may cost a month in US dollars, where its entry says nothing: 100 unless set; false for none. */
	MONTHLY_BUDGET?: string | number | boolean;
	/** Source map fetches a project may make an hour: 100 unless set; false for no budget. */
	SOURCE_MAP_FETCHES_PER_HOUR?: string | number | boolean;
	/** Bytes they may read an hour: 250 MB unless set; false for no budget. */
	SOURCE_MAP_BYTES_PER_HOUR?: string | number | boolean;
	/**
	 * Origins a browser-based MCP client may call `/v0/mcp` from, besides this
	 * Worker's own: comma-separated. Clients that are not pages send none.
	 */
	MCP_ORIGINS?: string;
	/**
	 * OAuth at `/v0/mcp`, beside API tokens: the auth Worker (`apps/auth`), its
	 * issuer, and this endpoint's canonical URL, which every token it issues
	 * names as its audience. All three, or OAuth is off.
	 */
	AUTH?: Fetcher;
	AUTH_ISSUER?: string;
	SLACK_CLIENT_ID?: string;
	SLACK_CLIENT_SECRET?: string;
	MCP_RESOURCE?: string;
	/** The tokens `ADMIN_TOKEN` issues, hashed. Without it, only `ADMIN_TOKEN` works. */
	TOKENS?: DurableObjectNamespace<TokenDO>;
	/**
	 * Feature flags (FLAGS.md): one object per project. Without it, `/flags`
	 * answers that there are none and `/v0/flags` says flags are not set up.
	 */
	FLAGS?: DurableObjectNamespace<FlagsDO>;
	/**
	 * Error tracking (API.md §5.22): one object per project, its issues and
	 * rules. Without it, exceptions are stored as sent.
	 */
	ISSUES?: DurableObjectNamespace<IssuesDO>;
	/**
	 * Issues' AI diagnoses (API.md §5.22): one instance an alert of the site's
	 * own code, or a person's ask, through the `AI` binding (and AI Gateway
	 * where the project asks it). Without it, none is written.
	 */
	ISSUE_DIAGNOSES?: Workflow<DiagnosisParams>;
	/**
	 * The weekly findings digest (API.md §5.58): one instance a project and
	 * week, started Monday at `FINDINGS_HOUR` UTC. Without it, digests are
	 * only computed when asked (`POST /v0/findings`).
	 */
	FINDINGS_DIGESTS?: Workflow<FindingsParams>;
	/**
	 * Symbol sets' files (API.md §5.22): source maps posthog-cli uploads, and
	 * those fetched from scripts' URLs, under `symbolsets/`. Without it, maps
	 * are still fetched, but not kept, and nothing can be uploaded.
	 */
	SYMBOL_SETS?: R2Bucket;
	/**
	 * Browser Run (API.md §5.52): a proposed slot variant's page rendered
	 * against its control, for its gates. Without it, they warn.
	 */
	BROWSER?: BrowserWorker;
	/** A proposed slot variant's screenshots, under `slots/<project>/` (§5.52). */
	SCREENSHOTS?: R2Bucket;
	/** A slot variant's images, under `assets/<project>/` (§5.52): immutable, by their hash. */
	SLOT_ASSETS?: R2Bucket;
	/**
	 * A proposed slot variant's render, apart from its request (§5.52): one
	 * instance a proposal. Without it, the render warns and none is made.
	 */
	SLOT_RENDERS?: Workflow<SlotRenderParams>;
	/** The project's time zone, for flags' dates without an offset; UTC when unset. */
	PROJECT_TIMEZONE?: string;
	/** How often, in hours, flags' tallies are made again; 24 unless set, 0 never. */
	TALLY_RENEW_HOURS?: string | number;
	/** The day weeks start on: `sunday`, PostHog's default, or `monday`. */
	WEEK_START?: string;
	/**
	 * The daily job's secret, for taking erasures and reporting them back on
	 * `/_plovent/erase/claim`, `/ids` and `/done`, and for reporting the hours
	 * its copy repair rewrote on `/_plovent/copies`. Erasing is the API's, with
	 * `person:write` (API.md §7.4). Unset, those paths are 404.
	 *
	 *   wrangler secret put ERASURE_TOKEN
	 */
	ERASURE_TOKEN?: string;
	/**
	 * The erasures owed to the tables, which `scripts/erase.py --queue` drains
	 * in a daily batch. Without it an erasure still wipes the person's objects,
	 * and the tables are left to whoever runs the script by hand.
	 */
	ERASURE_QUEUE?: DurableObjectNamespace<ErasureDO>;
	/**
	 * The daily job, as a Container: the queued erasures, then the rollup's
	 * settled days compacted — see `daily-job.ts`. Started every day at
	 * `DAILY_JOB_HOUR` UTC, or now with `POST /v0/erasures/run`. It
	 * needs a catalog token that can write, and this Worker's own address to
	 * report erasures back through:
	 *
	 *   wrangler secret put R2_CATALOG_TOKEN
	 */
	DAILY_JOB?: DurableObjectNamespace<DailyJob>;
	R2_CATALOG_TOKEN?: string;
	/**
	 * The bucket the tables live in — `R2_SQL_BUCKET`'s. With it and
	 * `R2_CATALOG_TOKEN`, an erasure also hides the person from every query at
	 * once, with an equality delete in each table, rather than when the daily
	 * job rewrites the files; see `hide.ts` in `@plovent/person`.
	 */
	TABLES?: R2Bucket;
	/**
	 * The daily backup's bucket (docs/recovery.md §6), a second bucket, never
	 * `TABLES`': after the daily job, every object of the tables and of the
	 * activity record's archive is copied there under its own key, a copy made
	 * again once it is six days old (`backup.ts`). Its lifecycle rule
	 * deletes each `BACKUP_RETENTION_DAYS` after it was written, which keeps an
	 * erased person's rows out of it within the month.
	 * Made with its rule by `pnpm provision --backup`. Without it, no backup.
	 */
	BACKUP?: R2Bucket;
	/** How many days a copy lasts, as the backup bucket's lifecycle rule says: 21 unless set, and at most 21. */
	BACKUP_RETENTION_DAYS?: string | number;
	/**
	 * How many days a batch the ingest queue gave up on is kept in `TABLES`
	 * to be sent again (dead-letters.ts): 28 unless set, a whole number from
	 * 1 to 90. It holds visitors' events, IP addresses and user agents.
	 */
	DEAD_LETTER_DAYS?: string | number;
	/**
	 * A test deployment's switch, never a live one's: "1" takes the country a
	 * request names in `x-plovent-test-country` as where Cloudflare placed it
	 * (`testPlaced`, API.md §5.46), to see consent and counting as a visitor
	 * elsewhere would. Unset, the header is ignored.
	 */
	PLOVENT_TEST_COUNTRY_HEADER?: string | number;
	/**
	 * Where `POST /v0/exports` writes each query's rows, under `exports/`, a
	 * day each: the hourly cron deletes them after. Without it, 404.
	 */
	EXPORTS?: R2Bucket;
	PUBLIC_URL?: string;
	/**
	 * Destinations (API.md §5.25): one object per project, their health,
	 * masking, logs and metrics; the queue ingest puts each matched event on,
	 * which this Worker consumes; and the key their secret inputs are sealed
	 * with, 32 random bytes in base64. All three, or hog functions are off:
	 *
	 *   wrangler queues create <the queue wrangler.jsonc names>
	 *   openssl rand -base64 32 | wrangler secret put ENCRYPTION_KEY
	 */
	DESTINATIONS?: DurableObjectNamespace<DestinationsDO>;
	/**
	 * Also a shard's notices its alarm sends (`IssueNoticeMessage`), and a
	 * live alert's its library object's alarm sends (`LiveNoticeMessage`,
	 * API.md §5.29), handed on by its consumer. What the consumer gives up on, Queues moves to its
	 * dead-letter queue, which this Worker consumes too and keeps in `TABLES`
	 * to be queued again (destination-dead-letters.ts):
	 *
	 *   wrangler queues create <name>-destinations-dlq [--jurisdiction <JURISDICTION>] \
	 *     --message-retention-period-secs 1209600
	 */
	DESTINATIONS_QUEUE?: Queue<
		| DestinationMessage
		| IssueNoticeMessage
		| LiveNoticeMessage
		| CloudflareReadJob
		| typeof REHIDE_MESSAGE
	>;
	ENCRYPTION_KEY?: string;
	/**
	 * Email destinations (API.md §5.25), through Cloudflare's Email Service:
	 * `EMAIL`, a `send_email` binding, and `EMAIL_FROM`, the address they
	 * send from, on a domain onboarded to Email Sending (`wrangler email
	 * sending enable <domain>`). Both, or email is off. See `email.ts`.
	 */
	EMAIL?: EmailEnv["EMAIL"];
	EMAIL_FROM?: string;
	/**
	 * Batch exports (API.md §5.26): one object per project, its exports, runs,
	 * backfills, logs and integrations, its alarm the schedule; and the
	 * Workflow that runs each run, staging its rows in `TABLES`, reading them
	 * through R2 SQL's settings above. Their credentials are sealed with
	 * `ENCRYPTION_KEY`.
	 */
	BATCH_EXPORTS?: DurableObjectNamespace<BatchExportsDO>;
	BATCH_EXPORT_RUNS?: Workflow<{ project: string; exportId: string; runId: string }>;
	/**
	 * Imports (API.md §5.27): one object per project, its sources, the
	 * tables it syncs, their jobs and logs, its alarm the schedules; and the
	 * Workflow that runs each sync, writing Iceberg tables in the `warehouse`
	 * namespace of `TABLES`' catalog with `R2_CATALOG_TOKEN`. Sources'
	 * secrets are sealed with `ENCRYPTION_KEY`.
	 */
	WAREHOUSE?: DurableObjectNamespace<WarehouseDO>;
	WAREHOUSE_SYNCS?: Workflow<SyncParams>;
	/**
	 * Ad accounts (API.md §5.64): one object a project, its accounts, their
	 * sealed credentials and runs, its alarm their daily reads, each a
	 * Workflow instance of AD_READS. Without them, `/v0/ad_accounts` says
	 * it is not set up. The loop's: never parked.
	 */
	ADS?: DurableObjectNamespace<AdsDO>;
	AD_READS?: Workflow<AdReadParams>;
	/**
	 * Views (API.md §5.37) live in the imports object above. Materializing
	 * one needs this Workflow, which runs each run of views, reading R2 SQL
	 * and writing Iceberg tables in the `models` namespace of `TABLES`'
	 * catalog with `R2_CATALOG_TOKEN`; and holds the project's scheduled runs
	 * to MODELING_DAILY_BYTES a UTC day, 100 GB unless set.
	 */
	MODEL_RUNS?: Workflow<ModelRunParams>;
	MODELING_DAILY_BYTES?: string;
	/**
	 * Revenue analytics' exchange rates (API.md §5.35) come from Open
	 * Exchange Rates with this key, PostHog's source, and from the European
	 * Central Bank without it. Kept fresh by the imports object, in the
	 * catalog's `warehouse` namespace:
	 *
	 *   wrangler secret put OPEN_EXCHANGE_RATES_APP_ID
	 */
	OPEN_EXCHANGE_RATES_APP_ID?: string;
	/**
	 * Saved insights and dashboards (API.md §5.28): one object per project,
	 * its insights, dashboards, tiles and texts, written together, as
	 * PostHog's are, and its alerts (`ALERT_CHECKS`, below), annotations,
	 * notebooks and recording playlists (§5.30 to §5.32). Their answers are
	 * asked as `/v0/query`'s, through R2 SQL and the query cache above.
	 * Without it, each of them says it is not configured.
	 */
	LIBRARY?: DurableObjectNamespace<LibraryDO>;
	/**
	 * Insight alerts (API.md §5.29), kept in `LIBRARY`, whose alarm is their
	 * schedule: each check a Workflow instance, asking its insight's question
	 * through R2 SQL as the project, and telling the project's internal
	 * destinations through `DESTINATIONS_QUEUE`; and a live alert's daily
	 * reading of the committed table. Without it, alerts are kept and never
	 * checked, live alerts never read the table, and `GET /v0` says
	 * `alerts: false`.
	 */
	ALERT_CHECKS?: Workflow<AlertCheckParams>;
	/** The most alerts a project keeps: 200 unless set. */
	ALERTS_MAX?: string | number;
	/** The most enabled real-time alerts a project keeps, each checked every 2 minutes: 10 unless set. */
	REAL_TIME_ALERTS_MAX?: string | number;
	/** The most live alerts a project keeps, each judged as its events are stored: 25 unless set. */
	LIVE_ALERTS_MAX?: string | number;
	/**
	 * The most a project's alert checks read a UTC day, every kind's, in
	 * bytes: 100 GB unless set. A check over what is left errs, and is due
	 * again as scheduled (API.md §5.29).
	 */
	ALERTS_DAILY_BYTES?: string | number;
	/**
	 * Insight and dashboard subscriptions (API.md §5.40), kept in `LIBRARY`,
	 * whose alarm is their schedule too: each delivery a Workflow instance,
	 * asking its insights' questions through R2 SQL as the project and
	 * handing the answers to the project's internal destinations as
	 * `$subscription_delivered`. Without it, subscriptions are kept and never
	 * sent, and `GET /v0` says `subscriptions: false`.
	 */
	SUBSCRIPTION_DELIVERIES?: Workflow<SubscriptionDeliveryParams>;
	/** The most subscriptions a project keeps, paused ones among them: 200 unless set. */
	SUBSCRIPTIONS_MAX?: string | number;
	/**
	 * Saved experiments' day-by-day points (API.md §5.39), kept in `FLAGS`,
	 * whose alarm starts each due experiment-day as a Workflow instance; and
	 * each backfill. Without it, no point is asked, and `GET /v0` says
	 * `experiment_points: false`.
	 */
	EXPERIMENT_POINTS?: Workflow<PointParams>;
	/** The most a project's points read in a UTC day, in bytes: 100 GB unless set. */
	EXPERIMENT_DAILY_BYTES?: string | number;
	/** The UTC hour the daily job runs. Default 3. */
	DAILY_JOB_HOUR?: string | number;
	/**
	 * The deployment's heartbeats, for its health check (API.md §4.8): one
	 * object. Without it, the check still reads the daily job, erasures and
	 * Pipelines' drops, and nothing says a cron or an alarm has stopped.
	 */
	HEALTH?: DurableObjectNamespace<HealthDO>;
	/**
	 * A Cloudflare API token holding Account Analytics Read on the account
	 * `R2_SQL_ACCOUNT_ID` names: the health check reads the rows Pipelines
	 * dropped with it (API.md §4.8). Without it, they go unread. With
	 * Analytics Read on the zones projects name in `cloudflare_zones` too,
	 * `web_ai_bots` reads AI bots' requests of them (§5.49).
	 *
	 *   wrangler secret put ACCOUNT_ANALYTICS_TOKEN
	 */
	ACCOUNT_ANALYTICS_TOKEN?: string;
	/** Which version of the Worker this is: `GET /v0/health` says, and the deploy script checks. */
	CF_VERSION_METADATA?: WorkerVersionMetadata;
	/** Person reads in flight per batch. Default 32; see `IngestDeps`. */
	LOOKUP_CONCURRENCY?: string | number;
	/** PostHog's per-project person switches; see `wrangler.jsonc`. */
	FLAG_CALLED_PERSONLESS?: boolean | string;
	PERSON_PROCESSING_OPT_OUT?: boolean | string;
	PERSON_LAST_SEEN_AT_ENABLED?: boolean | string;
	/** PostHog's `capture_dead_clicks`: posthog-js's `$dead_click` events, where a site has not said. */
	CAPTURE_DEAD_CLICKS?: boolean | string;
	/**
	 * AI evaluations (API.md §5.43), kept in `FLAGS`: each generation an
	 * evaluation samples at ingest is queued here and judged by this Worker's
	 * consumer, its `$ai_evaluation` ingested as an SDK's event would be. With
	 * `AI` or `ENCRYPTION_KEY`, or evaluations are off. Made once:
	 *
	 *   wrangler queues create <the queue wrangler.jsonc names>
	 */
	EVALUATIONS_QUEUE?: Queue<EvaluationRunMessage>;
	/**
	 * Workers AI: the judges that need no key, the default
	 * `@cf/google/gemma-4-26b-a4b-it` among them, and Clef for sentiment,
	 * billed to this account. Provider keys are sealed with `ENCRYPTION_KEY`.
	 */
	AI?: AiBinding;
	/**
	 * Cloudflare AI Gateway's name: every judge's call goes through it, for
	 * its logs, rate limits, retries and spend limits, payloads not logged.
	 * An authenticated gateway's token is a secret of its own:
	 *
	 *   wrangler secret put AI_GATEWAY_TOKEN
	 */
	AI_GATEWAY?: string;
	AI_GATEWAY_TOKEN?: string;
	/** The judged runs a project may make a UTC day: 10,000 unless set. */
	EVALUATION_DAILY_RUNS?: string | number;
	/**
	 * Trace and session targets (§5.43): each unit a Workflow instance that
	 * waits for it to settle, then judges it whole. Without it, those
	 * evaluations match and are dropped.
	 */
	EVALUATION_UNITS?: Workflow<UnitParams>;
	/**
	 * Evaluations' backfills (§5.43): each a Workflow instance walking its
	 * window a page a minute. Without it, a backfill can be estimated but not
	 * started.
	 */
	EVALUATION_BACKFILLS?: Workflow<EvaluationBackfillParams>;
}
