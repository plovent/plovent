/**
 * Running what ingest queued (`dispatch.ts`), as PostHog's CDP worker runs
 * a function's invocations: each project's batch first admitted, as
 * PostHog's invocation pipeline admits invocations (the watcher's state, a
 * disabled function's dropped; the masking counts, a masked one dropped),
 * then held to the function's delivery limits where it has them (Plovent's
 * own), then run, each with its inputs built from the function as it is
 * now, its secrets opened only here, its fetch retried as PostHog retries;
 * and what the runs logged, counted and cost reported to the project's
 * object.
 *
 * A project whose batch fails as a whole is retried by the queue, after a
 * wait that doubles (`retryDelaySeconds`); its masking counts each invocation
 * once, so one delivered again is answered as it was. A conversion an ad
 * platform could not take yet is retried by itself, after the same wait:
 * the rest of its batch, reported, is acknowledged. One
 * invocation's failure is that invocation's, logged and counted. A coding
 * agent's alert, whose start has no idempotency key at Claude Code or Devin,
 * is marked in the object as it is sent and not sent again on a retry.
 */

import {
	type ConsentRequiredRule,
	conversionPlatformOf,
	sendConversions,
} from "./conversions/index.ts";
import type { InvocationMessage, OutcomeMessage } from "./dispatch.ts";
import type { EmailSender } from "./email.ts";
import { type ExecutorDeps, runInvocation } from "./executor.ts";
import type { Fetcher } from "./fetch.ts";
import { filterFunction } from "./filtering.ts";
import { filterGlobals } from "./globals.ts";
import { openFormValues } from "./internal.ts";
import type { StoredHogFunction } from "./hogfunction.ts";
import { sanitizeLogMessage } from "./logs.ts";
import { allowedExecutions, maskHash, maskTtl } from "./masking.ts";
import type {
	DeliveryRefusal,
	DestinationsObject,
	InvocationKey,
	LogRow,
	MetricRow,
	Report,
} from "./object.ts";
import type { SecretBox } from "@plovent/secrets";
import type {
	CapturedEvent,
	DeliveryLimits,
	Inputs,
	Invocation,
	InvocationGlobals,
	InvocationResult,
	LogEntry,
	RunnableFunction,
} from "./types.ts";
import {
	AGENT_ALERT_EVENTS,
	AGENT_TEMPLATE_IDS,
	ALERT_DIAGNOSIS_RETRY_S,
	ALERT_DIAGNOSIS_WAIT_MS,
} from "./templates/agent-alerts.ts";
import { WatcherState } from "./watcher.ts";

/** A queue's message, as a consumer is handed it. */
export interface QueuedMessage {
	readonly body: unknown;
	/** How often it has been delivered, this time among them: Queues' `attempts`, 1 the first time. */
	readonly attempts?: number;
	ack(): void;
	retry(options?: { delaySeconds?: number }): void;
}

/**
 * Seconds before a message's next try: doubling from 30, at most 15 minutes,
 * so the consumer's 3 retries span three and a half minutes of a project's
 * objects not answering, where tries at once would all meet the same failure.
 */
export function retryDelaySeconds(attempts = 1): number {
	return Math.min(900, 30 * 2 ** Math.max(0, attempts - 1));
}

/**
 * An alert's AI diagnosis, as a coding agent's delivery of it waits for it
 * (API.md §5.22): `read` says whether there is more to wait for, and the
 * diagnosis as the API serves it; `later` queues deliveries anew, delayed.
 */
export interface AlertDiagnoses {
	read(
		project: string,
		issueId: string,
		alertAt: number,
	): Promise<{ settled: boolean; diagnosis: unknown }>;
	later(messages: InvocationMessage[], delaySeconds: number): Promise<void>;
}

