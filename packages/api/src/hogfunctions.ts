/**
 * PostHog's hog functions, `destination`s and `internal_destination`s (API.md
 * §5.25): the first run on events, the second on the internal events Plovent
 * emits, an insight alert's (§5.29). Kept with the
 * project's flags, actions and settings, which their filters compile with;
 * checked and compiled as PostHog's serializer does (`@plovent/destinations`'
 * `saveHogFunction`), their secret inputs sealed; run by the queue's
 * consumer, whose project object keeps their health, logs and metrics.
 * Deleting one is a `PATCH` with `deleted: true`, as in PostHog, which can
 * be undone with `false`.
 */

import type { FlagStore, StoredCohort } from "@plovent/flags";
import {
	compileStoredFilters,
	DEFAULT_STATUS,
	DestinationValidationError,
	type DestinationsObject,
	EMAIL_NOT_CONFIGURED,
	EMAIL_TEMPLATE_ID,
	type EmailSender,
	type FilterContext,
	type Fetcher,
	hogFunctionJson,
	type HogFunctionStatus,
	type HogFunctionTemplate,
	type InvocationGlobals,
	minimalHogFunctionJson,
	runnableOf,
	saveHogFunction,
	type SecretBox,
	type StoredHogFunction,
	TEMPLATES,
	templateById,
	templateJson,
	testInvocation,
	WatcherState,
	type Inputs,
} from "@plovent/destinations";
import { ApiError, conflict, invalid, notConfigured, notFound } from "./errors.ts";
import { searchTerm, trigramSearch } from "./search.ts";
import { settingsOf } from "./settings.ts";
import { type Clock, instantOf } from "./time.ts";

/** What hog functions need besides the flags object. */
export interface DestinationsDeps {
	slack?: { clientId: string; clientSecret: string; redirect: string } | undefined;
	/** The project's destinations' object: health, logs, metrics. */
	object: DestinationsObject;
	/** What seals and opens secret inputs; null where `ENCRYPTION_KEY` is not set. */
	box: SecretBox | null;
	/** Where a test invocation's real requests go. */
	fetch: Fetcher;
	/**
	 * The deployment's Email Service binding and sender (`EMAIL`, `EMAIL_FROM`).
	 * Without it, email is off: an email destination is not made or turned on.
	 */
	email?: EmailSender | undefined;
}

/**
 * A hog function's body is larger than a question: it may hold PostHog's
 * 100 KB of code (`MAX_HOG_CODE_SIZE_BYTES`), escaped, and the configuration
 * beside it, so the code's own limit is the one a caller meets.
 */
export const MAX_HOG_FUNCTION_BODY_BYTES = 256 * 1024;

const noHogFunction = (id: string) => notFound(`there is no hog function with the id ${id}`);
const noTemplate = (id: string) => notFound(`there is no hog function template with the id ${id}`);

/** A path's segments as this API writes them: `inputs_schema[0].type`. */
const attrPath = (attr: string | undefined) => attr?.replace(/\.(\d+)(?=\.|$)/g, "[$1]");

/** A save refused, in this API's shape: the first field's problem, every input's beside it. */
export function refusalOf(error: DestinationValidationError): ApiError {
	const choice = error.message.endsWith("is not a valid choice.");
	const refused = invalid(
		choice ? "invalid_choice" : "invalid_input",
		error.message,
		attrPath(error.attr),
	);
	if (error.errors && Object.keys(error.errors).length > 1)
		refused.body.extra = { errors: error.errors };
	return refused;
}

/** What a project's filters compile with: its actions, test-account filters and cohorts. */
export async function filterContextOf(store: FlagStore): Promise<FilterContext> {
	const [actions, settings, listed] = await Promise.all([
		store.listActions(),
		store.projectSettings(),
		store.list(),
	]);
	const cohorts = new Map<number, StoredCohort>(
		listed.cohorts.map((cohort) => [cohort.id, cohort]),
	);
	return {
		actions: new Map(
			actions
				.filter((action) => !action.deleted)
				.map((action) => [action.id, { steps: action.steps }]),
		),
		testAccountFilters: settingsOf(settings).test_account_filters,
		cohort: (id) => {
			const cohort = cohorts.get(id) ?? null;
			return (
				cohort && {
					id: cohort.id,
					name: cohort.name,
					is_static: cohort.is_static,
					filters: cohort.filters,
				}
			);
		},
	};
}

