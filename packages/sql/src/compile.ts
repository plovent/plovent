/**
 * A query, from the text an asker wrote to the SQL R2 SQL runs (API.md §6.3).
 *
 * 1. **Parsed** by DataFusion's own parser (`parser.ts`): one statement, and
 *    a query.
 * 2. **Checked**, every node of it: it reads only the virtual tables and its
 *    own CTEs, each where it is in scope. R2 SQL reads any other bare name
 *    from its `default` namespace, measured 2026-09-26, so a CTE named where
 *    it is not in scope is refused here rather than read from there; and a
 *    qualified name, a table function, or anything but a query is refused.
 * 3. **Rewritten in place**, by the parser's source positions, so the rest of
 *    the text is exactly what was written: property paths, `$session_id` and
 *    its kind, a bare `FROM`, and the rows asked for.
 * 4. **Given its tables**: the virtual tables it names are defined in front of
 *    it, as CTEs over the real ones (`virtual.ts`), each kept to the project,
 *    and `events` to the question's window; and the project's synced tables
 *    (API.md §5.27), by their names or PostHog's dotted keys, each over its
 *    Iceberg table.
 *
 * And priced. R2 SQL evaluates a CTE once for every reference to it,
 * measured 2026-09-25 (`sideScans` in `@plovent/query`), so each
 * virtual table is counted as often as the query evaluates it, through its
 * own CTEs, and the estimate reads it that many times.
 */

import {
	arrivalWhere,
	overridesScan,
	overridesSinceWindow,
	windowScanOf,
	catalogOf,
	convertCurrencySql,
	DIALECTS,
	type Dialect,
	type DialectName,
	EXPRESSION_ROW,
	literal,
	PROPERTIES_READS,
	propertiesSql,
	type QueryPlan,
	RAW_LAG_MS,
	type Scan,
	type SqlExpression,
	type SqlView,
	type TableOptions,
	type TimeWindow,
	timestamp,
	type MadeView,
	DECIMAL,
	groupRevenueSql,
	JSON_FUNCTIONS,
	personRevenueSql,
	type RevenueReads,
	revenueDefault,
} from "@plovent/query";
import { EVENTS_VIEW } from "@plovent/schema";
import { parseStatements, SqlSyntaxError } from "./parser.ts";
import { EVENTS_COLUMNS, promotedColumn, VIRTUAL_NAMES, type VirtualName } from "./virtual.ts";

/** What an expression is: a filter's boolean, a breakdown's value, or a math's aggregate. */
export type ExpressionUse = "filter" | "value" | "aggregate";

/** Basin SQL's aggregates (its aggregate-function reference): what only a math may call. */
const AGGREGATES = new Set([
	"count",
	"sum",
	"avg",
	"mean",
	"min",
	"max",
	"median",
	"percentile_cont",
	"approx_percentile_cont",
	"approx_percentile_cont_with_weight",
	"approx_median",
	"approx_distinct",
	"approx_top_k",
	"var",
	"var_samp",
	"var_pop",
	"stddev",
	"stddev_samp",
	"stddev_pop",
	"covar_samp",
	"covar_pop",
	"corr",
	"regr_slope",
	"regr_intercept",
	"regr_count",
	"regr_r2",
	"regr_avgx",
	"regr_avgy",
	"regr_sxx",
	"regr_syy",
	"regr_sxy",
	"bit_and",
	"bit_or",
	"bit_xor",
	"bool_and",
	"bool_or",
	"first_value",
	"last_value",
	"array_agg",
	"string_agg",
]);

/** A column of `events`, as the events table keeps it. */
function storedOf(name: string): string {
	return EVENTS_VIEW.find((column) => column.name === name)?.stored ?? name;
}

/** What a query is asked with. */
export interface SqlAsk {
	query: string;
	/** Every virtual table keeps to it: where tenants share a table, this is the guard. */
	project_id: string;
	/** Which events `events` holds. Required when the query reads it. */
	window?: TimeWindow;
	/**
	 * Rows the answer shows. One more is asked for, to say whether there are
	 * more. None for an export, which takes them all.
	 */
	limit?: number;
	/**
	 * The rows asked for as an alert asks them (API.md §5.29), PostHog's
	 * `HogQLHasMorePaginator.from_alert_query`: the query's own outermost
	 * constant `LIMIT n` asked as `n + 1`, or with none, `limit + 1`, so a row
	 * more than the answer shows says the limit cut the result. `probe` in
	 * what is compiled says how many it shows, or that it cannot tell.
	 */
	probe?: boolean;
	/** The project's synced tables, which the query may read too. */
	warehouse?: readonly WarehouseTableRef[];
	/**
	 * Views over the synced tables and the exchange rates, which the query
	 * may read too (API.md §6.2): `exchange_rate` and the revenue views, each
	 * defined as a CTE where it is read, those it reads before it. In the order
	 * they must be defined.
	 */
	views?: readonly SqlView[];
	/**
	 * What a person's and a group's revenue now are read with: `persons.revenue`
	 * and `persons.mrr`, `groups.revenue` and `groups.mrr`, PostHog's
	 * `$virt_revenue` and `$virt_mrr` (API.md §5.35). Without it, none; and
	 * where they cannot be read here, why, which a query naming them is refused with.
	 */
	revenue?: RevenueReads | { refused: string };
}

/** A synced table as SQL reads it: by its name or a dotted key, its columns from where it lives. */
export interface WarehouseTableRef {
	/** `stripe_charge`. */
	name: string;
	/** The dotted keys it also answers to, as HogQL's: `stripe.charge`, `stripe.prod.charge`. */
	keys: readonly string[];
	/** Its Iceberg table, `warehouse.stripe_charge`. */
	location: string;
	columns: readonly string[];
}

export interface Compiled {
	/** What R2 SQL runs. */
	sql: string;
	/** The same, with what the estimate reads. */
	plan: QueryPlan;
	/** How many times the query evaluates each virtual table: what it is priced on. */
	evaluations: Record<VirtualName, number>;
	/** How many times it evaluates each synced table, by name. */
	warehouse: Record<string, number>;
	/** How many times it evaluates each view, by name: those it reads through others too. */
	views?: Record<string, number>;
	/**
	 * What the query itself reads, in any subquery, its CTEs expanded where
	 * they are read: each virtual table, synced table and view by name, not
	 * what a view reads in turn. A saved view's parents (API.md §5.37), as
	 * PostHog's `get_parents_from_model_query` finds them.
	 */
	reads: { tables: VirtualName[]; warehouse: string[]; views: string[] };
	/**
	 * Where `probe` asked it: `limit`, the rows the answer shows, one more
	 * asked for — the query's own `LIMIT`, or `limit` — and null where a row
	 * more cannot say the result is whole (`probeOf`); and `explicit`, the
	 * query's own outermost constant `LIMIT` as written, PostHog's
	 * `_explicit_limit`, null without one.
	 */
	probe?: { limit: number | null; explicit: number | null };
}

/** Why a query is not answered, and where in its text, when that is one place. */
export class SqlError extends Error {
	/** `syntax`: the parser refused it. `refused`: this API does. `window`: it reads events without one. */
	readonly reason: "syntax" | "refused" | "window";
	readonly line: number | undefined;
	readonly column: number | undefined;
	constructor(reason: SqlError["reason"], message: string, at?: Position) {
		super(message);
		this.name = "SqlError";
		this.reason = reason;
		this.line = at?.line;
		this.column = at?.column;
	}
}

// ---------------------------------------------------------------------------
// The parser's tree: `sqlparser-rs`'s AST as serde writes it.

type Json = null | boolean | number | string | Json[] | { [key: string]: Json };
interface Obj {
	[key: string]: Json;
}
interface Position {
	line: number;
	column: number;
}
interface Span {
	start: Position;
	end: Position;
}
interface Ident {
	value: string;
	quote_style?: string | null;
	span: Span;
}

const isObj = (value: unknown): value is Obj =>
	value !== null && typeof value === "object" && !Array.isArray(value);

const isIdent = (value: unknown): value is Ident & Obj =>
	isObj(value) && typeof value.value === "string" && isObj(value.span);

/** A query node, wherever it is: a statement, a CTE, a subquery, a derived table. */
const isQuery = (value: Obj): boolean => "body" in value && "pipe_operators" in value;

/**
 * A name as DataFusion resolves it: folded to lower case unless quoted.
 * Property keys are not names, and keep their case.
 */
const nameOf = (ident: Ident): string =>
	ident.quote_style ? ident.value : ident.value.toLowerCase();

/** A name as SQL, for text the rewrite writes. */
const sqlName = (ident: Ident): string =>
	ident.quote_style ? `"${ident.value.replaceAll('"', '""')}"` : ident.value;

/** Character positions, as the parser counts them, as offsets into the text. */
function offsets(text: string): (at: Position) => number {
	const starts = [0];
	for (let i = 0; i < text.length; i++) if (text.charCodeAt(i) === 0x0a) starts.push(i + 1);
	return ({ line, column }) => {
		let at = starts[line - 1] ?? text.length;
		// A column counts characters; a string, UTF-16 units.
		for (let c = 1; c < column && at < text.length; c++) {
			const code = text.charCodeAt(at);
			at += code >= 0xd800 && code <= 0xdbff ? 2 : 1;
		}
		return at;
	};
}

// ---------------------------------------------------------------------------
// Walking it.

/** What a name in a `FROM` is, for a property path qualified by it. */
type Relation = VirtualName | "other";

interface Scope {
	parent: Scope | null;
	/** CTE names visible here, to the definition each names. */
	ctes: Map<string, string>;
	/** The relations of the `SELECT` this scope is, by the name columns are qualified with. */
	relations: Map<string, Relation> | null;
	/** The definition references here are evaluated as part of: `top`, or a CTE. */
	context: string;
}

interface Edit {
	from: number;
	to: number;
	text: string;
}

const child = (parent: Scope, patch: Partial<Scope> = {}): Scope => ({
	parent,
	ctes: new Map(),
	relations: null,
	context: parent.context,
	...patch,
});