export interface ConsumerDeps {
	/** Where a coding agent's alert reads its diagnosis; without it, the report goes without one. */
	diagnoses?: AlertDiagnoses;
	/** The project's functions that run, from the definitions copy. */
	functions(project: string): Promise<readonly StoredHogFunction[]>;
	/** What opens functions' secret inputs; null where the deployment has no key. */
	box: SecretBox | null;
	destinations(project: string): DestinationsObject;
	fetch: Fetcher;
	/** The deployment's Email Service binding and sender; without it, an email destination fails, saying so. */
	email?: EmailSender;
	/** Invocations too big to queue, put in R2 by ingest. */
	spilled?: { get(key: string): Promise<string | null>; delete(key: string): Promise<void> };
	/** Events functions captured with `postHogCapture`, to ingest into the project. */
	capture?: (project: string, events: CapturedEvent[]) => Promise<void>;
	/**
	 * Where an ad platform's verdict on an event goes (`conversions/`): the
	 * invocations it rejected, their events read back into them, kept with
	 * the deployment's dead letters to be queued again once the destination
	 * is fixed. Without it, they are logged and counted only. One that fails
	 * fails the batch, which the queue delivers again.
	 */
	deadLetter?: (project: string, messages: InvocationMessage[]) => Promise<void>;
	/**
	 * Where the project asks its visitors for consent, its `consent_required`
	 * (API.md §5.46): a server's conversion that says nothing of advertising,
	 * for a visitor with no answer kept, is held where they are asked
	 * (`consentOf`). Without it, the law's own map.
	 */
	consentRequired?: (project: string) => Promise<ConsentRequiredRule>;
	/** Runs in flight at once: a Worker opens six connections at a time. */
	concurrency?: number;
	now?: () => number;
	wait?: ExecutorDeps["wait"];
	random?: () => number;
	uuid?: () => string;
}

/** A function as the runtime reads it: its secret inputs opened. */
export async function runnableOf(
	fn: StoredHogFunction,
	project: string,
	box: SecretBox | null,
): Promise<RunnableFunction> {
	let secrets: Inputs = {};
	if (fn.encrypted_inputs) {
		if (!box)
			throw new Error(
				"The function's secret inputs cannot be read: the ENCRYPTION_KEY secret is not set.",
			);
		secrets = await box.open<Inputs>(fn.encrypted_inputs, fn.id);
	}
	return {
		id: fn.id,
		project_id: project,
		name: fn.name,
		type: fn.type,
		template_id: fn.template_id,
		bytecode: fn.bytecode ?? [],
		inputs_schema: fn.inputs_schema,
		inputs: fn.inputs,
		encrypted_inputs: secrets,
		filters: fn.filters,
		mappings: fn.mappings,
		masking: fn.masking,
	};
}

interface Prepared {
	message: InvocationMessage;
	fn: StoredHogFunction;
	globals: InvocationGlobals;
	mask?: { key: string; threshold: number | null };
}

/** A coding agent's template: what its run sends starts a session. */
const startsAgent = (item: Prepared) => AGENT_TEMPLATE_IDS.has(item.fn.template_id ?? "");

const keyOf = (item: Prepared): InvocationKey => ({
	functionId: item.fn.id,
	invocationId: item.message.id,
});

/**
 * Where a conversion an ad platform rejected is marked once it is kept with
 * the dead letters: apart from its sent mark, so the queue delivering its
 * batch again neither sends it nor keeps it dead a second time, while the
 * dead letters' own replay of it, once its destination is fixed, still sends.
 */
const deadKeyOf = (item: Prepared): InvocationKey => ({
	functionId: item.fn.id,
	invocationId: `${item.message.id}:dead`,
});

/** Runs `work` over `items`, `limit` at a time. */
async function pool<T>(
	items: readonly T[],
	limit: number,
	work: (item: T) => Promise<void>,
): Promise<void> {
	let next = 0;
	await Promise.all(
		Array.from({ length: Math.min(limit, items.length) }, async () => {
			for (let index = next++; index < items.length; index = next++) await work(items[index] as T);
		}),
	);
}

function logRows(fnId: string, instanceId: string, logs: readonly LogEntry[]): LogRow[] {
	return logs.map((log) => ({
		functionId: fnId,
		instanceId,
		timestamp: log.timestamp,
		level: log.level,
		message: log.message,
	}));
}

/** A function's delivery limits, where it has any. */
const limitsOf = (fn: StoredHogFunction): DeliveryLimits | null =>
	fn.delivery_limits &&
	(fn.delivery_limits.per_day !== null || fn.delivery_limits.per_subject !== null)
		? fn.delivery_limits
		: null;

/** What a function's log says of a delivery its limits held back, as PostHog's workflows say theirs. */
function heldBack(item: Prepared, refusal: DeliveryRefusal): string {
	const limits = limitsOf(item.fn) as DeliveryLimits;
	const limit =
		refusal === "per_day"
			? `${limits.per_day} a day`
			: `${limits.per_subject?.count} per subject every ${limits.per_subject?.period_hours} hours`;
	return `Invocation dropped by the function's delivery limit (${limit}) for [Subject:${item.globals.event.distinct_id}] on [Event:${item.globals.event.uuid}]`;
}

