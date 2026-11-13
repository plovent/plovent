/**
 * Endpoints (API.md §5.36): PostHog's saved queries an app runs
 * (`products/endpoints` at `938cae8f0d`), kept in the project's library
 * object. An endpoint is a name, and a numbered history of versions each
 * holding a copy of one query — a question of an insight's kinds, read as
 * `POST /v0/query` reads one, or SQL with `:name` variables, as
 * `POST /v0/sql` takes it — and an app runs it at
 * `/v0/endpoints/{name}/run` with its variables and a window.
 *
 * A run is PostHog's: the endpoint live and active, its version active; its
 * variables known; then its answer cache, kept per location for the
 * version's `data_freshness_seconds`; a miss priced and budgeted as any
 * question is — the least of the run's `max_bytes`, the version's and the
 * deployment's — asked, and kept. Every run that found its endpoint leaves a
 * record: its hour's counts, and where it failed or was refused, a log
 * line in PostHog's words, never its values.
 *
 * Where this differs from PostHog's, on purpose, API.md §5.36 says.
 */

import {
	DATA_FRESHNESS_SECONDS,
	DEFAULT_DATA_FRESHNESS_SECONDS,
	DURATION_BUCKETS_MS,
	ENDPOINT_NAME,
	type EndpointView,
	isRefused,
	type LibraryClient,
	type RunRecord,
	type StoredEndpoint,
	type StoredEndpointVersion,
	type UsageRow,
	type Writer,
} from "@plovent/library";
import { knownZone, MIN_BILLED_BYTES, PRICE_PER_BYTE, UTC, Zone } from "@plovent/query";
import { hasParser, sqlLiteral, type SqlValue } from "@plovent/sql";
import * as v from "valibot";
import { tagsOf } from "./actions.ts";
import { noteBody } from "./apicalls.ts";
import { refusalError } from "./drf.ts";
import { EndpointChange, EndpointRequest, type VariableType } from "./endpointschema.ts";
import { ApiError, invalid, json, missingScope, notConfigured, notFound } from "./errors.ts";
import { problemOf } from "./issues.ts";
import { refuseNul } from "./nul.ts";
import { type Layer, type OverlayFilter, overlay, type QuestionJson } from "./overlay.ts";
import { one, readParams } from "./params.ts";
import { type Answering, readQuestion, type WholeQuestion } from "./question.ts";
import { currentQuestion, readSavedQuestion, rerooted, wholeParam } from "./savedinsights.ts";
import { Window } from "./schema.ts";
import type { Scope } from "./scopes.ts";
import {
	readSqlDefinition,
	runSqlDefinition,
	type SqlDefinition,
	type SqlWriteContext,
	variableValue,
} from "./sql.ts";
import { type Clock, instantOf, iso, type WindowInput } from "./time.ts";

type Json = Record<string, unknown>;

const isObject = (value: unknown): value is Json =>
	typeof value === "object" && value !== null && !Array.isArray(value);

/** Rows an SQL endpoint answers unless asked: PostHog's and `/v0/sql`'s 100. */
const DEFAULT_ROWS = 100;

/** Rows an SQL run reads at most, its `offset` and `limit` together: PostHog's 50,000. */
export const MAX_ROWS = 50_000;

/** How long a location keeps an endpoint's definition: a minute, as a verified token. */
export const DEFINITION_CACHE_SECONDS = 60;

/** A list's page: 100 unless asked, 1,000 at most, as insights'. */
const PAGE_DEFAULT = 100;
const PAGE_MOST = 1000;

const FRESHNESS_HUMAN = [
	"15 minutes",
	"30 minutes",
	"1 hour",
	"6 hours",
	"12 hours",
	"24 hours",
	"7 days",
];

/** The kinds whose breakdowns take a variable, as PostHog's `BREAKDOWN_SUPPORTED_QUERY_TYPES` and funnels. */
const BREAKDOWN_KINDS = new Set(["trend", "funnel", "retention"]);

// ---------------------------------------------------------------------------
// Shapes.

const pathOf = (name: string) => `/v0/endpoints/${name}/run`;

/** An endpoint as the API answers with it: its current version's query and settings. */
export function endpointJson({ endpoint, version }: EndpointView) {
	return {
		id: endpoint.id,
		name: endpoint.name,
		path: pathOf(endpoint.name),
		description: version.description,
		query: storedQuery(version.query),
		is_active: endpoint.is_active,
		data_freshness_seconds: version.data_freshness_seconds,
		max_bytes: version.max_bytes,
		current_version: endpoint.current_version,
		versions_count: endpoint.versions_count,
		derived_from_insight: endpoint.derived_from_insight,
		tags: endpoint.tags,
		created_at: iso(endpoint.created_at),
		created_by: endpoint.created_by,
		updated_at: iso(endpoint.updated_at),
		last_executed_at: endpoint.last_executed_at === null ? null : iso(endpoint.last_executed_at),
	};
}

/** One version, PostHog's version shape: the endpoint's fields, the version's own where it has them. */
export function versionJson(view: EndpointView) {
	const { endpoint, version } = view;
	return {
		...endpointJson(view),
		is_active: version.is_active,
		last_executed_at: version.last_executed_at === null ? null : iso(version.last_executed_at),
		version: version.version,
		endpoint_is_active: endpoint.is_active,
		version_created_at: iso(version.created_at),
		version_updated_at: iso(version.updated_at),
		version_created_by: version.created_by,
	};
}

/** A stored query as shown: a question at the current version, SQL as kept. */
function storedQuery(query: Json): Json {
	return query.kind === "sql" ? query : currentQuestion(query);
}

const noEndpoint = (name: string) => notFound(`there is no endpoint named ${name}`);

// ---------------------------------------------------------------------------
// Writing one.

/** What a write's SQL is checked with: the clock its dates are read on, and the project's tables. */
export type WriteContext = SqlWriteContext;

/** A query's scope, as making one needs: SQL's, or a question's. */
export function endpointScope(body: unknown): Scope {
	const query = isObject(body) ? body.query : undefined;
	return isObject(query) && query.kind === "sql" ? "sql:read" : "query:read";
}

/** PostHog's `validate_data_freshness`, in its words. */
function checkFreshness(value: unknown): void {
	if (value === undefined || value === null) return;
	if (!(DATA_FRESHNESS_SECONDS as readonly unknown[]).includes(value)) {
		throw invalid(
			"invalid_value",
			`Data freshness must be one of: [${DATA_FRESHNESS_SECONDS.join(", ")}] seconds (${FRESHNESS_HUMAN.join(", ")}).`,
			"data_freshness_seconds",
		);
	}
}

/** PostHog's name rule, in its words. */
function checkName(name: unknown): string {
	if (typeof name !== "string" || !ENDPOINT_NAME.test(name)) {
		throw invalid(
			"invalid_value",
			`Invalid name '${String(name)}'. Must start with a letter, contain only alphanumeric characters, hyphens, or underscores, and be between 1 and 128 characters long.`,
			"name",
		);
	}
	return name;
}

function checkMaxBytes(value: unknown, context: WriteContext): void {
	if (typeof value === "number" && value > context.maxBytes) {
		throw invalid(
			"invalid_value",
			`\`max_bytes\` can lower this deployment's limit, ${context.maxBytes} bytes, not raise it`,
			"max_bytes",
		);
	}
}