/**
 * Rewriting one expression, over a question's own events row rather than a
 * query of the virtual tables (`compileExpression`): each column of `events`
 * read from the events table's own, through `marker` for the row's alias.
 */
interface ExpressionMode {
	marker: string;
	use: ExpressionUse;
	/** How many aggregate calls it makes. */
	aggregates: number;
}

class Walk {
	readonly edits: Edit[] = [];
	/** Set when one expression is rewritten, not a query (`compileExpression`). */
	expression: ExpressionMode | null = null;
	/** Every name read, folded: what decides the columns of `events` the estimate reads. */
	readonly names = new Set<string>();
	/** Whether a `*` is anywhere: every column may be read. */
	wildcard = false;
	/**
	 * Whether `properties` is read whole, rather than a path into it: what
	 * puts back into it what ingest moved into columns (`propertiesSql`). A
	 * path needs none of those, each read from its own column.
	 */
	wholeProperties = false;
	/** References to each CTE and virtual table, per definition they are made in. */
	readonly references = new Map<string, Map<string, number>>();
	/** The top-level `WITH`, which the virtual tables join. */
	topWith: Obj | null = null;
	/** Each `convertCurrency` written out, and the definition it is in: what reads the rates. */
	readonly conversions = new Map<Edit, string>();
	/** The top-level query, whose rows are limited. */
	top: Obj | null = null;
	private next = 0;
	readonly text: string;
	readonly offset: (at: Position) => number;
	private readonly dialect: Dialect;
	/** The synced tables, by name, and the dotted keys that name them. */
	private readonly warehouse: ReadonlyMap<string, WarehouseTableRef>;
	private readonly dotted: ReadonlyMap<string, string>;
	/** The views over them, by the name SQL reads each by, dotted or not. */
	private readonly views: ReadonlyMap<string, SqlView>;

	constructor(
		text: string,
		dialect: Dialect,
		warehouse: readonly WarehouseTableRef[] = [],
		views: readonly SqlView[] = [],
	) {
		this.text = text;
		this.dialect = dialect;
		this.offset = offsets(text);
		this.views = new Map(views.map((view) => [view.name.toLowerCase(), view]));
		this.warehouse = new Map(warehouse.map((table) => [table.name, table]));
		this.dotted = new Map(
			warehouse.flatMap((table) =>
				table.keys.map((key) => [key.toLowerCase(), table.name] as const),
			),
		);
	}

	/** What the query may read, as a refusal names it. */
	private readable(): string {
		if (this.views.size > 0)
			return "`events`, `persons`, `groups`, the project's synced tables and the views over them";
		return this.warehouse.size > 0
			? "`events`, `persons`, `groups` and the project's synced tables"
			: "`events`, `persons` and `groups`";
	}

	refuse(message: string, at?: Position): never {
		throw new SqlError("refused", message, at);
	}

	private refer(context: string, target: string): void {
		const counts = this.references.get(context) ?? new Map<string, number>();
		counts.set(target, (counts.get(target) ?? 0) + 1);
		this.references.set(context, counts);
	}

	private replace(span: Span, text: string): void {
		this.edits.push({ from: this.offset(span.start), to: this.offset(span.end), text });
	}

	query(q: Obj, scope: Scope, top = false): void {
		if (this.expression && !top) {
			this.refuse("an expression here reads one event: a subquery is SQL's own, `POST /v0/sql`");
		}
		for (const key of ["for_clause", "settings", "format_clause"] as const) {
			if (q[key] !== undefined && q[key] !== null)
				this.refuse(`\`${key.replace("_clause", "").toUpperCase()}\` is not available here`);
		}
		if (Array.isArray(q.locks) && q.locks.length > 0)
			this.refuse("`FOR UPDATE` and its kind are not available here");
		let inner = scope;
		if (isObj(q.with)) {
			const w = q.with;
			const at =
				isObj(w.with_token) && isObj(w.with_token.span)
					? (w.with_token.span as unknown as Span).start
					: undefined;
			if (w.recursive === true) this.refuse("`WITH RECURSIVE` is not available here", at);
			inner = child(scope);
			for (const cte of Array.isArray(w.cte_tables) ? w.cte_tables : []) {
				if (!isObj(cte) || !isObj(cte.alias) || !isIdent(cte.alias.name) || !isObj(cte.query)) {
					this.refuse("a CTE this API cannot read", at);
				}
				const ident = cte.alias.name as unknown as Ident;
				const name = nameOf(ident);
				if (VIRTUAL_NAMES.has(name)) {
					this.refuse(`\`${name}\` is a table here: give the CTE another name`, ident.span.start);
				}
				if (name.startsWith("__")) {
					this.refuse(
						`names starting \`__\` are this API's own: give the CTE another name`,
						ident.span.start,
					);
				}
				const id = `cte:${this.next++}`;
				// A CTE sees the ones before it, not itself or the ones after.
				this.query(cte.query, child(inner, { context: id }));
				inner.ctes.set(name, id);
			}
			if (top) this.topWith = w;
		}
		if (top) this.top = q;
		const body = isObj(q.body) ? this.setExpr(q.body, inner) : null;
		const after = body ?? inner;
		for (const op of Array.isArray(q.pipe_operators) ? q.pipe_operators : []) this.pipe(op, after);
		for (const key of ["order_by", "limit_clause", "fetch"] as const) this.expr(q[key], after);
	}

	/** The body of a query. The scope of its `SELECT`, when it is one, for what follows it. */
	private setExpr(body: Obj, scope: Scope): Scope | null {
		if (isObj(body.Select)) return this.select(body.Select, scope);
		if (isObj(body.Query)) {
			this.query(body.Query, scope);
			return null;
		}
		if (isObj(body.SetOperation)) {
			const { left, right } = body.SetOperation;
			if (isObj(left)) this.setExpr(left, scope);
			if (isObj(right)) this.setExpr(right, scope);
			return null;
		}
		if ("Values" in body) this.refuse("`VALUES` is not available: R2 SQL refuses it");
		return this.refuse("only a query is answered here: `SELECT`, or `FROM … |>`");
	}

	private select(s: Obj, scope: Scope): Scope {
		const here = child(scope, { relations: new Map() });
		if (s.into !== undefined && s.into !== null)
			this.refuse("`SELECT … INTO` is not available here");
		for (const key of ["lateral_views", "connect_by"] as const) {
			if (Array.isArray(s[key]) && (s[key] as Json[]).length > 0)
				this.refuse("that clause is not available here");
		}
		for (const from of Array.isArray(s.from) ? s.from : [])
			if (isObj(from)) this.tableWithJoins(from, here);
		if (s.flavor === "FromFirstNoSelect" && isObj(s.select_token) && isObj(s.select_token.span)) {
			// `FROM events |> …`: R2 SQL wants the `SELECT *` it stands for.
			const at = this.offset((s.select_token.span as unknown as Span).start);
			this.edits.push({ from: at, to: at, text: "SELECT * " });
			this.wildcard = true;
		}
		for (const [key, value] of Object.entries(s)) {
			if (key !== "from" && key !== "select_token" && key !== "flavor") this.expr(value, here);
		}
		return here;
	}

	private tableWithJoins(twj: Obj, here: Scope): void {
		if (isObj(twj.relation)) this.relation(twj.relation, here);
		for (const join of Array.isArray(twj.joins) ? twj.joins : []) {
			if (!isObj(join)) continue;
			if (isObj(join.relation)) this.relation(join.relation, here);
			this.expr(join.join_operator, here);
		}
	}

	private relation(tf: Obj, here: Scope): void {
		const relations = here.relations ?? new Map<string, Relation>();
		if (isObj(tf.Table)) {
			const t = tf.Table;
			const parts = Array.isArray(t.name) ? t.name : [];
			const idents = parts.map((part) =>
				isObj(part) && isIdent(part.Identifier) ? (part.Identifier as unknown as Ident) : null,
			);
			const first = idents[0]?.span.start;
			// PostgreSQL's table inheritance, `events *` and `ONLY events`, which the
			// parser reads since 0.64: no table here has descendants.
			if (t.inheritance !== undefined && t.inheritance !== null) {
				this.refuse(
					"a `*` after a table's name, or `ONLY` before it, is PostgreSQL's table inheritance: no table here has descendants",
					first,
				);
			}
			let name: string;
			if (idents.length !== 1 || !idents[0]) {
				const written = idents.map((ident) => ident?.value ?? "?").join(".");
				const joined = idents.every(Boolean)
					? idents.map((ident) => nameOf(ident as Ident)).join(".")
					: "";
				// A view's dotted name, PostHog's `stripe.charge_revenue_view`: read as its CTE.
				const view = this.views.get(joined);
				// A synced table's dotted key, HogQL's `stripe.charge`: read as its name.
				const flat = view ? undefined : this.dotted.get(joined);
				if ((!flat && !view) || (t.args !== undefined && t.args !== null)) {
					this.refuse(
						`\`${written}\` is not a table here: SQL reads ${this.readable()}, and its own CTEs`,
						first,
					);
				}
				const last = idents[idents.length - 1] as Ident;
				const aliased = isObj(t.alias) && isIdent(t.alias.name);
				this.edits.push({
					from: this.offset(first as Position),
					to: this.offset(last.span.end),
					text: view ? `${view.cte}${aliased ? "" : ` AS ${sqlName(last)}`}` : (flat as string),
				});
				name = view ? joined : (flat as string);
			} else {
				const ident = idents[0];
				if (t.args !== undefined && t.args !== null) {
					this.refuse(
						`\`${ident.value}(…)\` is a table function, and those are not available here`,
						first,
					);
				}
				name = nameOf(ident);
			}
			const target = this.resolve(name, here, first as Position);
			this.refer(here.context, target);
			const named =
				isObj(t.alias) && isIdent(t.alias.name) ? (t.alias.name as unknown as Ident) : null;
			const given = named !== null;
			const alias = named
				? nameOf(named)
				: target.startsWith("view:")
					? nameOf(idents[idents.length - 1] as Ident)
					: name;
			// A view by its own name, `exchange_rate`: read as its CTE, under that name.
			if (target.startsWith("view:") && idents.length === 1) {
				const ident = idents[0] as Ident;
				this.edits.push({
					from: this.offset(ident.span.start),
					to: this.offset(ident.span.end),
					text: `${target.slice("view:".length)}${given ? "" : ` AS ${sqlName(ident)}`}`,
				});
			}
			relations.set(
				alias,
				target.startsWith("cte:") || target.startsWith("warehouse:") || target.startsWith("view:")
					? "other"
					: (target as VirtualName),
			);
			return;
		}
		if (isObj(tf.Derived)) {
			const d = tf.Derived;
			// Only a lateral subquery sees the relations beside it.
			if (isObj(d.subquery))
				this.query(d.subquery, d.lateral === true ? here : (here.parent ?? here));
			if (isObj(d.alias) && isIdent(d.alias.name))
				relations.set(nameOf(d.alias.name as unknown as Ident), "other");
			return;
		}
		if (isObj(tf.NestedJoin)) {
			const nested = tf.NestedJoin;
			if (isObj(nested.table_with_joins)) this.tableWithJoins(nested.table_with_joins, here);
			if (isObj(nested.alias) && isIdent(nested.alias.name))
				relations.set(nameOf(nested.alias.name as unknown as Ident), "other");
			return;
		}
		if ("UNNEST" in tf) this.refuse("`UNNEST` is not available: R2 SQL refuses it");
		this.refuse("`FROM` takes tables, CTEs and subqueries here");
	}