/**
 * Whether a delivery waits for its alert's diagnosis: a coding agent's, of
 * the site's own code, whose code reports it (one made before it did keeps
 * the code it was made with, and is not held for what it would not send).
 */
function waitsForDiagnosis(item: Pick<Prepared, "fn" | "globals">): boolean {
	const properties = item.globals.event.properties as Record<string, unknown>;
	return (
		AGENT_TEMPLATE_IDS.has(item.fn.template_id ?? "") &&
		item.fn.hog.includes("props.diagnosis") &&
		AGENT_ALERT_EVENTS.has(item.globals.event.event) &&
		properties.first_party === true &&
		typeof properties.issue_id === "string" &&
		properties.diagnosis === undefined
	);
}

/**
 * Coding agents' deliveries with their alerts' diagnoses (API.md §5.22): each
 * carries the diagnosis once it is settled, or once a minute from its alert
 * has passed, as it then is; until then it is queued anew, delayed, and left
 * out of this run. A read that fails, or a queue that refuses, sends the
 * delivery as it is: a diagnosis never holds an alert back for good.
 */
async function withDiagnoses(
	project: string,
	items: Prepared[],
	deps: ConsumerDeps,
	now: () => number,
	deferred: Set<InvocationMessage>,
): Promise<Prepared[]> {
	const diagnoses = deps.diagnoses;
	if (!diagnoses || !items.some(waitsForDiagnosis)) return items;
	const later: Prepared[] = [];
	const ready: Prepared[] = [];
	const read = new Map<Prepared, unknown>();
	await Promise.all(
		items.map(async (item) => {
			if (!waitsForDiagnosis(item)) {
				ready.push(item);
				return;
			}
			const properties = item.globals.event.properties as Record<string, unknown>;
			const made = Date.parse(item.globals.event.timestamp);
			const alertAt = Number.isNaN(made) ? now() : made;
			const answer = await diagnoses
				.read(project, properties.issue_id as string, alertAt)
				.catch((error: unknown) => {
					console.error("an alert's diagnosis not read", error);
					return null;
				});
			read.set(item, answer?.diagnosis ?? null);
			if (answer && !answer.settled && now() - alertAt < ALERT_DIAGNOSIS_WAIT_MS) later.push(item);
			else ready.push(item);
		}),
	);
	if (later.length > 0) {
		const queued = await diagnoses
			.later(
				later.map((item) => item.message),
				ALERT_DIAGNOSIS_RETRY_S,
			)
			.then(
				() => true,
				(error: unknown) => {
					console.error("an alert's delivery not queued to wait for its diagnosis", error);
					return false;
				},
			);
		if (queued) for (const item of later) deferred.add(item.message);
		else ready.push(...later);
	}
	// In the order they came, each waiting one with its diagnosis.
	return items
		.filter((item) => ready.includes(item))
		.map((item) =>
			read.has(item)
				? {
						...item,
						globals: {
							...item.globals,
							event: {
								...item.globals.event,
								properties: {
									...item.globals.event.properties,
									diagnosis: read.get(item) ?? null,
								},
							},
						},
					}
				: item,
		);
}

/**
 * The batch's conversions destinations (`conversions/`), each destination's
 * events sent together by its platform's sender, each event's outcome
 * logged and counted as a run's would be: sent, a success; skipped for
 * consent, filtered; dropped or rejected, a failure. Which finished (to be
 * marked as sent), which the platform rejected (for the dead letters), and
 * which wait to be sent again.
 */
