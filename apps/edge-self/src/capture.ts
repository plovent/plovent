/**
 * What the main module answers with (index.ts): PostHog's capture, flags,
 * beacon, recordings and remote config, the capture queue's consumer, and
 * what they ingest with — people, groups, dedupe, cookieless mode, quotas and
 * limits, destinations' and evaluations' matches, error tracking — which the
 * rest of the Worker (app.ts) uses too. A Worker starting compiles this and
 * what it imports, and nothing that only another route needs.
 */

import {
	countOrOff,
	DailyQuotas,
	DEFAULT_SOURCE_MAP_BYTES,
	DEFAULT_SOURCE_MAP_FETCHES,
	NoopMeter,
	objectUsage,
	PipelinesConsoleLogSink,
	PipelinesHeatmapSink,
	PipelinesRecordingSink,
	PipelinesRollupSink,
	R2RecordingStore,
	PipelinesSink,
	sourceMapBudget,
	StaticProjectRegistry,
} from "@plovent/adapters";
import { objectTokenStore, projectEnv, verifyProxySecret } from "@plovent/api";
import {
	DEFAULT_COOKIELESS_MODE,
	DEFAULT_COOKIELESS_POLICY,
	networkOf,
	objectCookielessStore,
} from "@plovent/cookieless";
import {
	dedupeObjectsOf,
	emailIndexer,
	emailMatchKeyer,
	type MatchingOn,
	objectConversions,
	objectDeduplicator,
} from "@plovent/dedupe";
import {
	type AgentRequest,
	cloudflareVerdictOf,
	type CookielessOptions,
	cookielessPolicyOf,
	DEFAULT_CLIENT_RATE_LIMIT,
	DEFAULT_RATE_LIMIT,
	type EdgeOptions,
	handleRequest,
	type IngestLimits,
	type MissingPage,
	rateLimits,
	type RateLimitBinding,
	type ServedPage,
} from "@plovent/edge";
import { GroupLayer, groupCell, groupProperties } from "@plovent/group";
import { type IngestDeps, systemClock, type Tenant } from "@plovent/ingest";
import type { InternalEvents, InternalEventsDeps } from "@plovent/destinations";
import {
	Allowance,
	type Calls,
	CALLS_KEPT,
	DOPersonResolver,
	ErasedGate,
	ERASURE_QUEUE_NAME,
	ErasureDO,
	type IngestionWarningSink,
	PersonDO as PersonObject,
	observeTallies,
	personByDistinctId,
	SUBREQUESTS,
} from "@plovent/person";
import { reconcileStore } from "@plovent/rollup";
import {
	DEFINITIONS_TTL_MS,
	definitionsOf,
	type FlagsPort,
	geoipProperties,
	groupTypeRegistry,
	keptDefinitionsOf,
	objectFlagStore,
	siteHostRegistry,
	tallyCounter,
} from "@plovent/flags";
import { knownZone } from "@plovent/query";
import {
	type BatchContext,
	exceptionProcessor,
	type FetchGuard,
	type LifecycleInternalEvent,
	objectIssueStore,
	r2Symbols,
	sourceMapHosts,
} from "@plovent/error-tracking";
import { cacheOf } from "./cache.ts";
import { passedOn, placeOf, proxiedProject, type ProxySecrets } from "./proxied.ts";
import { placed } from "./jurisdiction.ts";
import { offeredEnv, productsFor, publishedDefinitions } from "./products.ts";
import { labOf } from "./lab.ts";
import {
	type CaptureMessage,
	consumeIngest,
	enqueue,
	handoffOf,
	ingestQueuesOf,
	spillsOf,
	urgentEventsOf,
} from "./ingest-queue.ts";
import { countedExceptions } from "./error-counts.ts";
import { type Burial, deadStoreOf, deadLetterDaysAtLeast, keeperOf } from "./dead-letters.ts";
import type { Env } from "./env.ts";

/**
 * The project's internal events (`@plovent/destinations`): an alert's,
 * matched to its internal destinations and queued as ingest queues events'
 * matches. Undefined without destinations. Its matching, Hog's, is loaded
 * the first time an event is emitted (dispatchers.ts).
 */
export function internalEventsOf(env: Env): InternalEvents | undefined {
	const { FLAGS, DESTINATIONS, DESTINATIONS_QUEUE, TABLES } = env;
	if (!FLAGS || !DESTINATIONS || !DESTINATIONS_QUEUE) return undefined;
	let made: Promise<InternalEvents> | undefined;
	const deps: InternalEventsDeps = {
		functions: async (project, now) =>
			(await definitionsOf(objectFlagStore(FLAGS, project), project, now, cacheOf(env)))
				.destinations ?? [],
		send: async (messages) => {
			await DESTINATIONS_QUEUE.sendBatch(messages.map((body) => ({ body })));
		},
		...(TABLES
			? {
					spill: async (key: string, body: string) => {
						await TABLES.put(key, body);
					},
				}
			: {}),
		project: (project) => ({
			name: projectsOf(env).byId(project)?.name ?? project,
			siteUrl: (env.PUBLIC_URL ?? "").replace(/\/+$/, ""),
		}),
	};
	return {
		async emit(project, event, options) {
			made ??= dispatchers().then(({ internalEvents }) => internalEvents(deps));
			return (await made).emit(project, event, options);
		},
	};
}

/** Destinations' and evaluations' matching, and the Hog both filter with (dispatchers.ts). */
const dispatchers = () => import("./dispatchers.ts");