/** A function's secret inputs, opened; none where it has none. */
async function secretsOf(fn: StoredHogFunction, box: SecretBox | null): Promise<Inputs> {
	if (!fn.encrypted_inputs) return {};
	if (!box) throw keyMissing();
	return box.open(fn.encrypted_inputs, fn.id);
}

const keyMissing = () =>
	new ApiError(501, {
		type: "server_error",
		code: "not_configured",
		detail:
			"hog functions' secret inputs need the ENCRYPTION_KEY secret: 32 random bytes in base64, `wrangler secret put ENCRYPTION_KEY`",
	});

/** The secret inputs set, by key: what reads back as `{"secret": true}`. */
async function secretKeysOf(fn: StoredHogFunction, box: SecretBox | null): Promise<Set<string>> {
	if (!fn.encrypted_inputs || !box)
		return new Set(
			fn.encrypted_inputs
				? fn.inputs_schema.filter((item) => item.secret).map((item) => item.key)
				: [],
		);
	return new Set(
		Object.entries(await box.open(fn.encrypted_inputs, fn.id))
			.filter(([, value]) => value)
			.map(([key]) => key),
	);
}

/**
 * Each function's status: an enabled one's from its object, PostHog's
 * default for one off, or where the object cannot say (`HogFunction.status`).
 */
export async function statusesOf(
	fns: readonly StoredHogFunction[],
	object: DestinationsObject,
): Promise<Map<string, HogFunctionStatus>> {
	const enabled = fns.filter((fn) => fn.enabled).map((fn) => fn.id);
	let kept: Record<string, HogFunctionStatus> | null = {};
	if (enabled.length > 0) kept = await object.statuses(enabled).catch(() => null);
	const statusOf = (fn: StoredHogFunction) =>
		!fn.enabled || kept === null
			? DEFAULT_STATUS
			: (kept[fn.id] ?? { state: WatcherState.healthy, tokens: 10_000 });
	return new Map(fns.map((fn) => [fn.id, statusOf(fn)]));
}

export async function hogFunctionOut(
	fn: StoredHogFunction,
	deps: DestinationsDeps,
): Promise<Record<string, unknown>> {
	const status = (await statusesOf([fn], deps.object)).get(fn.id) ?? DEFAULT_STATUS;
	return hogFunctionJson(
		fn,
		status,
		fn.template_id ? templateById(fn.template_id) : undefined,
		await secretKeysOf(fn, deps.box),
	);
}

const LIST_PARAMS = new Set([
	"type",
	"enabled",
	"search",
	"full",
	"id",
	"created_by",
	"filters",
	"filter_groups",
]);

/** `?enabled=` as Django's `NullBooleanSelect` reads it; any other value filters nothing. */
const ENABLED_VALUES = new Map([
	["True", true],
	["true", true],
	["2", true],
	["False", false],
	["false", false],
	["3", false],
]);

const isContainer = (value: unknown): value is object =>
	value !== null && typeof value === "object";

/** Python's truth: an empty list, dict or string is false. */
const pythonTruthy = (value: unknown): boolean =>
	Array.isArray(value)
		? value.length > 0
		: isContainer(value)
			? Object.keys(value).length > 0
			: Boolean(value);

/**
 * PostgreSQL's `jsonb @>` (`JsonbDeepContains`): an object holds each of the
 * other's keys with a value holding its value; an array holds each of the
 * other's elements somewhere; scalars are equal. At the top a scalar is an
 * array of one, which an array may hold.
 */
export function jsonbContains(left: unknown, right: unknown): boolean {
	if (isContainer(left) && isContainer(right)) return containsContainer(left, right);
	if (isContainer(right)) return false;
	if (!isContainer(left)) return left === right;
	return Array.isArray(left) && left.some((item) => !isContainer(item) && item === right);
}

function containsContainer(left: object, right: object): boolean {
	if (Array.isArray(left) !== Array.isArray(right)) return false;
	if (Array.isArray(left)) {
		const containers = left.filter(isContainer);
		return (right as unknown[]).every((item) =>
			isContainer(item)
				? containers.some((candidate) => containsContainer(candidate, item))
				: left.some((candidate) => !isContainer(candidate) && candidate === item),
		);
	}
	const held = left as Record<string, unknown>;
	return Object.entries(right).every(([key, value]) => {
		if (!Object.hasOwn(held, key)) return false;
		const kept = held[key];
		if (isContainer(kept) !== isContainer(value)) return false;
		return isContainer(value) ? containsContainer(kept as object, value) : kept === value;
	});
}