/** Fields a body may hold, refused otherwise before anything else, as the schema's strict object refuses them. */
function refuseUnknown(body: Json, allowed: readonly string[]): void {
	for (const key of Object.keys(body)) {
		if (!allowed.includes(key)) {
			throw invalid(
				"unknown_field",
				`\`${key}\` is not a field of an endpoint; it takes ${allowed.map((one) => `\`${one}\``).join(", ")}`,
				key,
			);
		}
	}
}

/** An endpoint's query, as kept: a question with its version, or SQL. */
async function readQuery(raw: unknown, context: WriteContext): Promise<Json> {
	if (isObject(raw) && raw.kind === "sql")
		return (await readSqlDefinition(raw, context)) as unknown as Json;
	return readSavedQuestion(raw, "query").question;
}

const NEW_FIELDS = [
	"name",
	"query",
	"derived_from_insight",
	"description",
	"is_active",
	"data_freshness_seconds",
	"max_bytes",
	"tags",
];

/**
 * `POST /v0/endpoints`: an endpoint made, checked as PostHog's
 * `validate_endpoint_request` checks one, in its order and words — its
 * query, else the insight it is derived from; its name; its query's own
 * rules; its freshness — and its budget.
 */
export async function createEndpoint(
	store: LibraryClient,
	raw: unknown,
	writer: Writer,
	context: WriteContext,
): Promise<EndpointView> {
	if (!isObject(raw)) throw invalid("invalid_value", "the body must be a JSON object: an endpoint");
	refuseUnknown(raw, NEW_FIELDS);
	const derived = raw.derived_from_insight;
	if (
		(raw.query === undefined || raw.query === null) &&
		(derived === undefined || derived === null)
	)
		throw invalid("missing_field", "This field is required.", "query");
	if (raw.name === undefined || raw.name === null || raw.name === "")
		throw invalid("missing_field", "This field is required.", "name");
	const name = checkName(raw.name);
	checkFreshness(raw.data_freshness_seconds);
	const parsed = v.safeParse(EndpointRequest, { ...raw, query: undefined });
	if (!parsed.success) throw problemOf(parsed.issues, "an endpoint");
	checkMaxBytes(raw.max_bytes, context);
	const query =
		raw.query === undefined || raw.query === null ? null : await readQuery(raw.query, context);
	const fields = parsed.output;
	const made = await store.createEndpoint({
		name,
		query,
		description: fields.description ?? "",
		is_active: fields.is_active ?? true,
		data_freshness_seconds: fields.data_freshness_seconds ?? DEFAULT_DATA_FRESHNESS_SECONDS,
		max_bytes: fields.max_bytes ?? null,
		derived_from_insight: fields.derived_from_insight ?? null,
		tags: tagsOf(fields.tags ?? []),
		...writer,
	});
	if (isRefused(made)) throw refusalError(made.refused);
	return made;
}

const CHANGE_FIELDS = [
	"query",
	"version",
	"description",
	"is_active",
	"data_freshness_seconds",
	"max_bytes",
	"tags",
];

/** A version a change names: the body's, else `?version=N`, PostHog's precedence; in its words. */
function targetVersion(body: Json, url: URL): number | undefined {
	const given =
		body.version !== undefined ? body.version : (url.searchParams.get("version") ?? undefined);
	if (given === undefined || given === null) return undefined;
	const n =
		typeof given === "number" ? given : /^-?\d+$/.test(String(given)) ? Number(given) : Number.NaN;
	if (!Number.isSafeInteger(n) || n < 1)
		throw invalid("invalid_value", `Must be an integer, got: ${String(given)}`, "version");
	return n;
}

/**
 * `PATCH /v0/endpoints/{name}`: PostHog's `update` — a query unlike the
 * latest version's makes the next; the settings sent go to the version
 * made, the one `?version=N` names, or the current one; `is_active` is the
 * endpoint's, or with a version named, that version's. Its name never
 * changes: it is where it runs. The scope a new query needs is the
 * caller's to hold.
 */
export async function updateEndpoint(
	store: LibraryClient,
	name: string,
	raw: unknown,
	url: URL,
	writer: Writer,
	context: WriteContext,
	holds: (scope: Scope) => boolean,
): Promise<{ view: EndpointView; targeted: boolean }> {
	if (!isObject(raw))
		throw invalid("invalid_value", "the body must be a JSON object: a change to an endpoint");
	if ("name" in raw)
		throw invalid(
			"invalid_value",
			"An endpoint's name cannot change: it is the path its runs are asked at. Make another endpoint, and delete this one",
			"name",
		);
	readParams(url, ["version"]);
	refuseUnknown(raw, CHANGE_FIELDS);
	if (raw.query === null)
		throw invalid(
			"invalid_value",
			"An endpoint needs a query. To keep the stored one, leave `query` out of the request",
			"query",
		);
	if (raw.query !== undefined) {
		const scope = endpointScope(raw);
		if (!holds(scope)) throw missingScope(scope);
	}
	const version = targetVersion(raw, url);
	checkFreshness(raw.data_freshness_seconds);
	const parsed = v.safeParse(EndpointChange, { ...raw, query: undefined, version: undefined });
	if (!parsed.success) throw problemOf(parsed.issues, "a change to an endpoint");
	checkMaxBytes(raw.max_bytes, context);
	const query = raw.query === undefined ? undefined : await readQuery(raw.query, context);
	const fields = parsed.output;
	const changed = await store.updateEndpoint(name, {
		...(query === undefined ? {} : { query }),
		...(version === undefined ? {} : { version }),
		...(fields.description === undefined ? {} : { description: fields.description }),
		...(fields.is_active === undefined ? {} : { is_active: fields.is_active }),
		...("data_freshness_seconds" in raw
			? { data_freshness_seconds: fields.data_freshness_seconds ?? null }
			: {}),
		...("max_bytes" in raw ? { max_bytes: fields.max_bytes ?? null } : {}),
		...(fields.tags === undefined ? {} : { tags: tagsOf(fields.tags) }),
		...writer,
	});
	if (!changed) throw noEndpoint(name);
	if (isRefused(changed)) throw refusalError(changed.refused);
	return {
		view: { endpoint: changed.endpoint, version: changed.version },
		targeted: changed.targeted,
	};
}

/** A version number from a parameter, in PostHog's words where it is not one. */
function versionParam(params: URLSearchParams): number | undefined {
	const value = one(params, "version", 16);
	if (value === undefined) return undefined;
	if (!/^\d+$/.test(value) || Number(value) < 1)
		throw invalid("invalid_value", `Must be an integer, got: ${value}`, "version");
	return Number(value);
}

/** `GET /v0/endpoints/{name}`: the endpoint, or with `?version=N`, that version as PostHog shows one. */
export async function endpointAt(store: LibraryClient, name: string, url: URL) {
	const params = readParams(url, ["version"]);
	const version = versionParam(params);
	const found = await store.endpoint(name, version);
	if (!found) throw noEndpoint(name);
	if (!found.version) throw notFound(`Version ${version} not found`);
	const view = { endpoint: found.endpoint, version: found.version };
	return version === undefined ? endpointJson(view) : versionJson(view);
}

/** `GET /v0/endpoints`: the live ones, by name, `is_active`, `created_by` and `tags` filtering. */
export async function listEndpoints(store: LibraryClient, url: URL) {
	const params = readParams(url, ["is_active", "created_by", "tags", "limit", "offset"]);
	const active = one(params, "is_active", 5);
	if (active !== undefined && active !== "true" && active !== "false")
		throw invalid("invalid_value", "`is_active` must be `true` or `false`", "is_active");
	const createdBy = params.getAll("created_by");
	const tags = params.getAll("tags").map((tag) => tag.trim().toLowerCase());
	const page = await store.listEndpoints({
		...(active === undefined ? {} : { is_active: active === "true" }),
		...(createdBy.length ? { created_by: createdBy } : {}),
		...(tags.length ? { tags } : {}),
		limit: wholeParam(params, "limit", 1, PAGE_MOST) ?? PAGE_DEFAULT,
		offset: wholeParam(params, "offset", 0, Number.MAX_SAFE_INTEGER) ?? 0,
	});
	return { endpoints: page.endpoints.map(endpointJson), has_more: page.has_more };
}

/** `GET /v0/endpoints/{name}/versions`: newest first, each as PostHog shows a version. */
export async function endpointVersions(store: LibraryClient, name: string, url: URL) {
	const params = readParams(url, ["limit", "offset"]);
	const page = await store.endpointVersions(
		name,
		wholeParam(params, "limit", 1, PAGE_MOST) ?? PAGE_DEFAULT,
		wholeParam(params, "offset", 0, Number.MAX_SAFE_INTEGER) ?? 0,
	);
	if (!page) throw noEndpoint(name);
	return {
		versions: page.versions.map((version) => versionJson({ endpoint: page.endpoint, version })),
		has_more: page.has_more,
	};
}

// ---------------------------------------------------------------------------
// What a location keeps: definitions a minute, answers their freshness.

/** Somewhere a location keeps what runs read: the Cache API in a deployment, memory in a test. */
export interface EndpointCache {
	get(key: string): Promise<unknown>;
	put(key: string, value: unknown, ttl_seconds: number): Promise<void>;
	drop(key: string): Promise<void>;
}

/** The location's Cache API, as an endpoint cache: a value a JSON response kept `max-age`. */
export function cacheApiEndpointCache(cache: Cache): EndpointCache {
	const request = (key: string) =>
		new Request(`https://endpoints.plovent.invalid/${encodeURIComponent(key)}`);
	return {
		async get(key) {
			try {
				const hit = await cache.match(request(key));
				return hit ? await hit.json() : null;
			} catch {
				return null;
			}
		},
		async put(key, value, ttl) {
			const response = new Response(JSON.stringify(value), {
				headers: { "content-type": "application/json", "cache-control": `max-age=${ttl}` },
			});
			await cache.put(request(key), response).catch(() => undefined);
		},
		async drop(key) {
			await cache.delete(request(key)).catch(() => false);
		},
	};
}

/** An endpoint cache in memory, kept by a clock: for tests, which move theirs. */
export function memoryEndpointCache(now: () => number): EndpointCache {
	const entries = new Map<string, { value: string; until: number }>();
	return {
		async get(key) {
			const entry = entries.get(key);
			if (!entry || entry.until <= now()) return null;
			return JSON.parse(entry.value) as unknown;
		},
		async put(key, value, ttl) {
			entries.set(key, { value: JSON.stringify(value), until: now() + ttl * 1000 });
		},
		async drop(key) {
			entries.delete(key);
		},
	};
}

const definitionKey = (project: string, name: string) => `endpoint:${project}:${name}`;
const versionKey = (project: string, endpoint: StoredEndpoint, version: number) =>
	`endpoint-version:${project}:${endpoint.id}:${endpoint.revision}:${version}`;

/** A change made here, seen here at once: elsewhere within the minute a location keeps a definition. */
export async function forgetEndpoint(
	cache: EndpointCache | undefined,
	project: string,
	name: string,
): Promise<void> {
	await cache?.drop(definitionKey(project, name));
}

/**
 * An endpoint and a version of it, as a run reads them: from the location's
 * copy where it has one, kept a minute, as verified tokens are; a version's
 * copy keyed by the endpoint's revision, so that any change to it is a new
 * one.
 */
async function definitionOf(
	store: LibraryClient,
	cache: EndpointCache | undefined,
	project: string,
	name: string,
	version: number | undefined,
): Promise<{ endpoint: StoredEndpoint; version: StoredEndpointVersion | null } | null> {
	const kept = cache
		? ((await cache.get(definitionKey(project, name))) as StoredEndpoint | null)
		: null;
	if (kept && cache) {
		const n = version ?? kept.current_version;
		const copy = (await cache.get(versionKey(project, kept, n))) as StoredEndpointVersion | null;
		if (copy) return { endpoint: kept, version: copy };
	}
	const found = await store.endpoint(name, version);
	if (!found) return null;
	if (cache) {
		await cache.put(definitionKey(project, name), found.endpoint, DEFINITION_CACHE_SECONDS);
		if (found.version)
			await cache.put(
				versionKey(project, found.endpoint, found.version.version),
				found.version,
				DEFINITION_CACHE_SECONDS,
			);
	}
	return found;
}

// ---------------------------------------------------------------------------
// A run.

/** What a run takes: a body's fields, or a GET's parameters, objects as JSON. */
export interface RunInput {
	version?: number;
	variables?: Record<string, unknown>;
	window?: WindowInput;
	limit?: number;
	offset?: number;
	refresh?: boolean;
	dry_run?: boolean;
	max_bytes?: number;
	debug?: boolean;
}

const RUN_FIELDS = [
	"version",
	"variables",
	"window",
	"limit",
	"offset",
	"refresh",
	"dry_run",
	"max_bytes",
	"debug",
];

/** PostHog's fields a run here refuses by name, and why. */
const REFUSED_FIELDS: Record<string, string> = {
	filters_override:
		"Not allowed. Use variables instead: a breakdown's value is its variable, and a run's dates are its `window`",
	query_override: "Not allowed. Use variables instead.",
	client_query_id:
		"Not taken: a run here is answered as it is asked, so there is nothing to cancel",
};

/** An integer field, in PostHog's words where it is not one: `Invalid limit parameter: 0`. */
function integerField(value: unknown, name: string, min: number): number | undefined {
	if (value === undefined) return undefined;
	const n =
		typeof value === "number"
			? value
			: typeof value === "string" && /^-?\d+$/.test(value)
				? Number(value)
				: Number.NaN;
	if (!Number.isSafeInteger(n) || n < min)
		throw invalid("invalid_value", `Invalid ${name} parameter: ${String(value)}`, name);
	return n;
}

/** `refresh`: `true` or `false`; PostHog's `direct` said apart. */
function refreshField(value: unknown): boolean | undefined {
	if (value === undefined || typeof value === "boolean") return value;
	if (value === "direct" || value === "true" || value === "false") {
		if (value === "true") return true;
		if (value === "false") return false;
		throw invalid(
			"invalid_value",
			"'direct' refresh mode is only valid for materialized endpoints, and endpoints here are not materialized: `refresh` is `true`, to ask again, or `false`, the default, for the endpoint's cache",
			"refresh",
		);
	}
	throw invalid(
		"invalid_value",
		"`refresh` is `true`, to ask again and keep the answer, or `false`, the default, for the endpoint's cache",
		"refresh",
	);
}

/** A JSON parameter of a GET run: `variables` or `window`. */
function jsonParam(params: URLSearchParams, name: string): unknown {
	const raw = params.get(name);
	if (raw === null || raw === "") return undefined;
	try {
		return JSON.parse(raw) as unknown;
	} catch {
		throw invalid("invalid_json", `Invalid JSON passed in ${name} parameter`, name);
	}
}

/** A run's input, a body's or a GET's, checked: PostHog's refusals in its order and words. */
function readRunInput(raw: unknown): RunInput {
	if (!isObject(raw)) throw invalid("invalid_value", "the body must be a JSON object: a run");
	for (const [field, why] of Object.entries(REFUSED_FIELDS))
		if (field in raw) throw invalid("invalid_value", why, field);
	for (const key of Object.keys(raw)) {
		if (!RUN_FIELDS.includes(key)) {
			throw invalid(
				"unknown_field",
				`\`${key}\` is not a field of a run; it takes ${RUN_FIELDS.map((one) => `\`${one}\``).join(", ")}`,
				key,
			);
		}
	}
	const version = integerField(raw.version, "version", 1);
	const limit = integerField(raw.limit, "limit", 1);
	const offset = integerField(raw.offset, "offset", 0);
	if (offset !== undefined && limit === undefined)
		throw invalid("invalid_value", "offset requires limit to be set", "offset");
	const refresh = refreshField(raw.refresh);
	const flag = (name: string): boolean | undefined => {
		const value = raw[name];
		if (value === undefined || typeof value === "boolean") return value;
		if (value === "true" || value === "false") return value === "true";
		throw invalid("invalid_value", `\`${name}\` must be \`true\` or \`false\``, name);
	};
	const dryRun = flag("dry_run");
	const debug = flag("debug");
	const maxBytes = integerField(raw.max_bytes, "max_bytes", 1);
	let window: WindowInput | undefined;
	if (raw.window !== undefined) {
		const parsed = v.safeParse(Window, raw.window);
		if (!parsed.success) throw rerooted(problemOf(parsed.issues, "a window"), "window");
		window = parsed.output;
	}
	if (raw.variables !== undefined && !isObject(raw.variables))
		throw invalid(
			"invalid_value",
			"`variables` is an object: each variable's value, by name",
			"variables",
		);
	return {
		...(version === undefined ? {} : { version }),
		...(raw.variables === undefined ? {} : { variables: raw.variables as Record<string, unknown> }),
		...(window === undefined ? {} : { window }),
		...(limit === undefined ? {} : { limit }),
		...(offset === undefined ? {} : { offset }),
		...(refresh === undefined ? {} : { refresh }),
		...(dryRun === undefined ? {} : { dry_run: dryRun }),
		...(maxBytes === undefined ? {} : { max_bytes: maxBytes }),
		...(debug === undefined ? {} : { debug }),
	};
}

