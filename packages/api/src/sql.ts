/**
 * `POST /v0/sql`: a query over the virtual tables (API.md §6).
 *
 * `@plovent/sql` checks and rewrites it, and says what it reads; it is
 * priced and budgeted as a question is (§3.9); and its rows are streamed as a
 * list's page is (§3.7) — up to `limit`, 100 unless asked and 50,000 at most,
 * with `has_more` when there were more.
 *
 * There is no cursor. A list pages by its last row because its order is a
 * key; a query's rows have no key this API could know, and R2 SQL refuses
 * `OFFSET`. A query can page itself, by a column it orders on:
 * `WHERE timestamp < '…' ORDER BY timestamp DESC`. Everything at once is an
 * export.
 */

import {
	knownZone,
	lateBuilt,
	type QueryPlan,
	type SqlView,
	type StreamedAnswer,
	streamOf,
	type TimeWindow,
	Zone,
} from "@plovent/query";
import {
	type Bound,
	bindVariables,
	type Compiled,
	compileSql,
	hasParser,
	placeholdersIn,
	SqlError,
	type SqlValue,
	type WarehouseTableRef,
} from "@plovent/sql";
import * as v from "valibot";
import { SqlEndpointQuery, type VariableType } from "./endpointschema.ts";
import { ApiError, invalid, json, notConfigured } from "./errors.ts";
import { problemOf } from "./issues.ts";
import { type Answering, engineError, priced, type Setting, settingOf } from "./question.ts";
import { rerooted } from "./savedinsights.ts";
import { PAGE, type SqlQuestion } from "./schema.ts";
import { type Clock, instantOf, iso, type WindowInput, windowOf } from "./time.ts";

/** R2 SQL's types, as an answer names them: the few a client needs to tell apart. */
const TYPES: ReadonlyArray<[RegExp, string]> = [
	[/^(large_)?(utf8|string)(_view)?$/, "string"],
	[/^u?int(8|16|32|64)$/, "integer"],
	[/^float(16|32|64)$/, "float"],
	[/^bool(ean)?$/, "boolean"],
	[/^timestamp/, "timestamp"],
	[/^date(32|64)?$/, "date"],
	[/^decimal/, "decimal"],
	[/list$/, "list"],
	[/^struct$/, "struct"],
	[/^map$/, "map"],
	[/binary/, "binary"],
	[/^null$/, "null"],
];

export const typeOf = (engine: string): string =>
	TYPES.find(([pattern]) => pattern.test(engine))?.[1] ?? engine;

/**
 * `{"from": "all"}` as SQL takes it, and a view's own window does: from the
 * beginning, every event priced (§3.4). SQL has no series whose first event
 * would start it, as a trend's `all` does.
 */
function fromTheBeginning(window: WindowInput | undefined): WindowInput | undefined {
	return window?.from === "all" ? { ...window, from: 0 } : window;
}

/** Columns from a row, for an engine that does not describe its answer: DuckDB, in tests. */
function inferred(row: Record<string, unknown> | undefined): Array<{ name: string; type: string }> {
	return Object.entries(row ?? {}).map(([name, value]) => ({
		name,
		type:
			typeof value === "number"
				? Number.isInteger(value)
					? "int64"
					: "float64"
				: typeof value === "boolean"
					? "bool"
					: typeof value === "string"
						? "string"
						: "unknown",
	}));
}

/**
 * A query this API will not run, as the error the asker sees: where it is,
 * in the text as written when variables were spliced into it.
 */
export function refusal(error: unknown, bound?: Bound): unknown {
	if (!(error instanceof SqlError)) return error;
	if (error.reason === "window") return invalid("missing_field", error.message, "window");
	const at =
		error.line === undefined
			? undefined
			: (bound?.written({ line: error.line, column: error.column ?? 1 }) ?? {
					line: error.line,
					column: error.column,
				});
	return new ApiError(400, {
		type: "validation_error",
		code: "invalid_sql",
		detail: error.message,
		attr: "query",
		...(at === undefined ? {} : { extra: { line: at.line, column: at.column } }),
	});
}

/**
 * A query with its variables' values spliced in (§6): each a `:name`
 * placeholder's, a value no placeholder takes refused at its own name.
 */