	/** What a table's name refers to: a CTE in scope, else a virtual table. */
	private resolve(name: string, scope: Scope, at: Position): string {
		for (let s: Scope | null = scope; s; s = s.parent) {
			const id = s.ctes.get(name);
			if (id) return id;
		}
		if (VIRTUAL_NAMES.has(name)) return name;
		if (this.warehouse.has(name)) return `warehouse:${name}`;
		const view = this.views.get(name);
		if (view) return `view:${view.cte}`;
		return this.refuse(
			`\`${name}\` is not a table here: SQL reads ${this.readable()}, and CTEs where they are in scope`,
			at,
		);
	}

	private relationOf(name: string, scope: Scope): Relation | undefined {
		for (let s: Scope | null = scope; s; s = s.parent) {
			const found = s.relations?.get(name);
			if (found) return found;
		}
		return undefined;
	}

	/**
	 * Whether a `*` here can stand for `events`' columns: a bare one where its
	 * `SELECT` reads `events`, a qualified one where its name is the events'.
	 * One over CTEs and subqueries alone stands for their columns, which their
	 * own queries read; one this cannot place, as before, for every column.
	 */
	private expandsEvents(node: Obj, scope: Scope): boolean {
		const relations = scope.relations;
		if (!relations) return true;
		if ("Wildcard" in node) return [...relations.values()].some((kind) => kind === "events");
		const [kind] = Array.isArray(node.QualifiedWildcard) ? node.QualifiedWildcard : [];
		const parts = isObj(kind) && Array.isArray(kind.ObjectName) ? kind.ObjectName : [];
		const idents = parts.map((part) =>
			isObj(part) && isIdent(part.Identifier) ? (part.Identifier as unknown as Ident) : null,
		);
		if (idents.length === 0 || idents.some((ident) => ident === null)) return true;
		const found = this.relationOf((idents as Ident[]).map(nameOf).join("."), scope);
		return found === undefined || found === "events";
	}

	/** Whether an unqualified `properties` here is most likely an event's. */
	private eventsHere(scope: Scope): boolean {
		for (let s: Scope | null = scope; s; s = s.parent) {
			if (!s.relations || s.relations.size === 0) continue;
			return [...s.relations.values()].some((kind) => kind === "events" || kind === "other");
		}
		return true;
	}

	private pipe(op: Json, scope: Scope): void {
		if (!isObj(op)) return;
		if (isObj(op.Join)) {
			if (isObj(op.Join.relation)) this.relation(op.Join.relation, scope);
			this.expr(op.Join.join_operator, scope);
			return;
		}
		if (isObj(op.As) && isIdent(op.As.alias)) {
			scope.relations?.set(nameOf(op.As.alias as unknown as Ident), "other");
			return;
		}
		this.expr(op, scope);
	}

	expr(node: Json | undefined, scope: Scope): void {
		if (Array.isArray(node)) {
			for (const value of node) this.expr(value, scope);
			return;
		}
		if (!isObj(node)) return;
		if (isQuery(node)) {
			this.query(node, scope);
			return;
		}
		if (Array.isArray(node.CompoundIdentifier) && node.CompoundIdentifier.every(isIdent)) {
			this.compound(node.CompoundIdentifier as unknown as Ident[], scope);
			return;
		}
		if (isObj(node.CompoundFieldAccess) && this.fieldAccess(node.CompoundFieldAccess, scope))
			return;
		if (isIdent(node.Identifier) && Object.keys(node).length === 1) {
			const ident = node.Identifier as unknown as Ident;
			const name = nameOf(ident);
			if (name === "properties") this.wholeProperties = true;
			this.names.add(name);
			if (this.expression) this.column(ident);
			return;
		}
		if (isObj(node.Function) && this.convertCurrency(node.Function, scope)) return;
		if (isObj(node.Function) && this.jsonCall(node.Function, scope)) return;
		if (this.expression && isObj(node.Function)) {
			// Its name is no column: only what it is called with is read.
			const fn = node.Function;
			this.call(fn);
			for (const [key, value] of Object.entries(fn)) if (key !== "name") this.expr(value, scope);
			return;
		}
		if (
			isObj(node.Value) &&
			isObj(node.Value.value) &&
			typeof node.Value.value.Placeholder === "string"
		) {
			this.placeholder(node.Value.value.Placeholder, node.Value.span as unknown as Span);
			return;
		}
		// A `*` over `events` reads every column the events table keeps; one over a CTE or a
		// subquery, only the columns that one's own `SELECT` reads, counted there.
		if (("Wildcard" in node || "QualifiedWildcard" in node) && this.expandsEvents(node, scope))
			this.wildcard = true;
		// A join where only a pipe or a nested form should have one: checked all the same.
		if (isObj(node.relation)) {
			this.relation(node.relation, scope);
			this.expr(node.join_operator, scope);
			return;
		}
		for (const value of Object.values(node)) this.expr(value, scope);
	}

	private placeholder(name: string, span: Span): void {
		const column = promotedColumn(name);
		if (!column) {
			if (/^\$\d+$/.test(name) || name === "?")
				this.refuse("parameters are not available: write the value", span.start);
			// `:name` is a variable, spliced in before a query is compiled (`variables.ts`).
			if (name.startsWith(":"))
				this.refuse(`\`${name}\` is a variable: give its value in \`variables\``, span.start);
			this.refuse(
				`\`${name}\` is not a column: read the property as \`properties.${name}\``,
				span.start,
			);
		}
		this.replace(span, this.expression ? `${this.expression.marker}${storedOf(column)}` : column);
		this.names.add(column);
	}

	/** A column of `events`, in an expression: the events table's own. */
	private column(ident: Ident): void {
		const name = nameOf(ident);
		const column = EVENTS_COLUMNS.find((c) => c.name === name);
		const mode = this.expression as ExpressionMode;
		if (!column) {
			this.refuse(
				`\`${ident.value}\` is not a column of \`events\` (GET /v0/schema): a property is \`properties.${ident.value}\``,
				ident.span.start,
			);
		}
		if (name === "person_id") {
			this.refuse(
				'`person_id` is the person an event is now, which an expression here does not read: filter by it as event metadata, `{"type": "event_metadata", "key": "person_id"}`',
				ident.span.start,
			);
		}
		this.replace(
			ident.span,
			name === "properties"
				? `(${propertiesSql(this.dialect, mode.marker)})`
				: `${mode.marker}${storedOf(name)}`,
		);
	}

	/**
	 * HogQL's `convertCurrency(from, to, amount[, date])`, which Basin SQL has
	 * not: written out as PostHog prints it, each rate a subquery of
	 * `exchange_rate` (`convertCurrencySql`, API.md §5.35). Its arguments are
	 * read as any expression's are, then written where the expression needs
	 * them, a nested call's rewrite and all. False for any other call.
	 */
	private convertCurrency(fn: Obj, scope: Scope): boolean {
		const first = Array.isArray(fn.name) && fn.name.length === 1 ? fn.name[0] : undefined;
		const ident =
			isObj(first) && isIdent(first.Identifier) ? (first.Identifier as unknown as Ident) : null;
		if (!ident || nameOf(ident) !== "convertcurrency") return false;
		const at = ident.span.start;
		if (this.expression) {
			this.refuse(
				"`convertCurrency` reads the exchange rates, which only a query of SQL's own reads: `POST /v0/sql`",
				at,
			);
		}
		const rates = this.views.get("exchange_rate");
		if (!rates?.through) {
			this.refuse(
				"`convertCurrency` reads `exchange_rate`, which this deployment has not loaded: the hourly cron loads the rates where the imports object is bound (API.md §5.35)",
				at,
			);
		}
		const list = isObj(fn.args) && isObj(fn.args.List) ? fn.args.List : null;
		const given = list && Array.isArray(list.args) ? list.args : [];
		const exprs = given.map((arg) =>
			isObj(arg) && isObj(arg.Unnamed) && "Expr" in arg.Unnamed ? arg.Unnamed.Expr : null,
		);
		const range = callArguments(this.text, this.offset(ident.span.end));
		const plain =
			list !== null &&
			(list.duplicate_treatment === undefined || list.duplicate_treatment === null) &&
			(!Array.isArray(list.clauses) || list.clauses.length === 0) &&
			(fn.over === undefined || fn.over === null) &&
			(fn.filter === undefined || fn.filter === null);
		if (
			!plain ||
			exprs.length < 3 ||
			exprs.length > 4 ||
			exprs.some((expr) => expr === null) ||
			range === null ||
			range.args.length !== exprs.length
		) {
			this.refuse(
				"`convertCurrency(from, to, amount[, date])` takes three values, or four, as PostHog's does",
				at,
			);
		}
		this.checkArgs("convertCurrency", exprs as Json[], (range as NonNullable<typeof range>).args);
		for (const expr of exprs) this.expr(expr as Json, scope);
		// What was rewritten inside the call, applied to each argument's own text.
		const start = this.offset(ident.span.start);
		const inside = this.edits.filter((edit) => edit.from >= start && edit.to <= range.end);
		// Each argument is written more than once, and each rate's subquery is a join: one inside
		// another would be written out many times over.
		if (inside.some((edit) => this.conversions.has(edit))) {
			this.refuse(
				"`convertCurrency` inside another's values is written out too many times over: convert in steps, each in a CTE of its own",
				at,
			);
		}
		const kept = this.edits.filter((edit) => !inside.includes(edit));
		this.edits.length = 0;
		this.edits.push(...kept);
		const text = (part: { from: number; to: number }) =>
			apply(
				this.text.slice(part.from, part.to),
				inside
					.filter((edit) => edit.from >= part.from && edit.to <= part.to)
					.map((edit) => ({ ...edit, from: edit.from - part.from, to: edit.to - part.from })),
			);
		const [from, to, amount, date] = range.args.map(text);
		const edit: Edit = {
			from: start,
			to: range.end,
			text: convertCurrencySql(this.dialect, {
				from: from as string,
				to: to as string,
				amount: amount as string,
				date: date ?? null,
				rates: { cte: rates.cte, through: rates.through },
			}),
		};
		this.edits.push(edit);
		this.conversions.set(edit, scope.context);
		// Each rate a subquery of the rates' CTE, which Basin SQL evaluates once for each.
		const reads = edit.text.split(`FROM ${rates.cte} __r `).length - 1;
		for (let k = 0; k < reads; k++) this.refer(scope.context, `view:${rates.cte}`);
		return true;
	}