/** What ingest hands a dispatcher (`IngestDeps`' `destinations` and `evaluations`). */
type Dispatcher = NonNullable<IngestDeps["destinations"]>;

/**
 * A dispatcher whose module is loaded the first time it is handed events,
 * after the response, as every dispatch's work is: matching an event to a
 * destination or an evaluation runs Hog, which a Worker starting need not
 * compile. Each is made as ingest made it, from the same deps.
 */
function loadedDispatcher<Deps>(
	load: () => Promise<(deps: Deps) => Dispatcher>,
	ctx: ExecutionContext,
	deps: Deps,
): Dispatcher {
	let made: Promise<Dispatcher> | undefined;
	return {
		dispatch(projectId, events) {
			made ??= load().then((make) => make(deps));
			ctx.waitUntil(
				made.then(
					(dispatcher) => dispatcher.dispatch(projectId, events),
					(error: unknown) => console.error("a dispatcher's module did not load", error),
				),
			);
		},
	};
}

/**
 * Live alerts' matching (API.md §5.29), loaded with destinations' the first
 * time a batch is handed to it: the project's live alerts from the
 * definitions copy, their matches counted by its library object, and the
 * notices that come back sent to its internal destinations. Where a deployment
 * keeps no library object, or runs no destinations, there is none.
 */
function liveOf(
	env: Env,
	ctx: ExecutionContext,
	definitions: Definitions | undefined,
): Pick<IngestDeps, "live"> {
	const { LIBRARY } = env;
	const events = internalEventsOf(env);
	if (!definitions || !LIBRARY || !events) return {};
	const library = (project: string) => LIBRARY.getByName(`library:${project}`);
	return {
		live: loadedDispatcher(async () => (await dispatchers()).liveDispatcher, ctx, {
			definitions,
			observe: (project, matched, now) => library(project).observeLive(project, matched, now),
			sent: (project, ids, now) => library(project).liveNoticesSent(project, ids, now),
			emit: (project, event, options) => events.emit(project, event, options),
			waitUntil: (promise) => ctx.waitUntil(promise),
			project: (project) => ({
				name: projectsOf(env).byId(project)?.name ?? project,
				siteUrl: (env.PUBLIC_URL ?? "").replace(/\/+$/, ""),
			}),
		}),
	};
}

/** When this isolate last asked for each project's definitions for its fast lane: one read at a time. */
const fastLaneReads = new Map<string, number>();

/**
 * The events a project's batches send ahead of the rest (ingest-queue.ts,
 * API.md §5.29): exceptions, and what its live alerts watch, from the
 * definitions copy the isolate holds, never waiting on a read. Where it
 * holds none, or one past its 30 seconds, the copy is read after the
 * answer, as flags read it, once in 10 seconds at most, for the next batch.
 */
function urgentFrom(
	definitions: Definitions,
	ctx: ExecutionContext,
): (tenant: Tenant) => ReadonlySet<string> {
	return ({ project_id: project }) => {
		const now = Date.now();
		const held = keptDefinitionsOf(project, now);
		if (
			(!held || now - held.read_at >= DEFINITIONS_TTL_MS) &&
			now - (fastLaneReads.get(project) ?? 0) >= 10_000
		) {
			fastLaneReads.set(project, now);
			ctx.waitUntil(
				definitions(project, now).then(
					() => undefined,
					(error: unknown) =>
						console.warn(
							"fast lane: the definitions copy was not read:",
							error instanceof Error ? error.message : "error",
						),
				),
			);
		}
		return urgentEventsOf(held?.liveAlerts);
	};
}

/**
 * The alerts of the site's own code diagnosed (issue-diagnoses.ts), its
 * module loaded the first time an alert is: none is on capture's way.
 */
async function diagnosed(
	...args: Parameters<typeof import("./issue-diagnoses.ts").startAlertDiagnoses>
): Promise<void> {
	const { startAlertDiagnoses } = await import("./issue-diagnoses.ts");
	return startAlertDiagnoses(...args);
}

/**
 * Where error tracking's internal events go as ingest makes them (API.md
 * §5.22): each emitted to the project's internal destinations after the
 * response, its definitions read from the colo's cache. Nothing is read or
 * queued for a batch that set none off; none without destinations.
 */