async function sendAllConversions(
	project: string,
	items: readonly Prepared[],
	deps: ConsumerDeps,
	now: () => number,
	report: Report,
	count: (functionId: string, kind: MetricRow["kind"], name: string, n?: number) => void,
): Promise<{ finished: Prepared[]; rejected: Prepared[]; retry: Prepared[] }> {
	const finished: Prepared[] = [];
	const rejected: Prepared[] = [];
	const retry: Prepared[] = [];
	const byFunction = new Map<string, Prepared[]>();
	for (const item of items)
		byFunction.set(item.fn.id, [...(byFunction.get(item.fn.id) ?? []), item]);
	// Where the project asks, read once for its batch; unread, the law's own map decides.
	const consentRequired =
		items.length > 0 && deps.consentRequired
			? await deps.consentRequired(project).catch(() => null)
			: null;
	for (const [functionId, batch] of byFunction) {
		const fn = (batch[0] as Prepared).fn;
		const log = (item: Prepared, level: LogRow["level"], message: string) =>
			report.logs.push({
				functionId,
				instanceId: item.message.id,
				timestamp: now(),
				level,
				message: sanitizeLogMessage([message]),
			});
		const started = now();
		let run: Awaited<ReturnType<typeof sendConversions>>;
		try {
			const runnable = await runnableOf(fn, project, deps.box);
			run = await sendConversions(
				runnable,
				batch.map((item) => item.globals),
				{ fetch: deps.fetch, now, consentRequired },
			);
		} catch (error) {
			const why = error instanceof Error ? error.message : String(error);
			for (const item of batch) log(item, "error", `Conversion not sent, to be sent again: ${why}`);
			retry.push(...batch);
			continue;
		}
		if (run.sent.length > 0) count(functionId, "fetch", "fetch", run.sent.length);
		for (const [index, item] of batch.entries()) {
			const outcome = run.outcomes[index];
			const event = `[Event:${item.globals.event.uuid}]`;
			if (!outcome || outcome.kind === "retry") {
				log(
					item,
					"warn",
					`Conversion ${event} not sent yet: ${outcome?.reason ?? "unknown"}. It goes again.`,
				);
				retry.push(item);
				continue;
			}
			if (outcome.kind === "sent") {
				count(functionId, "success", "succeeded");
				log(
					item,
					"info",
					`Conversion ${event} sent as ${outcome.name}, dedupe key ${outcome.key}.`,
				);
				for (const warning of outcome.warnings ?? [])
					log(item, "warn", `The platform warned: ${warning}`);
				finished.push(item);
			} else if (outcome.kind === "skipped") {
				count(functionId, "other", "filtered");
				log(item, "info", `Conversion ${event} not sent: ${outcome.reason}.`);
				finished.push(item);
			} else if (outcome.kind === "dropped") {
				count(functionId, "failure", "failed");
				log(item, "error", `Conversion ${event} dropped: ${outcome.reason}.`);
				finished.push(item);
			} else {
				count(functionId, "failure", "failed");
				log(
					item,
					"error",
					`Conversion ${event} rejected, kept with the dead letters: ${outcome.reason}`,
				);
				rejected.push(item);
			}
		}
		report.results.push({
			functionId,
			finished: true,
			timings: [{ kind: "async_function", duration_ms: now() - started }],
		});
	}
	return { finished, rejected, retry };
}

/**
 * One project's messages: admitted, run and reported. Answers those that go
 * again by themselves, the rest of the batch done with: conversions an ad
 * platform could not take yet (a refused credential, a limit, an outage),
 * and rejected ones the dead letters could not keep. Throws where the batch
 * as a whole is to be delivered again.
 */