	/**
	 * A call of one of Basin SQL's JSON functions, written by the asker: Basin
	 * SQL refuses one whose document is over 2,000 bytes, failing the whole
	 * query, so each is written to keep to that cap as a path is
	 * (`jsonCall` in `@plovent/query`): its document read by the member a
	 * literal first key names, and within the cap otherwise. Its arguments are
	 * read as any expression's are, then written where the call needs them, a
	 * nested call's rewrite and all. False for any other call.
	 */
	private jsonCall(fn: Obj, scope: Scope): boolean {
		const first = Array.isArray(fn.name) && fn.name.length === 1 ? fn.name[0] : undefined;
		const ident =
			isObj(first) && isIdent(first.Identifier) ? (first.Identifier as unknown as Ident) : null;
		if (!ident || !JSON_FUNCTIONS.has(nameOf(ident))) return false;
		const list = isObj(fn.args) && isObj(fn.args.List) ? fn.args.List : null;
		const given = list && Array.isArray(list.args) ? list.args : [];
		const exprs = given.map((arg) =>
			isObj(arg) && isObj(arg.Unnamed) && "Expr" in arg.Unnamed ? arg.Unnamed.Expr : null,
		);
		const range = callArguments(this.text, this.offset(ident.span.end));
		const plain =
			list !== null &&
			(list.duplicate_treatment === undefined || list.duplicate_treatment === null) &&
			(!Array.isArray(list.clauses) || list.clauses.length === 0) &&
			(fn.over === undefined || fn.over === null) &&
			(fn.filter === undefined || fn.filter === null);
		// A form this cannot place, as before: Basin SQL's to answer.
		if (
			!plain ||
			exprs.length === 0 ||
			exprs.some((expr) => expr === null) ||
			range === null ||
			range.args.length !== exprs.length
		) {
			return false;
		}
		this.checkArgs(nameOf(ident), exprs as Json[], range.args);
		if (this.expression) this.call(fn);
		for (const expr of exprs) this.expr(expr as Json, scope);
		// What was rewritten inside the call, applied to each argument's own text.
		const start = this.offset(ident.span.start);
		const inside = this.edits.filter((edit) => edit.from >= start && edit.to <= range.end);
		const kept = this.edits.filter((edit) => !inside.includes(edit));
		this.edits.length = 0;
		this.edits.push(...kept);
		const args = range.args.map((part) =>
			apply(
				this.text.slice(part.from, part.to),
				inside
					.filter((edit) => edit.from >= part.from && edit.to <= part.to)
					.map((edit) => ({ ...edit, from: edit.from - part.from, to: edit.to - part.from })),
			),
		);
		this.edits.push({
			from: start,
			to: range.end,
			text: this.dialect.jsonCall(nameOf(ident), args),
		});
		return true;
	}

	/**
	 * Each argument of a spliced call checked before its text is written into
	 * a template (`convertCurrency`, `jsonCall`): its slice holds no comment,
	 * and is exactly the one expression the parser read as that argument. A
	 * slice that is anything else — two expressions where `callArguments` and
	 * the parser disagreed on a bound, a fragment, an unterminated string — is
	 * refused, saying which value and where.
	 */
	private checkArgs(name: string, exprs: Json[], parts: Array<{ from: number; to: number }>): void {
		for (const [i, part] of parts.entries()) {
			const raw = this.text.slice(part.from, part.to);
			const at = this.position(part.from);
			if (hasComment(raw)) {
				this.refuse(
					`a comment inside \`${name}\`'s argument ${i + 1} is not read here: take it out`,
					at,
				);
			}
			const lone = loneExpression(raw);
			if (lone === null || !sameTree(lone, exprs[i] as Json)) {
				this.refuse(
					`\`${name}\`'s argument ${i + 1} is not one value this reads: write each argument as a plain expression`,
					at,
				);
			}
		}
	}

	/** The position in the text at an offset: a line and a column, as the parser counts them. */
	private position(offset: number): Position {
		let line = 1;
		let at = 0;
		for (let i = 0; i < offset && i < this.text.length; i++) {
			if (this.text.charCodeAt(i) === 0x0a) {
				line++;
				at = i + 1;
			}
		}
		let column = 1;
		for (let i = at; i < offset && i < this.text.length; i++) {
			const code = this.text.charCodeAt(i);
			i += code >= 0xd800 && code <= 0xdbff ? 1 : 0;
			column++;
		}
		return { line, column };
	}

	/** A call, in an expression: no window, and an aggregate only where the expression is one. */
	private call(fn: Obj): void {
		const mode = this.expression as ExpressionMode;
		const parts = Array.isArray(fn.name) ? fn.name : [];
		const first = parts[0];
		const ident =
			isObj(first) && isIdent(first.Identifier) ? (first.Identifier as unknown as Ident) : null;
		const name = ident ? nameOf(ident) : "";
		if (fn.over !== undefined && fn.over !== null) {
			this.refuse(
				"a window function reads other rows: it is SQL's own, `POST /v0/sql`",
				ident?.span.start,
			);
		}
		if (AGGREGATES.has(name)) {
			if (mode.use !== "aggregate") {
				this.refuse(
					`\`${name}\` aggregates events: a filter or a breakdown reads one event at a time`,
					ident?.span.start,
				);
			}
			mode.aggregates += 1;
		}
	}

	private compound(parts: Ident[], scope: Scope): void {
		if (
			this.path(
				parts.map((ident) => ({ ident, key: false })),
				scope,
				null,
			)
		)
			return;
		const qualified =
			parts.length === 2 && this.relationOf(nameOf(parts[0] as Ident), scope) !== undefined;
		const last = parts[parts.length - 1] as Ident;
		if (qualified && !last.quote_style && last.value.startsWith("$")) {
			// `e.$current_url`: a property kept in a column, by its own name.
			const column = promotedColumn(last.value);
			if (!column) {
				this.refuse(
					`\`${last.value}\` is not a column: read the property as \`${sqlName(parts[0] as Ident)}.properties.${last.value}\``,
					last.span.start,
				);
			}
			this.replace(last.span, column);
			this.names.add(column);
			return;
		}
		for (const ident of parts) {
			const name = nameOf(ident);
			if (name === "properties") this.wholeProperties = true;
			this.names.add(name);
		}
	}

