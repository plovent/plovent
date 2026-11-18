/**
 * What a destination is and what running one reads and writes, after
 * PostHog's CDP types (`nodejs/src/cdp/types.ts` at `6e7cc9f`): a hog
 * function of type `destination`, run on events, or `internal_destination`,
 * run on the internal events Plovent emits; its inputs and filters, the
 * globals its code reads, and an invocation's logs and metrics.
 */

import type { Bytecode, VMState } from "@plovent/hog";
import type { EmailRequest } from "./email.ts";

/** One input's definition, PostHog's `inputs_schema` item. */
export interface InputSchema {
	key: string;
	type: string;
	label?: string;
	description?: string;
	required?: boolean;
	default?: unknown;
	secret?: boolean;
	hidden?: boolean;
	choices?: { value: string; label: string }[];
	/** How a value is rendered: Hog templates (`true`, `"hog"`), Liquid, or as written (`false`). */
	templating?: boolean | "hog" | "liquid";
	searchable?: boolean;
	integration?: string;
	integration_key?: string;
	integration_field?: string;
	requires_field?: string;
	requiredScopes?: string;
}

/** One input's value, with its compiled template where it has one. */
export interface FunctionInput {
	value?: unknown;
	templating?: "hog" | "liquid";
	/** The value's strings compiled to Hog, in the value's own shape. */
	bytecode?: unknown;
	/** Inputs render in this order; an input may read one rendered before it. */
	order?: number;
}

export type Inputs = Record<string, FunctionInput | null | undefined>;

export interface FilterEvent {
	id: string | null;
	name?: string;
	type?: "events";
	order?: number;
	properties?: unknown[];
}

export interface FilterAction {
	id: string | number;
	name?: string;
	type?: "actions";
	order?: number;
	properties?: unknown[];
}

export interface HogFunctionFilters {
	/** What triggers it: events, an internal destination's internal events, or person updates. */
	source?: "events" | "internal-events" | "person-updates";
	events?: FilterEvent[];
	actions?: FilterAction[];
	properties?: unknown[];
	filter_test_accounts?: boolean;
	/** The filters compiled to Hog, which match only by returning `true`. */
	bytecode?: Bytecode | null;
	bytecode_error?: string;
	/** The runtime contract the bytecode was compiled against (`filter-globals.json`). */
	bytecode_contract?: string;
}

export interface Mapping {
	name?: string;
	inputs_schema?: InputSchema[];
	inputs?: Inputs;
	filters?: HogFunctionFilters;
	disabled?: boolean;
}

export interface Masking {
	/** Seconds a hash is remembered, 60 to 86,400. */
	ttl: number;
	/** Every Nth invocation per hash runs; without one, the first per window. */
	threshold: number | null;
	/** A Hog template, e.g. `{person.id}`. */
	hash: string;
	bytecode: Bytecode;
}

/**
 * How many deliveries a function makes, Plovent's own: any destination may
 * set them. A delivery is an invocation let run; one a limit holds back is
 * dropped, logged and counted `rate_limited`, as PostHog's workflows count
 * theirs. PostHog's own rate limit is the platform's, the same for every
 * function, and only watched for hog functions.
 */
export interface DeliveryLimits {
	/** Deliveries in any 24 hours, 1 to 10,000; none where null. */
	per_day: number | null;
	/**
	 * Deliveries per subject, the event's `distinct_id` (a person's, or an
	 * error tracking event's issue), in any `period_hours`, 1 to 168.
	 */
	per_subject: { count: number; period_hours: number } | null;
}

/** A function as the runtime reads it: secret inputs decrypted, alongside the rest. */
export interface RunnableFunction {
	id: string;
	project_id: string;
	name: string | null;
	type: "destination" | "internal_destination";
	template_id: string | null;
	bytecode: Bytecode;
	inputs_schema: InputSchema[];
	inputs: Inputs;
	encrypted_inputs: Inputs;
	filters: HogFunctionFilters | null;
	mappings: Mapping[] | null;
	masking: Masking | null;
}

export interface GroupGlobals {
	/** The group's key. */
	id: string;
	type: string;
	index: number;
	url: string;
	properties: Record<string, unknown>;
}

export interface PersonGlobals {
	id: string;
	properties: Record<string, unknown>;
	/** Its display name: email, name or username, else the distinct id. */
	name: string;
	url: string;
}