/** A run's input as it came: a POST's body, a GET's parameters. */
export async function runInputOf(request: Request, url: URL, maxBody: number): Promise<unknown> {
	if (request.method === "GET") {
		const params = readParams(url, RUN_FIELDS);
		const body: Json = {};
		for (const name of RUN_FIELDS) {
			if (name === "variables" || name === "window") {
				const value = jsonParam(params, name);
				if (value !== undefined) body[name] = value;
			} else {
				const value = one(params, name, 64);
				if (value !== undefined) body[name] = value;
			}
		}
		// A GET's parameters are the run's body, and held to what a body is: no NUL (`nul.ts`, §3.6).
		refuseNul(body);
		return body;
	}
	// A POST's `version`, `limit` and `offset` may be parameters too, as PostHog's: the body's first.
	const params = readParams(url, ["version", "limit", "offset"]);
	const text = await request.text();
	if (text.length > maxBody)
		throw new ApiError(413, {
			type: "invalid_request",
			code: "too_large",
			detail: `the body is over ${maxBody} bytes`,
		});
	let body: unknown = {};
	if (text.trim() !== "") {
		try {
			body = JSON.parse(text) as unknown;
		} catch {
			throw invalid("invalid_json", "the body is not JSON");
		}
	}
	noteBody(request, body);
	if (!isObject(body)) return body;
	const given: Json = {};
	for (const name of ["version", "limit", "offset"]) {
		const value = one(params, name, 64);
		if (value !== undefined && body[name] === undefined) given[name] = value;
	}
	return { ...given, ...body };
}