/** `?filter_groups=` and `?filters=`, as JSON: the groups a function's filters must hold one of. */
function filterGroupsOf(params: URLSearchParams): unknown[] {
	const groups: unknown[] = [];
	const filterGroups = params.get("filter_groups");
	if (filterGroups) {
		let parsed: unknown;
		try {
			parsed = JSON.parse(filterGroups);
		} catch {
			throw invalid("invalid_input", "Invalid filter_groups", "filter_groups");
		}
		if (!Array.isArray(parsed))
			throw invalid("invalid_input", "Invalid filter_groups", "filter_groups");
		groups.push(...parsed);
	}
	const filters = params.get("filters");
	if (filters) {
		try {
			groups.push(JSON.parse(filters));
		} catch {
			throw invalid("invalid_input", "Invalid filters", "filters");
		}
	}
	return groups.filter(pythonTruthy);
}

/**
 * `GET /v0/hog_functions` (PostHog's `HogFunctionViewSet.list`): deleted
 * ones left out; those whose filters hold one of `filter_groups` or
 * `filters`; by `type`, `enabled`, `id` and `created_by`; then by `search`,
 * best first and each saying how it matched, or else by execution order
 * then the newest change.
 */
export async function listHogFunctions(
	url: URL,
	store: FlagStore,
	deps: DestinationsDeps,
): Promise<Record<string, unknown>> {
	for (const key of url.searchParams.keys()) {
		if (!LIST_PARAMS.has(key))
			throw invalid("unknown_parameter", `\`${key}\` is not a parameter of this list`, key);
	}
	const params = url.searchParams;
	let fns = ((await store.listHogFunctions()) as unknown as StoredHogFunction[]).filter(
		(fn) => !fn.deleted,
	);
	const groups = filterGroupsOf(params);
	if (groups.length > 0)
		fns = fns.filter((fn) => groups.some((group) => jsonbContains(fn.filters, group)));
	const types = params.get("type");
	if (types) {
		const wanted = new Set(types.split(","));
		fns = fns.filter((fn) => wanted.has(fn.type));
	}
	const enabled = ENABLED_VALUES.get(params.get("enabled") ?? "");
	if (enabled !== undefined) fns = fns.filter((fn) => fn.enabled === enabled);
	const id = params.get("id");
	if (id) fns = fns.filter((fn) => fn.id === id);
	const createdBy = params.get("created_by");
	if (createdBy) fns = fns.filter((fn) => fn.created_by === createdBy);
	// Matched after every other filter, so an exact match those leave out hides no similar one.
	const term = searchTerm(params.get("search"));
	let listed: { fn: StoredHogFunction; match?: "exact" | "similar" }[];
	if (term !== null) {
		listed = trigramSearch(fns, term, (fn) => ({
			name: fn.name ?? "",
			description: fn.description,
		})).map(({ row, match }) => ({
			fn: row,
			match,
		}));
	} else {
		// PostHog's `order_by("execution_order", "-updated_at")`: an order before none.
		listed = [...fns]
			.sort(
				(a, b) =>
					(a.execution_order ?? Number.POSITIVE_INFINITY) -
						(b.execution_order ?? Number.POSITIVE_INFINITY) || b.updated_at - a.updated_at,
			)
			.map((fn) => ({ fn }));
	}
	const statuses = await statusesOf(
		listed.map(({ fn }) => fn),
		deps.object,
	);
	const full = params.get("full") === "true";
	const out = await Promise.all(
		listed.map(async ({ fn, match }) => {
			const status = statuses.get(fn.id) ?? DEFAULT_STATUS;
			const template = fn.template_id ? templateById(fn.template_id) : undefined;
			const json = full
				? hogFunctionJson(fn, status, template, await secretKeysOf(fn, deps.box))
				: minimalHogFunctionJson(fn, status, template);
			return match ? { ...json, search_match_type: match } : json;
		}),
	);
	return { hog_functions: out };
}

