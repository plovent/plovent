/**
 * Running a destination for one event, after PostHog's executor
 * (`nodejs/src/cdp/services/hog-executor.service.ts` and
 * `hog-executor-async.service.ts` at `6e7cc9f`): build the inputs, run the
 * bytecode, keep its `print`s as logs, and when it suspends on `fetch`,
 * make the request and resume it with the response; on `sendEmail`, send
 * the email through the deployment's Email Service (`email.ts`) and resume
 * it with `{success}`, as PostHog's email consumer does.
 *
 * One difference: PostHog's worker makes one fetch per dequeue and queues the
 * run again for the next, retries included, without honouring the backoff.
 * Here a run's fetches are all made in one go, a retry after its backoff.
 */

import { convertHogToJS, exec, HOG_EXTERNAL, OPS_PER_TIMEOUT_MS } from "@plovent/hog";
import { composeEmail, type EmailSender, emailFailure, emailRequest } from "./email.ts";
import {
	attemptFetch,
	backoffMs,
	type Fetcher,
	fetchErrorDetail,
	fetchRequest,
	FETCH_MAX_RESPONSE_BYTES,
	FETCH_RETRIES,
	inputValue,
	isNonFailureStatus,
	isRetriable,
	signStandardWebhooks,
	standardWebhooksKey,
} from "./fetch.ts";
import { filterFunction } from "./filtering.ts";
import { filterGlobals } from "./globals.ts";
import { globalsWithInputs } from "./inputs.ts";
import {
	addLogTo,
	configuredSensitiveValues,
	credentialKeysMasked,
	redactSensitiveValues,
	sanitizeLogMessage,
	sensitiveValues,
} from "./logs.ts";
import type {
	AppMetric,
	CapturedEvent,
	GlobalsWithInputs,
	Inputs,
	Invocation,
	InvocationResult,
	LogEntry,
	RunnableFunction,
} from "./types.ts";

/** PostHog's `CDP_WATCHER_HOG_COST_TIMING_UPPER_MS`: one run's budget. */
export const HOG_TIMEOUT_MS = 550;
export const MAX_ASYNC_STEPS = 5;
export const MAX_HOG_LOGS = 25;

export interface ExecutorDeps {
	fetch: Fetcher;
	now?: () => number;
	/** Waits out a fetch's backoff. */
	wait?: (ms: number) => Promise<void>;
	random?: () => number;
	uuid?: () => string;
	timeoutMs?: number;
	maxFetchRetries?: number;
	/**
	 * A test invocation's: `fetch` answers at once, `{status: 200, body: {}}`,
	 * and `sendEmail` `{success: true}`, each logging what it was asked, as
	 * PostHog's mocks do (`fetch-handler.ts`, `send-email.ts`).
	 */
	mockFetch?: boolean;
	/** The deployment's Email Service binding and sender. Without it, `sendEmail` fails, saying so. */
	email?: EmailSender;
}

function formatNumber(value: number): string {
	return Number(value.toPrecision(2)).toString();
}

function emptyResult(
	invocation: Invocation,
	previous: Partial<InvocationResult> = {},
): InvocationResult {
	const { fetch: _fetch, email: _email, ...rest } = invocation;
	return {
		finished: true,
		logs: [...(previous.logs ?? [])],
		metrics: [...(previous.metrics ?? [])],
		capturedEvents: previous.capturedEvents ?? [],
		...(previous.error !== undefined ? { error: previous.error } : {}),
		...(previous.execResult !== undefined ? { execResult: previous.execResult } : {}),
		invocation: { ...rest, timings: [...invocation.timings] },
	};
}

/**
 * One step of a run: from the start, or from where it suspended, to its end
 * or its next `fetch` (`HogExecutorService.execute`).
 */