/** What a run needs of the deployment, the request and its token: `api.ts` gives it. */
export interface RunDeps {
	store: LibraryClient;
	cache: EndpointCache | undefined;
	/**
	 * The project's erasure epoch (§3.8), which an answer kept here is keyed
	 * by beside what was asked: one kept before an erasure hid its person is
	 * not read after it, whatever freshness its version keeps answers for.
	 * Null where it cannot be read: the run is asked and its answer not kept.
	 */
	epoch?: () => Promise<string | null>;
	project: string;
	/** The project's time zone: an endpoint's dates are read in it unless its query names its own. */
	zone: string;
	clock: () => Clock;
	now: () => number;
	/** The token's id. */
	token: string;
	/** The deployment's limit on what one question may read. */
	maxBytes: number;
	waitUntil?: (promise: Promise<unknown>) => void;
	/** A question, asked as `POST /v0/query` asks it, with what it reads besides its events. */
	askQuestion(question: WholeQuestion): Promise<unknown>;
	/**
	 * What SQL is answered with: metered, with the project's synced tables;
	 * for `query`, which may read a person's revenue too (§5.35).
	 */
	sqlAnswering(query?: string): Promise<Answering>;
}

/** Codes of a run that was asked and failed, as against one refused before it was asked. */
const FAILED = new Set(["engine_refused", "engine_failed", "throttled", "internal"]);

/**
 * PostHog's `build_execution_message`: one line, its extra data as
 * searchable `key=value` tokens, never a variable's value.
 */
export function buildExecutionMessage(options: {
	succeeded: boolean;
	execution_type: string;
	cache_outcome?: string;
	duration_ms?: number;
	rows?: number;
	version?: number;
	error?: string;
}): string {
	const prefix = options.succeeded ? "Endpoint executed" : "Endpoint execution failed";
	const tokens: Array<[string, unknown]> = [
		["path", options.execution_type],
		["cache", options.cache_outcome],
		["duration_ms", options.duration_ms],
		["rows", options.rows],
		["version", options.version],
		["error", options.error],
	];
	const said = tokens
		.filter(([, value]) => value !== undefined && value !== null)
		.map(([key, value]) => `${key}=${String(value)}`)
		.join(" ");
	return said ? `${prefix} · ${said}` : prefix;
}

/** An error, said with the run's id: what its log line is found by. */
function withExecutionId(error: ApiError, executionId: string): ApiError {
	return new ApiError(
		error.status,
		{ ...error.body, extra: { ...error.body.extra, execution_id: executionId } },
		error.headers,
	);
}

/** What a run read and cost, from its answer's `meta`: nothing from a cache. */
function costOf(answer: unknown): {
	scanned_bytes: number;
	billed_bytes: number;
	cost_usd: number;
} {
	const meta = isObject(answer) && isObject(answer.meta) ? answer.meta : {};
	if (meta.cached === true || (isObject(answer) && answer.results === null))
		return { scanned_bytes: 0, billed_bytes: 0, cost_usd: 0 };
	if (typeof meta.scanned_bytes === "number") {
		const billed = Math.max(meta.scanned_bytes, MIN_BILLED_BYTES);
		return {
			scanned_bytes: meta.scanned_bytes,
			billed_bytes: billed,
			cost_usd: billed * PRICE_PER_BYTE,
		};
	}
	const estimate = isObject(meta.estimate) ? meta.estimate : null;
	return {
		scanned_bytes: 0,
		billed_bytes: typeof estimate?.billed_bytes === "number" ? estimate.billed_bytes : 0,
		cost_usd: typeof estimate?.cost_usd === "number" ? estimate.cost_usd : 0,
	};
}

/** An answer without `meta.sql`, which only `debug` shows. */
function withoutSql(answer: unknown): unknown {
	if (!isObject(answer) || !isObject(answer.meta)) return answer;
	const { sql: _sql, ...meta } = answer.meta;
	return { ...answer, meta };
}

async function sha256(text: string): Promise<string> {
	const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(text));
	return [...new Uint8Array(digest)].map((b) => b.toString(16).padStart(2, "0")).join("");
}

