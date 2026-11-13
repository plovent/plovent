/**
 * PostHog's executor tests (`nodejs/src/cdp/services/hog-executor.service.test.ts`
 * at `6e7cc9f`), for what a destination does: building inputs, running,
 * logging with secrets masked, `postHogCapture`, and `fetch` with its retries,
 * Standard Webhooks signing and non-failure status codes. Left out: tickets,
 * accounts, warehouse webhooks, email and push (workflow functions), AWS
 * SigV4, OAuth access tokens and the self-loop guard, which Plovent does not
 * serve. PostHog's tests answer from a server on localhost, which the URL
 * guard here refuses at any time (PostHog's only in production): they answer
 * from a stand-in for `fetch` instead.
 */

import { createHmac } from "node:crypto";
import { compileHog } from "@plovent/hog";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { HOG_EXAMPLES, HOG_FILTERS_EXAMPLES, HOG_INPUTS_EXAMPLES } from "./examples.fixture.ts";
import { type ExecutorDeps, executeFetch, executeStep, runInvocation } from "./executor.ts";
import { attemptFetch, FETCH_MAX_RESPONSE_BYTES } from "./fetch.ts";
import { EXTEND_OBJECT_KEY } from "./inputs.ts";
import type {
	FetchRequest,
	Invocation,
	InvocationGlobals,
	InvocationResult,
	RunnableFunction,
} from "./types.ts";

const NOW = Date.UTC(2025, 0, 1);

const cleanLogs = (logs: string[]): string[] =>
	logs.map((log) =>
		log.replace(/Function completed in \d+(\.\d+)?ms/, "Function completed in REPLACEDms"),
	);

function createHogFunction(
	fn: Partial<RunnableFunction> & Record<string, unknown>,
): RunnableFunction {
	return {
		id: "fn-1",
		project_id: "1",
		name: "Hog Function",
		type: "destination",
		template_id: null,
		bytecode: [],
		inputs_schema: [],
		inputs: {},
		encrypted_inputs: {},
		filters: null,
		mappings: null,
		masking: null,
		...fn,
	} as RunnableFunction;
}

/** PostHog's `createHogExecutionGlobals`, its keys in its order. */
function createGlobals(
	data: Record<string, Record<string, unknown> | undefined> = {},
): InvocationGlobals {
	return {
		groups: {},
		...data,
		person: {
			id: "uuid",
			name: "test",
			url: "http://localhost:8000/persons/1",
			properties: { email: "test@posthog.com", first_name: "Pumpkin" },
			...data.person,
		},
		project: { id: "1", name: "test", url: "http://localhost:8000/projects/1", ...data.project },
		event: {
			uuid: "uuid",
			event: "test",
			elements_chain: "",
			distinct_id: "distinct_id",
			url: "http://localhost:8000/events/1",
			properties: { $lib_version: "1.2.3" },
			timestamp: new Date(NOW).toISOString(),
			...data.event,
		},
	} as InvocationGlobals;
}

function createInvocation(
	fn: RunnableFunction,
	data: Record<string, Record<string, unknown> | undefined> = {},
): Invocation {
	const globals = createGlobals(data);
	globals.source = {
		name: fn.name ?? `Hog function: ${fn.id}`,
		url: `${globals.project.url}/pipeline/destinations/hog-${fn.id}/configuration/`,
	};
	return {
		id: "invocation-1",
		project_id: "1",
		function_id: fn.id,
		globals,
		timings: [],
		attempts: 0,
	};
}

type Answer = { status: number; body: string } | Error;

/** A stand-in for the platform's fetch, answering in turn and recording each request. */
function fetcher(...answers: Answer[]) {
	const requests: { url: string; init: RequestInit }[] = [];
	let call = 0;
	const fetch = vi.fn(async (url: string, init: RequestInit) => {
		requests.push({ url, init });
		const answer = answers[Math.min(call++, answers.length - 1)] ?? {
			status: 200,
			body: "Hello, world!",
		};
		if (answer instanceof Error) throw answer;
		return new Response(answer.body, { status: answer.status });
	});
	return { fetch, requests };
}

let clock = NOW;
const deps = (fetch: ExecutorDeps["fetch"] = fetcher().fetch): ExecutorDeps => ({
	fetch,
	now: () => clock,
	random: () => 0.5,
	uuid: () => "4f6c9f2a-5b1e-4f5b-9d3c-2a7e8c1d0b64",
	wait: async () => undefined,
});