/** What a function's code reads, PostHog's `HogFunctionInvocationGlobals`. */
export interface InvocationGlobals {
	project: { id: string; name: string; url: string };
	source?: { name: string; url: string };
	event: {
		uuid: string;
		event: string;
		distinct_id: string;
		properties: Record<string, unknown>;
		elements_chain: string;
		/** ISO 8601. */
		timestamp: string;
		captured_at?: string | null;
		url: string;
	};
	person?: PersonGlobals;
	groups?: Record<string, GroupGlobals>;
}

export interface GlobalsWithInputs extends InvocationGlobals {
	inputs: Record<string, unknown>;
}

export type LogLevel = "debug" | "info" | "warn" | "error";

export interface LogEntry {
	level: LogLevel;
	/** Epoch ms. */
	timestamp: number;
	message: string;
}

export type MetricKind = "success" | "failure" | "other" | "fetch" | "billing";

export interface AppMetric {
	metric_kind: MetricKind;
	metric_name:
		| "succeeded"
		| "failed"
		| "triggered"
		| "filtered"
		| "filtering_failed"
		| "masked"
		| "fetch"
		| "inputs_failed"
		| "disabled_permanently"
		| "rate_limited"
		| "billable_invocation";
	count: number;
	/** The invocation, where the metric is one invocation's. */
	instance_id?: string;
}

/** A `fetch(…)` a function made, as its handler checked and recorded it. */
export interface FetchRequest {
	url: string;
	method: string;
	body?: string;
	headers: Record<string, string>;
	standard_webhooks?: { secret_input: string; webhook_id: string };
	/**
	 * Plovent's `'retry': false`: sent once, a failure not tried again, for an
	 * endpoint that would act twice on a repeat, such as one starting an
	 * agent's session. PostHog's fetch takes no such option, and retries.
	 */
	retry?: false;
}

export interface Timing {
	kind: "hog" | "async_function";
	duration_ms: number;
}

export interface Invocation {
	id: string;
	project_id: string;
	function_id: string;
	/** The globals, with `inputs` once they are built. */
	globals: InvocationGlobals & { inputs?: Record<string, unknown> };
	/** A suspended run, to resume. */
	vmState?: VMState;
	timings: Timing[];
	/** Attempts at the fetch in `fetch`, or the email in `email`, reset when it is done. */
	attempts: number;
	/** The fetch the run suspended on. */
	fetch?: FetchRequest;
	/** The email the run suspended on, `sendEmail(…)`'s: sent through the deployment's Email Service. */
	email?: EmailRequest;
}

/** An event a function asked to capture, with `postHogCapture`. */
export interface CapturedEvent {
	event: string;
	distinct_id: string;
	properties: Record<string, unknown>;
	timestamp: string;
}

export interface InvocationResult {
	invocation: Invocation;
	finished: boolean;
	/** Why it failed, secrets masked. */
	error?: string;
	logs: LogEntry[];
	metrics: AppMetric[];
	capturedEvents: CapturedEvent[];
	/** What the code returned. */
	execResult?: unknown;
	/** When a fetch or an email is to be tried again, epoch ms: the run stops until then. */
	retryAt?: number;
}

export interface MappingTemplate {
	name: string;
	include_by_default?: boolean;
	use_all_events_by_default?: boolean;
	filters?: HogFunctionFilters;
	inputs?: Inputs;
	inputs_schema?: InputSchema[];
}

/** A destination as PostHog ships it to start one from (`HogFunctionTemplate`). */
export interface HogFunctionTemplate {
	id: string;
	name: string;
	description: string;
	/** `internal_destination` only for Plovent's own, which run on its internal events. */
	type: "destination" | "internal_destination";
	status: "stable" | "alpha" | "beta" | "deprecated" | "coming_soon" | "hidden";
	free: boolean;
	category: string[];
	icon_url?: string;
	code_language: "hog";
	code: string;
	inputs_schema: InputSchema[];
	filters?: HogFunctionFilters;
	masking?: Masking;
	mapping_templates?: MappingTemplate[];
	/** Plovent's: the delivery limits a function made from it starts with. */
	delivery_limits?: DeliveryLimits;
	/**
	 * Plovent's: a function made from it takes its type, filters and delivery
	 * limits where the request sends none. PostHog's templates leave their
	 * filters to its app, so a request that sends none matches every event;
	 * one of these is safe as made.
	 */
	defaults_on_create?: true;
	/**
	 * Plovent's: a function made from it is run by Plovent's own code, not
	 * its Hog: `conversions`, the ad platforms' senders (`conversions/`),
	 * which send a queue batch's events together as the platform batches them.
	 */
	native?: "conversions";
}