/** A function, by id; a deleted one only where `deleted` is being set to `false`. */
export async function hogFunctionAt(
	store: FlagStore,
	id: string,
	deletedToo = false,
): Promise<StoredHogFunction> {
	const fn = (await store.getHogFunction(id)) as unknown as StoredHogFunction | null;
	if (!fn || (fn.deleted && !deletedToo)) throw noHogFunction(id);
	return fn;
}

export interface Writer {
	by: string;
	now: number;
	newId: () => string;
	/**
	 * Called once a write is checked, before it is kept, where it would make
	 * the function send anew (`sendsAnew`): a limited credential's write throws
	 * there, and is asked of a person instead (§5.25, §5.45).
	 */
	review?: () => void;
	/** Reserved internal events the write may name: its product's own, as a form's destinations (§5.65). */
	allowReserved?: readonly string[];
}

/** What a function sends, and to where: every field but its name, description, icon, order and on or off. */
const SENDING = [
	"type",
	"hog",
	"inputs_schema",
	"inputs",
	"filters",
	"mappings",
	"masking",
	"delivery_limits",
	"template_id",
] as const;

/** A value as JSON with its objects' keys sorted: two writes of one thing compare equal. */
function canonical(value: unknown): string {
	return JSON.stringify(value ?? null, (_key, item: unknown) =>
		item !== null && typeof item === "object" && !Array.isArray(item)
			? Object.fromEntries(
					Object.entries(item as Record<string, unknown>).sort(([a], [b]) =>
						a < b ? -1 : a > b ? 1 : 0,
					),
				)
			: item,
	);
}

/**
 * Whether a write makes a function send anew: a new one; one brought back
 * or turned back on; or a change to where or what it sends — its code, its
 * inputs, secret ones among them, its filters, mappings, masking, limits,
 * template or type. Renaming it, describing it, ordering it, turning it off
 * and deleting it send nothing new.
 */
export function sendsAnew(
	current: StoredHogFunction | null,
	next: Omit<StoredHogFunction, "encrypted_inputs">,
	currentSecrets: Inputs,
	nextSecrets: Inputs,
): boolean {
	if (!current) return true;
	if (current.deleted && !next.deleted) return true;
	if (!current.enabled && next.enabled && !next.deleted) return true;
	if (SENDING.some((key) => canonical(current[key]) !== canonical(next[key]))) return true;
	return canonical(currentSecrets) !== canonical(nextSecrets);
}

/** `POST /v0/hog_functions` and `PATCH /v0/hog_functions/{id}`: checked, compiled, sealed, kept. */
export async function writeHogFunction(
	body: unknown,
	current: StoredHogFunction | null,
	store: FlagStore,
	deps: DestinationsDeps,
	writer: Writer,
): Promise<StoredHogFunction> {
	const context = await filterContextOf(store);
	const currentSecrets = current ? await secretsOf(current, deps.box) : {};
	let saved: ReturnType<typeof saveHogFunction>;
	try {
		saved = saveHogFunction(body, {
			current,
			currentSecrets,
			filters: context,
			template: templateById,
			newId: writer.newId,
			by: writer.by,
			now: writer.now,
			...(writer.allowReserved ? { allowReserved: writer.allowReserved } : {}),
		});
	} catch (error) {
		if (error instanceof DestinationValidationError) throw refusalOf(error);
		throw error;
	}
	// Email is off without the Email Service: one is never left on to fail every send.
	if (
		!deps.email &&
		saved.fn.template_id === EMAIL_TEMPLATE_ID &&
		saved.fn.enabled &&
		!saved.fn.deleted
	) {
		throw notConfigured(EMAIL_NOT_CONFIGURED);
	}
	if (writer.review && sendsAnew(current, saved.fn, currentSecrets, saved.secrets)) writer.review();
	const hasSecrets = Object.keys(saved.secrets).length > 0;
	if (hasSecrets && !deps.box) throw keyMissing();
	const fn: StoredHogFunction = {
		...saved.fn,
		encrypted_inputs:
			hasSecrets && deps.box ? await deps.box.seal(saved.secrets, saved.fn.id) : null,
	};
	// Optimistic concurrency: the `updated_at` the caller last read, where sent.
	const base = (body as { base_updated_at?: unknown }).base_updated_at;
	let ifUpdatedAt: number | undefined;
	if (current && base !== undefined && base !== null) {
		const parsed = typeof base === "string" ? Date.parse(base) : Number.NaN;
		if (Number.isNaN(parsed))
			throw invalid("invalid_input", "Datetime has wrong format.", "base_updated_at");
		ifUpdatedAt = parsed;
	}
	const written = await store.putHogFunction(
		fn as unknown as Parameters<FlagStore["putHogFunction"]>[0],
		ifUpdatedAt,
	);
	if ("refused" in written) {
		const { refused } = written;
		if (refused.status === 409) throw conflict(refused.detail);
		// The object refuses a function too large for its row, `limit_exceeded`, in its own code.
		const [problem] = refused.problems;
		throw invalid(
			problem?.code === "limit_exceeded" ? problem.code : "invalid_input",
			problem?.detail ?? "the write was refused",
			problem?.attr,
		);
	}
	// Saved on while the watcher has it disabled: back as degraded, as PostHog's `update` does.
	// What the object cannot answer or take leaves the save as it is, as PostHog's status calls do.
	if (current && fn.enabled) {
		const status = (await statusesOf([fn], deps.object)).get(fn.id);
		if (status?.state === WatcherState.disabled)
			await deps.object.setStatus(fn.id, WatcherState.degraded).catch(() => null);
	}
	return fn;
}