async function consumeProject(
	project: string,
	messages: readonly QueuedMessage[],
	deps: ConsumerDeps,
): Promise<ReadonlySet<InvocationMessage>> {
	const now = deps.now ?? Date.now;
	const report: Report = { results: [], logs: [], metrics: [] };
	const count = (functionId: string, kind: MetricRow["kind"], name: string, n = 1) =>
		report.metrics.push({ functionId, kind, name, count: n, timestamp: now() });

	const invocations: InvocationMessage[] = [];
	/** Those the queue delivers again: what an earlier delivery sent of them is not sent twice. */
	const again = new Set<InvocationMessage>();
	for (const { body, attempts } of messages) {
		const message = body as InvocationMessage | OutcomeMessage;
		if (message.kind === "outcome") {
			report.logs.push(...message.logs);
			report.metrics.push(...message.metrics);
		} else {
			invocations.push(message);
			if ((attempts ?? 1) > 1) again.add(message);
		}
	}
	/**
	 * What is asked of what was sent before it runs, and marked as it is sent:
	 * a coding agent's alert, whose start would be a second session; one told
	 * once, or kept dead and queued again; and any the queue delivers again.
	 */
	const runsOnce = (item: Prepared) =>
		startsAgent(item) ||
		item.message.once === true ||
		item.message.replayed !== undefined ||
		again.has(item.message);

	const functions = new Map((await deps.functions(project)).map((fn) => [fn.id, fn]));
	const loaded: Prepared[] = [];
	const deferred = new Set<InvocationMessage>();
	const masks = new Map<
		string,
		{
			functionId: string;
			hash: string;
			ttl: number;
			increment: number;
			threshold: number | null;
			/** Its invocations' ids, in order: counted once each, however often the queue delivers them. */
			invocations: string[];
		}
	>();
	const queued = new Set<string>();
	for (const message of invocations) {
		// Deleted or turned off since it was matched: nothing to run.
		const fn = functions.get(message.function_id);
		if (!fn) {
			// Said of one kept dead and queued again, which waited hours or days to be run.
			if (message.replayed) {
				console.warn(
					"a destination's dead message is dropped: its function is deleted or off",
					project,
					message.function_id,
					message.id,
				);
				count(message.function_id, "other", "dropped");
				report.logs.push({
					functionId: message.function_id,
					instanceId: message.id,
					timestamp: now(),
					level: "warn",
					message:
						"Kept after its retries ran out and queued again: its function has since been deleted or turned off, so it was not sent.",
				});
			}
			continue;
		}
		// The same invocation twice in a batch (a notice handed on twice, a dead one queued again twice): run once.
		const invocationKey = `${fn.id}\u0000${message.id}`;
		if (queued.has(invocationKey)) continue;
		queued.add(invocationKey);
		let globals = message.globals;
		if (!globals && message.spilled) {
			const kept = await deps.spilled?.get(message.spilled);
			if (kept) globals = JSON.parse(kept) as InvocationGlobals;
		}
		if (!globals) {
			count(fn.id, "failure", "failed");
			report.logs.push({
				functionId: fn.id,
				instanceId: message.id,
				timestamp: now(),
				level: "error",
				message: "The event this invocation was for could not be read back, so it was not sent.",
			});
			continue;
		}
		// What people wrote in a form waits sealed (`sealFormValues`): opened here, in memory alone.
		try {
			const properties = await openFormValues(
				deps.box,
				project,
				globals.event.event,
				globals.event.properties,
			);
			if (properties !== globals.event.properties)
				globals = { ...globals, event: { ...globals.event, properties } };
		} catch (error) {
			count(fn.id, "failure", "failed");
			report.logs.push({
				functionId: fn.id,
				instanceId: message.id,
				timestamp: now(),
				level: "error",
				message: `What the form's submission holds could not be opened, so it was not sent: ${error instanceof Error ? error.message : "error"}`,
			});
			continue;
		}
		loaded.push({ message, fn, globals });
	}
	// Agents' alerts that wait for their diagnoses are queued anew: not admitted, nor counted, yet.
	const prepared = await withDiagnoses(project, loaded, deps, now, deferred);
	for (const item of prepared) {
		const { fn, globals } = item;
		if (fn.masking) {
			const hash = maskHash(fn.masking, globals as unknown as Record<string, unknown>);
			if (hash !== null) {
				const key = `${fn.id}:${hash}`;
				const mask = masks.get(key) ?? {
					functionId: fn.id,
					hash,
					ttl: maskTtl(fn.masking),
					increment: 0,
					threshold: fn.masking.threshold,
					invocations: [],
				};
				mask.increment++;
				mask.invocations.push(item.message.id);
				masks.set(key, mask);
				item.mask = { key, threshold: fn.masking.threshold };
			}
		}
	}

	const object = deps.destinations(project);
	const asked = [...masks.entries()];
	const admitted =
		prepared.length > 0
			? await object.admit({
					states: [...new Set(prepared.map((item) => item.fn.id))],
					masks: asked.map(([, mask]) => ({
						functionId: mask.functionId,
						hash: mask.hash,
						ttl: mask.ttl,
						increment: mask.increment,
						threshold: mask.threshold,
						invocations: mask.invocations,
					})),
				})
			: { states: {}, counts: [] };
	const allowance = new Map(
		asked.map(([key, mask], index) => [
			key,
			allowedExecutions(admitted.counts[index] ?? 0, mask.increment, mask.threshold),
		]),
	);
	// Each invocation's own answer, where the object gives one: the same on every delivery of
	// its batch, so one counted and not yet sent is not masked by its own count on a retry.
	const answered = new Map<string, boolean>();
	for (const [index, [key, mask]] of asked.entries()) {
		const given = admitted.allowed?.[index];
		if (given?.length !== mask.invocations.length) continue;
		for (const [k, id] of mask.invocations.entries())
			answered.set(`${key}:${id}`, given[k] === true);
	}

	const admittedRuns: Prepared[] = [];
	for (const item of prepared) {
		const state = admitted.states[item.fn.id]?.state ?? WatcherState.healthy;
		if (state === WatcherState.disabled) {
			count(item.fn.id, "failure", "disabled_permanently");
			continue;
		}
		if (item.mask) {
			const answer = answered.get(`${item.mask.key}:${item.message.id}`);
			const left = allowance.get(item.mask.key) ?? 0;
			if (answer === undefined ? left <= 0 : !answer) {
				count(item.fn.id, "other", "masked");
				continue;
			}
			allowance.set(item.mask.key, left - 1);
		}
		admittedRuns.push(item);
	}

	// Sent before, in a batch the queue delivers again (its report failed after its runs)
	// or one kept dead and queued again: not sent again. A coding agent's alert is asked
	// on its first delivery too, for its start would be a second session.
	const once = admittedRuns.filter(runsOnce);
	const resent = new Set<Prepared>();
	if (once.length > 0) {
		// A conversion kept dead on an earlier delivery of this batch is asked too: it waits there.
		const kept = once.filter(
			(item) =>
				item.message.replayed === undefined &&
				conversionPlatformOf(item.fn.template_id) !== undefined,
		);
		const sent = await object.sent([...once.map(keyOf), ...kept.map(deadKeyOf)]);
		const dead = new Set(kept.filter((_, index) => sent[once.length + index]));
		for (const [index, item] of once.entries()) {
			if (!sent[index] && !dead.has(item)) continue;
			resent.add(item);
			report.logs.push({
				functionId: item.fn.id,
				instanceId: item.message.id,
				timestamp: now(),
				level: "info",
				message: dead.has(item)
					? "Kept with the dead letters on an earlier delivery of its batch, so not sent again: it is queued again from there."
					: item.message.replayed
						? "Sent before, so not sent again: it was kept after its retries ran out and queued again."
						: "Sent before, so not sent again: the queue delivered its batch a second time.",
			});
		}
	}

	// Delivery limits, where a function has them: reserved in its object, which no two
	// consumers share at once, each invocation once however often the queue retries it.
	const limited = admittedRuns.filter((item) => !resent.has(item) && limitsOf(item.fn) !== null);
	const refused = new Set<Prepared>();
	if (limited.length > 0) {
		const { refusals } = await object.reserve(
			limited.map((item) => ({
				functionId: item.fn.id,
				invocationId: item.message.id,
				subject: item.globals.event.distinct_id,
				limits: limitsOf(item.fn) as DeliveryLimits,
			})),
		);
		for (const [index, item] of limited.entries()) {
			const refusal = refusals[index] ?? null;
			if (refusal === null) continue;
			refused.add(item);
			count(item.fn.id, "failure", "rate_limited");
			report.logs.push({
				functionId: item.fn.id,
				instanceId: item.message.id,
				timestamp: now(),
				level: "warn",
				message: heldBack(item, refusal),
			});
		}
	}
	const admittedNow = admittedRuns.filter((item) => !refused.has(item) && !resent.has(item));
	for (const item of admittedNow) count(item.fn.id, "other", "triggered");
	// An ad platform's conversions are sent together, by Plovent's own sender; the rest run their Hog.
	const conversions = admittedNow.filter(
		(item) => conversionPlatformOf(item.fn.template_id) !== undefined,
	);
	const runs = admittedNow.filter((item) => !conversions.includes(item));

	const captured: CapturedEvent[] = [];
	/** Runs that sent and were not marked as they did, and those of them that captured events. */
	const unmarked: Prepared[] = [];
	const capturing = new Set<Prepared>();
	const executor: ExecutorDeps = {
		fetch: deps.fetch,
		...(deps.email ? { email: deps.email } : {}),
		...(deps.now ? { now: deps.now } : {}),
		...(deps.wait ? { wait: deps.wait } : {}),
		...(deps.random ? { random: deps.random } : {}),
		...(deps.uuid ? { uuid: deps.uuid } : {}),
	};
	await pool(runs, deps.concurrency ?? 6, async (item) => {
		const { message, fn, globals } = item;
		const invocation: Invocation = {
			id: message.id,
			project_id: project,
			function_id: fn.id,
			globals,
			timings: [],
			attempts: 0,
		};
		let result: InvocationResult;
		try {
			const runnable = await runnableOf(fn, project, deps.box);
			const mapping = message.mapping === undefined ? undefined : fn.mappings?.[message.mapping];
			// A mapping that is no longer there: every matching mapping's inputs, as PostHog resolves them.
			result = await runInvocation(
				runnable,
				invocation,
				executor,
				mapping ? (mapping.inputs ?? {}) : undefined,
			);
		} catch (error) {
			result = {
				invocation,
				finished: true,
				error: error instanceof Error ? error.message : String(error),
				logs: [
					{
						level: "error",
						timestamp: now(),
						message: sanitizeLogMessage([
							`Error executing function: ${error instanceof Error ? error.message : String(error)}`,
						]),
					},
				],
				metrics: [],
				capturedEvents: [],
			};
		}
		// Marked as it is sent, not with the report: the report failing is what has the
		// queue deliver the batch again. A mark that fails leaves the batch as before.
		// A first delivery's other runs are marked only should the batch fail, below; and
		// one that captured events once they are ingested, being run again for them if not.
		if (result.finished && !result.error) {
			if (result.capturedEvents.length > 0) capturing.add(item);
			if (runsOnce(item) && !capturing.has(item))
				await object
					.markSent([keyOf(item)])
					.catch((error: unknown) =>
						console.error(
							"invocation sent, not marked",
							error instanceof Error ? error.message : error,
						),
					);
			else unmarked.push(item);
		}
		report.logs.push(...logRows(fn.id, message.id, result.logs));
		for (const metric of result.metrics)
			count(fn.id, metric.metric_kind, metric.metric_name, metric.count);
		if (result.finished || result.error)
			count(fn.id, result.error ? "failure" : "success", result.error ? "failed" : "succeeded");
		report.results.push({
			functionId: fn.id,
			finished: result.finished,
			timings: result.invocation.timings,
		});
		captured.push(...result.capturedEvents);
	});

	// Conversions to ad platforms: each destination's events of this batch, sent together.
	const conversionRun = await sendAllConversions(project, conversions, deps, now, report, count);
	for (const item of conversionRun.finished) {
		if (runsOnce(item))
			await object
				.markSent([keyOf(item)])
				.catch((error: unknown) =>
					console.error(
						"conversion sent, not marked",
						error instanceof Error ? error.message : error,
					),
				);
		else unmarked.push(item);
	}
	const sendAgain = [...conversionRun.retry];
	if (conversionRun.rejected.length > 0 && deps.deadLetter) {
		try {
			await deps.deadLetter(
				project,
				conversionRun.rejected.map(({ message, globals }) => {
					const { spilled: _spilled, ...rest } = message;
					return { ...rest, globals };
				}),
			);
			// Marked kept, so the batch delivered again does not send and keep them a second time.
			await object
				.markSent(conversionRun.rejected.map(deadKeyOf))
				.catch((error: unknown) =>
					console.error(
						"rejected conversions kept, not marked",
						error instanceof Error ? error.message : error,
					),
				);
		} catch (error) {
			console.error(
				"rejected conversions not kept: they go again",
				error instanceof Error ? error.message : error,
			);
			sendAgain.push(...conversionRun.rejected);
		}
	}

	const mark = (sent: Prepared[]) =>
		sent.length === 0
			? undefined
			: object
					.markSent(sent.map(keyOf))
					.catch((failed: unknown) =>
						console.error(
							"invocations sent, not marked",
							failed instanceof Error ? failed.message : failed,
						),
					);
	let ingested = false;
	try {
		if (captured.length > 0 && deps.capture) await deps.capture(project, captured);
		ingested = true;
		// Those that waited for their events to be ingested, of what is marked as it is sent.
		await mark(unmarked.filter(runsOnce));
		if (report.results.length > 0 || report.logs.length > 0 || report.metrics.length > 0)
			await object.report(report);
	} catch (error) {
		// The queue delivers the batch again for this: what it sent is marked first, so that
		// delivery, which asks, does not send it twice. Not a run whose captured events were
		// not ingested, which is run again for them; and unmarked where the object cannot be
		// reached, which leaves those runs at least once, as before.
		await mark(ingested ? unmarked : unmarked.filter((item) => !capturing.has(item)));
		throw error;
	}
	// Conversions a platform could not take yet go again, and they alone: the batch is reported,
	// so what finished is acknowledged, and what matching counted (the outcome messages) and
	// every other run's rows are never written a second time for one conversion's wait. What
	// the batch sent is marked all the same, should the queue deliver any of it again.
	const waiting = new Set(sendAgain.map((item) => item.message));
	if (waiting.size > 0) await mark(unmarked);
	for (const message of invocations) {
		// One queued anew to wait for its diagnosis reads its event there again, as one sent again does.
		if (message.spilled && !deferred.has(message) && !waiting.has(message))
			await deps.spilled?.delete(message.spilled).catch(() => undefined);
	}
	return waiting;
}