	/** `properties['$browser']`, `e.properties['a']['b']`: a path, when it is one. */
	private fieldAccess(access: Obj, scope: Scope): boolean {
		const parts: Array<{ ident: Ident; key: boolean }> = [];
		const root = access.root;
		if (isObj(root) && isIdent(root.Identifier))
			parts.push({ ident: root.Identifier as unknown as Ident, key: false });
		else if (
			isObj(root) &&
			Array.isArray(root.CompoundIdentifier) &&
			root.CompoundIdentifier.every(isIdent)
		) {
			for (const ident of root.CompoundIdentifier as unknown as Ident[])
				parts.push({ ident, key: false });
		} else return false;
		let end: Position | null = null;
		for (const entry of Array.isArray(access.access_chain) ? access.access_chain : []) {
			if (!isObj(entry)) return false;
			if (isObj(entry.Dot) && isIdent(entry.Dot.Identifier)) {
				parts.push({ ident: entry.Dot.Identifier as unknown as Ident, key: false });
				end = null;
				continue;
			}
			const index =
				isObj(entry.Subscript) && isObj(entry.Subscript.Index) ? entry.Subscript.Index.index : null;
			const value = isObj(index) && isObj(index.Value) ? index.Value : null;
			const text =
				value && isObj(value.value)
					? (value.value.SingleQuotedString ?? value.value.DoubleQuotedString)
					: undefined;
			if (typeof text !== "string" || !value || !isObj(value.span)) return false;
			const span = value.span as unknown as Span;
			parts.push({ ident: { value: text, quote_style: "'", span }, key: true });
			end = span.end;
		}
		// A subscript's span is its string's; the path ends at the bracket after it.
		let close: number | null = null;
		if (end) {
			const from = this.offset(end);
			const found = /^\s*\]/.exec(this.text.slice(from));
			if (!found) return false;
			close = from + found[0].length;
		}
		return this.path(parts, scope, close);
	}

	/**
	 * `properties.$browser`, `e.properties.a.b`, `person.properties.email`,
	 * `e.person.properties.email`: rewritten, when `parts` is one. `close` is
	 * where the path ends, when that is after the last part's span.
	 */
	private path(
		parts: Array<{ ident: Ident; key: boolean }>,
		scope: Scope,
		close: number | null,
	): boolean {
		const names = parts.map(({ ident, key }) => (key ? null : nameOf(ident)));
		let at = 0;
		let relation: Relation | undefined;
		const head = names[0];
		if (head && parts.length >= 2) {
			relation = this.relationOf(head, scope);
			if (relation !== undefined) at = 1;
		}
		let person = false;
		if (names[at] === "properties" && parts.length - at >= 2) at += 1;
		else if (names[at] === "person" && names[at + 1] === "properties" && parts.length - at >= 3) {
			person = true;
			at += 2;
		} else return false;
		const keys = parts.slice(at).map(({ ident }) => ident.value);
		const qualifier =
			relation !== undefined
				? `${sqlName((parts[0] as { ident: Ident }).ident)}.`
				: (this.expression?.marker ?? "");
		let sql: string;
		if (person) {
			if (relation === "persons" || relation === "groups") return false;
			sql = jsonPath(this.dialect, `${qualifier}person_properties`, keys);
			this.names.add("person_properties");
		} else {
			const eventLike =
				relation !== undefined
					? relation === "events" || relation === "other"
					: this.eventsHere(scope);
			const column = eventLike ? promotedColumn(keys[0] as string) : undefined;
			if (column && keys.length === 1) {
				sql = `${qualifier}${this.expression ? storedOf(column) : column}`;
			} else if (column === "groups") {
				sql = jsonPath(this.dialect, `${qualifier}groups`, keys.slice(1));
			} else if (column) {
				return this.refuse(
					`\`${keys[0]}\` is text, not an object: it has no \`${keys[1]}\``,
					(parts[at + 1] as { ident: Ident }).ident.span.start,
				);
			} else {
				sql = jsonPath(this.dialect, `${qualifier}properties`, keys);
			}
			// Only an event's properties are the events table's to read.
			if (eventLike) this.names.add(column ?? "properties");
		}
		const first = (parts[0] as { ident: Ident }).ident.span;
		const last = (parts[parts.length - 1] as { ident: Ident }).ident.span;
		this.edits.push({
			from: this.offset(first.start),
			to: close ?? this.offset(last.end),
			text: sql,
		});
		return true;
	}
}

/** Text at a path of keys in a JSON column, null where there is none. */
function jsonPath(dialect: Dialect, column: string, keys: string[]): string {
	return keys.length === 1
		? dialect.jsonText(column, literal(keys[0] as string))
		: dialect.jsonPath(column, keys);
}

// ---------------------------------------------------------------------------
// Putting it together.

/**
 * Where the statement ends: its `;`, or the end of the text. A `;` inside a
 * string or a comment is not it, and one the scan cannot place is left.
 */
function endOf(text: string): number {
	let last = -1;
	for (let i = 0; i < text.length; i++) {
		const c = text[i];
		const next = text[i + 1];
		if (c === "'" || c === '"' || c === "`") {
			for (i++; i < text.length; i++) {
				if (text[i] === c) {
					if (text[i + 1] === c) i++;
					else break;
				}
			}
		} else if (c === "-" && next === "-") {
			while (i < text.length && text[i] !== "\n") i++;
		} else if (c === "/" && next === "*") {
			let depth = 1;
			for (i += 2; i < text.length && depth > 0; i++) {
				if (text[i] === "/" && text[i + 1] === "*") {
					depth++;
					i++;
				} else if (text[i] === "*" && text[i + 1] === "/") {
					depth--;
					i++;
				}
			}
			i--;
		} else if (c === ";") {
			last = i;
		}
	}
	return last >= 0 ? last : text.length;
}

/**
 * A call's arguments in the text, from just after its name: where each one
 * is, and where the call ends, past its `)`. Strings, quoted names and
 * comments are stepped over. Null where no call follows.
 */
function callArguments(
	text: string,
	from: number,
): { end: number; args: Array<{ from: number; to: number }> } | null {
	let i = from;
	const comment = (): boolean => {
		if (text[i] === "-" && text[i + 1] === "-") {
			while (i < text.length && text[i] !== "\n") i++;
			return true;
		}
		if (text[i] === "/" && text[i + 1] === "*") {
			let depth = 1;
			for (i += 2; i < text.length && depth > 0; i++) {
				if (text[i] === "/" && text[i + 1] === "*") {
					depth++;
					i++;
				} else if (text[i] === "*" && text[i + 1] === "/") {
					depth--;
					i++;
				}
			}
			return true;
		}
		return false;
	};
	for (;;) {
		while (i < text.length && /\s/.test(text[i] as string)) i++;
		if (!comment()) break;
	}
	if (text[i] !== "(") return null;
	const args: Array<{ from: number; to: number }> = [];
	const trimmed = (a: number, b: number) => {
		while (a < b && /\s/.test(text[a] as string)) a++;
		while (b > a && /\s/.test(text[b - 1] as string)) b--;
		return { from: a, to: b };
	};
	let start = i + 1;
	let depth = 0;
	for (i = start; i < text.length; i++) {
		const c = text[i];
		if (c === "'" || c === '"' || c === "`") {
			for (i++; i < text.length; i++) {
				if (text[i] === c) {
					if (text[i + 1] === c) i++;
					else break;
				}
			}
		} else if ((c === "-" && text[i + 1] === "-") || (c === "/" && text[i + 1] === "*")) {
			comment();
			i--;
		} else if (c === "(" || c === "[") {
			depth++;
		} else if (c === ")" || c === "]") {
			if (depth === 0) {
				args.push(trimmed(start, i));
				return { end: i + 1, args };
			}
			depth--;
		} else if (c === "," && depth === 0) {
			args.push(trimmed(start, i));
			start = i + 1;
		}
	}
	return null;
}

function apply(text: string, edits: Edit[]): string {
	let out = text;
	for (const edit of [...edits].sort((a, b) => b.from - a.from || b.to - a.to)) {
		out = out.slice(0, edit.from) + edit.text + out.slice(edit.to);
	}
	return out;
}

// ---------------------------------------------------------------------------
// The spliced calls: `convertCurrency` and the JSON functions write each
// argument's own text into a template of this API's (`dialect.ts`). What
// keeps that safe — so that no argument can read a table the walk never saw
// (API.md §6.3) — is three things, each of which stands on its own:
//
// 1. Each argument's text is exactly the one expression the parser read as
//    that argument (`checkArgs`): its slice, parsed alone, is one query of a
//    `SELECT` reading nothing, whose projection equals the argument's tree,
//    spans aside. So the scan that found the argument's bounds in the text
//    (`callArguments`) and the parser agree on where it starts and ends,
//    whatever the escapes, quotes, brackets or strings around it; a slice
//    that is two expressions, a fragment, or an unterminated string or
//    comment is refused.
// 2. No argument holds a comment (`hasComment`): a comment spliced into a
//    one-line template would hide the template's own text to the line's end.
// 3. Whatever the edits, the compiled query reads no qualified name and no
//    table function but inside the CTEs this API wrote
//    (`assertNoInjectedTables`): the asker's own text reads only the virtual
//    tables and its CTEs, as the walk required, and nothing a splice placed
//    can change that.

/** A text with any `span` dropped, for comparing two parses by their shape alone. */
function stripSpans(node: Json): Json {
	if (Array.isArray(node)) return node.map(stripSpans);
	if (!isObj(node)) return node;
	const out: Obj = {};
	for (const [key, value] of Object.entries(node)) if (key !== "span") out[key] = stripSpans(value);
	return out;
}

/** Whether two parse trees are the same but for where in the text each node came from. */
function sameTree(a: Json, b: Json): boolean {
	return JSON.stringify(stripSpans(a)) === JSON.stringify(stripSpans(b));
}

/**
 * Whether `text` holds a comment outside its strings: `--` to a line's end,
 * or `/* … *` + `/`. Strings and quoted names are stepped over as the scan
 * that found the argument steps over them (`callArguments`), so a `--` inside
 * one is none. What such a comment could hide once spliced is why an argument
 * may not hold one.
 */
function hasComment(text: string): boolean {
	for (let i = 0; i < text.length; i++) {
		const c = text[i];
		if (c === "'" || c === '"' || c === "`") {
			for (i++; i < text.length; i++) {
				if (text[i] === c) {
					if (text[i + 1] === c) i++;
					else break;
				}
			}
		} else if (c === "-" && text[i + 1] === "-") return true;
		else if (c === "/" && text[i + 1] === "*") return true;
	}
	return false;
}

/** The one expression a `SELECT <text>` reads, where it is exactly one and reads nothing; null otherwise. */
function loneExpression(text: string): Json | null {
	let statements: unknown[];
	try {
		statements = parseStatements(`SELECT ${text}`);
	} catch {
		return null;
	}
	if (statements.length !== 1) return null;
	const statement = statements[0];
	if (!isObj(statement) || !isObj(statement.Query)) return null;
	const query = statement.Query;
	if (query.with != null || query.order_by != null || query.limit_clause != null) return null;
	if (Array.isArray(query.pipe_operators) && query.pipe_operators.length > 0) return null;
	const select = isObj(query.body) ? query.body.Select : null;
	if (!isObj(select) || !Array.isArray(select.projection) || select.projection.length !== 1)
		return null;
	if ((Array.isArray(select.from) && select.from.length > 0) || select.selection != null)
		return null;
	const item = select.projection[0];
	const expr = isObj(item) ? item.UnnamedExpr : undefined;
	return expr === undefined || expr === null ? null : (expr as Json);
}