/**
 * The project's functions whose filters read what changed, compiled again
 * (`refresh_affected_hog_functions`): those naming an action, or those
 * leaving out test accounts when the filters for those changed. Where
 * they no longer compile, the program that ran keeps running.
 */
export async function refreshHogFunctions(
	store: FlagStore,
	affected: (fn: StoredHogFunction) => boolean,
	now: number,
): Promise<number> {
	const fns = ((await store.listHogFunctions()) as unknown as StoredHogFunction[]).filter(
		(fn) => !fn.deleted && affected(fn),
	);
	if (fns.length === 0) return 0;
	const context = await filterContextOf(store);
	let changed = 0;
	for (const fn of fns) {
		const { filters } = compileStoredFilters(fn.filters, context, fn.filters);
		if (JSON.stringify(filters) === JSON.stringify(fn.filters)) continue;
		await store.putHogFunction({ ...fn, filters, updated_at: now } as unknown as Parameters<
			FlagStore["putHogFunction"]
		>[0]);
		changed++;
	}
	return changed;
}

/** Whether a function's filters name an action. */
export const namesAction = (id: number) => (fn: StoredHogFunction) =>
	(fn.filters.actions ?? []).some((action) => Number(action.id) === id);

/** Whether a function's filters leave out test accounts. */
export const leavesOutTestAccounts = (fn: StoredHogFunction) =>
	fn.filters.filter_test_accounts === true;

// ---------------------------------------------------------------------------
// Test invocations.

/**
 * `POST /v0/hog_functions/{id}/invocations` (`id` may be `new`): the
 * configuration sent, checked as a save is, over the function as kept, run
 * against the globals sent; its `fetch` mocked unless `mock_async_functions`
 * is `false`.
 */
export async function invokeHogFunction(
	body: unknown,
	current: StoredHogFunction | null,
	store: FlagStore,
	deps: DestinationsDeps,
	context: {
		project: string;
		projectName: string;
		siteUrl: string;
		now: number;
		newId: () => string;
	},
): Promise<Record<string, unknown>> {
	if (body === null || typeof body !== "object" || Array.isArray(body)) {
		throw invalid("invalid_input", "Invalid data. Expected a dictionary.");
	}
	const request = body as Record<string, unknown>;
	if (!("configuration" in request))
		throw invalid("invalid_input", "Required unless use_draft is true.", "configuration");
	// The configuration is checked first, as PostHog's API checks it before its worker reads the rest.
	const filterContext = await filterContextOf(store);
	const currentSecrets = current ? await secretsOf(current, deps.box) : {};
	let saved: ReturnType<typeof saveHogFunction>;
	try {
		saved = saveHogFunction(request.configuration, {
			current,
			currentSecrets,
			filters: filterContext,
			template: templateById,
			newId: () => current?.id ?? "new",
			by: "test",
			now: context.now,
		});
	} catch (error) {
		if (error instanceof DestinationValidationError) {
			const refused = refusalOf(error);
			refused.body.attr = refused.body.attr
				? `configuration.${refused.body.attr}`
				: "configuration";
			throw refused;
		}
		throw error;
	}
	const mock =
		request.mock_async_functions === undefined ? true : request.mock_async_functions === true;
	const invocationId =
		typeof request.invocation_id === "string" && request.invocation_id
			? request.invocation_id
			: context.newId();
	if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(invocationId)) {
		throw invalid("invalid_input", "Invalid invocation ID", "invocation_id");
	}
	const globals = request.globals as InvocationGlobals | undefined;
	if (!globals || typeof globals !== "object" || !globals.event) {
		throw invalid("invalid_input", "Missing event", "globals");
	}
	const projectUrl = `${context.siteUrl}/project/${context.project}`;
	const runnable = await runnableOf({ ...saved.fn, encrypted_inputs: null }, context.project, null);
	runnable.encrypted_inputs = saved.secrets;
	const outcome = await testInvocation(
		runnable,
		{
			...globals,
			// What the globals say of the project wins, as PostHog's test invocation reads them.
			project: {
				id: context.project,
				name: context.projectName,
				url: projectUrl,
				...(globals.project as Partial<InvocationGlobals["project"]> | undefined),
			},
		},
		{
			mock,
			fetch: deps.fetch,
			...(deps.email ? { email: deps.email } : {}),
			invocationId,
			now: () => context.now,
		},
	);
	return outcome as unknown as Record<string, unknown>;
}