/**
 * A batch from the queue, by project: each project's acknowledged once
 * reported, but for the messages that go again by themselves
 * (`consumeProject`), or retried whole where it failed as a whole.
 */
export async function consume(
	messages: readonly QueuedMessage[],
	deps: ConsumerDeps,
): Promise<void> {
	const byProject = new Map<string, QueuedMessage[]>();
	for (const message of messages) {
		const project = (message.body as { project?: unknown } | null)?.project;
		if (typeof project !== "string") {
			// Not ours to read: dropped rather than retried forever.
			message.ack();
			continue;
		}
		byProject.set(project, [...(byProject.get(project) ?? []), message]);
	}
	await Promise.all(
		[...byProject].map(async ([project, batch]) => {
			try {
				const waiting = await consumeProject(project, batch, deps);
				for (const message of batch) {
					if (waiting.has(message.body as InvocationMessage))
						message.retry({ delaySeconds: retryDelaySeconds(message.attempts) });
					else message.ack();
				}
			} catch (error) {
				console.error(
					"destination invocations not run",
					error instanceof Error ? error.message : error,
				);
				for (const message of batch) {
					message.retry({ delaySeconds: retryDelaySeconds(message.attempts) });
				}
			}
		}),
	);
}

export interface TestLog {
	level: string;
	timestamp: string;
	message: string;
}

