/**
 * Matching stored events to a project's destinations, at ingest, as
 * PostHog's `buildHogFunctionInvocations` does
 * (`nodejs/src/cdp/utils/invocation-utils.ts` at `6e7cc9f`): each event's
 * globals built once, each running function's filters run against them,
 * and for a function with mappings, each mapping's too. A match is queued
 * for the consumer to run; what the filters counted and logged is queued
 * beside the matches, one message a batch. Only `destination`s hear events,
 * as PostHog's events consumer loads only those (`cdp-events.consumer.ts`);
 * internal destinations hear the internal events Plovent emits (`internal.ts`).
 *
 * Inputs are not built here, so secrets never travel through the queue:
 * the consumer builds them when it runs the function. An invocation too big
 * for a queue message goes through R2.
 */

import type { Event } from "@plovent/schema";
import { filterFunction } from "./filtering.ts";
import { filterGlobals, type GlobalsContext, groupGlobals, invocationGlobals } from "./globals.ts";
import type { StoredHogFunction } from "./hogfunction.ts";
import type { LogRow, MetricRow } from "./object.ts";
import type { InvocationGlobals } from "./types.ts";

/** One function run for one event, queued. */
export interface InvocationMessage {
	kind: "invocation";
	project: string;
	/** The invocation's id, its logs' `instance_id`. */
	id: string;
	function_id: string;
	/** For a function with mappings, which matched. */
	mapping?: number;
	/** The globals, or where in R2 they wait when too big to queue. */
	globals?: InvocationGlobals;
	spilled?: string;
	/**
	 * Its id names what it is for, not this message: made again it has the
	 * same id, so the consumer runs it once, asking what was sent before it
	 * runs it and marking it as it is sent. A shard's issue notice, which its
	 * queue may hand on twice.
	 */
	once?: true;
	/** Where it was kept dead and queued again: run once as well, and said where its function is gone. */
	replayed?: Replayed;
}

/**
 * A message its queue gave up on, kept and queued again (the deployment's
 * dead letters): how often, and when it first died, which its days are
 * counted from however often it dies again.
 */
export interface Replayed {
	count: number;
	/** Epoch ms. */
	first_dead_at: number;
}

/** What matching a batch counted and logged. */
export interface OutcomeMessage {
	kind: "outcome";
	project: string;
	logs: LogRow[];
	metrics: MetricRow[];
}

export type DestinationMessage = InvocationMessage | OutcomeMessage;

/** A Cloudflare Queue's limit is 128 KB a message; this leaves room for the envelope. */
export const MAX_MESSAGE_BYTES = 120_000;
/**
 * Where in the bucket an invocation too big for a message keeps its event,
 * by its project and its id, until it is run and reported: the consumer
 * deletes it then, and the bucket's rule (`destinations-spill`) any that no
 * message names any more.
 */
export const DESTINATIONS_SPILL_PREFIX = "destinations/spill/";
/** And 100 messages, 256 KB, a batch. */
const BATCH_MESSAGES = 100;
const BATCH_BYTES = 240_000;

/** A message's size as the queue counts it: its JSON in UTF-8 bytes, not characters. */
const bytesOf = (message: unknown): number =>
	new TextEncoder().encode(JSON.stringify(message)).length;

export interface DispatchDeps {
	/** The project's functions that run, and its group types, from the definitions copy. */
	definitions(
		project: string,
		now: number,
	): Promise<{ destinations?: readonly unknown[]; groupTypes?: Record<string, string> }>;
	/** Where queued messages go. */
	send(messages: DestinationMessage[]): Promise<void>;
	/** Where an invocation too big to queue is put; without it, it is dropped and counted. */
	spill?: (key: string, body: string) => Promise<void>;
	waitUntil(promise: Promise<unknown>): void;
	/** The project's name and the deployment's public origin, for the globals' links. */
	project(project: string): { name: string; siteUrl: string };
	now?: () => number;
	uuid?: () => string;
}

export interface DestinationDispatcher {
	dispatch(projectId: string, events: readonly Event[]): void;
}