/** A value as a key holds it: objects with their keys sorted. */
function canonical(value: unknown): string {
	const sorted = (node: unknown): unknown => {
		if (Array.isArray(node)) return node.map(sorted);
		if (!isObject(node)) return node;
		return Object.fromEntries(
			Object.keys(node)
				.sort()
				.map((key) => [key, sorted(node[key])]),
		);
	};
	return JSON.stringify(sorted(value));
}

/**
 * `GET`, `POST /v0/endpoints/{name}/run`: the endpoint run. Its answer
 * `{"endpoint", "execution_id", "answer"}`; a failure, the error `/v0/query`
 * or `/v0/sql` would give, with `extra.execution_id`.
 */
export async function runEndpoint(name: string, raw: unknown, deps: RunDeps): Promise<Response> {
	const executionId = crypto.randomUUID();
	const started = deps.now();
	const found = await definitionOf(deps.store, deps.cache, deps.project, name, undefined);
	// No live, active endpoint: PostHog's `get_object_or_404`, and nothing to record against.
	if (!found || !found.endpoint.is_active) throw noEndpoint(name);
	const endpoint = found.endpoint;
	let version: StoredEndpointVersion | null = null;
	const record = async (outcome: RunRecord["outcome"], answer: unknown, failure?: ApiError) => {
		const run: RunRecord = {
			endpoint: endpoint.id,
			version: version?.version ?? null,
			token: deps.token,
			at: started,
			outcome,
			ms: Math.max(0, deps.now() - started),
			...(outcome === "answered"
				? costOf(answer)
				: { scanned_bytes: 0, billed_bytes: 0, cost_usd: 0 }),
			...(failure
				? {
						failure: {
							execution_id: executionId,
							status: failure.status,
							code: failure.body.code,
							message:
								outcome === "failed"
									? buildExecutionMessage({
											succeeded: false,
											execution_type: "inline",
											...(version ? { version: version.version } : {}),
											error: failure.body.code,
										})
									: `Endpoint execution failed · invalid request · ${failure.body.attr ? `${failure.body.attr}: ` : ""}${failure.body.detail}`,
						},
					}
				: {}),
		};
		const recorded = deps.store.recordEndpointRun(run).catch((error: unknown) => {
			console.error(
				"an endpoint's run was not recorded",
				error instanceof Error ? error.message : "error",
			);
		});
		if (deps.waitUntil) deps.waitUntil(recorded);
		else await recorded;
	};
	try {
		const input = readRunInput(raw);
		version =
			input.version === undefined || input.version === endpoint.current_version
				? found.version
				: ((await definitionOf(deps.store, deps.cache, deps.project, name, input.version))
						?.version ?? null);
		if (!version) {
			throw new ApiError(404, {
				type: "invalid_request",
				code: "not_found",
				detail: `Version ${input.version} not found for endpoint '${name}'`,
				attr: "version",
				extra: { current_version: endpoint.current_version },
			});
		}
		if (!version.is_active)
			throw invalid(
				"invalid_value",
				`Version ${version.version} is inactive and cannot be executed.`,
				"version",
			);
		const ran = await runVersion(endpoint, version, input, deps);
		await record(ran.cached ? "cached" : "answered", ran.answer);
		return json({
			endpoint: {
				name: endpoint.name,
				version: version.version,
				version_created_at: iso(version.created_at),
			},
			execution_id: executionId,
			answer: input.debug ? ran.answer : withoutSql(ran.answer),
		});
	} catch (thrown) {
		const error =
			thrown instanceof ApiError
				? thrown
				: new ApiError(500, {
						type: "server_error",
						code: "internal",
						detail: "something went wrong on the server; its logs say what",
					});
		if (!(thrown instanceof ApiError))
			console.error(
				"an endpoint's run failed",
				thrown instanceof Error ? `${thrown.name}: ${thrown.message}` : "error",
			);
		await record(FAILED.has(error.body.code) ? "failed" : "refused", null, error);
		throw withExecutionId(error, executionId);
	}
}

/** The epoch a kept answer is keyed by; null where it cannot be read, a failed read among them. */
async function epochOf(read: () => Promise<string | null>): Promise<string | null> {
	try {
		return await read();
	} catch (error) {
		console.error(
			"an endpoint's erasure epoch unreadable",
			error instanceof Error ? error.name : "error",
		);
		return null;
	}
}

/** The answer a version gives a run: from the endpoint's cache, or asked and kept. */
async function runVersion(
	endpoint: StoredEndpoint,
	version: StoredEndpointVersion,
	input: RunInput,
	deps: RunDeps,
): Promise<{ answer: unknown; cached: boolean }> {
	const query = version.query;
	const sql = query.kind === "sql";
	if (!sql && (input.limit !== undefined || input.offset !== undefined)) {
		const field = input.offset !== undefined ? "offset" : "limit";
		throw invalid(
			"invalid_value",
			`${field} is only supported for SQL endpoints: a question's answer is its kind's, whole`,
			field,
		);
	}
	const prepared = sql
		? prepareSql(query as unknown as SqlDefinition, input, deps)
		: prepareQuestion(query, input, deps);
	const freshness = version.data_freshness_seconds;
	// The project's erasure epoch, read before the run is asked (§3.8): an answer kept under
	// one from before an erasure is not read after it. Unreadable, nothing is read or kept.
	const epoch = deps.cache && deps.epoch && !input.dry_run ? await epochOf(deps.epoch) : undefined;
	const key =
		deps.cache && epoch !== null
			? `endpoint-answer:${await sha256(
					canonical({
						project: deps.project,
						zone: deps.zone,
						endpoint: endpoint.id,
						version: version.version,
						variables: prepared.key,
						window: input.window ?? null,
						limit: input.limit ?? null,
						offset: input.offset ?? null,
						...(epoch === undefined ? {} : { epoch }),
					}),
				)}`
			: null;
	const now = deps.now();
	if (key && deps.cache && !input.refresh && !input.dry_run) {
		const kept = (await deps.cache.get(key)) as { computed_at: number; answer: Json } | null;
		// Read only while younger than the version's freshness now: lowering it takes effect at once.
		if (kept && now - kept.computed_at < freshness * 1000) {
			const answer = kept.answer;
			return {
				answer: {
					...answer,
					meta: {
						...(isObject(answer.meta) ? answer.meta : {}),
						cached: true,
						computed_at: iso(kept.computed_at),
					},
				},
				cached: true,
			};
		}
	}
	const budget = [input.max_bytes, version.max_bytes].filter(
		(one): one is number => typeof one === "number",
	);
	const maxBytes = budget.length > 0 ? Math.min(...budget, deps.maxBytes) : undefined;
	const answer = await prepared.ask(maxBytes);
	if (key && deps.cache && !input.dry_run) {
		await deps.cache.put(key, { computed_at: now, answer }, freshness);
	}
	return { answer, cached: false };
}

interface Prepared {
	/** What the answer cache keys it by: its variables after defaults, as written. */
	key: unknown;
	ask(maxBytes: number | undefined): Promise<unknown>;
}

/** A breakdown a question's variable may name: one of a property, its value the property's. */
interface Variable {
	type: string;
	property: string;
	group_type_index?: number;
	/** Why its values are not the property's: it is binned, or its URLs normalized. */
	bent?: string;
}

