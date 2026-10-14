/**
 * Endpoints' requests and answers (API.md §5.36), PostHog's shapes
 * (`EndpointRequest`, `EndpointRunRequest` in `posthog/schema.py`, and
 * `EndpointViewSet._serialize` in
 * `products/endpoints/backend/presentation/views/api.py`, at `938cae8f0d`),
 * for the OpenAPI document and the MCP server's tools. A request is read by
 * `endpoints.ts`, which refuses in PostHog's words where it has them; these
 * say what each takes.
 */

import {
	DATA_FRESHNESS_SECONDS,
	DEFAULT_DATA_FRESHNESS_SECONDS,
	DURATION_BUCKETS_MS,
} from "@plovent/library";
import * as v from "valibot";
import { Answer, SavedQuestion, SqlAnswer, SqlVariableValue, Window } from "./schema.ts";

const describe = <T extends v.GenericSchema>(schema: T, text: string) =>
	v.pipe(schema, v.description(text));

const integer = (min: number, max?: number) =>
	max === undefined
		? v.pipe(v.number(), v.integer(), v.minValue(min))
		: v.pipe(v.number(), v.integer(), v.minValue(min), v.maxValue(max));

/** PostHog's five variable types (`InsightVariableType`), in this API's names. */
export const VARIABLE_TYPES = ["string", "number", "boolean", "date", "list"] as const;
export type VariableType = (typeof VARIABLE_TYPES)[number];

/** A variable's name, as `:name` writes it. */
export const VARIABLE_NAME = /^[A-Za-z_][A-Za-z0-9_]{0,63}$/;

export const VariableDeclaration = describe(
	v.strictObject({
		type: describe(
			v.picklist(VARIABLE_TYPES),
			"`string`, `number`, `boolean`, `date` (an instant: ISO 8601, epoch milliseconds, or relative, `-30d`, in the run's zone) or `list` (strings, for the whole of an `IN (…)`)",
		),
		default: v.optional(
			describe(
				SqlVariableValue,
				"Its value when a run gives none, of its type; `null` for NULL. Without one, every run must give it",
			),
		),
	}),
	"A `:name` placeholder of the query, and what it takes",
);

export const SqlEndpointQuery = describe(
	v.strictObject({
		kind: v.literal("sql"),
		query: describe(
			v.pipe(v.string(), v.minLength(1), v.maxLength(20_000)),
			"SQL as `POST /v0/sql` takes it (§6), with `:name` placeholders for its variables",
		),
		window: v.optional(
			describe(
				Window,
				"Which events `events` holds: needed when the query reads it. A run may give its own",
			),
		),
		timezone: v.optional(v.pipe(v.string(), v.minLength(1), v.maxLength(64))),
		variables: v.optional(
			describe(
				v.record(v.pipe(v.string(), v.regex(VARIABLE_NAME)), VariableDeclaration),
				"Each placeholder the query has, by name, and only those: at most 50",
			),
		),
	}),
	"An SQL endpoint's query: SQL over the virtual tables, its variables declared",
);

export const EndpointQuery = describe(
	v.union([SavedQuestion, SqlEndpointQuery]),
	"What the endpoint runs: a question of an insight's kinds, or SQL. A copy, never a reference: an insight changed later changes no endpoint",
);

const Tags = describe(
	v.pipe(v.array(v.pipe(v.string(), v.maxLength(255))), v.maxLength(100)),
	"Its tags, all of them: trimmed, in lower case and each once. `[]` takes them all off",
);

const FRESHNESS = describe(
	v.nullable(v.picklist(DATA_FRESHNESS_SECONDS)),
	`How long a run's answer is served from the endpoint's cache, in seconds: one of ${DATA_FRESHNESS_SECONDS.join(", ")}; ${DEFAULT_DATA_FRESHNESS_SECONDS}, a day, when null or left out`,
);

const MAX_BYTES = describe(
	v.nullable(integer(1)),
	"The most one run may read, in bytes, at most the deployment's limit; null for that limit",
);

const ENDPOINT_FIELDS = {
	description: v.optional(
		describe(v.pipe(v.string(), v.maxLength(4000)), "At most 4,000 characters"),
	),
	is_active: v.optional(
		describe(v.boolean(), "Whether it runs: an inactive endpoint is not found by a run"),
	),
	data_freshness_seconds: v.optional(FRESHNESS),
	max_bytes: v.optional(MAX_BYTES),
	tags: v.optional(Tags),
};

export const EndpointRequest = v.strictObject({
	name: describe(
		v.string(),
		"A letter, then letters, digits, `-` and `_`, 128 at most: the run's path. Unique among the project's live endpoints",
	),
	query: v.optional(
		describe(
			EndpointQuery,
			"Required, unless `derived_from_insight` names an insight whose question is copied",
		),
	),
	derived_from_insight: v.optional(
		describe(
			v.nullable(v.pipe(v.string(), v.maxLength(12))),
			"The insight it comes from, by short id; sent without `query`, that insight's question is copied now",
		),
	),
	...ENDPOINT_FIELDS,
});

export const EndpointChange = v.strictObject({
	query: v.optional(
		describe(EndpointQuery, "A query unlike the latest version's makes the next version"),
	),
	version: v.optional(
		describe(
			integer(1),
			"The version the change is to, as `?version=N`: its settings and activation, never its query",
		),
	),
	...ENDPOINT_FIELDS,
});

const Instant8601 = describe(v.string(), "ISO 8601");

