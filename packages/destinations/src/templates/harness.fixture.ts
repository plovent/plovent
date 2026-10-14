/**
 * PostHog's two ways of testing a template, for porting their tests
 * (at `6e7cc9f`, MIT):
 *
 * - `HogTemplateTest`, its Python templates' `BaseHogFunctionTemplateTest`
 *   (`posthog/cdp/templates/helpers.py`): the inputs as given, a `fetch`
 *   that answers at once (`{status: 200, body: {}}` unless told otherwise),
 *   and the calls kept as `[url, options]`.
 * - `TemplateTester`, its Node templates' harness
 *   (`nodejs/src/cdp/templates/test/test-helpers.ts`): the inputs compiled
 *   with their defaults, run by the executor, a fetch's response given by
 *   `invokeFetchResponse`.
 */

import { compileHog, exec, HOG_EXTERNAL } from "@plovent/hog";
import { vi } from "vitest";
import { executeStep } from "../executor.ts";
import type {
	GlobalsWithInputs,
	HogFunctionTemplate,
	Inputs,
	Invocation,
	InvocationResult,
	LogEntry,
	RunnableFunction,
} from "../types.ts";
import { compileDestinationCode } from "../validation.ts";

type Globals = {
	event?: Record<string, unknown>;
	person?: Record<string, unknown>;
	source?: Record<string, unknown>;
};

export class HogTemplateTest {
	readonly template: HogFunctionTemplate;
	readonly compiledHog: unknown[];
	fetchResponses: Record<string, { status: number; body: unknown }> = {};
	mockFetch = vi.fn(
		(url: string, ..._args: unknown[]) => this.fetchResponses[url] ?? { status: 200, body: {} },
	);
	mockPrint = vi.fn((..._args: unknown[]) => undefined);
	mockPostHogCapture = vi.fn((..._args: unknown[]) => undefined);

	constructor(template: HogFunctionTemplate) {
		this.template = template;
		this.compiledHog = compileDestinationCode(template.code);
	}

	createHogGlobals(globals?: Globals): Record<string, unknown> {
		const data: Record<string, Record<string, unknown>> = {
			event: {
				uuid: "event-id",
				event: "event-name",
				name: "event-name",
				distinct_id: "distinct-id",
				properties: { $current_url: "https://example.com" },
				timestamp: "2024-01-01T00:00:00Z",
				elements_chain: "",
			},
			person: { id: "person-id", properties: { email: "example@posthog.com" } },
			source: { url: "https://us.posthog.com/hog_functions/1234" },
		};
		if (globals?.event) Object.assign(data.event as object, globals.event);
		if (globals?.person) Object.assign(data.person as object, globals.person);
		return data;
	}

	/** Runs the code, throwing where it throws, as PostHog's `execute_bytecode` raises. */
	runFunction(
		inputs: Record<string, unknown>,
		globals?: Globals,
		functions: NonNullable<Parameters<typeof exec>[1]>["functions"] = {},
	): ReturnType<typeof exec> {
		this.mockFetch.mockClear();
		this.mockPrint.mockClear();
		const all = { ...this.createHogGlobals(globals), inputs };
		const result = exec(this.compiledHog, {
			globals: all,
			external: HOG_EXTERNAL,
			functions: {
				fetch: this.mockFetch,
				print: this.mockPrint,
				postHogCapture: this.mockPostHogCapture,
				...functions,
			},
		});
		if (result.error) throw result.error;
		return result;
	}

	getMockFetchCalls(): unknown[][] {
		return this.mockFetch.mock.calls;
	}

	getMockPrintCalls(): unknown[][] {
		return this.mockPrint.mock.calls;
	}

	getMockPostHogCaptureCalls(): unknown[][] {
		return this.mockPostHogCapture.mock.calls;
	}
}

/** A value's strings compiled as Node's template tests compile them (`compileObject`). */
function compileObject(value: unknown): unknown {
	if (Array.isArray(value)) return value.map(compileObject);
	if (value !== null && typeof value === "object") {
		return Object.fromEntries(
			Object.entries(value).map(([key, item]) => [key, compileObject(item)]),
		);
	}
	if (typeof value === "string") return compileHog(`return f'${value}'`);
	return value;
}