/** The variables a question takes: its breakdowns' properties, as PostHog's `iter_breakdowns`. */
function questionVariables(question: Json): Map<string, Variable> {
	const found = new Map<string, Variable>();
	if (!BREAKDOWN_KINDS.has(String(question.kind)) || !Array.isArray(question.breakdowns))
		return found;
	for (const item of question.breakdowns) {
		if (!isObject(item) || typeof item.property !== "string" || item.type === "cohort") continue;
		if (found.has(item.property)) continue;
		found.set(item.property, {
			type: String(item.type),
			property: item.property,
			...(typeof item.group_type_index === "number"
				? { group_type_index: item.group_type_index }
				: {}),
			...(item.histogram_bin_count !== undefined && item.histogram_bin_count !== null
				? { bent: "binned into ranges" }
				: item.normalize_url === true
					? { bent: "URLs normalized" }
					: {}),
		});
	}
	return found;
}

/** Unknown variables, in PostHog's words; a run's dates named apart. */
function unknownVariables(names: string[]): ApiError {
	const sorted = [...names].sort();
	const dates = sorted.some((name) => name === "date_from" || name === "date_to");
	return invalid(
		"invalid_value",
		`Unknown variable(s): ${sorted.join(", ")}${dates ? '. A run\'s dates are its `window`: {"from", "to"}' : ""}`,
		"variables",
	);
}

/**
 * A question's run, PostHog's insight endpoint run: each breakdown variable
 * an `exact` filter of its breakdown's type — `""` or null its property not
 * set; an expression's breakdown `(expr) = value` or `IS NULL` — and the
 * run's window over the question's, laid over it as a dashboard's filters
 * are (`overlay.ts`). A filter that cannot be made refuses the run, never
 * answers it unfiltered.
 */
function prepareQuestion(stored: Json, input: RunInput, deps: RunDeps): Prepared {
	const { v: _version, ...saved } = currentQuestion(stored);
	const known = questionVariables(saved);
	const given = input.variables ?? {};
	const unknown = Object.keys(given).filter((name) => !known.has(name));
	if (unknown.length > 0) throw unknownVariables(unknown);
	const filters: OverlayFilter[] = [];
	for (const [name, value] of Object.entries(given)) {
		const variable = known.get(name) as Variable;
		const attr = `variables.${name}`;
		if (variable.bent) {
			throw invalid(
				"invalid_value",
				`\`${attr}\` names a breakdown whose values are not its property's (${variable.bent}): it takes no variable`,
				attr,
			);
		}
		if (
			value !== null &&
			typeof value !== "string" &&
			typeof value !== "number" &&
			typeof value !== "boolean"
		)
			throw invalid(
				"invalid_value",
				`\`${attr}\` is one value: a string, a number or a boolean`,
				attr,
			);
		const unset = value === null || value === "";
		if (variable.type === "sql") {
			let predicate: string;
			try {
				predicate = unset
					? `(${variable.property}) IS NULL`
					: `(${variable.property}) =${sqlLiteral(value as SqlValue, `\`${attr}\``)}`;
			} catch {
				throw invalid(
					"invalid_value",
					`Could not apply filter for breakdown variable '${name}'`,
					"variables",
				);
			}
			filters.push({ type: "sql", key: predicate });
			continue;
		}
		filters.push({
			type: variable.type,
			key: variable.property,
			operator: unset ? "is_not_set" : "exact",
			...(unset ? {} : { value }),
			...(variable.group_type_index === undefined
				? {}
				: { group_type_index: variable.group_type_index }),
		});
	}
	const layer: Layer = {
		...(input.window ? { window: input.window } : {}),
		...(filters.length ? { filters } : {}),
	};
	const laid = overlay(saved as QuestionJson, layer, undefined);
	return {
		key: given,
		ask: async (maxBytes) => {
			const question = readQuestion({
				...laid,
				...(input.refresh ? { refresh: true } : {}),
				...(input.dry_run ? { dry_run: true } : {}),
				...(maxBytes === undefined ? {} : { max_bytes: maxBytes }),
			}) as WholeQuestion;
			return deps.askQuestion(question);
		},
	};
}

/**
 * An SQL run: each declared variable the run's value, of its type, else its
 * default, else refused; the run's window over the query's; its values
 * spliced in, compiled and priced as `POST /v0/sql`'s; its rows read whole,
 * `offset` of them dropped, as Basin SQL has no `OFFSET`.
 */
function prepareSql(stored: SqlDefinition, input: RunInput, deps: RunDeps): Prepared {
	const declared = stored.variables ?? {};
	const given = input.variables ?? {};
	const unknown = Object.keys(given).filter((name) => !Object.hasOwn(declared, name));
	if (unknown.length > 0) throw unknownVariables(unknown);
	const timezone = stored.timezone ?? deps.zone;
	const clock: Clock = { ...deps.clock(), zone: Zone.of(knownZone(timezone) ? timezone : "UTC") };
	const values: Record<string, SqlValue> = {};
	const written: Record<string, unknown> = {};
	for (const [name, declaration] of Object.entries(declared)) {
		const attr = `variables.${name}`;
		const value = Object.hasOwn(given, name) ? given[name] : declaration.default;
		if (value === undefined)
			throw invalid(
				"missing_field",
				`Required variable(s) '${name}' not provided: \`${attr}\` has no default`,
				attr,
			);
		written[name] = value;
		values[name] = variableValue(declaration.type, value, clock, attr);
	}
	const limit = input.limit ?? DEFAULT_ROWS;
	const offset = input.offset ?? 0;
	if (offset + limit > MAX_ROWS) {
		throw invalid(
			"invalid_value",
			`\`offset\` and \`limit\` read at most ${MAX_ROWS} rows together: Basin SQL has no OFFSET, so a page past them is read and dropped. Page by a column the query orders on instead`,
			"offset",
		);
	}
	return {
		key: written,
		ask: async (maxBytes) => {
			if (!hasParser()) {
				throw notConfigured("SQL needs its parser, which this deployment has not been given");
			}
			return runSqlDefinition(
				stored,
				{
					values,
					window: input.window,
					limit,
					offset,
					dry_run: input.dry_run,
					max_bytes: maxBytes,
				},
				await deps.sqlAnswering(stored.query),
			);
		},
	};
}

// ---------------------------------------------------------------------------
// What runs left: the log, and usage.

const LOG_LEVELS = new Set(["DEBUG", "LOG", "INFO", "WARN", "ERROR"]);
const DAY_MS = 24 * 3_600_000;

/**
 * `GET /v0/endpoints/{name}/logs`: its failed and refused runs, PostHog's
 * log entries' shape and parameters (`posthog/api/log_entries.py`): `limit`
 * 1 to 500 (50), `after` (7 days back unless said), `before`, `level`,
 * `search` and `instance_id`, a run's `execution_id`.
 */
export async function endpointLogs(store: LibraryClient, name: string, url: URL, now: number) {
	const params = readParams(url, ["limit", "after", "before", "level", "search", "instance_id"]);
	const limitText = params.get("limit");
	const limit = limitText === null ? 50 : Number(limitText);
	if (!Number.isInteger(limit) || limit < 1 || limit > 500)
		throw invalid("invalid_input", "Ensure this value is between 1 and 500.", "limit");
	const instant = (param: string) => {
		const value = params.get(param);
		if (value === null) return undefined;
		const at = Date.parse(value);
		if (Number.isNaN(at))
			throw invalid(
				"invalid_input",
				"Datetime has wrong format. Use an ISO 8601 date-time.",
				param,
			);
		return at;
	};
	const before = instant("before");
	const after = instant("after") ?? (before ?? now) - 7 * DAY_MS;
	const levels = params
		.get("level")
		?.split(",")
		.filter(Boolean)
		.map((level) => level.toUpperCase());
	for (const level of levels ?? []) {
		if (!LOG_LEVELS.has(level))
			throw invalid(
				"invalid_input",
				`"${level}" is not a log level: DEBUG, LOG, INFO, WARN or ERROR.`,
				"level",
			);
	}
	const search = params.get("search") ?? undefined;
	const instanceId = params.get("instance_id") ?? undefined;
	const rows = await store.endpointFailures(name, {
		limit,
		after,
		...(before === undefined ? {} : { before }),
		...(levels ? { levels } : {}),
		...(search ? { search } : {}),
		...(instanceId ? { instanceId } : {}),
	});
	if (!rows) throw noEndpoint(name);
	return {
		results: rows.map((row) => ({
			log_source_id: row.endpoint,
			instance_id: row.execution_id,
			timestamp: iso(row.at),
			level: "ERROR",
			message: row.message,
			version: row.version,
			token: row.token,
			status: row.status,
			code: row.code,
		})),
	};
}