/**
 * The compiled query reads no raw table but through the CTEs this API wrote:
 * every table it names is a bare identifier — a CTE, or a virtual table —
 * except inside those first `compilerCtes` CTEs, which are the only place a
 * qualified name (`plovent.events`, a synced table's location, a view's) or a
 * table function is read. A rewrite that placed one anywhere else, however it
 * slipped past the walk, is refused here, so the guarantee does not rest on
 * the splice being right. The query parses by now (`parsesAsOne`).
 */
export function assertNoInjectedTables(sql: string, compilerCtes: number): void {
	const statement = parseStatements(sql)[0];
	if (!isObj(statement) || !isObj(statement.Query)) return;
	const top = statement.Query;
	// The CTEs this API prepended, by their query node: raw tables are theirs to read.
	const own = new Set<object>();
	const topWith = isObj(top.with) ? top.with : null;
	const list = topWith && Array.isArray(topWith.cte_tables) ? topWith.cte_tables : [];
	for (let i = 0; i < Math.min(compilerCtes, list.length); i++) {
		const cte = list[i];
		if (isObj(cte) && isObj(cte.query)) own.add(cte.query);
	}
	const refuse = (message: string): never => {
		throw new SqlError("refused", message);
	};
	const visit = (node: Json, mine: boolean): void => {
		if (Array.isArray(node)) {
			for (const value of node) visit(value, mine);
			return;
		}
		if (!isObj(node)) return;
		const here = mine || own.has(node);
		if (!here && isObj(node.Table)) {
			const table = node.Table;
			const parts = Array.isArray(table.name) ? table.name : [];
			if (parts.length > 1) {
				refuse("a qualified table name is read where this API reads only its own tables (§6.3)");
			}
			if (table.args !== undefined && table.args !== null) {
				refuse("a table function is read where this API reads only its own tables (§6.3)");
			}
		}
		for (const value of Object.values(node)) visit(value, here);
	};
	visit(top, false);
}

/** How many times each definition is evaluated, the query itself once. */
function evaluations(references: Map<string, Map<string, number>>): Map<string, number> {
	const memo = new Map<string, number>([["top", 1]]);
	const of = (id: string, seen: Set<string>): number => {
		const known = memo.get(id);
		if (known !== undefined) return known;
		if (seen.has(id)) return 0;
		seen.add(id);
		let total = 0;
		for (const [context, counts] of references) {
			const n = counts.get(id);
			if (n) total += n * of(context, seen);
		}
		memo.set(id, total);
		return total;
	};
	const all = new Map<string, number>();
	for (const counts of references.values()) {
		for (const target of counts.keys())
			if (!all.has(target)) all.set(target, of(target, new Set()));
	}
	// A virtual table's count is its references', each times its definition's.
	for (const name of VIRTUAL_NAMES) {
		let total = 0;
		for (const [context, counts] of references)
			total += (counts.get(name) ?? 0) * of(context, new Set());
		all.set(name, total);
	}
	return all;
}