const ENDPOINT_SHAPE = {
	id: v.string(),
	name: v.string(),
	path: describe(v.string(), "Where it runs: `/v0/endpoints/{name}/run`"),
	description: v.string(),
	query: describe(
		v.record(v.string(), v.unknown()),
		'Its query as kept: a question with its `v`, or `{"kind": "sql", …}`',
	),
	is_active: v.boolean(),
	data_freshness_seconds: v.number(),
	max_bytes: v.nullable(v.number()),
	current_version: v.number(),
	versions_count: v.number(),
	derived_from_insight: v.nullable(v.string()),
	tags: v.array(v.string()),
	created_at: Instant8601,
	created_by: describe(v.string(), "The token's id, or `oauth:<id>`"),
	updated_at: Instant8601,
	last_executed_at: v.nullable(describe(v.string(), "When it last ran: exact")),
};

const VERSION_SHAPE = {
	version: v.number(),
	endpoint_is_active: v.boolean(),
	version_created_at: Instant8601,
	version_updated_at: Instant8601,
	version_created_by: v.string(),
};

export const EndpointVersion = v.object({
	...ENDPOINT_SHAPE,
	is_active: describe(v.boolean(), "Whether this version runs"),
	last_executed_at: v.nullable(describe(v.string(), "When this version last ran")),
	...VERSION_SHAPE,
});

/** An endpoint as read: its current version's; with `?version=N`, that version's, as `EndpointVersion`. */
export const Endpoint = v.object({
	...ENDPOINT_SHAPE,
	version: v.optional(v.number()),
	endpoint_is_active: v.optional(v.boolean()),
	version_created_at: v.optional(Instant8601),
	version_updated_at: v.optional(Instant8601),
	version_created_by: v.optional(v.string()),
});

export const EndpointList = v.object({ endpoints: v.array(Endpoint), has_more: v.boolean() });

export const EndpointVersionList = v.object({
	versions: v.array(EndpointVersion),
	has_more: v.boolean(),
});

export const EndpointRunRequest = v.strictObject({
	version: v.optional(describe(integer(1), "The version to run: the current unless said")),
	variables: v.optional(
		describe(
			v.record(v.pipe(v.string(), v.minLength(1), v.maxLength(4000)), SqlVariableValue),
			"An SQL endpoint's declared variables, by name, each of its type. A question's are its breakdowns' properties, each a value its breakdown's property is filtered to: `\"\"` or null for none",
		),
	),
	window: v.optional(
		describe(
			Window,
			"The window to read in place of the query's own, as a dashboard's filters lay one over a question",
		),
	),
	limit: v.optional(
		describe(
			integer(1, 50_000),
			"An SQL endpoint's rows to answer: 100 unless said, 50,000 at most",
		),
	),
	offset: v.optional(
		describe(
			integer(0, 49_999),
			"An SQL endpoint's rows to skip, with `limit`: `offset` and `limit` together at most 50,000",
		),
	),
	refresh: v.optional(
		describe(
			v.boolean(),
			"`true` asks again, rather than the endpoint's cache, and keeps the answer",
		),
	),
	dry_run: v.optional(describe(v.boolean(), "`true` prices the run and reads nothing")),
	max_bytes: v.optional(
		describe(
			integer(1),
			"Refused above this many bytes: at most the version's own, and the deployment's",
		),
	),
	debug: v.optional(describe(v.boolean(), "`true` keeps `meta.sql` in the answer")),
});

export const EndpointRun = v.object({
	endpoint: v.object({
		name: v.string(),
		version: v.number(),
		version_created_at: Instant8601,
	}),
	execution_id: describe(
		v.string(),
		"The run's id: its record in the endpoint's logs, where it failed or was refused",
	),
	answer: describe(
		v.union([Answer, SqlAnswer]),
		"What `POST /v0/query` or `POST /v0/sql` answers, whole; `meta.sql` only with `debug`",
	),
});

export const EndpointLogs = v.object({
	results: v.array(
		v.object({
			log_source_id: describe(v.string(), "The endpoint's id"),
			instance_id: describe(v.string(), "The run's `execution_id`"),
			timestamp: Instant8601,
			level: v.picklist(["ERROR"]),
			message: describe(
				v.string(),
				"PostHog's: `Endpoint execution failed · …`, never a run's values",
			),
			version: v.nullable(v.number()),
			token: describe(v.string(), "The token that ran it"),
			status: describe(v.number(), "The status it answered"),
			code: describe(v.string(), "The error's `code`"),
		}),
	),
});

const Measures = v.object({
	requests: describe(
		v.number(),
		"Runs that were asked: answered, from the cache or not, or failed",
	),
	cached: describe(v.number(), "Answered from the endpoint's cache"),
	errors: describe(v.number(), "Failed in the engine"),
	error_rate: describe(v.number(), "`errors` over `requests`, 0 to 1"),
	scanned_bytes: v.number(),
	billed_bytes: describe(v.number(), "Basin SQL's 10 MB minimum counted a query"),
	cost_usd: v.number(),
	mean_ms: v.nullable(v.number()),
	p95_ms: v.nullable(
		describe(
			v.number(),
			`The bound of the duration bucket the 95th percentile falls in: PostHog's, ${DURATION_BUCKETS_MS.filter(Number.isFinite).join(", ")} ms`,
		),
	),
});

export const EndpointUsage = v.object({
	window: v.object({ from: v.string(), to: v.string() }),
	timezone: v.string(),
	interval: v.picklist(["hour", "day"]),
	totals: Measures,
	previous: v.optional(describe(Measures, "With `compare`, the window before, as long")),
	series: v.array(
		v.object({
			breakdown_value: describe(
				v.nullable(v.union([v.string(), v.number()])),
				"The endpoint's name, `name v3`, the token's id, or `success` and `error`; null unsplit",
			),
			totals: Measures,
			points: v.array(v.object({ period: Instant8601, ...Measures.entries })),
		}),
	),
});