export class TemplateTester {
	readonly template: HogFunctionTemplate;
	readonly bytecode: unknown[];

	constructor(template: HogFunctionTemplate) {
		this.template = template;
		this.bytecode = compileHog(template.code);
	}

	createGlobals(globals: Globals = {}): GlobalsWithInputs {
		return {
			...globals,
			inputs: {},
			project: { id: "1", name: "project-name", url: "https://us.posthog.com/projects/1" },
			event: {
				uuid: "event-id",
				event: "event-name",
				distinct_id: "distinct-id",
				properties: {
					$current_url: "https://example.com",
					...(globals.event?.properties as object),
				},
				timestamp: "2024-01-01T00:00:00Z",
				elements_chain: "",
				url: "https://us.posthog.com/projects/1/events/1234",
				...globals.event,
			},
			person: {
				id: "person-id",
				name: "person-name",
				properties: { email: "example@posthog.com", ...(globals.person?.properties as object) },
				url: "https://us.posthog.com/projects/1/persons/1234",
				...globals.person,
			},
			source: {
				url: "https://us.posthog.com/hog_functions/1234",
				name: "hog-function-name",
				...globals.source,
			},
		} as GlobalsWithInputs;
	}

	/** The template's defaults and the given inputs, compiled (`compileInputs`). */
	compileInputs(inputs: Record<string, unknown>): Inputs {
		const defaults = Object.fromEntries(
			this.template.inputs_schema
				.filter((item) => item.default !== undefined)
				.map((item) => [item.key, item.default]),
		);
		const all = { ...defaults, ...inputs };
		return Object.fromEntries(
			Object.entries(all).map(([key, value]) => {
				const schema = this.template.inputs_schema.find((item) => item.key === key);
				return [
					key,
					{ value, bytecode: schema?.templating === false ? value : compileObject(value) },
				];
			}),
		);
	}

	runnable(inputs: Record<string, unknown>): RunnableFunction {
		return {
			id: "hog-function-id",
			project_id: "1",
			name: this.template.name,
			type: "destination",
			template_id: this.template.id,
			bytecode: this.bytecode,
			inputs_schema: this.template.inputs_schema,
			inputs: this.compileInputs(inputs),
			encrypted_inputs: {},
			filters: this.template.filters ?? null,
			mappings: null,
			masking: null,
		};
	}

	invoke(inputs: Record<string, unknown>, globals?: Globals): InvocationResult {
		const fn = this.runnable(inputs);
		const { inputs: _inputs, ...withoutInputs } = this.createGlobals(globals);
		const invocation: Invocation = {
			id: "invocation-id",
			project_id: "1",
			function_id: fn.id,
			globals: withoutInputs,
			timings: [],
			attempts: 0,
		};
		const result = executeStep(fn, invocation, { uuid: () => crypto.randomUUID() });
		result.logs = this.logsForSnapshot(result.logs);
		(result as InvocationResult & { fn?: RunnableFunction }).fn = fn;
		return result;
	}

	/** Resumes a run suspended on its fetch with the given response. */
	invokeFetchResponse(
		previous: InvocationResult,
		response: { status: number; body: unknown },
	): InvocationResult {
		const fn = (previous as InvocationResult & { fn?: RunnableFunction }).fn as RunnableFunction;
		const { fetch: _fetch, ...invocation } = previous.invocation;
		const state = structuredClone(invocation.vmState);
		state?.stack.push(response);
		const result = executeStep(fn, { ...invocation, ...(state ? { vmState: state } : {}) }, {});
		result.logs = this.logsForSnapshot(result.logs);
		(result as InvocationResult & { fn?: RunnableFunction }).fn = fn;
		return result;
	}

	logsForSnapshot(logs: LogEntry[]): LogEntry[] {
		return logs.map((log) =>
			log.message.includes("Function completed in")
				? { ...log, message: "Function completed in [REPLACED]" }
				: log,
		);
	}
}