export function withVariables(
	query: string,
	variables: Readonly<Record<string, SqlValue>> | undefined,
	attr = "variables",
): Bound {
	try {
		const placeholders = placeholdersIn(query);
		const named = new Set(placeholders.map((placeholder) => placeholder.name));
		for (const name of Object.keys(variables ?? {})) {
			if (!named.has(name)) {
				throw invalid(
					"invalid_value",
					`\`${attr}.${name}\` has no placeholder: the query has no \`:${name}\``,
					`${attr}.${name}`,
				);
			}
		}
		for (const { name, line, column } of placeholders) {
			if (!Object.hasOwn(variables ?? {}, name)) {
				throw new ApiError(400, {
					type: "validation_error",
					code: "missing_field",
					detail: `\`:${name}\` has no value: give it one in \`${attr}\``,
					attr: `${attr}.${name}`,
					extra: { line, column },
				});
			}
		}
		return bindVariables(query, variables ?? {});
	} catch (error) {
		throw refusal(error);
	}
}

export async function askSql(question: SqlQuestion, answering: Answering): Promise<Response> {
	if (!hasParser()) {
		throw notConfigured("SQL needs its parser, which this deployment has not been given");
	}
	const setting = settingOf(
		{ timezone: question.timezone, max_bytes: question.max_bytes, filters: undefined },
		answering,
	);
	// Exactly as asked: nothing here is cached by the five minutes a question is.
	const asked = fromTheBeginning(question.window);
	const window = asked ? windowOf(asked, "-7d", setting.clock, "window", false) : undefined;
	const limit = question.limit ?? PAGE.default;
	const bound = withVariables(question.query, question.variables);
	let compiled: Compiled;
	try {
		compiled = await lateBuilt(
			(given) =>
				compileSql(
					{
						query: bound.text,
						project_id: answering.project,
						limit,
						...(window ? { window } : {}),
						...(answering.warehouse ? { warehouse: answering.warehouse } : {}),
						...(answering.views ? { views: answering.views } : {}),
						...(answering.revenue ? { revenue: answering.revenue } : {}),
					},
					given,
				),
			answering.build ?? {},
			answering.late_index,
		);
	} catch (error) {
		throw refusal(error, bound);
	}
	const estimate = await priced(compiled.plan, question, setting, answering);
	const meta = (read: { scanned_bytes?: number; files_scanned?: number }) =>
		metaOf(window, setting, compiled.plan, estimate, read);
	if (question.dry_run) return json({ kind: "sql", results: null, meta: meta({}) });
	return streamed(compiled.plan, limit, estimate?.bytes, answering, meta);
}

export function metaOf(
	window: TimeWindow | undefined,
	setting: Setting,
	plan: QueryPlan,
	estimate: Awaited<ReturnType<typeof priced>>,
	read: { scanned_bytes?: number; files_scanned?: number },
) {
	return {
		...(window
			? {
					window: {
						from: setting.zone.iso(window.from.getTime()),
						to: setting.zone.iso(window.to.getTime()),
					},
				}
			: {}),
		timezone: setting.zone.name,
		source: "raw",
		cached: false,
		...(read.scanned_bytes === undefined ? {} : { scanned_bytes: read.scanned_bytes }),
		...(read.files_scanned === undefined ? {} : { files_scanned: read.files_scanned }),
		...(estimate
			? {
					estimate: {
						bytes: estimate.bytes,
						billed_bytes: estimate.billed_bytes,
						cost_usd: estimate.cost_usd,
						files: estimate.files,
					},
				}
			: {}),
		sql: plan.sql,
	};
}

/**
 * An answer's columns: as the engine describes them, or from its first row.
 * Two of one name are refused: R2 SQL answers each row keyed by its columns'
 * names, and keeps one of them, measured 2026-09-26.
 */
export async function answerColumns(
	described: Array<{ name: string; type: string }> | null,
	first: Record<string, unknown> | undefined,
	rows: AsyncIterator<unknown>,
): Promise<Array<{ name: string; type: string }>> {
	const columns = described ?? inferred(first);
	const names = columns.map((column) => column.name);
	const twice = names.find((name, i) => names.indexOf(name) !== i);
	if (twice !== undefined) {
		await rows.return?.();
		throw new ApiError(400, {
			type: "validation_error",
			code: "invalid_sql",
			detail: `two columns are named \`${twice}\`: name each one with \`AS\`, as R2 SQL answers each row keyed by its columns' names, and keeps one of them`,
			attr: "query",
		});
	}
	return columns;
}