/** Messages sent in batches the queue takes: 100 at most, under its size. */
export async function sendAll(
	messages: DestinationMessage[],
	send: DispatchDeps["send"],
): Promise<void> {
	let batch: DestinationMessage[] = [];
	let bytes = 0;
	for (const message of messages) {
		const size = bytesOf(message);
		if (batch.length > 0 && (batch.length >= BATCH_MESSAGES || bytes + size > BATCH_BYTES)) {
			await send(batch);
			batch = [];
			bytes = 0;
		}
		batch.push(message);
		bytes += size;
	}
	if (batch.length > 0) await send(batch);
}

/** What matching counts and logs, gathered over a batch: the outcome message's. */
export class MatchTally {
	readonly logs: LogRow[] = [];
	private readonly counted = new Map<string, MetricRow>();
	private readonly now: number;

	constructor(now: number) {
		this.now = now;
	}

	count(functionId: string, kind: MetricRow["kind"], name: string): void {
		const key = `${functionId}\u0000${kind}\u0000${name}`;
		const row = this.counted.get(key) ?? { functionId, kind, name, count: 0, timestamp: this.now };
		row.count++;
		this.counted.set(key, row);
	}

	outcome(project: string): OutcomeMessage {
		return { kind: "outcome", project, logs: this.logs, metrics: [...this.counted.values()] };
	}
}

/**
 * The invocations one event's globals make of these functions
 * (`buildHogFunctionInvocations`): each function's filters run against them,
 * and for one with mappings, each mapping's too; what the filters counted
 * and logged put in the tally. Told `once`, each has the id its event,
 * function and mapping give it, the same however often it is made.
 */
export function invocationsOf(
	project: string,
	globals: InvocationGlobals,
	functions: readonly StoredHogFunction[],
	context: { siteUrl: string; now: number; uuid: () => string; once?: boolean },
	tally: MatchTally,
): InvocationMessage[] {
	const invocations: InvocationMessage[] = [];
	const projectUrl = `${context.siteUrl}/project/${project}`;
	const forFilters = filterGlobals(globals);
	for (const fn of functions) {
		const filtered = (filters: StoredHogFunction["filters"] | undefined) => {
			const result = filterFunction(filters, forFilters, () => context.now);
			for (const metric of result.metrics)
				tally.count(fn.id, metric.metric_kind, metric.metric_name);
			for (const log of result.logs) {
				tally.logs.push({
					functionId: fn.id,
					instanceId: context.uuid(),
					timestamp: log.timestamp,
					level: log.level,
					message: log.message,
				});
			}
			return result.match;
		};
		if (!filtered(fn.filters)) continue;
		const invocation = (mapping?: number): InvocationMessage => ({
			kind: "invocation",
			project,
			id: context.once
				? `${globals.event.uuid}:${fn.id}${mapping === undefined ? "" : `:${mapping}`}`
				: context.uuid(),
			function_id: fn.id,
			...(mapping === undefined ? {} : { mapping }),
			...(context.once ? { once: true as const } : {}),
			globals: {
				...globals,
				source: {
					name: fn.name ?? `Hog function: ${fn.id}`,
					url: `${projectUrl}/functions/${fn.id}/configuration/`,
				},
			},
		});
		if (!fn.mappings) {
			invocations.push(invocation());
			continue;
		}
		fn.mappings.forEach((mapping, index) => {
			if (filtered(mapping.filters)) invocations.push(invocation(index));
		});
	}
	return invocations;
}

/** Whether a function hears stored events: a `destination`, PostHog's null type among them. */
export const hearsEvents = (fn: Pick<StoredHogFunction, "type">): boolean =>
	((fn.type as string | null | undefined) ?? "destination") === "destination";

/**
 * What one batch of events made of the functions that hear events:
 * invocations to run, and what the filters counted and logged.
 */