export function issueEventsOf(env: Env, ctx: ExecutionContext): Pick<IngestDeps, "issueEvents"> {
	const events = internalEventsOf(env);
	const { ISSUES, ISSUE_DIAGNOSES } = env;
	if (ISSUE_DIAGNOSES && !events) {
		// No destinations to tell: the alerts of the site's own code diagnosed, and nothing else.
		return {
			issueEvents: {
				dispatch: (project, sent) =>
					ctx.waitUntil(
						diagnosed(
							ISSUE_DIAGNOSES,
							project,
							sent as LifecycleInternalEvent[],
							ISSUES ? objectIssueStore(ISSUES, project) : undefined,
						),
					),
				hold: () => {},
				letGo: () => {},
			},
		};
	}
	if (!events) return {};
	return {
		issueEvents: {
			dispatch: (project, sent) => {
				// The alerts of the site's own code diagnosed, each once (§5.22).
				if (ISSUE_DIAGNOSES) {
					ctx.waitUntil(
						diagnosed(
							ISSUE_DIAGNOSES,
							project,
							sent as LifecycleInternalEvent[],
							ISSUES ? objectIssueStore(ISSUES, project) : undefined,
						),
					);
				}
				// Once: its shard's alarm, sending one whose word here was lost, makes the same
				// invocations, by their ids, and the consumer runs each once (§5.25).
				ctx.waitUntil(
					Promise.allSettled(sent.map((event) => events.emit(project, event, { once: true }))).then(
						async (results) => {
							const unsent = sent.filter((_, k) => results[k]?.status === "rejected");
							for (const result of results) {
								if (result.status === "rejected") {
									console.error("error tracking's internal event not sent", result.reason);
								}
							}
							// Said to their shards' outboxes, which send what was not sent, or what they never heard of.
							if (!ISSUES) return;
							const store = objectIssueStore(ISSUES, project);
							const done = sent.filter((_, k) => results[k]?.status === "fulfilled");
							await Promise.all([
								done.length > 0 ? store.noticesDone(done.map((event) => event.uuid)) : null,
								unsent.length > 0
									? // Error tracking's own events, as it made them.
										store.noticesUnsent(unsent as LifecycleInternalEvent[], Date.now())
									: null,
							]).catch((error: unknown) =>
								console.error("issue notices not said sent; their shards send them late", error),
							);
						},
					),
				);
			},
			// Held by their shards for the exceptions' retries, which are answered with them again.
			hold: (project, held) => {
				if (!ISSUES) return;
				ctx.waitUntil(
					objectIssueStore(ISSUES, project)
						.noticesHeld(
							held.flatMap(({ exception, events }) =>
								// Error tracking's own events, as it made them.
								(events as LifecycleInternalEvent[]).map((event) => ({ exception, event })),
							),
							Date.now(),
						)
						.catch((error: unknown) =>
							console.error("issue notices not held; their shards send them late", error),
						),
				);
			},
			// Their exceptions never stored: said of nothing in the events table.
			letGo: (project, events) => {
				if (!ISSUES) return;
				ctx.waitUntil(
					objectIssueStore(ISSUES, project)
						.noticesDone(events.map((event) => event.uuid))
						.catch((error: unknown) =>
							console.error("issue notices not let go; their shards send them late", error),
						),
				);
			},
		},
	};
}

/** The email match's keyer, made once an `ENCRYPTION_KEY` (§5.61); null without one. */
let emailKeys: { key: string; of: ReturnType<typeof emailMatchKeyer> } | undefined;

export function emailKeyOf(
	env: Pick<Env, "ENCRYPTION_KEY">,
): ReturnType<typeof emailMatchKeyer> | null {
	const key = env.ENCRYPTION_KEY;
	if (!key) return null;
	if (emailKeys?.key !== key) emailKeys = { key, of: emailMatchKeyer(key) };
	return emailKeys.of;
}

/** How long an isolate takes a project's email matching as it last read it. */
const MATCHING_READ_MS = 60_000;
const matchingRead = new Map<string, { at: number; on: Promise<boolean> }>();

/** Whether a project has conversions' email match on, read from its settings object a minute at a time. */
function matchingOnOf(namespace: NonNullable<Env["CONVERSIONS"]>): MatchingOn {
	return (project) => {
		const now = Date.now();
		const kept = matchingRead.get(project);
		if (kept && now - kept.at < MATCHING_READ_MS) return kept.on;
		const on = objectConversions(namespace)
			.readSettings(project)
			.then(
				(body) =>
					body !== null && (JSON.parse(body) as { email_match?: unknown }).email_match === true,
			)
			.catch(() => false);
		matchingRead.set(project, { at: now, on });
		return on;
	};
}

/**
 * Ingest's `matches` (§5.61): stored events setting an identified person's
 * email, kept against their distinct id where the project has matching on.
 * Nothing without the objects or an `ENCRYPTION_KEY` to key emails with.
 */
export function matchesOf(env: Env, ctx: ExecutionContext): Pick<IngestDeps, "matches"> {
	const key = emailKeyOf(env);
	if (!env.CONVERSIONS || !key) return {};
	return {
		matches: emailIndexer({
			objects: objectConversions(env.CONVERSIONS),
			key,
			on: matchingOnOf(env.CONVERSIONS),
			waitUntil: (promise) => ctx.waitUntil(promise),
		}),
	};
}

/** Forgets what this isolate read of a project's email matching: a change made here is read at once. */
export function forgetMatching(project: string): void {
	matchingRead.delete(project);
}

/**
 * Error tracking for this isolate: one, so each project's rules are read
 * once in 30 seconds whatever the requests (`@plovent/error-tracking`).
 */
let exceptions: ReturnType<typeof exceptionProcessor> | undefined;

export function exceptionsOf(env: Env): ReturnType<typeof exceptionProcessor> | undefined {
	const { ISSUES, SYMBOL_SETS } = env;
	if (!ISSUES) return undefined;
	exceptions ??= countedExceptions(
		exceptionProcessor({
			issues: (project) => objectIssueStore(ISSUES, project),
			// Source maps as PostHog finds them: uploaded with posthog-cli, else fetched from the
			// script's URL, held to the project's own hosts and its hourly budget (API.md §5.22).
			symbols: {
				...(SYMBOL_SETS ? { bucket: () => r2Symbols(SYMBOL_SETS) } : {}),
				fetch: {},
				guard: (project, context) => fetchGuardOf(env, project, context),
			},
		}),
		env.ERROR_COUNTS,
	);
	return exceptions;
}

/**
 * A count a var sets, as its default holds otherwise: a positive whole
 * number, or false for none. One it cannot read is the default, so a typo
 * never stops ingest; the var's comment in `wrangler.jsonc` says which hold.
 */