/**
 * The answer, written as R2 SQL's arrives: the columns, which R2 SQL
 * describes before its rows, then each row, then `meta`. The first row is
 * awaited before anything is sent, so a query R2 SQL refuses is answered with
 * its status; a failure after that ends the answer with `error`.
 */
async function streamed(
	plan: QueryPlan,
	limit: number,
	estimated: number | undefined,
	answering: Answering,
	meta: (read: { scanned_bytes?: number; files_scanned?: number }) => Record<string, unknown>,
): Promise<Response> {
	let answer: StreamedAnswer;
	let first: IteratorResult<Record<string, unknown>>;
	let rows: AsyncIterator<Record<string, unknown>>;
	try {
		answer = await streamOf(answering.engine, plan);
		rows = answer.rows[Symbol.asyncIterator]();
		first = await rows.next();
	} catch (error) {
		throw engineError(error);
	}
	const columns = await answerColumns(
		answer.columns?.() ?? null,
		first.done ? undefined : first.value,
		rows,
	);
	const names = columns.map((column) => column.name);
	const encoder = new TextEncoder();
	const head = `{"kind":"sql","results":{"columns":${JSON.stringify(names)},"types":${JSON.stringify(columns.map((column) => typeOf(column.type)))},"rows":[`;
	const shown = (row: Record<string, unknown>) =>
		JSON.stringify(names.map((name) => row[name] ?? null));
	let pending: IteratorResult<Record<string, unknown>> | null = first;
	let count = 0;
	let more = false;
	let started = false;
	const body = new ReadableStream<Uint8Array>({
		async pull(controller) {
			// Rows written since the last enqueue, sent before the error if one comes.
			let out = "";
			try {
				if (!started) {
					started = true;
					controller.enqueue(encoder.encode(head));
					return;
				}
				for (let i = 0; i < 256; i++) {
					const next = pending ?? (await rows.next());
					pending = null;
					let read: { scanned_bytes?: number; files_scanned?: number } | null = null;
					if (next.done) read = answer.tail();
					else if (count === limit) {
						// The row past the page: there are more. The query was asked
						// for one more than the page, so the next is its end.
						more = true;
						const after = await rows.next();
						if (after.done) read = answer.tail();
						else {
							await rows.return?.();
							read = {};
						}
					}
					if (read) {
						const charged = read.scanned_bytes ?? estimated ?? 0;
						if (answering.meter && charged > 0) answering.meter.charge(charged);
						out += `],"has_more":${more}},"meta":${JSON.stringify(meta(read))}}`;
						controller.enqueue(encoder.encode(out));
						controller.close();
						return;
					}
					out += (count > 0 ? "," : "") + shown(next.value as Record<string, unknown>);
					count++;
				}
				controller.enqueue(encoder.encode(out));
			} catch (error) {
				// Too late for a status: the answer says it stopped, and why.
				console.error(
					"a SQL answer failed part way",
					error instanceof Error ? error.name : "error",
				);
				const detail = error instanceof Error ? error.message.slice(0, 300) : "the engine failed";
				controller.enqueue(
					encoder.encode(
						`${out}],"has_more":false},"error":${JSON.stringify({ type: "server_error", code: "engine_failed", detail })}}`,
					),
				);
				controller.close();
			}
		},
		async cancel() {
			await rows.return?.();
		},
	});
	return new Response(body, { headers: { "content-type": "application/json" } });
}

// ---------------------------------------------------------------------------
// Saved SQL: an endpoint's query (§5.36) or an insight's question (§5.28),
// its `:name` variables declared, read and answered the one way.

/** SQL as an endpoint's version or an insight keeps it: its variables declared, each with its type. */
export interface SqlDefinition {
	kind: "sql";
	query: string;
	window?: WindowInput;
	timezone?: string;
	variables?: Record<string, { type: VariableType; default?: unknown }>;
}