// ---------------------------------------------------------------------------
// Logs and metrics.

const LEVELS = new Set(["DEBUG", "LOG", "INFO", "WARN", "ERROR"]);
const DAY_MS = 86_400_000;

/** `GET /v0/hog_functions/{id}/logs` (PostHog's `LogEntryMixin`): newest first, 50 unless `limit`, the last 7 days unless `after`. */
export async function hogFunctionLogs(
	url: URL,
	fn: StoredHogFunction,
	deps: DestinationsDeps,
	now: number,
): Promise<Record<string, unknown>> {
	const params = url.searchParams;
	const limitText = params.get("limit");
	const limit = limitText === null ? 50 : Number(limitText);
	if (!Number.isInteger(limit) || limit < 1 || limit > 500)
		throw invalid("invalid_input", "Ensure this value is between 1 and 500.", "limit");
	const instant = (name: string) => {
		const value = params.get(name);
		if (value === null) return undefined;
		const at = Date.parse(value);
		if (Number.isNaN(at))
			throw invalid("invalid_input", "Datetime has wrong format. Use an ISO 8601 date-time.", name);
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
		if (!LEVELS.has(level))
			throw invalid(
				"invalid_input",
				`"${level}" is not a log level: DEBUG, LOG, INFO, WARN or ERROR.`,
				"level",
			);
	}
	const search = params.get("search") ?? undefined;
	const instanceId = params.get("instance_id") ?? undefined;
	const results = await deps.object.logs(fn.id, {
		limit,
		after,
		...(before === undefined ? {} : { before }),
		...(levels ? { levels } : {}),
		...(search ? { search } : {}),
		...(instanceId ? { instanceId } : {}),
	});
	return { results };
}

const HOUR_MS = 3_600_000;
const INTERVALS = { hour: HOUR_MS, day: DAY_MS, week: 7 * DAY_MS } as const;

function metricsParams(url: URL, clock: Clock) {
	const params = url.searchParams;
	const breakdownBy = params.get("breakdown_by") ?? "kind";
	if (breakdownBy !== "kind" && breakdownBy !== "name")
		throw invalid("invalid_choice", `"${breakdownBy}" is not a valid choice.`, "breakdown_by");
	const interval = params.get("interval") ?? "day";
	if (!(interval in INTERVALS))
		throw invalid("invalid_choice", `"${interval}" is not a valid choice.`, "interval");
	const list = (name: string) => params.get(name)?.split(",").filter(Boolean);
	const at = (name: string, fallback?: string) => {
		const value = params.get(name) ?? fallback;
		return value === undefined
			? undefined
			: instantOf(value, name === "before" ? "to" : "from", clock, name);
	};
	return {
		breakdownBy: breakdownBy as "kind" | "name",
		interval: interval as keyof typeof INTERVALS,
		names: list("name"),
		kinds: list("kind"),
		at,
	};
}