export function countOf(
	value: string | number | boolean | undefined,
	fallback: number,
): number | false {
	try {
		const set = countOrOff("", value);
		return set === undefined ? fallback : set;
	} catch {
		return fallback;
	}
}

/**
 * What a project's source map fetches are held to (API.md §5.22): the hosts
 * it names as its own, those its `source_map_hosts` setting lists and those
 * its site is served on (its `cloudflare_hosts`), none where it names none,
 * and none for a batch from a page on another host; and its hourly budget,
 * in its usage object, where `USAGE` is bound. None fetched where the
 * setting cannot be read. Never thrown: a throw would leave the batch's
 * exceptions unprocessed.
 */
async function fetchGuardOf(env: Env, project: string, context: BatchContext): Promise<FetchGuard> {
	const { FLAGS, USAGE } = env;
	const served = projectsOf(env).byId(project)?.cloudflare_hosts ?? [];
	let refuses = sourceMapHosts([], context.origin, served);
	if (FLAGS) {
		try {
			const definitions = await definitionsOf(
				objectFlagStore(FLAGS, project),
				project,
				Date.now(),
				cacheOf(env),
			);
			refuses = sourceMapHosts(definitions.sourceMapHosts, context.origin, served);
		} catch (error) {
			console.error("source map hosts unread", error instanceof Error ? error.message : "error");
			refuses = () => "the project's source_map_hosts setting could not be read";
		}
	}
	const fetches = countOf(env.SOURCE_MAP_FETCHES_PER_HOUR, DEFAULT_SOURCE_MAP_FETCHES);
	const bytes = countOf(env.SOURCE_MAP_BYTES_PER_HOUR, DEFAULT_SOURCE_MAP_BYTES);
	const budget =
		USAGE && fetches !== false && bytes !== false
			? sourceMapBudget(objectUsage(USAGE, project), project, { fetches, bytes })
			: null;
	return {
		refuses,
		take: async () => {
			if (!budget) return Number.POSITIVE_INFINITY;
			try {
				return await budget.take();
			} catch (error) {
				// Its hour unknown, nothing is fetched: tried again with the next exception.
				console.error("source map budget unread", error instanceof Error ? error.message : "error");
				return null;
			}
		},
		spent: async (bytes) => {
			await budget?.spent(bytes);
		},
	};
}

/**
 * A person's object, told where its ingestion warnings go: what it drops for
 * size goes to its project's flags object, which keeps and lists them
 * (API.md §4.7). Without `FLAGS`, nowhere.
 */
export class PersonDO extends placed(PersonObject)<Env> {
	constructor(ctx: DurableObjectState, env: Env) {
		// Parked batch exports' table is fed nothing (API.md §3.12).
		super(ctx, offeredEnv(env));
	}

	protected override warnings(): IngestionWarningSink | null {
		const { FLAGS } = this.env;
		if (!FLAGS) return null;
		return {
			record: async (project, warnings) => {
				await objectFlagStore(FLAGS, project).recordIngestionWarnings(warnings, Date.now());
			},
		};
	}
}

/** The project's time zone, for flags; UTC when unset, or one the API reports unknown (§3.4). */
export function projectZone(env: Pick<Env, "PROJECT_TIMEZONE">): string {
	const zone = env.PROJECT_TIMEZONE?.trim() || "UTC";
	return knownZone(zone) ? zone : "UTC";
}

/** The deployment's projects, read once an isolate: workerd hands every request the same `env`. */
const registries = new WeakMap<Env, StaticProjectRegistry>();

/**
 * The deployment's projects (API.md §3.2): `PROJECTS`, or the one
 * `PROJECT_TOKEN` and `PROJECT_ID` name. A mistake in them is thrown on the
 * first request, before anything is written under a wrong project.
 */
export function projectsOf(env: Env): StaticProjectRegistry {
	let projects = registries.get(env);
	if (!projects) {
		projects = StaticProjectRegistry.fromVars(env);
		registries.set(env, projects);
	}
	return projects;
}

/** Each project's daily quota as this isolate holds it, where `USAGE` keeps their days (API.md §3.10). */
const quotasHeld = new WeakMap<Env, DailyQuotas>();

export function quotasOf(env: Env): DailyQuotas | undefined {
	const { USAGE } = env;
	if (!USAGE) return undefined;
	let quotas = quotasHeld.get(env);
	if (!quotas) {
		quotas = new DailyQuotas({ store: (project) => objectUsage(USAGE, project) });
		quotasHeld.set(env, quotas);
	}
	return quotas;
}

/**
 * The rate limits capture, flags and replay are held to (API.md §3.10),
 * where `INGEST_RATE` is bound: `INGEST_RATE_LIMIT` and
 * `INGEST_CLIENT_RATE_LIMIT` for a project whose entry in `PROJECTS` says
 * nothing. None for a site's own Worker through the `Site` entrypoint, the
 * account's own, which sends for all its visitors from one place.
 */
export function limitsOf(env: Env, request: Request): { limits?: IngestLimits } {
	const { INGEST_RATE } = env;
	if (!INGEST_RATE || SITE_REQUESTS.has(request)) return {};
	return { limits: rateLimitsOf(env, INGEST_RATE) };
}