export function executeStep(
	fn: RunnableFunction,
	invocation: Invocation,
	deps: Pick<ExecutorDeps, "now" | "uuid" | "timeoutMs" | "mockFetch">,
	previous: Partial<InvocationResult> = {},
	additionalInputs?: Inputs,
): InvocationResult {
	const now = deps.now ?? Date.now;
	const result = emptyResult(invocation, previous);
	const addLog = addLogTo(result.logs, now);
	let secrets = configuredSensitiveValues(fn.inputs_schema, fn.inputs, fn.encrypted_inputs);
	try {
		let globals: GlobalsWithInputs;
		try {
			globals = invocation.globals.inputs
				? (invocation.globals as GlobalsWithInputs)
				: globalsWithInputs(
						fn,
						invocation.globals,
						additionalInputs ?? mappingInputs(fn, invocation),
					);
		} catch (error) {
			addLog("error", sanitizeLogMessage([`Error building inputs: ${error}`], secrets));
			throw error;
		}
		result.invocation.globals = globals;
		secrets = [...secrets, ...sensitiveValues(fn.inputs_schema, globals.inputs)];
		const eventId = globals.event?.uuid || "Unknown event";

		let execResult: ReturnType<typeof exec>;
		try {
			let hogLogs = 0;
			const started = now();
			execResult = exec(invocation.vmState ?? fn.bytecode, {
				globals,
				timeout: deps.timeoutMs ?? HOG_TIMEOUT_MS,
				maxAsyncSteps: MAX_ASYNC_STEPS,
				asyncFunctions: deps.mockFetch
					? {}
					: { fetch: async () => undefined, sendEmail: async () => undefined },
				external: HOG_EXTERNAL,
				functions: {
					print: (...args: unknown[]) => {
						hogLogs++;
						if (hogLogs === MAX_HOG_LOGS) {
							addLog(
								"warn",
								`Function exceeded maximum log entries. No more logs will be collected. Event: ${eventId}`,
							);
						}
						if (hogLogs >= MAX_HOG_LOGS) return;
						result.logs.push({
							level: "info",
							timestamp: now(),
							message: sanitizeLogMessage(args, secrets),
						});
					},
					postHogCapture: (event: Record<string, unknown>) =>
						capture(event, globals, result, addLog, now),
					...(deps.mockFetch
						? {
								fetch: (...args: unknown[]) => {
									addLog(
										"info",
										sanitizeLogMessage(
											["Async function 'fetch' was mocked with arguments:"],
											secrets,
										),
									);
									addLog(
										"info",
										sanitizeLogMessage(
											[
												`fetch('${String(args[0])}', ${JSON.stringify(args[1], credentialKeysMasked, 2)})`,
											],
											secrets,
										),
									);
									return { status: 200, body: {} };
								},
								sendEmail: (...args: unknown[]) => {
									addLog("info", "Async function 'sendEmail' was mocked with arguments:");
									addLog("info", `sendEmail(${JSON.stringify(args[0], null, 2)})`);
									return { success: true };
								},
							}
						: {}),
				},
			});
			// A Worker's clock stands still while code runs: the ops are the measure there.
			const ops = execResult.state?.ops ?? 0;
			const hogMs = Math.max(
				now() - started,
				(ops - (invocation.vmState?.ops ?? 0)) / OPS_PER_TIMEOUT_MS,
			);
			result.invocation.timings.push({ kind: "hog", duration_ms: hogMs });
			if (execResult.error) throw execResult.error;
			if (execResult.finished && Boolean(execResult.result)) {
				result.execResult = convertHogToJS(execResult.result);
			}
		} catch (error) {
			addLog(
				"error",
				sanitizeLogMessage([`Error executing function on event ${eventId}: ${error}`], secrets),
			);
			throw error;
		}

		result.finished = execResult.finished;
		if (execResult.state) result.invocation.vmState = execResult.state;
		else delete result.invocation.vmState;
		if (!execResult.finished) {
			if (!execResult.state) throw new Error("State should be provided for async function");
			const name = execResult.asyncFunctionName;
			if (name === "fetch") {
				const args = (execResult.asyncFunctionArgs ?? []).map((arg) => convertHogToJS(arg));
				result.invocation.fetch = fetchRequest(args, deps.uuid ?? (() => crypto.randomUUID()));
			} else if (name === "sendEmail") {
				const [arg] = (execResult.asyncFunctionArgs ?? []).map((one) => convertHogToJS(one));
				result.invocation.email = emailRequest(arg);
			} else if (name) {
				throw new Error(`Unknown async function '${name}'`);
			} else {
				addLog("warn", "Function was not finished but also had no async function to execute.");
			}
		} else {
			const total = result.invocation.timings.reduce((sum, timing) => sum + timing.duration_ms, 0);
			const messages = [`Function completed in ${formatNumber(total)}ms.`];
			const state = execResult.state;
			if (state) {
				messages.push(`Sync: ${formatNumber(state.syncDuration)}ms.`);
				messages.push(`Mem: ${formatNumber(state.maxMemUsed / 1024)}kb.`);
				messages.push(`Ops: ${state.ops}.`);
				messages.push(`Event: '${globals.event.url}'`);
			}
			addLog("debug", messages.join(" "));
		}
	} catch (error) {
		const message = error instanceof Error ? error.message : String(error);
		result.error = redactSensitiveValues(message, secrets);
		result.finished = true;
	}
	return result;
}