export function compileSql(ask: SqlAsk, given: TableOptions = {}): Compiled {
	const dialect = DIALECTS[given.dialect ?? "r2sql"];
	const catalog = catalogOf(given);
	const lag = given.lag_ms ?? RAW_LAG_MS;
	const text = ask.query;
	let statements: unknown[];
	try {
		statements = parseStatements(text);
	} catch (error) {
		if (error instanceof SqlSyntaxError) {
			throw new SqlError(
				"syntax",
				error.message,
				error.line === undefined ? undefined : { line: error.line, column: error.column ?? 1 },
			);
		}
		throw error;
	}
	if (statements.length !== 1)
		throw new SqlError("refused", `one statement at a time: this is ${statements.length}`);
	const statement = statements[0];
	if (!isObj(statement) || !isObj(statement.Query)) {
		const kind = isObj(statement) ? Object.keys(statement)[0] : "this";
		throw new SqlError("refused", `only a query is answered here: \`${kind}\` is not one`);
	}

	const walk = new Walk(text, dialect, ask.warehouse, ask.views);
	walk.query(
		statement.Query,
		{ parent: null, ctes: new Map(), relations: null, context: "top" },
		true,
	);

	// What the query reads itself, before the views' own reads are added.
	const direct = evaluations(walk.references);
	// Each view a definition that reads others: evaluated as often as what reads it is.
	for (const view of ask.views ?? []) {
		const reads = new Map<string, number>();
		for (const used of view.uses) reads.set(`view:${used}`, (reads.get(`view:${used}`) ?? 0) + 1);
		if (reads.size > 0) walk.references.set(`view:${view.cte}`, reads);
	}
	const counted = evaluations(walk.references);
	// The views over the events it reads, made for this request: its window, and its tables.
	const made = new Map<string, MadeView>();
	for (const view of ask.views ?? []) {
		if ((counted.get(`view:${view.cte}`) ?? 0) === 0) continue;
		if (view.refused) throw new SqlError("refused", `\`${view.name}\`: ${view.refused}`);
		if (!view.make) continue;
		if (view.window && !ask.window) {
			throw new SqlError(
				"window",
				`\`${view.name}\` reads the events of a window: give the question a \`window\`, such as {"from": "-30d"}`,
			);
		}
		made.set(
			view.cte,
			view.make({
				catalog,
				dialect,
				lag,
				...(given.late ? { late: given.late } : {}),
				project: ask.project_id,
				window: ask.window ?? null,
			}),
		);
	}
	const named = (name: VirtualName) =>
		[...walk.references.values()].some((counts) => counts.has(name));
	const reads = { events: named("events"), persons: named("persons"), groups: named("groups") };
	if (reads.events && !ask.window) {
		throw new SqlError(
			"window",
			'`events` holds the events of a window: give the question a `window`, such as {"from": "-7d"}',
		);
	}
	const person = reads.events && (walk.wildcard || walk.names.has("person_id"));
	// `properties` whole, with what ingest moved out put back; or only paths into it.
	const whole = walk.wildcard || walk.wholeProperties;
	const project = literal(ask.project_id);

	// The virtual tables the query names, defined in front of it.
	const ctes: string[] = [];
	const latest = (column: string) => `${dialect.first(column, "version DESC")} AS ${column}`;
	// The overrides the window's events can need (`overridesSince`).
	const since = ask.window ? overridesSinceWindow(ask.window, lag) : null;
	if (reads.events && ask.window) {
		if (person) {
			ctes.push(`__owners AS (
    SELECT from_person_key, ${dialect.first("person_id", "version DESC")} AS person_id
    FROM ${catalog.person_overrides}
    WHERE project_id = ${project}${since ? `\n      AND __ingest_ts >= ${timestamp(since)}` : ""}
    GROUP BY from_person_key
)`);
		}
		const arrived = arrivalWhere(ask.window, lag, "e.", given.late);
		const columns = EVENTS_COLUMNS.map(
			({ name, sql }) =>
				`${name === "person_id" && !person ? "e.person_id" : name === "properties" && !whole ? "e.properties" : sql(dialect)} AS ${name}`,
		);
		ctes.push(`events AS (
    SELECT ${columns.join(",\n        ")}
    FROM ${catalog.events} e${person ? "\n    LEFT JOIN __owners __ov ON e.person_key = __ov.from_person_key" : ""}
    WHERE e.project_id = ${project}
      AND ${arrived.join(" AND ")}
      AND e.timestamp >= ${timestamp(ask.window.from)} AND e.timestamp < ${timestamp(ask.window.to)}
)`);
	}
	// A person's or a group's revenue and MRR now, where the query names them: read by name, as
	// HogQL's virtual fields are, and left out of `*`.
	const revenueNamed = walk.names.has("revenue") || walk.names.has("mrr");
	if (revenueNamed && (reads.persons || reads.groups) && ask.revenue && "refused" in ask.revenue) {
		throw new SqlError("refused", ask.revenue.refused);
	}
	const revenueAsked = ask.revenue && !("refused" in ask.revenue) ? ask.revenue : undefined;
	const read = {
		catalog,
		dialect,
		lag,
		...(given.late ? { late: given.late } : {}),
		project: ask.project_id,
	};
	const nothing = `CAST(NULL AS ${DECIMAL})`;
	const personRevenue =
		reads.persons && revenueNamed && revenueAsked ? personRevenueSql(revenueAsked, read) : null;
	if (reads.persons && !revenueNamed) {
		ctes.push(`persons AS (
    SELECT id, created_at, properties, is_identified, last_seen_at
    FROM (
        SELECT id, ${["created_at", "properties", "is_identified", "last_seen_at", "is_deleted"].map(latest).join(", ")}
        FROM ${catalog.persons}
        WHERE project_id = ${project}
        GROUP BY id
    ) __latest
    WHERE is_deleted = false
)`);
	} else if (reads.persons) {
		const fallback = revenueAsked ? revenueDefault(revenueAsked) : null;
		const value = (column: string) =>
			!personRevenue
				? nothing
				: fallback === null
					? `__prv.${column}`
					: `coalesce(__prv.${column}, ${fallback})`;
		ctes.push(`persons AS (
    SELECT __latest.id, __latest.created_at, __latest.properties, __latest.is_identified, __latest.last_seen_at,
        ${value("revenue")} AS revenue, ${value("mrr")} AS mrr
    FROM (
        SELECT id, ${["key", "created_at", "properties", "is_identified", "last_seen_at", "is_deleted"].map(latest).join(", ")}
        FROM ${catalog.persons}
        WHERE project_id = ${project}
        GROUP BY id
    ) __latest${personRevenue ? `\n    LEFT JOIN (${personRevenue.sql}) __prv ON __prv.key = __latest.key` : ""}
    WHERE __latest.is_deleted = false
)`);
	}
	const groupTypes =
		revenueAsked?.options.groupTypes.filter((type): type is string => type !== null) ?? [];
	const groupRevenue =
		reads.groups && revenueNamed && revenueAsked && groupTypes.length > 0
			? groupTypes.map((type) => ({ type, made: groupRevenueSql(revenueAsked, read, type) }))
			: null;
	if (reads.groups && !revenueNamed) {
		ctes.push(`groups AS (
    SELECT group_type AS type, group_key AS key, ${latest("properties")}, ${latest("created_at")}
    FROM ${catalog.groups}
    WHERE project_id = ${project}
    GROUP BY group_type, group_key
)`);
	} else if (reads.groups) {
		const union = (groupRevenue ?? [])
			.map(
				({ type, made }) =>
					`SELECT ${literal(type)} AS type, r.key, r.revenue, r.mrr FROM (${made.sql}) r`,
			)
			.join("\n        UNION ALL\n        ");
		ctes.push(`groups AS (
    SELECT g.type, g.key, g.properties, g.created_at, ${groupRevenue ? "__grv.revenue, __grv.mrr" : `${nothing} AS revenue, ${nothing} AS mrr`}
    FROM (
        SELECT group_type AS type, group_key AS key, ${latest("properties")}, ${latest("created_at")}
        FROM ${catalog.groups}
        WHERE project_id = ${project}
        GROUP BY group_type, group_key
    ) g${groupRevenue ? `\n    LEFT JOIN (\n        ${union}\n    ) __grv ON __grv.type = g.type AND __grv.key = g.key` : ""}
)`);
	}
	// The synced tables it names, each its columns over its Iceberg table, which is the project's own.
	const synced: Record<string, number> = {};
	for (const table of ask.warehouse ?? []) {
		const n = counted.get(`warehouse:${table.name}`) ?? 0;
		if (n === 0) continue;
		synced[table.name] = n;
		const columns = table.columns.map((column) => `"${column.replaceAll('"', '""')}"`);
		ctes.push(`${table.name} AS (
    SELECT ${columns.length ? columns.join(", ") : "*"}
    FROM ${table.location}
)`);
	}
	// The views it reads, and those they read, in the order they are given: each its own query.
	const viewed: Record<string, number> = {};
	for (const view of ask.views ?? []) {
		const n = counted.get(`view:${view.cte}`) ?? 0;
		if (n === 0) continue;
		viewed[view.name] = n;
		const sql = made.get(view.cte)?.sql ?? view.sql?.[dialect.name];
		if (sql === undefined) throw new Error(`the view ${view.name} has no SQL`);
		ctes.push(`${view.cte} AS (
    ${sql}
)`);
	}

	const end = endOf(text);
	const edits = walk.edits.filter((edit) => edit.from <= end);
	const withToken =
		walk.topWith && isObj(walk.topWith.with_token)
			? (walk.topWith.with_token.span as unknown as Span | undefined)
			: undefined;
	if (withToken && ctes.length > 0) {
		const at = walk.offset(withToken.end);
		edits.push({ from: at, to: at, text: `\n${ctes.join(",\n")},\n` });
	} else if (ctes.length > 0) {
		edits.push({ from: 0, to: 0, text: `WITH ${ctes.join(",\n")}\n` });
	}

	// Rows: one more than the answer shows, to say whether there are more.
	const cap = ask.limit === undefined ? null : Math.trunc(ask.limit) + 1;
	const top = walk.top as Obj;
	const limit = isObj(top.limit_clause) ? top.limit_clause : null;
	let limited: Edit | null = null;
	if (limit) {
		if (
			!isObj(limit.LimitOffset) ||
			(limit.LimitOffset.offset !== undefined && limit.LimitOffset.offset !== null)
		) {
			throw new SqlError(
				"refused",
				"`OFFSET` is not available: R2 SQL refuses it. Page by a column instead: `WHERE timestamp < '…' ORDER BY timestamp DESC LIMIT 100`",
			);
		}
		const value = limit.LimitOffset.limit;
		const number =
			isObj(value) && isObj(value.Value) && isObj(value.Value.value)
				? value.Value.value.Number
				: null;
		const n = Array.isArray(number) ? Number(number[0]) : Number.NaN;
		if (
			cap !== null &&
			Number.isInteger(n) &&
			n > cap &&
			isObj(value) &&
			isObj(value.Value) &&
			isObj(value.Value.span)
		) {
			const span = value.Value.span as unknown as Span;
			limited = { from: walk.offset(span.start), to: walk.offset(span.end), text: String(cap) };
		}
	} else if (cap !== null && (top.fetch === undefined || top.fetch === null)) {
		const pipes = Array.isArray(top.pipe_operators) && top.pipe_operators.length > 0;
		limited = { from: end, to: end, text: `\n${pipes ? "|> " : ""}LIMIT ${cap}` };
	}
	// An alert's rows: the query's own outermost `LIMIT` probed in place of the page's.
	const probe = ask.probe ? probeOf(top, ask.limit, walk.offset, end) : null;
	if (probe) limited = probe.edit;
	const build = (withLimit: boolean) =>
		apply(text.slice(0, end), withLimit && limited ? [...edits, limited] : edits);
	let sql = build(true);
	if (!parsesAsOne(sql)) {
		// Appended past something the scan misplaced: the rows are still cut short as they stream.
		sql = build(false);
		if (!parsesAsOne(sql))
			throw new Error(`the rewrite of a query does not parse: ${sql.slice(0, 500)}`);
	}
	// A raised `LIMIT` the rewrite could not keep leaves the query's own: no row more is asked.
	const probed = probe?.raised && sql !== build(true) ? { ...probe, limit: null } : probe;

	// Whatever the rewrite wrote, the query reads no table but through this API's own CTEs.
	assertNoInjectedTables(sql, ctes.length);

	const scans: Scan[] = [];
	const eventsReads = new Set(["project_id", "__ingest_ts", "timestamp"]);
	for (const column of EVENTS_COLUMNS) {
		if (walk.wildcard || walk.names.has(column.name)) {
			const reads = column.name === "properties" && !whole ? ["properties"] : column.reads;
			for (const read of reads) eventsReads.add(read);
		}
	}
	if (!person) eventsReads.delete("person_key");
	const events = counted.get("events") ?? 0;
	const window = ask.window;
	if (window) {
		for (let i = 0; i < events; i++) {
			scans.push({
				table: "events",
				columns: [...eventsReads],
				...windowScanOf(window, lag, given.late),
			});
			if (person)
				scans.push(overridesScan(["project_id", "from_person_key", "person_id", "version"], since));
		}
	}
	for (let i = 0; i < (counted.get("persons") ?? 0); i++) {
		scans.push({
			table: "persons",
			columns: [
				"project_id",
				"id",
				...(revenueNamed ? ["key"] : []),
				"created_at",
				"properties",
				"is_identified",
				"last_seen_at",
				"is_deleted",
				"version",
			],
		});
		if (personRevenue) scans.push(...personRevenue.scans);
	}
	for (let i = 0; i < (counted.get("groups") ?? 0); i++) {
		scans.push({
			table: "groups",
			columns: ["project_id", "group_type", "group_key", "properties", "created_at", "version"],
		});
		for (const { made } of groupRevenue ?? []) scans.push(...made.scans);
	}
	// A synced table holds no window to prune by: each evaluation of it reads every file.
	for (const table of ask.warehouse ?? []) {
		for (let i = 0; i < (synced[table.name] ?? 0); i++) {
			scans.push({ table: `warehouse:${table.location}`, columns: [...table.columns] });
		}
	}
	// Nor does a view's: each evaluation of one reads each of its tables whole; one over the
	// events, what its window and its side tables come to.
	const behind = new Set<string>();
	for (const view of ask.views ?? []) {
		const own = made.get(view.cte);
		for (let i = 0; i < (viewed[view.name] ?? 0); i++) {
			if (own) {
				for (const scan of own.scans) {
					scans.push(scan);
					if (scan.table !== "events") behind.add(scan.table);
				}
				continue;
			}
			for (const scan of view.scans) {
				scans.push({ table: `warehouse:${scan.location}`, columns: [...scan.columns] });
				behind.add(`warehouse:${scan.location}`);
			}
		}
	}
	return {
		sql,
		plan: {
			sql,
			reads: [...eventsReads],
			tables: [
				...(person ? ["person_overrides"] : []),
				...(reads.persons ? ["persons"] : []),
				...(reads.groups ? ["groups"] : []),
				// Read whole, each priced by its own files.
				...Object.keys(synced).map((name) => `warehouse:${name}`),
				...behind,
			],
			source: "raw",
			scans,
		},
		evaluations: {
			events,
			persons: counted.get("persons") ?? 0,
			groups: counted.get("groups") ?? 0,
		},
		warehouse: synced,
		...(ask.views ? { views: viewed } : {}),
		reads: {
			tables: [...VIRTUAL_NAMES].filter((name): name is VirtualName => (direct.get(name) ?? 0) > 0),
			warehouse: (ask.warehouse ?? [])
				.filter((table) => (direct.get(`warehouse:${table.name}`) ?? 0) > 0)
				.map((table) => table.name),
			views: (ask.views ?? [])
				.filter((view) => (direct.get(`view:${view.cte}`) ?? 0) > 0)
				.map((view) => view.name),
		},
		...(probed ? { probe: { limit: probed.limit, explicit: probed.explicit } } : {}),
	};
}

function parsesAsOne(sql: string): boolean {
	try {
		const statements = parseStatements(sql);
		return statements.length === 1 && isObj(statements[0]) && isObj((statements[0] as Obj).Query);
	} catch {
		return false;
	}
}

// ---------------------------------------------------------------------------
// An alert's rows: whether a query's result came back whole.

/**
 * The most rows a probe proves whole: PostHog's `MAX_SELECT_RETURNED_ROWS`,
 * the cap of its `LimitContext.SQL_ALERT`, under which the row more must fit.
 */
const PROBE_MAX_ROWS = 50_000;

/** An integer constant as written, `(5)` read as 5, and where its digits are; null for anything else. */
function integerConstant(node: Json | undefined): { value: number; span: Span } | null {
	let expr = node;
	while (isObj(expr) && isObj(expr.Nested)) expr = expr.Nested;
	if (!isObj(expr) || !isObj(expr.Value) || !isObj(expr.Value.value) || !isObj(expr.Value.span))
		return null;
	const number = expr.Value.value.Number;
	const digits = Array.isArray(number) ? number[0] : null;
	if (typeof digits !== "string" || !/^[0-9]+$/.test(digits)) return null;
	const value = Number(digits);
	return Number.isSafeInteger(value) ? { value, span: expr.Value.span as unknown as Span } : null;
}