/** The deployment's rate limits, held on `binding`. */
export function rateLimitsOf(env: Env, binding: RateLimitBinding): IngestLimits {
	return rateLimits(binding, {
		project: countOf(env.INGEST_RATE_LIMIT, DEFAULT_RATE_LIMIT),
		client: countOf(env.INGEST_CLIENT_RATE_LIMIT, DEFAULT_CLIENT_RATE_LIMIT),
	});
}

/** A project's vars: the deployment's, with the project's own over them. */
export function varsOf(env: Env, project: string): Env {
	const found = projectsOf(env).byId(project);
	return found ? projectEnv(env, found) : { ...env, PROJECT_ID: project };
}

/** The project an object keeps: its name's, `<prefix><project>`; the default, for one named otherwise. */
export function projectNamed(env: Env, name: string | undefined, prefix: string): string {
	return name?.startsWith(prefix) ? name.slice(prefix.length) : projectsOf(env).defaultProject.id;
}

export type Definitions = (project: string, now: number) => ReturnType<typeof definitionsOf>;

/**
 * What ingest needs outside a request: the ingest queue's consumer, an
 * object's alarm (lab.ts). As a request has it, less what only a request
 * says: its location (a handed-off batch brings its own) and its limits.
 */
export function ingestOptionsOf(env: Env, ctx: ExecutionContext, calls?: Calls): EdgeOptions {
	const { FLAGS } = env;
	// Read once a project for the whole invocation: a consumer batch's
	// messages, ingested at once, each read them twice (cookieless mode,
	// source map hosts), which overloaded the project's object at scale.
	const read = new Map<string, ReturnType<typeof definitionsOf>>();
	const definitions = FLAGS
		? (project: string, now: number) => {
				let one = read.get(project);
				if (!one) {
					one = definitionsOf(objectFlagStore(FLAGS, project), project, now, cacheOf(env));
					read.set(project, one);
					one.catch(() => read.delete(project));
				}
				return one;
			}
		: undefined;
	return {
		deps: ingestDepsOf(env, ctx, definitions, exceptionsOf(env), undefined, calls),
		...cookielessOf(env, ctx, definitions),
	};
}

/**
 * What the ingest queue's consumer ingests with: ingest's outside a request,
 * its deduplicator answering `held` for an event another message is still
 * storing, so this one is tried again rather than stored twice.
 */
export function consumerOptionsOf(env: Env, ctx: ExecutionContext): EdgeOptions {
	// A batch's messages share one invocation's subrequests: its persons, its
	// deduplicator and its groups stop asking with `CALLS_KEPT` of them left.
	const options = ingestOptionsOf(env, ctx, {
		allowance: new Allowance(SUBREQUESTS),
		keep: CALLS_KEPT,
	});
	const { DEDUPE, ERASURE_QUEUE, INGEST_RATE } = env;
	return {
		...options,
		// What an address's events carry of their persons is counted where it is known, here.
		...(INGEST_RATE ? { limits: rateLimitsOf(env, INGEST_RATE) } : {}),
		deps: {
			...options.deps,
			...(DEDUPE
				? {
						dedupe: objectDeduplicator(DEDUPE, {
							objects: dedupeObjectsOf(env.DEDUPE_OBJECTS),
							late: "held",
						}),
					}
				: {}),
			// A person erased while their batch waited here: its events of theirs dropped. Asked
			// as this invocation's own: the marks are the isolate's, a read of them under way is not.
			...(ERASURE_QUEUE ? { erased: erasedGateOf(ERASURE_QUEUE).forInvocation() } : {}),
		},
	};
}

/** The erased ids' marks an isolate holds (`ErasedGate`), read from the erasure queue's object. */
const erasedGates = new WeakMap<DurableObjectNamespace<ErasureDO>, ErasedGate>();

export function erasedGateOf(namespace: DurableObjectNamespace<ErasureDO>): ErasedGate {
	let gate = erasedGates.get(namespace);
	if (!gate) {
		gate = new ErasedGate(() => namespace.get(namespace.idFromName(ERASURE_QUEUE_NAME)));
		erasedGates.set(namespace, gate);
	}
	return gate;
}

/**
 * Where a dead batch is kept and said (dead-letters.ts): the bucket, its
 * project by its token, the project's flags object for the warning. Null
 * without the bucket.
 */
export function burialOf(env: Env, options: EdgeOptions): Burial | null {
	if (!env.TABLES) return null;
	const { FLAGS, ERASURE_QUEUE } = env;
	return {
		store: deadStoreOf(env.TABLES),
		projectOf: async (token) => (await options.deps.tenants.byToken(token))?.project_id ?? null,
		// One sent again that comes, or dies again, past its days is neither stored nor kept (§4.8).
		days: deadLetterDaysAtLeast(env.DEAD_LETTER_DAYS),
		// A batch that dies after its person's erasure is kept without their events (§7.4).
		...(ERASURE_QUEUE
			? {
					erased: (project, distinctIds) =>
						erasedGateOf(ERASURE_QUEUE).erasedAt(
							{ project_id: project } as Parameters<ErasedGate["erasedAt"]>[0],
							distinctIds,
						),
				}
			: {}),
		...(FLAGS
			? {
					warn: async (project, warnings) => {
						await objectFlagStore(FLAGS, project).recordIngestionWarnings(warnings, Date.now());
					},
				}
			: {}),
	};
}

/**
 * What ingesting a batch takes: the tenant from vars, people's and groups'
 * objects, flags' group types and realtime cohorts, destinations, and the
 * streams events and what is derived from them go to.
 */