/**
 * A mapping destination's inputs, where an invocation arrives without its
 * inputs or its mapping: every matching mapping's, merged
 * (`resolveMappingInputs`).
 */
function mappingInputs(fn: RunnableFunction, invocation: Invocation): Inputs | undefined {
	if (!fn.mappings?.length) return undefined;
	const globals = filterGlobals(invocation.globals);
	let merged: Inputs | undefined;
	for (const mapping of fn.mappings) {
		if (!mapping.inputs) continue;
		if (filterFunction(mapping.filters, globals).match) merged = { ...merged, ...mapping.inputs };
	}
	return merged;
}

/** `postHogCapture({event, distinct_id?, properties})`: one event a run, ten hops at most. */
function capture(
	event: Record<string, unknown>,
	globals: GlobalsWithInputs,
	result: InvocationResult,
	addLog: (level: "warn", message: string) => void,
	now: () => number,
): void {
	const distinctId = event.distinct_id || globals.event?.distinct_id || globals.person?.id;
	const properties = { ...(event.properties as Record<string, unknown> | undefined) };
	if (typeof event.event !== "string") {
		throw new Error("[HogFunction] - postHogCapture call missing 'event' property");
	}
	if (!distinctId)
		throw new Error("[HogFunction] - postHogCapture call missing 'distinct_id' property");
	if (result.capturedEvents.length > 0) {
		throw new Error(
			"postHogCapture was called more than once. Only one call is allowed per function",
		);
	}
	if (globals.event) {
		const given = globals.event.properties?.$hog_function_execution_count;
		const count = typeof given === "number" ? given : 0;
		if (count > 9) {
			addLog(
				"warn",
				"postHogCapture was called from an event that already executed this function 10 times previously. To prevent unbounded infinite loops, the event was not captured.",
			);
			return;
		}
		properties.$hog_function_execution_count = count + 1;
	}
	const captured: CapturedEvent = {
		event: event.event,
		distinct_id: String(distinctId),
		properties,
		timestamp: new Date(now()).toISOString(),
	};
	result.capturedEvents.push(captured);
}

/**
 * The fetch a run suspended on (`executeFetch`): made, and its response put
 * where the run resumes, or a retry scheduled.
 */
export async function executeFetch(
	fn: RunnableFunction,
	invocation: Invocation,
	deps: ExecutorDeps,
): Promise<InvocationResult> {
	const request = invocation.fetch;
	if (!request) throw new Error("Bad invocation");
	const now = deps.now ?? Date.now;
	const result = emptyResult(invocation);
	result.finished = false;
	const addLog = addLogTo(result.logs, now);
	const method = request.method.toUpperCase();
	let headers = request.headers ?? {};

	if (request.standard_webhooks) {
		const key = standardWebhooksKey(
			inputValue(fn, request.standard_webhooks.secret_input),
			request.standard_webhooks.secret_input,
		);
		if (!key.ok) {
			addLog("error", key.error);
			result.error = key.error;
			result.finished = true;
			return result;
		}
		headers = await signStandardWebhooks({
			webhookId: request.standard_webhooks.webhook_id,
			body: request.body ?? "",
			headers,
			key: key.key,
			now: now(),
		});
	}

	const body = method !== "GET" && method !== "HEAD" && request.body ? request.body : undefined;
	const fetched = await attemptFetch(deps.fetch, {
		url: request.url,
		method,
		headers,
		...(body ? { body } : {}),
	});
	result.invocation.timings.push({ kind: "async_function", duration_ms: fetched.durationMs });
	result.invocation.attempts = invocation.attempts + 1;
	const attempts = result.invocation.attempts;
	if (fetched.cut) {
		addLog(
			"warn",
			`The response was longer than ${FETCH_MAX_RESPONSE_BYTES} bytes: read to there, and the rest left unread.`,
		);
	}

	if (fetched.status === null || fetched.status >= 400) {
		const schema = fn.inputs_schema.find((item) => item.type === "non_failure_status_codes");
		const nonFailure = isNonFailureStatus(
			fetched.status,
			schema ? fn.inputs[schema.key]?.value : undefined,
		);
		const willRetry =
			request.retry !== false &&
			isRetriable(fetched.status, fetched.error) &&
			attempts < (deps.maxFetchRetries ?? FETCH_RETRIES);
		let message = `HTTP fetch failed on attempt ${attempts} with status code ${fetched.status ?? "(none)"}.`;
		if (fetched.error) message += ` Error: ${fetchErrorDetail(fetched.error)}.`;
		if (willRetry) message += " Retrying.";
		addLog(nonFailure ? "info" : "error", message);
		if (willRetry) {
			result.invocation.fetch = request;
			result.retryAt = now() + backoffMs(attempts, deps.random);
			return result;
		}
		if (!nonFailure) result.error = message;
	}

	result.invocation.attempts = 0;
	let parsed: unknown = fetched.text ?? undefined;
	if (typeof parsed === "string") {
		try {
			parsed = JSON.parse(parsed);
		} catch {
			// Not JSON: the text as it came.
		}
	}
	const response = {
		status: fetched.status ?? 500,
		body:
			parsed ??
			(fetched.error ? `${fetched.error.name}: ${fetchErrorDetail(fetched.error)}` : undefined),
	};
	const state = result.invocation.vmState;
	if (!state) throw new Error("A fetch with no run to resume");
	state.stack.push(response);
	result.execResult = response;
	result.metrics.push({ metric_kind: "other", metric_name: "fetch", count: 1 });
	return result;
}