beforeEach(() => {
	clock = NOW;
	vi.spyOn(Date, "now").mockReturnValue(NOW);
});

afterEach(() => {
	vi.restoreAllMocks();
});

describe("Hog Executor", () => {
	describe("general event processing", () => {
		const hogFunction = () =>
			createHogFunction({
				name: "Test hog function",
				...HOG_EXAMPLES.simple_fetch,
				...HOG_INPUTS_EXAMPLES.simple_fetch,
				...HOG_FILTERS_EXAMPLES.no_filters,
			});

		it("can execute an invocation", () => {
			const fn = hogFunction();
			const invocation = createInvocation(fn);
			const result = executeStep(fn, invocation, deps());
			expect(result).toEqual({
				capturedEvents: [],
				invocation: {
					...invocation,
					globals: { ...invocation.globals, inputs: expect.any(Object) },
					timings: [{ kind: "hog", duration_ms: expect.any(Number) }],
					vmState: expect.any(Object),
					fetch: expect.any(Object),
				},
				finished: false,
				logs: [],
				metrics: [],
			});
		});

		it("can handle null input values", () => {
			const fn = hogFunction();
			fn.inputs.debug = null;
			const result = executeStep(fn, createInvocation(fn), deps());
			expect(result.finished).toBe(false);
			expect(result.error).toBeUndefined();
		});

		const extendedHeaders = (
			headers: Record<string, unknown>,
			bytecode: Record<string, unknown>,
		) => {
			const fn = hogFunction();
			fn.inputs = {
				...fn.inputs,
				headers: { value: headers, templating: "hog", bytecode, order: 3 },
			};
			const invocation = createInvocation(fn);
			invocation.globals.event.timestamp = "2024-06-07T12:00:00.000Z";
			return executeStep(fn, invocation, deps());
		};
		const BODY =
			'{"event":{"uuid":"uuid","event":"test","elements_chain":"","distinct_id":"distinct_id","url":"http://localhost:8000/events/1","properties":{"$lib_version":"1.2.3"},"timestamp":"2024-06-07T12:00:00.000Z"},"groups":{},"nested":{"foo":"http://localhost:8000/events/1"},"person":{"id":"uuid","name":"test","url":"http://localhost:8000/persons/1","properties":{"email":"test@posthog.com","first_name":"Pumpkin"}},"event_url":"http://localhost:8000/events/1-test"}';

		it("can handle selecting entire object", () => {
			const result = extendedHeaders(
				{ [EXTEND_OBJECT_KEY]: "{person.properties}" },
				{ [EXTEND_OBJECT_KEY]: ["_H", 1, 32, "properties", 32, "person", 1, 2] },
			);
			expect(result.invocation.fetch).toEqual({
				body: BODY,
				headers: { email: "test@posthog.com", first_name: "Pumpkin" },
				method: "POST",
				url: "https://example.com/posthog-webhook",
			});
			expect(result.finished).toBe(false);
			expect(result.error).toBeUndefined();
		});

		it("can handle selecting entire object with overrides", () => {
			const result = extendedHeaders(
				{ [EXTEND_OBJECT_KEY]: "{person.properties}", email: "email-is-hidden" },
				{
					[EXTEND_OBJECT_KEY]: ["_H", 1, 32, "properties", 32, "person", 1, 2],
					email: ["_H", 1, 32, "email-is-hidden"],
				},
			);
			expect(result.invocation.fetch?.headers).toEqual({
				email: "email-is-hidden",
				first_name: "Pumpkin",
			});
		});

		it("collects and redacts secret values from the logs", () => {
			const fn = createHogFunction({
				...HOG_EXAMPLES.input_printer,
				...HOG_INPUTS_EXAMPLES.secret_inputs,
			});
			const result = executeStep(fn, createInvocation(fn), deps());
			expect(cleanLogs(result.logs.map((x) => x.message))).toEqual([
				"test",
				'{"nested":{"foo":"***REDACTED***","null":null,"bool":false}}',
				'{"foo":"***REDACTED***","null":null,"bool":false}',
				"substring: ***REDACTED***",
				'{"input_1":"test","secret_input_2":{"foo":"***REDACTED***","null":null,"bool":false},"secret_input_3":"***REDACTED***"}',
				"Function completed in REPLACEDms. Sync: 0ms. Mem: 0.17kb. Ops: 28. Event: 'http://localhost:8000/events/1'",
			]);
		});

		it("redacts secret values from the log when the inputs fail to build", () => {
			const fn = createHogFunction({
				...HOG_EXAMPLES.input_printer,
				...HOG_INPUTS_EXAMPLES.secret_inputs,
			});
			// An input whose template quotes a secret in its error, as dateDiff quotes its unit.
			fn.inputs = {
				...fn.inputs,
				input_1: {
					value: "{dateDiff('super secret', now(), now())}",
					bytecode: ["_H", 1, 32, "super secret", 2, "now", 0, 2, "now", 0, 2, "dateDiff", 3],
				},
			};
			const result = executeStep(fn, createInvocation(fn), deps());
			const messages = result.logs.map((x) => x.message);
			// The VM's error quotes the secret; what is logged and kept names only the input.
			expect(messages.join("\n")).not.toContain("super secret");
			expect(result.error).not.toContain("super secret");
			expect(messages).toEqual([
				"Error building inputs: Error: Could not execute bytecode for input field: input_1",
			]);
		});

		it("queues up an async function call", () => {
			const fn = hogFunction();
			const invocation = createInvocation(fn);
			invocation.globals.event.timestamp = "2024-06-07T12:00:00.000Z";
			const result = executeStep(fn, invocation, deps());
			expect(result.invocation.fetch).toMatchObject({
				url: "https://example.com/posthog-webhook",
				method: "POST",
				headers: { version: "v=1.2.3" },
			});
			expect(JSON.parse(result.invocation.fetch?.body as string)).toEqual(JSON.parse(BODY));
		});

		it("merges previousResult into execute() result", () => {
			const fn = hogFunction();
			const previous: Partial<InvocationResult> = {
				finished: false,
				logs: [{ level: "info", timestamp: NOW, message: "Prev log" }],
				metrics: [{ metric_kind: "other", metric_name: "fetch", count: 1 }],
				capturedEvents: [
					{
						timestamp: new Date(NOW).toISOString(),
						distinct_id: "did",
						event: "prev_event",
						properties: {},
					},
				],
				execResult: { foo: "bar" },
			};
			const result = executeStep(fn, createInvocation(fn), deps(), previous);
			expect(result.logs.map((l) => l.message)).toEqual(["Prev log"]);
			expect(result.metrics).toEqual(previous.metrics);
			expect(result.capturedEvents).toEqual(previous.capturedEvents);
			expect(result.execResult).toEqual({ foo: "bar" });
		});
	});

	describe("mappings", () => {
		it("rebuilds mapping inputs when an invocation arrives without inputs", () => {
			const fn = createHogFunction({
				hog: "return inputs.gclid",
				bytecode: compileHog("return inputs.gclid"),
				...HOG_FILTERS_EXAMPLES.no_filters,
				mappings: [
					{
						...HOG_FILTERS_EXAMPLES.no_filters,
						inputs: {
							gclid: {
								order: 0,
								value: "{person.properties.gclid ?? person.properties.$initial_gclid}",
								bytecode: compileHog(
									"return person.properties.gclid ?? person.properties.$initial_gclid",
								),
							},
						},
					},
				],
			});
			const invocation = createInvocation(fn, {
				person: {
					id: "uuid",
					name: "test",
					url: "http://localhost:8000/persons/1",
					properties: { email: "test@posthog.com", $initial_gclid: "INITIAL_TOKEN_ABC" },
				},
			});
			expect(invocation.globals.inputs).toBeUndefined();
			const result = executeStep(fn, invocation, deps());
			expect(result.error).toBeUndefined();
			expect(result.execResult).toBe("INITIAL_TOKEN_ABC");
		});
	});

	describe("slow functions", () => {
		it("limits the execution time and exits appropriately", () => {
			const fn = createHogFunction({
				...HOG_EXAMPLES.malicious_function,
				...HOG_INPUTS_EXAMPLES.simple_fetch,
				...HOG_FILTERS_EXAMPLES.no_filters,
			});
			const result = executeStep(fn, createInvocation(fn), deps());
			expect(result.error).toContain("Execution timed out after 0.55 seconds. Performed ");
			expect(result.logs.map((log) => log.message)).toEqual([
				...Array(24).fill("I AM FIBONACCI"),
				"Function exceeded maximum log entries. No more logs will be collected. Event: uuid",
				expect.stringContaining(
					"Error executing function on event uuid: HogVMException: Execution timed out after 0.55 seconds. Performed",
				),
			]);
		});
	});

	describe("result handling", () => {
		it("does not set execResult when the code returns nothing", () => {
			const fn = createHogFunction({
				bytecode: compileHog("return null"),
				...HOG_FILTERS_EXAMPLES.no_filters,
			});
			const result = executeStep(fn, createInvocation(fn), deps());
			expect(result.finished).toBe(true);
			expect(result.execResult).toBeUndefined();
			expect(cleanLogs(result.logs.map((x) => x.message))).toEqual([
				expect.stringMatching(
					/^Function completed in REPLACEDms\. Sync: 0ms\. Mem: [\d.]+kb\. Ops: \d+\. Event: 'http:\/\/localhost:8000\/events\/1'$/,
				),
			]);
		});

		it("sets execResult when VM returns an object synchronously", () => {
			const fn = createHogFunction({
				...HOG_EXAMPLES.simple_return_object,
				...HOG_FILTERS_EXAMPLES.no_filters,
			});
			const result = executeStep(fn, createInvocation(fn), deps());
			expect(result.finished).toBe(true);
			expect(result.execResult).toEqual({ status: "pending", priority: "high", ticket_number: 42 });
		});
	});

	describe("postHogCapture", () => {
		const fn = () =>
			createHogFunction({
				...HOG_EXAMPLES.posthog_capture,
				...HOG_INPUTS_EXAMPLES.simple_fetch,
				...HOG_FILTERS_EXAMPLES.no_filters,
			});

		it("captures events", () => {
			const result = executeStep(fn(), createInvocation(fn()), deps());
			expect(result.capturedEvents).toEqual([
				{
					distinct_id: "distinct_id",
					event: "test (copy)",
					properties: { $hog_function_execution_count: 1 },
					timestamp: "2025-01-01T00:00:00.000Z",
				},
			]);
		});

		it("falls back to person.id for distinct_id when event.distinct_id is empty", () => {
			const invocation = createInvocation(fn(), {
				event: { distinct_id: "" },
				person: {
					id: "person-uuid-123",
					name: "Batch Person",
					url: "u",
					properties: { email: "batch@posthog.com" },
				},
			});
			const result = executeStep(fn(), invocation, deps());
			expect(result.capturedEvents).toHaveLength(1);
			expect(result.capturedEvents[0]?.distinct_id).toBe("person-uuid-123");
		});

		it("allows events that have already used their postHogCapture a maximum of 10 times", () => {
			const invocation = createInvocation(fn(), {
				event: { properties: { $hog_function_execution_count: 9 } },
			});
			const result = executeStep(fn(), invocation, deps());
			expect(result.capturedEvents[0]?.properties).toEqual({ $hog_function_execution_count: 10 });
		});

		it("ignores events that have already used their postHogCapture 10 times", () => {
			const invocation = createInvocation(fn(), {
				event: { properties: { $hog_function_execution_count: 10 } },
			});
			const result = executeStep(fn(), invocation, deps());
			expect(result.capturedEvents).toEqual([]);
			expect(cleanLogs(result.logs.map((log) => log.message))).toEqual([
				"postHogCapture was called from an event that already executed this function 10 times previously. To prevent unbounded infinite loops, the event was not captured.",
				"Function completed in REPLACEDms. Sync: 0ms. Mem: 0.1kb. Ops: 15. Event: 'http://localhost:8000/events/1'",
			]);
		});
	});

	describe("executeFetch", () => {
		const hogFunction = () =>
			createHogFunction({
				name: "Test hog function",
				...HOG_EXAMPLES.simple_fetch,
				...HOG_INPUTS_EXAMPLES.simple_fetch,
				...HOG_FILTERS_EXAMPLES.no_filters,
			});

		/** A run suspended on its fetch, the fetch replaced with `request`. */
		function fetchInvocation(
			fn: RunnableFunction,
			request: Omit<FetchRequest, "headers"> & { headers?: Record<string, string> },
		) {
			const step = executeStep(fn, createInvocation(fn), deps());
			expect(step.invocation.fetch).toBeDefined();
			return { ...step.invocation, fetch: { headers: {}, ...request } };
		}

		it("completes successful fetch", async () => {
			const fn = hogFunction();
			const { fetch, requests } = fetcher({ status: 200, body: "Hello, world!" });
			const result = await executeFetch(
				fn,
				fetchInvocation(fn, { url: "https://example.com/test", method: "GET", body: "test body" }),
				deps(fetch),
			);
			expect(requests[0]?.init.method).toBe("GET");
			expect(requests[0]?.init.body).toBeUndefined();
			expect(result.finished).toBe(false);
			expect(result.error).toBeUndefined();
			expect(result.invocation.fetch).toBeUndefined();
			expect(result.retryAt).toBeUndefined();
			expect(result.invocation.attempts).toBe(0);
			expect(result.invocation.timings.slice(-1)).toEqual([
				{ kind: "async_function", duration_ms: expect.any(Number) },
			]);
			expect(result.invocation.vmState?.stack.slice(-1)).toEqual([
				{ status: 200, body: "Hello, world!" },
			]);
			expect(result.execResult).toEqual({ status: 200, body: "Hello, world!" });
		});

		it("reads a response to its limit and no further, however much is sent", async () => {
			// A receiver that never stops answering: each chunk 64 KiB of JSON's opening.
			let sent = 0;
			const endless = () =>
				new Response(
					new ReadableStream<Uint8Array>({
						pull(controller) {
							sent += 1;
							controller.enqueue(new Uint8Array(64 * 1024).fill(0x5b));
						},
					}),
					{ status: 200 },
				);
			const request = { url: "https://example.com/test", method: "POST", headers: {} };
			const read = await attemptFetch(
				async () => endless(),
				request,
				undefined,
				undefined,
				100_000,
			);
			expect(read).toMatchObject({ status: 200, error: null, cut: true });
			expect(read.text).toHaveLength(100_000);
			// Two chunks reach the limit; the stream is cancelled, not read to its end.
			expect(sent).toBeLessThan(8);
			// A whole answer within it is as it came.
			expect(
				await attemptFetch(async () => new Response("ok"), request, undefined, undefined, 2),
			).toMatchObject({ text: "ok" });
			expect(
				await attemptFetch(async () => new Response(null, { status: 204 }), request),
			).toMatchObject({ status: 204, text: "" });

			// The function resumes with what was read, as text, and its log says it was cut.
			const fn = hogFunction();
			const result = await executeFetch(
				fn,
				fetchInvocation(fn, { url: "https://example.com/test", method: "POST" }),
				deps(async () => endless()),
			);
			expect(result.error).toBeUndefined();
			const body = (result.execResult as { status: number; body: string }).body;
			expect(body).toHaveLength(FETCH_MAX_RESPONSE_BYTES);
			expect(result.logs.map((log) => `${log.level} ${log.message}`)).toEqual([
				`warn The response was longer than ${FETCH_MAX_RESPONSE_BYTES} bytes: read to there, and the rest left unread.`,
			]);
		});

		it("handles failure status and retries", async () => {
			const fn = hogFunction();
			const { fetch } = fetcher({ status: 500, body: "test server error body" });
			const invocation = fetchInvocation(fn, { url: "https://example.com/test", method: "GET" });
			const stackLength = invocation.vmState?.stack.length as number;
			let result = await executeFetch(fn, invocation, deps(fetch));
			expect(result.invocation.attempts).toBe(1);
			expect(result.logs.map((log) => log.message)).toEqual([
				"HTTP fetch failed on attempt 1 with status code 500. Retrying.",
			]);
			expect(new Date(result.retryAt as number).toISOString()).toBe("2025-01-01T00:00:01.500Z");
			expect(result.invocation.vmState?.stack.length).toBe(stackLength);

			result = await executeFetch(fn, result.invocation, deps(fetch));
			expect(result.invocation.attempts).toBe(2);
			expect(result.logs.map((log) => log.message)).toEqual([
				"HTTP fetch failed on attempt 2 with status code 500. Retrying.",
			]);
			expect(new Date(result.retryAt as number).toISOString()).toBe("2025-01-01T00:00:02.500Z");

			result = await executeFetch(fn, result.invocation, deps(fetch));
			expect(result.logs.map((log) => log.message)).toEqual([
				"HTTP fetch failed on attempt 3 with status code 500.",
			]);
			expect(result.invocation.attempts).toBe(0);
			expect(result.retryAt).toBeUndefined();
			expect(result.invocation.vmState?.stack.length).toBe(stackLength + 1);
			expect(result.invocation.vmState?.stack.slice(-1)[0]).toEqual({
				body: "test server error body",
				status: 500,
			});
		});

		it("sets result.error after retries are exhausted", async () => {
			const fn = hogFunction();
			const { fetch } = fetcher({ status: 500, body: "server error" });
			let result = await executeFetch(
				fn,
				fetchInvocation(fn, { url: "https://example.com/test", method: "GET" }),
				deps(fetch),
			);
			for (let attempt = 1; attempt < 3; attempt++) {
				expect(result.error).toBeUndefined();
				expect(result.invocation.attempts).toBe(attempt);
				expect(result.retryAt).toBeDefined();
				result = await executeFetch(fn, result.invocation, deps(fetch));
			}
			expect(result.error).toContain("HTTP fetch failed on attempt 3");
			expect(result.error).toContain("with status code 500");
			expect(result.retryAt).toBeUndefined();
		});

		describe("standard_webhooks", () => {
			const KEY = Buffer.from("MfKQ9r8GKYqrTwjUPD8ILPZIo2LaLaSw", "base64");
			const BODY = '{"test": 2432232314}';
			const SIGNING_REFS = {
				secret_input: "signing_secret",
				webhook_id: "4f6c9f2a-5b1e-4f5b-9d3c-2a7e8c1d0b64",
			};
			const expectedSignature = (webhookId: string, timestamp: string) =>
				`v1,${createHmac("sha256", KEY).update(`${webhookId}.${timestamp}.${BODY}`).digest("base64")}`;
			const signed = (fn: RunnableFunction) =>
				fetchInvocation(fn, {
					url: "https://example.com/",
					method: "POST",
					body: BODY,
					headers: { "Content-Type": "application/json" },
					standard_webhooks: SIGNING_REFS,
				});
			const withSecret = () => {
				const fn = hogFunction();
				fn.encrypted_inputs = {
					signing_secret: { value: "whsec_MfKQ9r8GKYqrTwjUPD8ILPZIo2LaLaSw" },
				};
				return fn;
			};
			const header = (init: RequestInit | undefined, name: string) =>
				(init?.headers as Record<string, string> | undefined)?.[name] as string;

			it("signs the request so the reference verification succeeds upstream", async () => {
				const fn = withSecret();
				const { fetch, requests } = fetcher({ status: 200, body: "ok" });
				const result = await executeFetch(fn, signed(fn), deps(fetch));
				expect(result.error).toBeUndefined();
				const init = requests[0]?.init;
				expect(header(init, "webhook-id")).toBe(SIGNING_REFS.webhook_id);
				expect(header(init, "webhook-timestamp")).toBe("1735689600");
				expect(header(init, "webhook-signature")).toBe(
					expectedSignature(SIGNING_REFS.webhook_id, "1735689600"),
				);
			});

			it("keeps webhook-id constant across retries while refreshing the timestamp and signature", async () => {
				const fn = withSecret();
				const { fetch, requests } = fetcher(
					{ status: 500, body: "first attempt fails" },
					{ status: 200, body: "ok" },
				);
				let result = await executeFetch(fn, signed(fn), deps(fetch));
				expect(result.invocation.attempts).toBe(1);
				clock = NOW + 6 * 60_000;
				result = await executeFetch(fn, result.invocation, deps(fetch));
				expect(result.error).toBeUndefined();
				const [first, second] = requests.map((request) => request.init);
				expect(header(first, "webhook-id")).toBe(header(second, "webhook-id"));
				expect([header(first, "webhook-timestamp"), header(second, "webhook-timestamp")]).toEqual([
					"1735689600",
					"1735689960",
				]);
				expect(header(first, "webhook-signature")).not.toBe(header(second, "webhook-signature"));
				expect(header(second, "webhook-signature")).toBe(
					expectedSignature(SIGNING_REFS.webhook_id, "1735689960"),
				);
			});

			it("errors loudly instead of sending an unsigned request when the secret input is missing", async () => {
				const fn = hogFunction();
				const { fetch } = fetcher({ status: 200, body: "ok" });
				const result = await executeFetch(fn, signed(fn), deps(fetch));
				expect(fetch).not.toHaveBeenCalled();
				expect(result.error).toContain("Standard Webhooks signing failed");
				expect(result.error).toContain("signing_secret");
			});
		});

		it("respects maxFetchRetries option to disable retries", async () => {
			const fn = hogFunction();
			const { fetch } = fetcher({ status: 500, body: "server error" });
			const result = await runInvocation(fn, createInvocation(fn), {
				...deps(fetch),
				maxFetchRetries: 0,
			});
			expect(result.finished).toBe(true);
			expect(result.error).toContain("HTTP fetch failed on attempt 1");
		});

		it("handles request errors", async () => {
			const fn = hogFunction();
			const { fetch } = fetcher(new TypeError("Invalid hostname"));
			const result = await executeFetch(
				fn,
				fetchInvocation(fn, { url: "http://non-existent-host-name", method: "GET" }),
				deps(fetch),
			);
			expect(new Date(result.retryAt as number).toISOString()).toBe("2025-01-01T00:00:01.500Z");
			expect(result.logs.map((log) => log.message)).toEqual([
				"HTTP fetch failed on attempt 1 with status code (none). Error: Invalid hostname. Retrying.",
			]);
		});

		it("handles security errors", async () => {
			const fn = hogFunction();
			const { fetch } = fetcher();
			const result = await executeFetch(
				fn,
				fetchInvocation(fn, { url: "http://localhost", method: "GET" }),
				deps(fetch),
			);
			expect(fetch).not.toHaveBeenCalled();
			expect(result.retryAt).toBeUndefined();
			expect(result.logs.map((log) => log.message)).toEqual([
				"HTTP fetch failed on attempt 1 with status code (none). Error: Hostname is not allowed.",
			]);
		});

		it("handles timeouts", async () => {
			const fn = hogFunction();
			const { fetch } = fetcher(new Error("The operation was aborted due to timeout"));
			const result = await executeFetch(
				fn,
				fetchInvocation(fn, { url: "https://example.com/test", method: "GET" }),
				deps(fetch),
			);
			expect(new Date(result.retryAt as number).toISOString()).toBe("2025-01-01T00:00:01.500Z");
			expect(result.logs.map((log) => log.message)).toEqual([
				"HTTP fetch failed on attempt 1 with status code (none). Error: The operation was aborted due to timeout. Retrying.",
			]);
		});

		it("handles ResponseContentLengthMismatchError", async () => {
			const fn = hogFunction();
			const error = new Error("Response body length does not match content-length header");
			error.name = "ResponseContentLengthMismatchError";
			const { fetch } = fetcher(error);
			const result = await executeFetch(
				fn,
				fetchInvocation(fn, { url: "https://example.com/test", method: "GET" }),
				deps(fetch),
			);
			expect(result.retryAt).toBeUndefined();
			expect(result.logs.map((log) => log.message)).toEqual([
				"HTTP fetch failed on attempt 1 with status code (none). Error: Response body length does not match content-length header.",
			]);
		});

		it("completes fetch with headers and with a body", async () => {
			const fn = hogFunction();
			const { fetch, requests } = fetcher({ status: 200, body: "Hello, world!" });
			await executeFetch(
				fn,
				fetchInvocation(fn, {
					url: "https://example.com/test",
					method: "POST",
					body: "test body",
					headers: { "X-Test": "test" },
				}),
				deps(fetch),
			);
			expect(requests[0]?.init.headers).toEqual({ "X-Test": "test" });
			expect(requests[0]?.init.body).toBe("test body");
			expect(requests[0]?.init.redirect).toBe("manual");
		});

		describe("with non_failure_status_codes", () => {
			const withCodes = (codes: (number | string)[]) => {
				const fn = hogFunction();
				fn.inputs_schema = [
					...fn.inputs_schema,
					{
						key: "non_failure_status_codes",
						type: "non_failure_status_codes",
						label: "Non-failure response codes",
						required: false,
					},
				];
				fn.inputs = { ...fn.inputs, non_failure_status_codes: { value: codes } };
				return fn;
			};
			const drain = async (fn: RunnableFunction, answer: { status: number; body: string }) => {
				const { fetch } = fetcher(answer);
				let result = await executeFetch(
					fn,
					fetchInvocation(fn, { url: "https://example.com/test", method: "GET" }),
					deps(fetch),
				);
				while (result.retryAt !== undefined)
					result = await executeFetch(fn, result.invocation, deps(fetch));
				return result;
			};

			it("treats matched non-retriable 4xx as success (exact match)", async () => {
				const result = await drain(withCodes([400]), { status: 400, body: "backdated consent" });
				expect(result.error).toBeUndefined();
				expect(result.invocation.vmState?.stack.slice(-1)[0]).toEqual({
					status: 400,
					body: "backdated consent",
				});
				expect(result.logs.map((l) => ({ level: l.level, message: l.message }))).toEqual([
					{ level: "info", message: expect.stringContaining("status code 400") },
				]);
			});

			it("treats matched 4xx as success via wildcard", async () => {
				const result = await drain(withCodes(["4xx"]), { status: 404, body: "not found" });
				expect(result.error).toBeUndefined();
				expect(result.invocation.vmState?.stack.slice(-1)[0]).toEqual({
					status: 404,
					body: "not found",
				});
			});

			it("does not match when ignore list does not cover the status", async () => {
				const result = await drain(withCodes([400, 403]), { status: 401, body: "unauthorized" });
				expect(result.error).toContain("status code 401");
				expect(result.logs[0]?.level).toBe("error");
			});

			it("still retries a retriable status that is in the ignore list, then succeeds without setting result.error", async () => {
				const fn = withCodes([500]);
				const { fetch } = fetcher({ status: 500, body: "server error" });
				let result = await executeFetch(
					fn,
					fetchInvocation(fn, { url: "https://example.com/test", method: "GET" }),
					deps(fetch),
				);
				expect(result.logs.every((l) => l.level === "info")).toBe(true);
				for (let attempt = 1; attempt < 3; attempt++) {
					expect(result.error).toBeUndefined();
					expect(result.retryAt).toBeDefined();
					expect(result.invocation.attempts).toBe(attempt);
					result = await executeFetch(fn, result.invocation, deps(fetch));
					expect(result.logs.every((l) => l.level === "info")).toBe(true);
				}
				expect(result.error).toBeUndefined();
				expect(result.retryAt).toBeUndefined();
				expect(result.invocation.vmState?.stack.slice(-1)[0]).toEqual({
					status: 500,
					body: "server error",
				});
			});

			it("mixed wildcard and number ignores both 4xx and the specific 5xx", async () => {
				expect(
					(await drain(withCodes(["4xx", 500]), { status: 404, body: "a" })).error,
				).toBeUndefined();
				expect(
					(await drain(withCodes(["4xx", 500]), { status: 500, body: "b" })).error,
				).toBeUndefined();
			});

			it("does not ignore a 502 when config is [4xx, 500]", async () => {
				const result = await drain(withCodes(["4xx", 500]), { status: 502, body: "bad gateway" });
				expect(result.error).toContain("status code 502");
			});

			it("does not affect successful responses", async () => {
				const result = await drain(withCodes(["4xx", 500]), { status: 200, body: "ok" });
				expect(result.error).toBeUndefined();
				expect(result.invocation.vmState?.stack.slice(-1)[0]).toEqual({ status: 200, body: "ok" });
			});

			it("is a no-op when ignore config is empty", async () => {
				const result = await drain(withCodes([]), { status: 400, body: "bad" });
				expect(result.error).toContain("status code 400");
			});
		});
	});

	describe("a whole run", () => {
		it("fetches, resumes with the response, and finishes", async () => {
			const fn = createHogFunction({
				...HOG_EXAMPLES.simple_fetch,
				...HOG_INPUTS_EXAMPLES.simple_fetch,
				...HOG_FILTERS_EXAMPLES.no_filters,
			});
			const { fetch } = fetcher({ status: 200, body: '{"ok":true}' });
			const result = await runInvocation(fn, createInvocation(fn), deps(fetch));
			expect(result.finished).toBe(true);
			expect(result.error).toBeUndefined();
			expect(result.metrics).toEqual([{ metric_kind: "other", metric_name: "fetch", count: 1 }]);
			expect(cleanLogs(result.logs.map((log) => log.message))).toEqual([
				'Fetch response:, {"status":200,"body":{"ok":true}}',
				expect.stringMatching(/^Function completed in REPLACEDms\./),
			]);
		});

		it("waits out a retry's backoff before trying again", async () => {
			const fn = createHogFunction({
				...HOG_EXAMPLES.simple_fetch,
				...HOG_INPUTS_EXAMPLES.simple_fetch,
				...HOG_FILTERS_EXAMPLES.no_filters,
			});
			const { fetch } = fetcher({ status: 503, body: "busy" }, { status: 200, body: "ok" });
			const waits: number[] = [];
			const result = await runInvocation(fn, createInvocation(fn), {
				...deps(fetch),
				wait: async (ms) => void waits.push(ms),
			});
			expect(waits).toEqual([1500]);
			expect(result.error).toBeUndefined();
			expect(result.logs[0]?.message).toBe(
				"HTTP fetch failed on attempt 1 with status code 503. Retrying.",
			);
		});
	});
});