export function ingestDepsOf(
	env: Env,
	ctx: ExecutionContext,
	definitions: Definitions | undefined,
	errorTracking: ReturnType<typeof exceptionsOf>,
	cf: IncomingRequestCfProperties | undefined,
	calls?: Calls,
): IngestDeps {
	const { FLAGS, DESTINATIONS_QUEUE, DESTINATIONS, TABLES } = env;
	const quotas = quotasOf(env);
	return {
		// Each project with what is left of its day's quota, where its usage is kept (API.md §3.10).
		tenants: quotas ? quotas.tenants(projectsOf(env), (p) => ctx.waitUntil(p)) : projectsOf(env),
		people: new DOPersonResolver({
			namespace: env.PERSON,
			waitUntil: (promise) => ctx.waitUntil(promise),
			...(env.LOOKUP_CONCURRENCY === undefined
				? {}
				: { lookup_concurrency: Number(env.LOOKUP_CONCURRENCY) }),
			// Colo-local, free, and survives isolate churn. The layer that
			// keeps most events off the Durable Object entirely.
			cache: cacheOf(env),
			...(calls ? { calls } : {}),
		}),
		// The invocation's subrequests, where it counts them: the queue's consumer (§3.10).
		...(calls ? { calls } : {}),
		...(env.DEDUPE
			? {
					dedupe: objectDeduplicator(env.DEDUPE, {
						objects: dedupeObjectsOf(env.DEDUPE_OBJECTS),
					}),
				}
			: {}),
		// A cell per group in its project's pools, and no cache: a group is
		// written by `$groupidentify` and never read on the hot path.
		groups: new GroupLayer({ objects: (project, id) => groupCell(env.GROUP, project, id) }),
		// Each group type events name gets its index there, for group flags; and
		// what is stored is counted for the realtime cohorts flags name.
		...(FLAGS && definitions
			? {
					groupTypes: groupTypeRegistry(
						(project) => objectFlagStore(FLAGS, project),
						(promise) => ctx.waitUntil(promise),
					),
					tallies: tallyCounter(
						definitions,
						(project, personId, deltas) => observeTallies(env.PERSON, project, personId, deltas),
						(promise) => ctx.waitUntil(promise),
					),
				}
			: {}),
		// And matched to the project's destinations, each match queued.
		...(definitions && DESTINATIONS_QUEUE && DESTINATIONS
			? {
					destinations: loadedDispatcher(
						async () => (await dispatchers()).destinationDispatcher,
						ctx,
						{
							definitions,
							send: async (messages) => {
								await DESTINATIONS_QUEUE.sendBatch(messages.map((body) => ({ body })));
							},
							...(TABLES
								? {
										spill: async (key: string, body: string) => {
											await TABLES.put(key, body);
										},
									}
								: {}),
							waitUntil: (promise) => ctx.waitUntil(promise),
							project: (project) => ({
								name: projectsOf(env).byId(project)?.name ?? project,
								siteUrl: (env.PUBLIC_URL ?? "").replace(/\/+$/, ""),
							}),
						},
					),
				}
			: {}),
		// And counted for the project's live alerts, in its library object, their notices sent (§5.29).
		...liveOf(env, ctx, definitions),
		// And the emails identified people set, kept for conversions' email match where a project has it on (§5.61).
		...matchesOf(env, ctx),
		// And sampled for the project's AI evaluations, each match queued (§5.43).
		...(definitions && env.EVALUATIONS_QUEUE
			? {
					evaluations: loadedDispatcher(
						async () => (await dispatchers()).evaluationDispatcher,
						ctx,
						{
							definitions,
							send: async (messages) => {
								await env.EVALUATIONS_QUEUE?.sendBatch(messages.map((body) => ({ body })));
							},
							...(TABLES
								? {
										spill: async (key: string, body: string) => {
											await TABLES.put(key, body);
										},
									}
								: {}),
							waitUntil: (promise) => ctx.waitUntil(promise),
						},
					),
				}
			: {}),
		sink: new PipelinesSink({ stream: env.STREAM }),
		// Built from the batch this request is already holding and sent
		// beside the events, not after them. Absent binding, absent rollup:
		// dashboards then read raw events, which is slower and correct.
		...(env.ROLLUP ? { rollup: new PipelinesRollupSink({ stream: env.ROLLUP }) } : {}),
		...(env.HEATMAPS ? { heatmaps: new PipelinesHeatmapSink(env.HEATMAPS) } : {}),
		// Ingest's own ingestion warnings (a heatmap's points left out, §5.17), kept in the
		// project's flags object as a person's are (§4.7), off the response path.
		...(FLAGS
			? {
					warn: (project, warnings) =>
						ctx.waitUntil(
							objectFlagStore(FLAGS, project)
								.recordIngestionWarnings(warnings, Date.now())
								.catch((error: unknown) =>
									console.error(
										"ingest warnings unrecorded",
										error instanceof Error ? error.message : "error",
									),
								),
						),
				}
			: {}),
		...(errorTracking ? { exceptions: errorTracking } : {}),
		// An issue made, reopened or spiking, told to the project's internal
		// destinations as it happens (API.md §5.22), off the response path.
		...issueEventsOf(env, ctx),
		// The rollup send runs here rather than before the response: it is
		// derived data, and paying for it twice on every ingest was measured
		// at 0.4–1.4 s.
		waitUntil: (promise) => ctx.waitUntil(promise),
		...(env.LOOKUP_CONCURRENCY === undefined
			? {}
			: { lookup_concurrency: Number(env.LOOKUP_CONCURRENCY) }),
		// What each batch stored, counted toward its project's day; nothing where nothing is kept.
		meter: quotas ? quotas.meter((p) => ctx.waitUntil(p)) : new NoopMeter(),
		clock: systemClock,
		// Geo comes from the request Cloudflare already resolved. No
		// third-party enrichment, no extra hop, nothing leaves the account.
		geo: {
			country: (cf?.country as string | undefined) ?? null,
			region: (cf?.region as string | undefined) ?? null,
			city: (cf?.city as string | undefined) ?? null,
		},
	};
}