/**
 * The email a run suspended on: composed from what it asked and the
 * deployment's sender, held to the destination's own recipients, sent, and
 * `{success}` put where the run resumes, or a retry scheduled. An email
 * that cannot be sent — email off, a recipient the destination does not
 * name — resumes it with `{success: false, error}`, which the template
 * throws, as PostHog's does.
 */
export async function executeEmail(
	fn: RunnableFunction,
	invocation: Invocation,
	deps: Pick<ExecutorDeps, "email" | "now" | "random" | "maxFetchRetries">,
): Promise<InvocationResult> {
	const request = invocation.email;
	if (!request) throw new Error("Bad invocation");
	const now = deps.now ?? Date.now;
	const result = emptyResult(invocation);
	result.finished = false;
	const addLog = addLogTo(result.logs, now);
	const state = result.invocation.vmState;
	if (!state) throw new Error("An email with no run to resume");

	let response: { success: boolean; error?: string };
	const composed = composeEmail(fn, request, deps.email ?? null);
	if ("error" in composed) {
		addLog("error", composed.error);
		response = { success: false, error: composed.error };
	} else {
		const started = now();
		const attempts = invocation.attempts + 1;
		let failed: unknown;
		try {
			const sent = await (deps.email as EmailSender).send(composed.message);
			const many = composed.recipients === 1 ? "1 recipient" : `${composed.recipients} recipients`;
			addLog("info", `Email sent to ${many}, message ${sent.messageId}.`);
		} catch (error) {
			failed = error ?? new Error("The Email Service refused the email.");
		}
		result.invocation.timings.push({ kind: "async_function", duration_ms: now() - started });
		if (failed === undefined) {
			response = { success: true };
		} else {
			const failure = emailFailure(failed);
			const willRetry = failure.retriable && attempts < (deps.maxFetchRetries ?? FETCH_RETRIES);
			addLog(
				"error",
				`Email failed on attempt ${attempts}: ${failure.detail}.${willRetry ? " Retrying." : ""}`,
			);
			if (willRetry) {
				result.invocation.attempts = attempts;
				result.invocation.email = request;
				result.retryAt = now() + backoffMs(attempts, deps.random);
				return result;
			}
			response = { success: false, error: failure.detail };
		}
	}
	result.invocation.attempts = 0;
	state.stack.push(response);
	result.execResult = response;
	return result;
}

/**
 * A run from start to end: steps and fetches until it finishes
 * (`executeWithAsyncFunctions`). Logs and metrics are every step's.
 */
export async function runInvocation(
	fn: RunnableFunction,
	invocation: Invocation,
	deps: ExecutorDeps,
	additionalInputs?: Inputs,
): Promise<InvocationResult> {
	const now = deps.now ?? Date.now;
	const wait =
		deps.wait ?? ((ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms)));
	const logs: LogEntry[] = [];
	const metrics: AppMetric[] = [];
	let result: InvocationResult | null = null;
	while (!result || !result.finished) {
		const next: Invocation = result?.invocation ?? invocation;
		if (next.fetch || next.email) {
			if (result?.retryAt !== undefined) await wait(Math.max(0, result.retryAt - now()));
			// What the run captured before its fetch or email is still its own after it.
			const captured = result?.capturedEvents ?? [];
			result = next.fetch ? await executeFetch(fn, next, deps) : await executeEmail(fn, next, deps);
			result.capturedEvents = captured;
		} else {
			const { metrics: _metrics, logs: _logs, retryAt: _retryAt, ...previous } = result ?? {};
			result = executeStep(fn, next, deps, previous, additionalInputs);
		}
		logs.push(...result.logs);
		metrics.push(...result.metrics);
	}
	result.logs = logs;
	result.metrics = metrics;
	return result;
}