/**
 * What bounds a query's rows last: nothing; a `LIMIT` that is the last thing
 * it does — its clause with no pipe after it, or its last pipe — with its
 * constant where it is one, and whether it skips rows too; or anything else:
 * a `FETCH`, a `LIMIT … BY`, or a `LIMIT` with more done after it, which
 * leaves how many rows come back no longer the limit's to say. A query that
 * is only another in parentheses is that one's.
 */
type OuterLimit =
	| { kind: "none" }
	| { kind: "limit"; constant: { value: number; span: Span } | null; skips: boolean }
	| { kind: "other" };

function outermostLimit(query: Obj): OuterLimit {
	if (query.fetch !== undefined && query.fetch !== null) return { kind: "other" };
	const pipes = Array.isArray(query.pipe_operators) ? query.pipe_operators : [];
	const clause = isObj(query.limit_clause) ? query.limit_clause : null;
	if (pipes.length > 0) {
		const last = pipes[pipes.length - 1];
		if (isObj(last) && isObj(last.Limit)) {
			const skips = last.Limit.offset !== undefined && last.Limit.offset !== null;
			return { kind: "limit", constant: integerConstant(last.Limit.expr), skips };
		}
		const limits = clause !== null || pipes.some((op) => isObj(op) && isObj(op.Limit));
		return limits ? { kind: "other" } : { kind: "none" };
	}
	if (clause === null) {
		return isObj(query.body) && isObj(query.body.Query)
			? outermostLimit(query.body.Query)
			: { kind: "none" };
	}
	const bound = isObj(clause.LimitOffset)
		? clause.LimitOffset
		: isObj(clause.OffsetCommaLimit)
			? clause.OffsetCommaLimit
			: null;
	if (bound === null || (Array.isArray(bound.limit_by) && bound.limit_by.length > 0))
		return { kind: "other" };
	if (bound.limit === undefined || bound.limit === null) return { kind: "none" };
	const skips =
		isObj(clause.OffsetCommaLimit) || (bound.offset !== undefined && bound.offset !== null);
	return { kind: "limit", constant: integerConstant(bound.limit), skips };
}

/**
 * An alert's rows (`SqlAsk.probe`), as PostHog's
 * `HogQLHasMorePaginator.from_alert_query` asks them: the query's own
 * outermost constant `LIMIT n` asked as `n + 1`, or with none, `rows + 1`
 * appended, so a row more than the answer shows says the limit cut the
 * result. Where a row more cannot say it — a `LIMIT` of 0, or of 50,000 or
 * more, one that is no integer constant or skips rows, a `FETCH`, a `LIMIT`
 * with more done after it, or no `rows` to ask — nothing is written and how
 * many it shows is unknown. Its constant `LIMIT` is PostHog's
 * `_explicit_limit` either way.
 */
function probeOf(
	top: Obj,
	rows: number | undefined,
	offset: (at: Position) => number,
	end: number,
): { edit: Edit | null; limit: number | null; explicit: number | null; raised: boolean } {
	const outer = outermostLimit(top);
	if (outer.kind === "limit") {
		const constant = outer.constant;
		const explicit = constant?.value ?? null;
		if (constant === null || outer.skips || constant.value <= 0 || constant.value >= PROBE_MAX_ROWS)
			return { edit: null, limit: null, explicit, raised: false };
		const { start, end: after } = constant.span;
		return {
			edit: { from: offset(start), to: offset(after), text: String(constant.value + 1) },
			limit: constant.value,
			explicit,
			raised: true,
		};
	}
	if (outer.kind === "other" || rows === undefined)
		return { edit: null, limit: null, explicit: null, raised: false };
	const shown = Math.trunc(rows);
	const pipes = Array.isArray(top.pipe_operators) && top.pipe_operators.length > 0;
	return {
		edit: { from: end, to: end, text: `\n${pipes ? "|> " : ""}LIMIT ${shown + 1}` },
		limit: shown > 0 && shown < PROBE_MAX_ROWS ? shown : null,
		explicit: null,
		raised: false,
	};
}

/**
 * A query's own outermost constant `LIMIT`, as written: PostHog's
 * `_explicit_limit` (`products/alerts/backend/evaluation/hogql.py`), which
 * an anomaly alert's history is held to. Null without one, for one that is
 * not an integer constant, and for text that does not parse as one query.
 */
export function queryLimit(text: string): number | null {
	let statements: unknown[];
	try {
		statements = parseStatements(text);
	} catch (error) {
		if (error instanceof SqlSyntaxError) return null;
		throw error;
	}
	const statement = statements.length === 1 ? statements[0] : null;
	if (!isObj(statement) || !isObj(statement.Query)) return null;
	const outer = outermostLimit(statement.Query);
	return outer.kind === "limit" ? (outer.constant?.value ?? null) : null;
}

/** Whether a `FROM`'s table is the one named, and only that. */
function tableIs(table: Obj, name: string): boolean {
	const parts = Array.isArray(table.name) ? table.name : [];
	const first = parts.length === 1 && isObj(parts[0]) ? parts[0].Identifier : null;
	return (
		isIdent(first) &&
		!(first as unknown as Ident).quote_style &&
		(first as unknown as Ident).value === name
	);
}

/** An expression, as SQL over a question's events row (`EXPRESSION_ROW`), and the columns it reads. */
export type CompiledExpression = { sql: string; columns: string[] };

/**
 * One expression in this API's SQL (§6), as SQL over each events row of a
 * question: a filter's boolean, a breakdown's value, or a math's aggregate,
 * as PostHog's HogQL expressions are used. Its paths are rewritten as a
 * query's are, and each column of `events` is read from the events table's
 * own. A subquery, a window, a table, or an aggregate where one event is
 * read is refused, as is `person_id`, which is the person an event is now.
 */
export function compileExpression(
	text: string,
	use: ExpressionUse,
	dialectName: DialectName = "r2sql",
): CompiledExpression {
	if (text.includes("\u0000"))
		throw new SqlError("refused", "an expression holds no NUL character");
	// Its text is spliced whole into a question's SQL (`expressionSql` in
	// `@plovent/query`), so a comment in it could hide what follows the splice:
	// none, as none may hide a spliced call's template (API.md §6.3).
	if (hasComment(text)) {
		throw new SqlError("refused", "an expression holds no comment: take it out");
	}
	const dialect = DIALECTS[dialectName];
	const head = "SELECT (\n";
	const tail = "\n) AS __x FROM events";
	const wrapped = `${head}${text}${tail}`;
	let statements: unknown[];
	try {
		statements = parseStatements(wrapped);
	} catch (error) {
		if (error instanceof SqlSyntaxError) {
			// The expression starts on the wrapper's second line.
			throw new SqlError(
				"syntax",
				error.message,
				error.line === undefined
					? undefined
					: { line: Math.max(1, error.line - 1), column: error.column ?? 1 },
			);
		}
		throw error;
	}
	const one = "an expression is one: no more of a query around it";
	const statement = statements.length === 1 ? statements[0] : null;
	if (!isObj(statement) || !isObj(statement.Query)) throw new SqlError("refused", one);
	const query = statement.Query;
	const select = isObj(query.body) && isObj(query.body.Select) ? query.body.Select : null;
	const item = select && Array.isArray(select.projection) ? select.projection : [];
	const aliased = item.length === 1 && isObj(item[0]) ? item[0].ExprWithAlias : null;
	const nested = isObj(aliased) && isObj(aliased.expr) ? aliased.expr.Nested : null;
	const from = select && Array.isArray(select.from) ? select.from : [];
	const plain =
		query.with == null &&
		query.order_by == null &&
		query.limit_clause == null &&
		select !== null &&
		select.selection == null &&
		select.having == null &&
		// `GROUP BY` is a pair: its expressions, and its modifiers.
		(!isObj(select.group_by) ||
			(Array.isArray(select.group_by.Expressions) &&
				Array.isArray(select.group_by.Expressions[0]) &&
				select.group_by.Expressions[0].length === 0)) &&
		from.length === 1 &&
		isObj(from[0]) &&
		Array.isArray(from[0].joins) &&
		from[0].joins.length === 0 &&
		isObj(from[0].relation) &&
		isObj(from[0].relation.Table) &&
		tableIs(from[0].relation.Table, "events");
	if (!plain || (!isObj(nested) && !Array.isArray(nested))) throw new SqlError("refused", one);
	const walk = new Walk(wrapped, dialect);
	walk.expression = { marker: EXPRESSION_ROW, use, aggregates: 0 };
	walk.expr(nested as Json, { parent: null, ctes: new Map(), relations: null, context: "top" });
	if (use === "aggregate" && walk.expression.aggregates === 0) {
		throw new SqlError(
			"refused",
			"a math aggregates its events: an expression such as `sum(properties.price)` or `count(DISTINCT distinct_id)`",
		);
	}
	const applied = apply(wrapped, walk.edits);
	const sql = applied.slice(head.length, applied.length - tail.length);
	const columns = new Set<string>();
	for (const column of EVENTS_COLUMNS) {
		if (!walk.names.has(column.name)) continue;
		const reads =
			column.name === "properties" && !walk.wholeProperties ? ["properties"] : column.reads;
		for (const read of reads) columns.add(read);
	}
	if (walk.wholeProperties) for (const read of PROPERTIES_READS) columns.add(read);
	return { sql, columns: [...columns] };
}

/** An expression in both dialects, as a question carries it (`SqlExpression` in `@plovent/query`). */
export function sqlExpression(text: string, use: ExpressionUse): SqlExpression {
	const r2sql = compileExpression(text, use, "r2sql");
	const duckdb = compileExpression(text, use, "duckdb");
	return { sql: { r2sql: r2sql.sql, duckdb: duckdb.sql }, columns: r2sql.columns };
}