/** The start of the interval an instant falls in, in UTC: an hour, a day, or a week from Monday. */
function intervalStart(at: number, interval: keyof typeof INTERVALS): number {
	if (interval === "hour") return Math.floor(at / HOUR_MS) * HOUR_MS;
	const day = Math.floor(at / DAY_MS) * DAY_MS;
	if (interval === "day") return day;
	const weekday = (new Date(day).getUTCDay() + 6) % 7;
	return day - weekday * DAY_MS;
}

const label = (at: number, interval: keyof typeof INTERVALS) =>
	new Date(at).toISOString().slice(0, interval === "hour" ? 16 : 10);

/** `GET /v0/hog_functions/{id}/metrics` (PostHog's `AppMetricsMixin`): a series a kind or a name, a value an interval. */
export async function hogFunctionMetrics(
	url: URL,
	fn: StoredHogFunction,
	deps: DestinationsDeps,
	clock: Clock,
): Promise<Record<string, unknown>> {
	const { breakdownBy, interval, names, kinds, at } = metricsParams(url, clock);
	const after = at("after", "-7d") as number;
	const before = at("before") ?? clock.now;
	const hours = await deps.object.metrics(fn.id, {
		after,
		before,
		breakdownBy,
		...(names ? { names } : {}),
		...(kinds ? { kinds } : {}),
	});
	const labels: string[] = [];
	for (let start = intervalStart(after, interval); start <= before; start += INTERVALS[interval])
		labels.push(label(start, interval));
	const byBreakdown = new Map<string, Map<string, number>>();
	for (const row of hours) {
		const key = label(intervalStart(row.hour, interval), interval);
		const values = byBreakdown.get(row.breakdown) ?? new Map<string, number>();
		values.set(key, (values.get(key) ?? 0) + row.count);
		byBreakdown.set(row.breakdown, values);
	}
	return {
		labels,
		series: [...byBreakdown].map(([name, values]) => ({
			name,
			values: labels.map((key) => values.get(key) ?? 0),
		})),
	};
}

/** `GET /v0/hog_functions/{id}/metrics/totals`: each kind's or name's count over the window, all time unless one is given. */
export async function hogFunctionMetricsTotals(
	url: URL,
	fn: StoredHogFunction,
	deps: DestinationsDeps,
	clock: Clock,
): Promise<Record<string, unknown>> {
	const { breakdownBy, names, kinds, at } = metricsParams(url, clock);
	const after = at("after");
	const before = at("before");
	const hours = await deps.object.metrics(fn.id, {
		breakdownBy,
		...(after === undefined ? {} : { after }),
		...(before === undefined ? {} : { before }),
		...(names ? { names } : {}),
		...(kinds ? { kinds } : {}),
	});
	const totals: Record<string, number> = {};
	for (const row of hours) totals[row.breakdown] = (totals[row.breakdown] ?? 0) + row.count;
	return { totals };
}

// ---------------------------------------------------------------------------
// Templates.

/**
 * `GET /v0/hog_function_templates`: destinations', unless `type` or `types`
 * says, not deprecated, the most used first, then by name.
 */
export async function listTemplates(url: URL, store: FlagStore): Promise<Record<string, unknown>> {
	const params = url.searchParams;
	const types = params.get("type")
		? [params.get("type") as string]
		: (params.get("types")?.split(",") ?? ["destination"]);
	const templateId = params.get("template_id");
	const fns = ((await store.listHogFunctions()) as unknown as StoredHogFunction[]).filter(
		(fn) => fn.enabled && !fn.deleted,
	);
	const usage = new Map<string, number>();
	for (const fn of fns)
		if (fn.template_id) usage.set(fn.template_id, (usage.get(fn.template_id) ?? 0) + 1);
	const listed = TEMPLATES.filter(
		(template: HogFunctionTemplate) =>
			types.includes(template.type) &&
			template.status !== "deprecated" &&
			(!templateId || template.id === templateId),
	).sort(
		(a, b) =>
			(usage.get(b.id) ?? 0) - (usage.get(a.id) ?? 0) ||
			a.name.toLowerCase().localeCompare(b.name.toLowerCase()),
	);
	return { hog_function_templates: listed.map(templateJson) };
}

/** `GET /v0/hog_function_templates/{id}`: any template, deprecated too. */
export function templateAt(id: string): Record<string, unknown> {
	const template = templateById(id);
	if (!template) throw noTemplate(id);
	return templateJson(template);
}