/** What saved SQL is checked with when it is written: the clock its dates are read on, and the project's tables. */
export interface SqlWriteContext {
	clock: Clock;
	project: string;
	/** The deployment's limit on what one question may read. */
	maxBytes: number;
	warehouse: () => Promise<readonly WarehouseTableRef[]>;
	/** The views over them, `exchange_rate` and the revenue views, as `/v0/sql` reads them (§5.35). */
	views?: () => Promise<readonly SqlView[]>;
}

/**
 * A value a variable takes, of its declared type, as its literal will hold
 * it: a date an instant, read on the clock. `null` is NULL for any. Never
 * said back in a refusal: it may be anyone's.
 */
export function variableValue(
	type: VariableType,
	value: unknown,
	clock: Clock,
	attr: string,
): SqlValue {
	if (value === null) return null;
	const wrong = (what: string) => invalid("invalid_value", `\`${attr}\` must be ${what}`, attr);
	switch (type) {
		case "string":
			if (typeof value !== "string") throw wrong("a string");
			return value;
		case "number":
			if (typeof value !== "number" || !Number.isFinite(value)) throw wrong("a number");
			return value;
		case "boolean":
			if (typeof value !== "boolean") throw wrong("`true` or `false`");
			return value;
		case "date":
			if (typeof value !== "string" && typeof value !== "number")
				throw wrong("an instant: an ISO 8601 date or date-time, epoch milliseconds, or `-30d`");
			return new Date(instantOf(value, "from", clock, attr));
		case "list":
			if (
				!Array.isArray(value) ||
				value.length === 0 ||
				value.length > 100 ||
				!value.every((item) => typeof item === "string")
			)
				throw wrong("a list of 1 to 100 strings");
			return value as string[];
	}
}

/** What a variable without a default is compiled with when its query is checked: PostHog describes one with `''`. */
const DUMMIES: Record<VariableType, SqlValue> = {
	string: "",
	number: 0,
	boolean: false,
	date: new Date(0),
	list: [""],
};

/** Where saved SQL stands in what keeps it, and what that is called: an endpoint's `query`, an insight's `question`. */
export interface SqlRoot {
	attr: "query" | "question";
	noun: "endpoint" | "insight";
}

const ENDPOINT_ROOT: SqlRoot = { attr: "query", noun: "endpoint" };

/** An error about SQL said of where it is in what keeps it. */
function underRoot(error: unknown, root: SqlRoot): unknown {
	if (!(error instanceof ApiError)) return error;
	const attr = error.body.attr;
	if (attr === "query") return rerooted(error, root.attr);
	if (attr === "window")
		return new ApiError(error.status, { ...error.body, attr: `${root.attr}.window` });
	return error;
}

/**
 * Saved SQL, checked as saving it checks it (API.md §5.36): every
 * placeholder declared and every declaration used, each default of its
 * type, and the query compiled with each default, or for one without, a
 * value of its type, as PostHog resolves its query with the stored values;
 * one reading `events` keeps a window. An insight's (§5.28) gives every
 * variable a default: its answer, a dashboard and its alerts all splice them.
 */