export function matchEvents(
	project: string,
	events: readonly Event[],
	functions: readonly StoredHogFunction[],
	context: {
		name: string;
		siteUrl: string;
		groupTypes: Record<string, string>;
		now: number;
		uuid: () => string;
	},
): { invocations: InvocationMessage[]; outcome: OutcomeMessage } {
	const tally = new MatchTally(context.now);
	const destinations = functions.filter(hearsEvents);
	const invocations: InvocationMessage[] = [];
	const projectUrl = `${context.siteUrl}/project/${project}`;
	for (const event of events) {
		const groups = groupsOf(event, context.groupTypes, projectUrl);
		const globalsContext: GlobalsContext = {
			project: { id: project, name: context.name },
			siteUrl: context.siteUrl,
			...(groups ? { groups } : {}),
		};
		const globals = invocationGlobals(event, globalsContext);
		invocations.push(...invocationsOf(project, globals, destinations, context, tally));
	}
	return { invocations, outcome: tally.outcome(project) };
}

function groupsOf(event: Event, groupTypes: Record<string, string>, projectUrl: string) {
	if (!event.groups) return undefined;
	let named: unknown;
	try {
		named = JSON.parse(event.groups);
	} catch {
		return undefined;
	}
	if (named === null || typeof named !== "object" || Array.isArray(named)) return undefined;
	const groups = groupGlobals(named as Record<string, unknown>, groupTypes, projectUrl);
	return Object.keys(groups).length > 0 ? groups : undefined;
}

/**
 * The messages that queue what matching made: each invocation as it is, or
 * where it is too big for a message, its globals put in R2 and the message
 * pointing there; one that can be neither is dropped, counted and logged.
 * The outcome goes last, where there is anything in it. With the
 * invocations that are queued.
 */
export async function queueable(
	project: string,
	matched: { invocations: readonly InvocationMessage[]; outcome: OutcomeMessage },
	spill: DispatchDeps["spill"],
	now: number,
): Promise<{ messages: DestinationMessage[]; queued: InvocationMessage[] }> {
	const messages: DestinationMessage[] = [];
	const queued: InvocationMessage[] = [];
	for (const invocation of matched.invocations) {
		const size = bytesOf(invocation);
		if (size <= MAX_MESSAGE_BYTES) {
			messages.push(invocation);
			queued.push(invocation);
			continue;
		}
		const key = `${DESTINATIONS_SPILL_PREFIX}${project}/${invocation.id}.json`;
		if (spill) {
			await spill(key, JSON.stringify(invocation.globals));
			const { globals: _globals, ...rest } = invocation;
			messages.push({ ...rest, spilled: key });
			queued.push(invocation);
		} else {
			matched.outcome.metrics.push({
				functionId: invocation.function_id,
				kind: "failure",
				name: "failed",
				count: 1,
				timestamp: now,
			});
			matched.outcome.logs.push({
				functionId: invocation.function_id,
				instanceId: invocation.id,
				timestamp: now,
				level: "error",
				message: `Event ${invocation.globals?.event.uuid ?? ""} is too big to queue (${size} bytes) and was not sent.`,
			});
		}
	}
	if (matched.outcome.logs.length > 0 || matched.outcome.metrics.length > 0)
		messages.push(matched.outcome);
	return { messages, queued };
}

/**
 * A dispatcher for one request: told each batch's stored events, it
 * matches them off the response path, as realtime cohorts are counted.
 */
export function destinationDispatcher(deps: DispatchDeps): DestinationDispatcher {
	const now = deps.now ?? Date.now;
	const uuid = deps.uuid ?? (() => crypto.randomUUID());
	return {
		dispatch(projectId, events) {
			deps.waitUntil(
				(async () => {
					const definitions = await deps.definitions(projectId, now());
					// Functions on person updates run from those, not from events; internal
					// destinations from the internal events Plovent emits.
					const functions = ((definitions.destinations ?? []) as StoredHogFunction[]).filter(
						(fn) => hearsEvents(fn) && (fn.filters?.source ?? "events") === "events",
					);
					if (functions.length === 0) return;
					const { name, siteUrl } = deps.project(projectId);
					const matched = matchEvents(projectId, events, functions, {
						name,
						siteUrl,
						groupTypes: definitions.groupTypes ?? {},
						now: now(),
						uuid,
					});
					const { messages } = await queueable(projectId, matched, deps.spill, now());
					await sendAll(messages, deps.send);
				})().catch((error: unknown) => {
					console.error("events not matched to destinations", error);
				}),
			);
		},
	};
}