/**
 * Cookieless mode (API.md §5.46), where `COOKIELESS` is bound: its salts and
 * state in that object, each project's mode from its settings — stateful
 * where it has none, or no flags object to keep them in — its time zone,
 * and its ingestion warnings to its flags object, off the response path.
 */
export function cookielessOf(
	env: Env,
	ctx: ExecutionContext,
	definitions: Definitions | undefined,
): { cookieless?: CookielessOptions } {
	const { COOKIELESS, FLAGS } = env;
	if (!COOKIELESS) return {};
	return {
		cookieless: {
			store: objectCookielessStore(COOKIELESS),
			mode: async (project) =>
				definitions
					? ((await definitions(project, Date.now())).cookielessMode ?? DEFAULT_COOKIELESS_MODE)
					: DEFAULT_COOKIELESS_MODE,
			timezone: (project) => projectZone(varsOf(env, project)),
			// Where its visitors are asked, and how each is counted before an answer, as the project
			// set them (§5.46).
			policy: async (project) =>
				definitions
					? cookielessPolicyOf(await definitions(project, Date.now()))
					: DEFAULT_COOKIELESS_POLICY,
			...(FLAGS
				? {
						warn: (project, warnings) =>
							ctx.waitUntil(
								objectFlagStore(FLAGS, project)
									.recordIngestionWarnings(warnings, Date.now())
									.catch((error: unknown) =>
										console.error(
											"cookieless warnings unrecorded",
											error instanceof Error ? error.message : "error",
										),
									),
							),
					}
				: {}),
		},
	};
}

/** Requests that came through the `Site` entrypoint: a service binding, never the internet. */
export const SITE_REQUESTS = new WeakSet<Request>();

/**
 * A proxy secret, asked of the token object through the location's cache,
 * a minute for a live one and a refused one alike (API.md §5.46).
 */
export function proxySecretsOf(env: Env): ProxySecrets | undefined {
	const { TOKENS } = env;
	if (!TOKENS) return undefined;
	const store = objectTokenStore(TOKENS);
	return (secret) => verifyProxySecret(secret, { store, cache: cacheOf(env), now: Date.now() });
}

/**
 * Recorded where recordings can be deleted and erased too (app.ts's
 * `replayOf`): their blocks' bucket and their rows' stream.
 */
function recordingsOf(env: Env) {
	if (!canHide(env) || !env.RECORDINGS || !env.TABLES) return undefined;
	return {
		store: new R2RecordingStore(env.TABLES),
		rows: new PipelinesRecordingSink(env.RECORDINGS),
	};
}

/**
 * Whether erasures can hide rows from every query at once: R2 SQL to find
 * where they are, the catalog to commit to, and the bucket for the files.
 */
export function canHide(env: Env): boolean {
	const { TABLES, R2_CATALOG_TOKEN, R2_SQL_ACCOUNT_ID, R2_SQL_BUCKET, R2_SQL_TOKEN } = env;
	return Boolean(TABLES && R2_CATALOG_TOKEN && R2_SQL_ACCOUNT_ID && R2_SQL_BUCKET && R2_SQL_TOKEN);
}

/**
 * PostHog's capture, flags, beacon, recordings, scripts and remote config
 * (`@plovent/edge`'s `handleRequest`): what a site's visitors send, answered
 * from the main module, which a starting Worker compiles, so none waits for a
 * module of its own to load.
 */