export async function readSqlDefinition(
	raw: Record<string, unknown>,
	context: SqlWriteContext,
	root: SqlRoot = ENDPOINT_ROOT,
): Promise<SqlDefinition> {
	const at = root.attr;
	if (!hasParser()) {
		throw notConfigured("SQL needs its parser, which this deployment has not been given");
	}
	const parsed = v.safeParse(SqlEndpointQuery, raw);
	if (!parsed.success) throw rerooted(problemOf(parsed.issues, `an SQL ${root.noun}'s ${at}`), at);
	const definition = parsed.output as SqlDefinition;
	const declared = definition.variables ?? {};
	if (Object.keys(declared).length > 50)
		throw invalid(
			"invalid_value",
			`An ${root.noun} declares at most 50 variables`,
			`${at}.variables`,
		);
	if (definition.timezone !== undefined && !knownZone(definition.timezone)) {
		throw invalid(
			"invalid_value",
			`\`${at}.timezone\` must be an IANA time zone, such as \`Europe/Berlin\` or \`UTC\`; \`${definition.timezone}\` is not one`,
			`${at}.timezone`,
		);
	}
	const zone = Zone.of(definition.timezone ?? context.clock.zone?.name ?? "UTC");
	const clock: Clock = { ...context.clock, zone };
	let names: Set<string>;
	try {
		names = new Set(placeholdersIn(definition.query).map((placeholder) => placeholder.name));
	} catch (error) {
		throw underRoot(refusal(error), root);
	}
	const missing = [...names].filter((name) => !Object.hasOwn(declared, name)).sort();
	if (missing.length > 0) {
		throw invalid(
			"invalid_value",
			`Query references undefined variable(s): ${missing.join(", ")}. Declare each in \`${at}.variables\`, with its type.`,
			`${at}.variables`,
		);
	}
	const values: Record<string, SqlValue> = {};
	for (const [name, declaration] of Object.entries(declared)) {
		if (!names.has(name)) {
			throw invalid(
				"invalid_value",
				`\`${at}.variables.${name}\` is declared, but the query has no \`:${name}\``,
				`${at}.variables.${name}`,
			);
		}
		if (declaration.default === undefined && root.noun === "insight") {
			throw invalid(
				"missing_field",
				`\`${at}.variables.${name}\` has no \`default\`: an insight's SQL is answered, on a dashboard and by its alerts too, with its variables' defaults`,
				`${at}.variables.${name}.default`,
			);
		}
		values[name] =
			declaration.default === undefined
				? (DUMMIES[declaration.type] as SqlValue)
				: variableValue(
						declaration.type,
						declaration.default,
						clock,
						`${at}.variables.${name}.default`,
					);
	}
	const given = fromTheBeginning(definition.window);
	const window: TimeWindow | undefined = given
		? windowOf(given, "-7d", clock, `${at}.window`, false)
		: undefined;
	const bound = (() => {
		try {
			return withVariables(definition.query, values, `${at}.variables`);
		} catch (error) {
			throw underRoot(error, root);
		}
	})();
	const warehouse = await context.warehouse();
	const views = (await context.views?.()) ?? [];
	try {
		compileSql({
			query: bound.text,
			project_id: context.project,
			limit: PAGE.default,
			...(window ? { window } : {}),
			...(warehouse.length ? { warehouse } : {}),
			...(views.length ? { views } : {}),
		});
	} catch (error) {
		const said = refusal(error, bound);
		if (said instanceof ApiError && said.body.attr === "window") {
			throw invalid(
				"missing_field",
				`An SQL ${root.noun} that reads \`events\` keeps a \`window\`, such as {"from": "-7d"}: ${root.noun === "endpoint" ? "a run" : "a dashboard"} may give another`,
				`${at}.window`,
			);
		}
		throw underRoot(said, root);
	}
	return definition;
}

/** The clock saved SQL's dates are read on: its own zone where it names one the runtime knows. */
export function sqlClock(stored: SqlDefinition, clock: Clock): Clock {
	const zone = stored.timezone ?? clock.zone?.name ?? "UTC";
	return { ...clock, zone: Zone.of(knownZone(zone) ? zone : "UTC") };
}

/** Each declared variable's default, of its type: what an insight's answer, its tiles and its alerts splice in. */
export function sqlDefaults(stored: SqlDefinition, clock: Clock): Record<string, SqlValue> {
	const values: Record<string, SqlValue> = {};
	for (const [name, declaration] of Object.entries(stored.variables ?? {})) {
		if (declaration.default === undefined) {
			throw invalid(
				"missing_field",
				`\`variables.${name}\` has no default, and saved SQL is answered with its defaults`,
				`variables.${name}`,
			);
		}
		values[name] = variableValue(declaration.type, declaration.default, clock, `variables.${name}`);
	}
	return values;
}

/** What the probe said of a query's own `LIMIT` (`@plovent/sql`): the rows it shows, null where unproven, and the `LIMIT` as written. */
export interface SqlProbe {
	limit: number | null;
	explicit: number | null;
}

/** What one run of saved SQL is asked with. */
export interface SqlRun {
	/** Each variable's value, of its declared type. */
	values: Readonly<Record<string, SqlValue>>;
	/** Which events `events` holds: the run's, else the saved SQL's own. */
	window?: WindowInput | undefined;
	/** Rows the answer shows, after `offset`. */
	limit: number;
	/** Rows read and dropped from the front: Basin SQL has no `OFFSET`. */
	offset?: number;
	/**
	 * Whether the query's own `LIMIT` is asked one row more, so `has_more`
	 * proves every row came: then it, or `limit` without one, is the rows
	 * shown, and where that cannot be proven `has_more` is null.
	 */
	probe?: boolean;
	/** Told what the probe read, once compiled, before anything is priced or read: a check refuses there. */
	probed?: (probe: SqlProbe) => void;
	dry_run?: boolean | undefined;
	max_bytes?: number | undefined;
}