export interface TestOutcome {
	result: null;
	status: "success" | "error" | "skipped";
	errors: string[];
	logs: TestLog[];
}

/**
 * A test invocation (`POST /hog_functions/{id}/invocations`, PostHog's
 * `postFunctionInvocation`): the function's filters run against the globals,
 * and where they match, the function runs, its `fetch` mocked unless asked
 * for real.
 */
export async function testInvocation(
	fn: RunnableFunction & { name: string | null },
	globals: InvocationGlobals,
	options: {
		mock: boolean;
		fetch: Fetcher;
		/** Where a real run's emails go: the deployment's Email Service, where it has one. */
		email?: EmailSender;
		invocationId: string;
		now?: () => number;
		uuid?: () => string;
		wait?: ExecutorDeps["wait"];
	},
): Promise<TestOutcome> {
	const now = options.now ?? Date.now;
	const logs: LogEntry[] = [];
	const errors: string[] = [];
	const source = {
		name: fn.name ?? `Hog function: ${fn.id}`,
		url: `${globals.project.url}/functions/${fn.id}/configuration/`,
	};
	const forFilters = filterGlobals(globals);
	const passes = (filters: RunnableFunction["filters"] | undefined) => {
		const result = filterFunction(filters, forFilters, now);
		if (result.metrics.some((metric) => metric.metric_name === "filtered")) {
			logs.push({
				level: "info",
				timestamp: now(),
				message: "Mapping trigger not matching filters was ignored.",
			});
		}
		logs.push(...result.logs);
		return result.match;
	};
	const runs: (Inputs | undefined)[] = [];
	if (passes(fn.filters)) {
		if (!fn.mappings) runs.push(undefined);
		else
			for (const mapping of fn.mappings)
				if (passes(mapping.filters)) runs.push(mapping.inputs ?? {});
	}
	for (const additional of runs) {
		const invocation: Invocation = {
			id: options.invocationId,
			project_id: fn.project_id,
			function_id: fn.id,
			globals: { ...globals, source },
			timings: [],
			attempts: 0,
		};
		const result = await runInvocation(
			fn,
			invocation,
			{
				fetch: options.fetch,
				mockFetch: options.mock,
				...(options.email ? { email: options.email } : {}),
				now,
				...(options.uuid ? { uuid: options.uuid } : {}),
				...(options.wait ? { wait: options.wait } : {}),
			},
			additional,
		);
		logs.push(...result.logs);
		if (result.error) errors.push(String(result.error));
	}
	return {
		result: null,
		status: errors.length > 0 ? "error" : runs.length === 0 ? "skipped" : "success",
		errors,
		logs: logs.map((log) => ({
			level: log.level,
			timestamp: new Date(log.timestamp).toISOString(),
			message: log.message,
		})),
	};
}