const BREAKDOWNS = ["endpoint", "version", "token", "status"] as const;
type UsageBreakdown = (typeof BREAKDOWNS)[number];

interface Measures {
	requests: number;
	cached: number;
	errors: number;
	error_rate: number;
	scanned_bytes: number;
	billed_bytes: number;
	cost_usd: number;
	mean_ms: number | null;
	p95_ms: number | null;
}

/** The bound of the bucket the 95th percentile of these runs falls in. */
function p95Of(buckets: number[], total: number): number | null {
	if (total === 0) return null;
	const target = Math.ceil(total * 0.95);
	let seen = 0;
	for (const [i, count] of buckets.entries()) {
		seen += count;
		if (seen >= target) {
			const bound = DURATION_BUCKETS_MS[i] as number;
			return Number.isFinite(bound) ? bound : (DURATION_BUCKETS_MS[i - 1] as number);
		}
	}
	return null;
}

function measuresOf(rows: readonly UsageRow[]): Measures {
	const sum = (
		key: "calls" | "cached" | "errors" | "scanned_bytes" | "billed_bytes" | "cost_usd" | "ms",
	) => rows.reduce((n, row) => n + row[key], 0);
	const calls = sum("calls");
	const errors = sum("errors");
	const buckets = DURATION_BUCKETS_MS.map((_, i) =>
		rows.reduce((n, row) => n + (row.buckets[i] ?? 0), 0),
	);
	return {
		requests: calls,
		cached: sum("cached"),
		errors,
		error_rate: calls > 0 ? errors / calls : 0,
		scanned_bytes: sum("scanned_bytes"),
		billed_bytes: sum("billed_bytes"),
		cost_usd: sum("cost_usd"),
		mean_ms: calls > 0 ? sum("ms") / calls : null,
		p95_ms: p95Of(buckets, calls),
	};
}

/** A status's share of these measures: runs split by whether they failed; times not split. */
function statusMeasures(all: Measures, status: "success" | "error"): Measures {
	return status === "success"
		? {
				...all,
				requests: all.requests - all.errors,
				errors: 0,
				error_rate: 0,
				mean_ms: null,
				p95_ms: null,
			}
		: {
				requests: all.errors,
				cached: 0,
				errors: all.errors,
				error_rate: all.errors > 0 ? 1 : 0,
				scanned_bytes: 0,
				billed_bytes: 0,
				cost_usd: 0,
				mean_ms: null,
				p95_ms: null,
			};
}

/**
 * `GET /v0/endpoint_usage`: runs' counts and costs over a window (`from`,
 * `to`), by hour or day in the project's zone (`interval`), of every
 * endpoint or those named (`endpoint`, repeated), split by `breakdown`
 * (`endpoint`, `version`, `token` or `status`), with the window before it
 * (`compare`). Every token's runs count, as each run records itself.
 */