/**
 * Saved SQL answered whole, as `POST /v0/sql` answers, its rows held rather
 * than streamed (§5.36): its values spliced in, compiled with the run's
 * window over its own, priced and budgeted, its rows read up to those
 * shown and one more — 50,000 at most where a probe could not prove its
 * `LIMIT` — `offset` of them dropped.
 */
export async function runSqlDefinition(
	stored: SqlDefinition,
	run: SqlRun,
	answering: Answering,
): Promise<{
	kind: "sql";
	results: {
		columns: string[];
		types: string[];
		rows: unknown[][];
		has_more: boolean | null;
	} | null;
	meta: Record<string, unknown>;
}> {
	if (!hasParser()) {
		throw notConfigured("SQL needs its parser, which this deployment has not been given");
	}
	const setting = settingOf(
		{ timezone: stored.timezone, max_bytes: run.max_bytes, filters: undefined },
		answering,
	);
	const given = run.window ?? stored.window;
	const window = given ? windowOf(given, "-7d", setting.clock, "window", false) : undefined;
	const bound = withVariables(stored.query, run.values);
	const offset = run.offset ?? 0;
	let compiled: Compiled;
	try {
		compiled = await lateBuilt(
			(built) =>
				compileSql(
					{
						query: bound.text,
						project_id: answering.project,
						limit: offset + run.limit,
						...(run.probe ? { probe: true } : {}),
						...(window ? { window } : {}),
						...(answering.warehouse ? { warehouse: answering.warehouse } : {}),
						...(answering.views ? { views: answering.views } : {}),
						...(answering.revenue ? { revenue: answering.revenue } : {}),
					},
					built,
				),
			answering.build ?? {},
			answering.late_index,
		);
	} catch (error) {
		throw refusal(error, bound);
	}
	const probe = run.probe ? (compiled.probe ?? { limit: null, explicit: null }) : null;
	if (probe) run.probed?.(probe);
	// The rows shown, those dropped first included; null where the probe could not prove it.
	const shown = probe ? probe.limit : offset + run.limit;
	const estimate = await priced(
		compiled.plan,
		{ dry_run: run.dry_run, max_bytes: run.max_bytes },
		setting,
		answering,
	);
	const meta = (read: { scanned_bytes?: number; files_scanned?: number }) =>
		metaOf(window, setting, compiled.plan, estimate, read);
	if (run.dry_run) return { kind: "sql", results: null, meta: meta({}) };
	const computed = answering.now();
	// One past those shown says there are more; unproven, what PostHog's runner reads at most.
	const most = shown === null ? PAGE.most : shown + 1;
	let read: { scanned_bytes?: number; files_scanned?: number };
	const rows: Array<Record<string, unknown>> = [];
	let columns: Array<{ name: string; type: string }>;
	try {
		const answer = await streamOf(answering.engine, compiled.plan);
		const iterator = answer.rows[Symbol.asyncIterator]();
		const first = await iterator.next();
		columns = await answerColumns(
			answer.columns?.() ?? null,
			first.done ? undefined : first.value,
			iterator,
		);
		for (let next = first; !next.done; next = await iterator.next()) {
			rows.push(next.value);
			if (rows.length >= most) {
				await iterator.return?.();
				break;
			}
		}
		read = answer.tail();
	} catch (error) {
		throw engineError(error);
	}
	const charged = read.scanned_bytes ?? estimate?.bytes ?? 0;
	if (answering.meter && charged > 0) answering.meter.charge(charged);
	const names = columns.map((column) => column.name);
	const page = rows.slice(offset, shown ?? PAGE.most);
	return {
		kind: "sql",
		results: {
			columns: names,
			types: columns.map((column) => typeOf(column.type)),
			rows: page.map((row) => names.map((name) => row[name] ?? null)),
			has_more: shown === null ? null : rows.length > shown,
		},
		meta: { ...meta(read), computed_at: iso(computed) },
	};
}