export function capture(
	request: Request,
	env: Env,
	ctx: ExecutionContext,
	products: ReturnType<typeof productsFor>,
): Promise<Response> {
	const replay = recordingsOf(env);
	const cf = placeOf(request);
	const { FLAGS } = env;
	const definitions = FLAGS
		? (project: string, now: number) =>
				definitionsOf(objectFlagStore(FLAGS, project), project, now, cacheOf(env))
		: undefined;
	const flags =
		definitions && FLAGS
			? (project: string): FlagsPort => {
					const vars = varsOf(env, project);
					return {
						// What it tells the SDKs, less a parked product's surveys and features (§3.12).
						definitions: async (now) =>
							publishedDefinitions(await definitions(project, now), products),
						person: (distinctId) => personByDistinctId(env.PERSON, project, distinctId),
						group: (type, key) => groupProperties(env.GROUP, project, type, key),
						timezone: projectZone(vars),
						weekStart: vars.WEEK_START?.toLowerCase() === "monday" ? "monday" : "sunday",
						geoip: geoipProperties(cf),
					};
				}
			: undefined;

	const errorTracking = exceptionsOf(env);
	return handleRequest(request, {
		waitUntil: (promise) => ctx.waitUntil(promise),
		...(flags ? { flags } : {}),
		...(errorTracking ? { exceptionRules: (project) => errorTracking.clientRules(project) } : {}),
		// Recorded only where recordings can be deleted and erased too.
		...(replay
			? {
					recordings: {
						store: replay.store,
						rows: replay.rows,
						...(env.CONSOLE_LOGS ? { console: new PipelinesConsoleLogSink(env.CONSOLE_LOGS) } : {}),
					},
				}
			: {}),
		deps: ingestDepsOf(env, ctx, definitions, errorTracking, cf),
		// Each batch to the ingest queue, the request answered once it is there; its exceptions,
		// and what the project's live alerts watch, ahead of the rest (§5.29).
		handoff: handoffOf(env, definitions ? urgentFrom(definitions, ctx) : undefined),
		// Both for measuring only, and off unless set (API.md §3.2).
		serverTiming: env.SERVER_TIMING === "1",
		dedupeBypass: env.DEDUPE_BYPASS === "1",
		...labOf(env, {
			waitUntil: (promise) => ctx.waitUntil(promise),
			ingestOptions: () => ingestOptionsOf(env, ctx),
		}),
		...cookielessOf(env, ctx, definitions),
		...limitsOf(env, request),
		// A visitor's capture their site passed on: their network, as the site's server said.
		...(cf !== request.cf ? { network: networkOf(cf) } : {}),
		// A trusted proxy's, held to its secret's project (§5.46).
		...(proxiedProject(request) !== undefined
			? { proxiedFor: proxiedProject(request) as string }
			: {}),
		// A visitor's request their site's own server passed on, which may count a page served.
		// Never one the test country header alone placed: that stands in for a country, no more.
		...(passedOn(request) ? { passedOn: true } : {}),
		// And the host of a page it says it served is one of its project's own (§5.16): kept by
		// the project's flags object, a call a day a host an isolate, after the answer. Only
		// here, where the site's server vouched for the request: no other request teaches one.
		...(passedOn(request) && FLAGS
			? {
					siteHosts: siteHostRegistry(
						(project) => objectFlagStore(FLAGS, project),
						(promise) => ctx.waitUntil(promise),
					),
				}
			: {}),
		...(env.PAGE_TALLIES
			? {
					served: {
						count: (page: ServedPage) =>
							(env.PAGE_TALLIES as AnalyticsEngineDataset).writeDataPoint({
								indexes: [page.project],
								blobs: [page.host, page.path, page.country ?? ""],
								doubles: [1],
							}),
						// An agent's request beside them, told apart by its kind, `blob4`, which a
						// page served leaves empty: then the agent, its category, how it is known, and
						// its Signature-Agent's host. A crawl's answer after them (§5.49): its
						// redirect, noindex (`1`, `0`, or empty where no HTML was read) and canonical,
						// its status the second double.
						agent: (asked: AgentRequest) =>
							(env.PAGE_TALLIES as AnalyticsEngineDataset).writeDataPoint({
								indexes: [asked.project],
								blobs: [
									asked.host,
									asked.path,
									asked.country ?? "",
									asked.kind,
									asked.agent ?? "",
									asked.category ?? "",
									asked.identity,
									asked.signatureAgent ?? "",
									...(asked.crawl
										? [
												asked.crawl.redirect ?? "",
												asked.crawl.noindex === null ? "" : asked.crawl.noindex ? "1" : "0",
												asked.crawl.canonical ?? "",
											]
										: []),
								],
								doubles: asked.crawl ? [1, asked.crawl.status] : [1],
							}),
						// A page not found a person asked for (§5.49): `missing` in `blob4`, nothing
						// of the person, its referrer in `blob12` and its status the second double.
						missing: (page: MissingPage) =>
							(env.PAGE_TALLIES as AnalyticsEngineDataset).writeDataPoint({
								indexes: [page.project],
								blobs: [
									page.host,
									page.path,
									"",
									"missing",
									"",
									"",
									"",
									"",
									"",
									"",
									"",
									page.referrer ?? "",
								],
								doubles: [1, page.status],
							}),
					},
				}
			: {}),
		// Bots, by each project's filter (API.md §4.9): a site's own server's request read
		// for its events alone; a visitor's their site passed on with their Cloudflare verdict.
		bots: {
			visitor: !SITE_REQUESTS.has(request),
			...(cf !== request.cf ? { cloudflare: cloudflareVerdictOf(cf) } : {}),
		},
	});
}

/**
 * Capture's queue (ingest-queue.ts): each request's batch, ingested, in the
 * main module as capture is.
 */
export async function consumeCaptures(
	batch: MessageBatch,
	env: Env,
	ctx: ExecutionContext,
): Promise<void> {
	const options = consumerOptionsOf(env, ctx);
	const burial = burialOf(env, options);
	const spills = env.TABLES ? spillsOf(env.TABLES) : undefined;
	const queues = ingestQueuesOf(env);
	const { ROLLUP_CURSOR } = env;
	await consumeIngest(
		batch as MessageBatch<CaptureMessage>,
		options,
		spills,
		burial ? keeperOf(burial) : undefined,
		env.PRODUCT_METRICS,
		{
			// Events whose persons were more than one request carries or the batch
			// had room for: on the queue again, a batch of their own.
			...(queues.length > 0
				? {
						again: (again, replayed) =>
							enqueue(queues, again, spills, undefined, undefined, replayed),
					}
				: {}),
			// An hour stored for long after it arrived: counted again by the rollup's ledgers.
			...(ROLLUP_CURSOR
				? {
						late: (hour) => reconcileStore({ ROLLUP_CURSOR }).markStoredLate([hour], Date.now()),
					}
				: {}),
		},
	);
}