export async function endpointUsage(store: LibraryClient, url: URL, clock: Clock) {
	const params = readParams(url, ["from", "to", "interval", "endpoint", "breakdown", "compare"]);
	const zone = clock.zone ?? UTC;
	const hourOf = (at: number) => Math.floor(at / 3_600_000) * 3_600_000;
	const from = instantOf(one(params, "from", 64) ?? "-7d", "from", clock, "from");
	const toText = one(params, "to", 64);
	// Up to now, its hour's runs so far included: they are counted by the hour.
	const to =
		toText === undefined ? hourOf(clock.now) + 3_600_000 : instantOf(toText, "to", clock, "to");
	if (from >= to) throw invalid("invalid_value", "`from` must be before `to`", "from");
	const interval = one(params, "interval", 8) ?? "day";
	if (interval !== "hour" && interval !== "day")
		throw invalid("invalid_value", "`interval` must be `hour` or `day`", "interval");
	const breakdown = one(params, "breakdown", 16);
	if (breakdown !== undefined && !(BREAKDOWNS as readonly string[]).includes(breakdown))
		throw invalid(
			"invalid_value",
			`\`breakdown\` must be ${BREAKDOWNS.map((one) => `\`${one}\``).join(", ")}`,
			"breakdown",
		);
	const compare = one(params, "compare", 5);
	if (compare !== undefined && compare !== "true" && compare !== "false")
		throw invalid("invalid_value", "`compare` must be `true` or `false`", "compare");
	const names = params.getAll("endpoint");
	const by =
		breakdown === "status" || breakdown === undefined
			? null
			: (breakdown as Exclude<UsageBreakdown, "status">);
	const rows = await store.endpointUsage({
		from: hourOf(from),
		to,
		...(names.length ? { names } : {}),
		by,
	});
	const periods: number[] = [];
	for (
		let at = zone.startOf(from, interval, clock.weekStart);
		at < to;
		at = zone.endOf(at, interval, clock.weekStart)
	)
		periods.push(at);
	const periodOf = new Map<number, number>();
	for (const row of rows)
		if (!periodOf.has(row.hour))
			periodOf.set(row.hour, zone.startOf(row.hour, interval, clock.weekStart));
	const keyOf = (row: UsageRow): string | number | null =>
		by === "endpoint"
			? row.name
			: by === "version"
				? `${row.name} v${row.version}`
				: by === "token"
					? row.token
					: null;
	const groups = new Map<string | number | null, UsageRow[]>();
	for (const row of rows) {
		const key = keyOf(row);
		groups.set(key, [...(groups.get(key) ?? []), row]);
	}
	if (groups.size === 0 && by === null) groups.set(null, []);
	const seriesOf = (
		key: string | number | null,
		group: readonly UsageRow[],
		shape: (measures: Measures) => Measures,
	) => {
		const byPeriod = new Map<number, UsageRow[]>();
		for (const row of group) {
			const period = periodOf.get(row.hour) as number;
			byPeriod.set(period, [...(byPeriod.get(period) ?? []), row]);
		}
		return {
			breakdown_value: key,
			totals: shape(measuresOf(group)),
			points: periods.map((period) => ({
				period: zone.iso(period),
				...shape(measuresOf(byPeriod.get(period) ?? [])),
			})),
		};
	};
	const series =
		breakdown === "status"
			? (["success", "error"] as const).map((status) =>
					seriesOf(status, rows, (measures) => statusMeasures(measures, status)),
				)
			: [...groups.entries()].map(([key, group]) => seriesOf(key, group, (measures) => measures));
	let previous: Measures | undefined;
	if (compare === "true") {
		const before = await store.endpointUsage({
			from: hourOf(from - (to - from)),
			to: from,
			...(names.length ? { names } : {}),
			by: null,
		});
		previous = measuresOf(before);
	}
	return {
		window: { from: zone.iso(from), to: zone.iso(to) },
		timezone: zone.name,
		interval,
		totals: measuresOf(rows),
		...(previous ? { previous } : {}),
		series,
	};
}

// ---------------------------------------------------------------------------
// An endpoint's own OpenAPI document.

const OPENAPI_TYPES: Record<VariableType, Json> = {
	string: { type: "string" },
	number: { type: "number" },
	boolean: { type: "boolean" },
	list: { type: "array", items: { type: "string" }, minItems: 1, maxItems: 100 },
	date: {
		type: "string",
		description:
			"An instant: an ISO 8601 date or date-time with its offset, or relative in PostHog's syntax, `-30d`",
	},
};

/** `GET /v0/endpoints/{name}/openapi.json`, `?version=N`: the run's document, of that version. */
export async function endpointDocument(
	store: LibraryClient,
	name: string,
	url: URL,
	origin: string,
) {
	const params = readParams(url, ["version"]);
	const version = versionParam(params);
	const found = await store.endpoint(name, version);
	if (!found) throw noEndpoint(name);
	if (!found.version) throw notFound(`Version ${version} not found`);
	return endpointOpenApi({ endpoint: found.endpoint, version: found.version }, origin);
}

/**
 * `GET /v0/endpoints/{name}/openapi.json`, PostHog's `generate_openapi_spec`
 * (`EP/openapi.py`): an OpenAPI 3.1 document of the one run, its `variables`
 * typed from the version's declarations, those without a default required —
 * and `variables` itself where any is — or a question's breakdowns, never
 * required, a run filtering by none of them answering every value.
 */
export function endpointOpenApi(view: EndpointView, origin: string): Json {
	const { endpoint, version } = view;
	const query = version.query;
	const description = version.description || `Plovent endpoint: ${endpoint.name}`;
	const properties: Json = {};
	const required: string[] = [];
	if (query.kind === "sql") {
		for (const [name, declaration] of Object.entries(
			((query as unknown as SqlDefinition).variables ?? {}) as Record<
				string,
				{ type: VariableType; default?: unknown }
			>,
		)) {
			properties[name] = {
				...OPENAPI_TYPES[declaration.type],
				...(OPENAPI_TYPES[declaration.type].description
					? {}
					: { description: `Variable: ${name}` }),
				...(declaration.default === undefined ? {} : { example: declaration.default }),
			};
			if (declaration.default === undefined) required.push(name);
		}
	} else {
		for (const variable of questionVariables(currentQuestion(query)).values()) {
			if (variable.bent) continue;
			properties[variable.property] = {
				type: ["string", "number", "boolean", "null"],
				description: `Filter by the ${variable.property} breakdown's value; \`""\` or null for none`,
			};
		}
	}
	const variables =
		Object.keys(properties).length > 0
			? {
					type: "object",
					description:
						query.kind === "sql"
							? "The query's variables, by name, each of its declared type"
							: "The question's breakdowns, by property: each a value to filter its breakdown to",
					properties,
					additionalProperties: false,
					...(required.length > 0 ? { required } : {}),
				}
			: null;
	const run: Json = {
		type: "object",
		additionalProperties: false,
		properties: {
			version: {
				type: "integer",
				minimum: 1,
				description: `Specific endpoint version to execute (1-${endpoint.current_version}). Defaults to latest.`,
			},
			...(variables ? { variables: { $ref: "#/components/schemas/Variables" } } : {}),
			window: { $ref: "#/components/schemas/Window" },
			...(query.kind === "sql"
				? {
						limit: {
							type: "integer",
							minimum: 1,
							maximum: MAX_ROWS,
							description: "Rows to answer: 100 unless said",
						},
						offset: {
							type: "integer",
							minimum: 0,
							description: "Rows to skip, with `limit`: the two together at most 50,000",
						},
					}
				: {}),
			refresh: {
				type: "boolean",
				default: false,
				description: "`true` asks again, rather than the endpoint's cache, and keeps the answer",
			},
			dry_run: {
				type: "boolean",
				default: false,
				description: "`true` prices it and reads nothing",
			},
			max_bytes: { type: "integer", minimum: 1, description: "Refused above this many bytes" },
			debug: {
				type: "boolean",
				default: false,
				description: "Whether to include debug information (the SQL that ran) in the response",
			},
		},
		...(required.length > 0 ? { required: ["variables"] } : {}),
	};
	const error = {
		content: { "application/json": { schema: { $ref: "#/components/schemas/Error" } } },
	};
	return {
		openapi: "3.1.0",
		info: { title: endpoint.name, description, version: String(version.version) },
		servers: [{ url: origin }],
		paths: {
			[pathOf(endpoint.name)]: {
				post: {
					operationId: `run_${endpoint.name.replaceAll("-", "_")}`,
					summary: `Execute ${endpoint.name}`,
					description,
					security: [{ bearer: ["endpoint:read"] }],
					requestBody: {
						required: required.length > 0,
						content: {
							"application/json": { schema: { $ref: "#/components/schemas/EndpointRunRequest" } },
						},
					},
					responses: {
						"200": {
							description: "The run's answer",
							content: {
								"application/json": {
									schema: {
										type: "object",
										properties: {
											endpoint: {
												type: "object",
												properties: {
													name: { type: "string" },
													version: { type: "integer" },
													version_created_at: { type: "string" },
												},
											},
											execution_id: { type: "string" },
											answer: {
												type: "object",
												description:
													query.kind === "sql"
														? "`POST /v0/sql`'s answer: `results.columns`, `types`, `rows` and `has_more`, and `meta`"
														: `\`POST /v0/query\`'s answer to a \`${String(query.kind)}\`: \`results\` and \`meta\``,
												properties: {
													kind: { type: "string" },
													results: {},
													meta: { type: "object" },
												},
												required: ["kind", "results", "meta"],
											},
										},
										required: ["endpoint", "execution_id", "answer"],
									},
								},
							},
						},
						"400": {
							description: "A variable, or a field of the run, is wrong: `attr` names it",
							...error,
						},
						"401": { description: "No token, or not one this deployment issued", ...error },
						"403": { description: "The token lacks `endpoint:read`", ...error },
						"404": { description: "No such active endpoint, or version", ...error },
						"422": {
							description:
								"Over its budget (`over_budget`), or refused by Basin SQL (`engine_refused`)",
							...error,
						},
						"429": {
							description:
								"The token's hourly budget is spent (`hourly_budget`), or Basin SQL is throttling (`throttled`): `Retry-After` says when",
							...error,
						},
						"502": { description: "Basin SQL failed: trying again may work", ...error },
					},
				},
			},
		},
		components: {
			securitySchemes: {
				bearer: {
					type: "http",
					scheme: "bearer",
					description: "A Plovent API token holding `endpoint:read`",
				},
			},
			schemas: {
				Error: {
					type: "object",
					description: "An error, as PostHog lays its out",
					properties: {
						type: { type: "string" },
						code: {
							type: "string",
							description: "What to branch on: `over_budget`, `engine_refused`, …",
						},
						detail: { type: "string" },
						attr: { type: "string", description: "The field at fault, when one is" },
						extra: { type: "object", description: "`execution_id`, the run's, and more" },
					},
					required: ["type", "code", "detail"],
				},
				Window: {
					type: "object",
					description:
						"The window read in place of the query's own: `from` included, `to` not; an instant, a date, or relative (`-7d`)",
					properties: {
						from: { type: ["string", "integer"] },
						to: { type: ["string", "integer"] },
					},
					additionalProperties: false,
				},
				EndpointRunRequest: run,
				...(variables ? { Variables: variables } : {}),
			},
		},
	};
}
