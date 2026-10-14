/**
 * Incremental materialization's rules for a view's SQL (data modeling,
 * slice 4): PostHog's, from products/data_modeling/backend/logic/
 * (incremental_eligibility.py, incremental_filter.py, and incremental.py's
 * fingerprint) at 938cae8f0d, on DataFusion's parser's tree rather than
 * HogQL's.
 *
 * - **Eligibility** (`checkIncrementalEligibility`): whether a query can be
 *   materialized incrementally, which of its columns could be its key and
 *   its unique key, and what stands in the way, in PostHog's words. Every rule
 *   of PostHog's, in DataFusion's terms — `QUALIFY` is a window function, and
 *   the clock, `random` and `uuid` are what make a run nondeterministic — and
 *   two of plovent's: no pipe syntax, and a window whose start does not move,
 *   as an upsert never deletes what a moving window leaves behind.
 * - **The rewrite** (`injectIncrementalFilter`): the query narrowed to its
 *   key's window, `[since, until)`, edited in place by the parser's positions
 *   as `compile.ts` edits a query. The key's defining expression is compared
 *   in every union branch's `WHERE`, so a grouped bucket is recomputed whole;
 *   and the whole is wrapped in a guard on the key's output column, so no row
 *   outside the window reaches the table.
 * - **Event time** (`eventTimeKey`): whether the key is `events`' `timestamp`
 *   or `date_trunc` of it, so a full refresh can be cut into key ranges, each
 *   a window of its own.
 * - **The fingerprint** (`definitionFingerprint`): SHA-256 of the parser's
 *   tree with no positions in it, and the keys, so reformatting a query never
 *   forces a rebuild, and any change of meaning does.
 *
 * Pure: the wiring hands each its text and plain values, and gets plain ones
 * back.
 */

import { SqlError } from "./compile.ts";
import { parseStatements, SqlSyntaxError } from "./parser.ts";
import { sqlLiteral } from "./variables.ts";
import { EVENTS_COLUMNS, promotedColumn, VIRTUAL_TABLES } from "./virtual.ts";

// ---------------------------------------------------------------------------
// What these take and give.

/** The keys an incremental view is declared with: what eligibility, the rewrite and the fingerprint read. */
export interface IncrementalKeys {
	/** The output column whose advancing value marks rows as new. */
	incremental_key: string;
	/** The output columns that identify a row. */
	unique_key: readonly string[];
}

/** PostHog's `EligibilityResult`, as `check_incremental` answers it. */
export interface EligibilityResult {
	eligible: boolean;
	/** Output columns that could be the incremental key: no aggregates, no type without an order. */
	key_candidates: string[];
	/** Output columns the unique key may be built from: a superset of the key's. */
	unique_key_candidates: string[];
	/** A coarse type for each candidate whose type is known: `datetime`, `date`, `integer`, … */
	key_candidate_types: Record<string, string>;
	/** Why it cannot be incremental, each naming the construct responsible. */
	blockers: string[];
	/** What still works but is worth knowing. */
	warnings: string[];
}

/** A column of a table a query may read, its type as §6 or the virtual tables say it. */
export interface SchemaColumn {
	name: string;
	type?: string | null;
}

export interface EligibilityOptions {
	/**
	 * The tables the query may read beyond `events`, `persons` and `groups`:
	 * the project's synced tables by their names and dotted keys, and views by
	 * theirs, each its columns. Given, `*` is expanded to real columns and the
	 * candidates are typed, as PostHog's check is against the team's database;
	 * absent, the query is checked as written, `*` and all, and no type is known.
	 */
	tables?: Readonly<Record<string, readonly SchemaColumn[]>>;
	/**
	 * The view's window. Where the query reads `events`, its start must not
	 * move: `all`, a date, or an instant. Absent, not checked.
	 */
	window?: { from?: string | number | null; to?: string | number | null } | null;
}

/**
 * A watermark, or a bound of a key range, by its type: an instant in UTC as
 * ISO 8601, a date, an integer — its digits where it is past 2^53 — a float,
 * or a string. Written into SQL as `TIMESTAMP '…'`, `DATE '…'`, a number or a
 * quoted string.
 */
export type Watermark =
	| { type: "datetime"; value: string }
	| { type: "date"; value: string }
	| { type: "int"; value: number | string }
	| { type: "float"; value: number }
	| { type: "string"; value: string };

/** The alias the guard gives the query: `__` names are this API's own, so no view's. */
export const GUARD_ALIAS = "__incremental";

/**
 * The query cannot carry the window's filter: its key is not one of its
 * output columns, or is an aggregate, or the query's shape gives the filter no
 * place. PostHog's: a run that meets one rebuilds instead.
 */
export class IncrementalFilterError extends Error {
	constructor(message: string) {
		super(message);
		this.name = "IncrementalFilterError";
	}
}

// ---------------------------------------------------------------------------
// The parser's tree: `sqlparser-rs`'s AST as serde writes it.

type Json = null | undefined | boolean | number | string | Json[] | { [key: string]: Json };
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

const list = (value: Json | undefined): Json[] => (Array.isArray(value) ? value : []);

/** A query node, wherever it is: a statement, a CTE, a subquery, a derived table. */
const isQuery = (value: Obj): boolean => "body" in value && "pipe_operators" in value;

/** A name as DataFusion resolves it: folded to lower case unless quoted. */
const nameOf = (ident: Ident): string =>
	ident.quote_style ? ident.value : ident.value.toLowerCase();

/** A name as SQL, for text the rewrite writes. */
const sqlName = (ident: Ident): string => (ident.quote_style ? quoted(ident.value) : ident.value);

/** A column's name, quoted: as it is stored, whatever its case. */
const quoted = (name: string): string => `"${name.replaceAll('"', '""')}"`;

/** Character positions, as the parser counts them, as offsets into the text (`compile.ts`'s). */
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

/** Why a text is not one query, for a refusal. */
class NotOneQuery extends Error {}

/** The one query in `text`: the parser's error where it does not parse, else why it is not one query. */
function parseQuery(text: string): Obj {
	const statements = parseStatements(text);
	if (statements.length !== 1)
		throw new NotOneQuery(`a view is one query, and this is ${statements.length} statements`);
	const statement = statements[0];
	if (!isObj(statement) || !isObj(statement.Query)) {
		const kind = isObj(statement) ? Object.keys(statement)[0] : "this";
		throw new NotOneQuery(`a view is one query, and \`${kind}\` is not one`);
	}
	return statement.Query;
}

/** A token kept only for where it was: `select_token`, `wildcard_token`, `closing_paren_token`, … */
const isPlaced = (value: Json): boolean =>
	isObj(value) && "token" in value && isObj(value.span) && Object.keys(value).length === 2;

/** The tree without where anything was in the text: what two spellings of one query share. */
function locationFree(node: Json): Json {
	if (Array.isArray(node)) return node.map(locationFree);
	if (!isObj(node)) return node;
	const out: Obj = {};
	for (const [key, value] of Object.entries(node)) {
		if (value === undefined || key === "span" || isPlaced(value)) continue;
		out[key] = locationFree(value);
	}
	return out;
}

/** JSON with its keys sorted, what is left undefined left out: one text for one tree. */
function canonical(node: Json): string {
	if (Array.isArray(node)) return `[${node.map((value) => canonical(value ?? null)).join(",")}]`;
	if (isObj(node)) {
		const keys = Object.keys(node)
			.filter((key) => node[key] !== undefined)
			.sort();
		return `{${keys.map((key) => `${JSON.stringify(key)}:${canonical(node[key])}`).join(",")}}`;
	}
	return JSON.stringify(node ?? null);
}

const same = (a: Json, b: Json): boolean =>
	canonical(locationFree(a)) === canonical(locationFree(b));

/** A function call's name, folded: the last part of a dotted one. */
function functionName(fn: Obj): string {
	const parts = list(fn.name);
	const last = parts[parts.length - 1];
	return isObj(last) && isIdent(last.Identifier) ? nameOf(last.Identifier) : "";
}

/** Basin SQL's aggregates (its aggregate-function reference), as `compile.ts` lists them. */
const AGGREGATES: ReadonlySet<string> = new Set([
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

/**
 * DataFusion's calls whose answer depends on when or how often a query runs:
 * PostHog's `now`, `today`, `rand*` and `generateUUID*`, in DataFusion's names.
 */
const NONDETERMINISTIC: ReadonlySet<string> = new Set([
	"now",
	"today",
	"current_date",
	"current_time",
	"current_timestamp",
	"random",
	"uuid",
]);

/** Whether an expression aggregates, PostHog's `has_aggregation`: a subquery's aggregates are its own. */
function hasAggregation(node: Json): boolean {
	if (Array.isArray(node)) return node.some(hasAggregation);
	if (!isObj(node) || isQuery(node)) return false;
	if (isObj(node.Function)) {
		const fn = node.Function;
		const windowed = fn.over !== undefined && fn.over !== null;
		if (!windowed && AGGREGATES.has(functionName(fn))) return true;
		return Object.entries(fn).some(([key, value]) => key !== "name" && hasAggregation(value));
	}
	return Object.values(node).some(hasAggregation);
}

/** Whether an expression calls a window function, not looking into subqueries. */
function hasWindowCall(node: Json): boolean {
	if (Array.isArray(node)) return node.some(hasWindowCall);
	if (!isObj(node) || isQuery(node)) return false;
	if (isObj(node.Function) && node.Function.over !== undefined && node.Function.over !== null)
		return true;
	return Object.values(node).some(hasWindowCall);
}

// ---------------------------------------------------------------------------
// Scopes, relations and output columns: what a name in a query refers to.

interface Cte {
	name: string;
	query: Obj;
	/** Its column list, `WITH t (a, b) AS …`, when it has one. */
	renamed: string[] | null;
	/** The CTEs it sees: those before it. */
	scope: Scope;
}

interface Scope {
	parent: Scope | null;
	ctes: Map<string, Cte>;
}

function lookup(scope: Scope | null, name: string): Cte | undefined {
	for (let s = scope; s; s = s.parent) {
		const found = s.ctes.get(name);
		if (found) return found;
	}
	return undefined;
}

function aliasColumns(alias: Json): string[] | null {
	if (!isObj(alias)) return null;
	const columns = list(alias.columns).map((column) =>
		isObj(column) && isIdent(column.name) ? nameOf(column.name) : null,
	);
	return columns.length > 0 && columns.every((name) => name !== null)
		? (columns as string[])
		: null;
}

/** The scope a query's body is read in: its own CTEs, each seeing those before it. */
function scopeWith(query: Obj, parent: Scope | null): Scope {
	const scope: Scope = { parent, ctes: new Map() };
	const w = query.with;
	if (!isObj(w)) return scope;
	for (const cte of list(w.cte_tables)) {
		if (!isObj(cte) || !isObj(cte.alias) || !isIdent(cte.alias.name) || !isObj(cte.query)) continue;
		const name = nameOf(cte.alias.name);
		scope.ctes.set(name, {
			name,
			query: cte.query,
			renamed: aliasColumns(cte.alias),
			scope: { parent, ctes: new Map(scope.ctes) },
		});
	}
	return scope;
}

type Source =
	| { kind: "table"; table: string }
	| { kind: "cte"; cte: Cte }
	| { kind: "derived"; query: Obj; scope: Scope }
	| { kind: "nested"; relations: Relation[] }
	| { kind: "other" };

/** A table in a `FROM`, by the name its columns are qualified with. */
interface Relation {
	name: string | null;
	source: Source;
	/** Its alias's column list, `AS x (a, b)`, when it has one. */
	renamed: string[] | null;
}

function relationOf(tf: Obj, scope: Scope): Relation {
	const aliasOf = (alias: Json) =>
		isObj(alias) && isIdent(alias.name) ? nameOf(alias.name as Ident) : null;
	if (isObj(tf.Table)) {
		const t = tf.Table;
		const idents = list(t.name).map((part) =>
			isObj(part) && isIdent(part.Identifier) ? (part.Identifier as Ident) : null,
		);
		const renamed = aliasColumns(t.alias);
		if (idents.length === 0 || idents.some((ident) => ident === null) || t.args != null) {
			return { name: aliasOf(t.alias), source: { kind: "other" }, renamed };
		}
		const names = (idents as Ident[]).map(nameOf);
		const name = aliasOf(t.alias) ?? (names[names.length - 1] as string);
		const cte = names.length === 1 ? lookup(scope, names[0] as string) : undefined;
		return {
			name,
			source: cte ? { kind: "cte", cte } : { kind: "table", table: names.join(".") },
			renamed,
		};
	}
	if (isObj(tf.Derived)) {
		const d = tf.Derived;
		return {
			name: aliasOf(d.alias),
			source: isObj(d.subquery) ? { kind: "derived", query: d.subquery, scope } : { kind: "other" },
			renamed: aliasColumns(d.alias),
		};
	}
	if (isObj(tf.NestedJoin) && isObj(tf.NestedJoin.table_with_joins)) {
		const relations: Relation[] = [];
		tableWithJoins(tf.NestedJoin.table_with_joins, scope, relations);
		return {
			name: aliasOf(tf.NestedJoin.alias),
			source: { kind: "nested", relations },
			renamed: aliasColumns(tf.NestedJoin.alias),
		};
	}
	return { name: null, source: { kind: "other" }, renamed: null };
}

function tableWithJoins(twj: Obj, scope: Scope, out: Relation[]): void {
	const add = (relation: Relation) => {
		// An unnamed bracket of joins is its tables, each by its own name.
		if (relation.source.kind === "nested" && relation.name === null)
			out.push(...relation.source.relations);
		else out.push(relation);
	};
	if (isObj(twj.relation)) add(relationOf(twj.relation, scope));
	for (const join of list(twj.joins))
		if (isObj(join) && isObj(join.relation)) add(relationOf(join.relation, scope));
}

/** A `SELECT` whose rows a query returns: a branch of its set operations. */
interface Leaf {
	select: Obj;
	/** The query whose body holds it: its `ORDER BY` and `LIMIT` are the leaf's too. */
	owner: Obj;
	scope: Scope;
	relations: Relation[];
	/** Whether it is a branch of a set operation in its query's body, a `UNION`'s or another's. */
	inSet: boolean;
}

/** Every `SELECT` whose rows a query returns: each union branch's, through brackets. */
function leavesOf(query: Obj, parent: Scope | null): Leaf[] {
	const out: Leaf[] = [];
	const body = (node: Json, owner: Obj, scope: Scope, inSet: boolean) => {
		if (!isObj(node)) return;
		if (isObj(node.Select)) {
			const relations: Relation[] = [];
			for (const twj of list(node.Select.from))
				if (isObj(twj)) tableWithJoins(twj, scope, relations);
			out.push({ select: node.Select, owner, scope, relations, inSet });
		} else if (isObj(node.SetOperation)) {
			body(node.SetOperation.left, owner, scope, true);
			body(node.SetOperation.right, owner, scope, true);
		} else if (isObj(node.Query)) {
			body(node.Query.body, node.Query, scopeWith(node.Query, scope), false);
		}
	};
	body(query.body, query, scopeWith(query, parent), false);
	return out;
}

/** Each relation, a bracket of joins as its tables: what `FROM` reads. */
function flat(relations: readonly Relation[]): Relation[] {
	return relations.flatMap((relation) =>
		relation.source.kind === "nested" ? [relation, ...flat(relation.source.relations)] : [relation],
	);
}

/** A column a relation gives: its name, when it has one, its coarse type, and whether `*` gives it. */
interface Column {
	name: string | null;
	label: string | null;
	star: boolean;
}

/** What is known of the tables beyond the query: none, or each table's columns. */
interface Context {
	tables: ReadonlyMap<string, readonly Column[]> | null;
}

/**
 * A column's type as PostHog's eligibility labels it: §6's types (Basin SQL's
 * description of an answer), the virtual tables', and the engines' own names.
 */
const TYPE_LABELS: Readonly<Record<string, string>> = {
	timestamp: "datetime",
	timestamptz: "datetime",
	datetime: "datetime",
	date: "date",
	integer: "integer",
	int: "integer",
	long: "integer",
	bigint: "integer",
	int64: "integer",
	int32: "integer",
	float: "float",
	double: "float",
	float64: "float",
	decimal: "decimal",
	string: "string",
	text: "string",
	boolean: "boolean",
	bool: "boolean",
	json: "json",
	list: "array",
	array: "array",
	struct: "struct",
	map: "map",
	binary: "binary",
	uuid: "uuid",
};

const labelOfType = (type: string | null | undefined): string | null =>
	type ? (TYPE_LABELS[type.toLowerCase()] ?? null) : null;

/** The virtual tables' columns, `*` leaving out what it is documented to leave out. */
function virtualColumns(): Map<string, Column[]> {
	const out = new Map<string, Column[]>();
	out.set(
		"events",
		EVENTS_COLUMNS.map((column) => ({
			name: column.name,
			label: labelOfType(column.type),
			star: true,
		})),
	);
	for (const table of VIRTUAL_TABLES) {
		if (table.name === "events") continue;
		out.set(
			table.name,
			table.columns.map((column) => ({
				name: column.name,
				label: labelOfType(column.type),
				// `revenue` and `mrr` are read by name: `*` leaves them out (API.md §6.2).
				star: column.name !== "revenue" && column.name !== "mrr",
			})),
		);
	}
	return out;
}

function contextOf(options: EligibilityOptions): Context {
	if (options.tables === undefined) return { tables: null };
	const tables = virtualColumns();
	for (const [name, columns] of Object.entries(options.tables)) {
		if (tables.has(name.toLowerCase())) continue;
		tables.set(
			name.toLowerCase(),
			columns.map((column) => ({ name: column.name, label: labelOfType(column.type), star: true })),
		);
	}
	return { tables };
}

const renamedBy = (columns: Column[], renamed: string[] | null): Column[] =>
	renamed
		? columns.map((column, i) =>
				i < renamed.length ? { ...column, name: renamed[i] ?? null } : column,
			)
		: columns;

/** A relation's columns, in order; null where they cannot be known. */
function columnsOf(relation: Relation, context: Context): Column[] | null {
	const source = relation.source;
	let columns: Column[] | null = null;
	if (source.kind === "table") {
		const known = context.tables?.get(source.table);
		columns = known ? [...known] : null;
	} else if (source.kind === "cte") {
		const out = outputColumns(source.cte.query, source.cte.scope, context);
		columns = out ? renamedBy(out, source.cte.renamed) : null;
	} else if (source.kind === "derived") {
		columns = outputColumns(source.query, source.scope, context);
	} else if (source.kind === "nested") {
		const all = source.relations.map((inner) => columnsOf(inner, context));
		columns = all.every((one) => one !== null) ? (all as Column[][]).flat() : null;
	}
	return columns ? renamedBy(columns, relation.renamed) : null;
}

/** A query's output columns: its first branch's, as SQL names a union's. */
function outputColumns(query: Obj, parent: Scope, context: Context): Column[] | null {
	const first = leavesOf(query, parent)[0];
	if (!first) return null;
	const items = itemsOf(first, context, true);
	if (!items) return null;
	return items.map((item) => ({
		name: item.name,
		label: item.label ?? labelOf(item.expr, first, context),
		star: true,
	}));
}

/** One column a `SELECT` outputs: a projection item, or one a `*` stands for. */
interface Item {
	/** Its name: an alias, a column's own, `*` for a star kept as written; null for none. */
	name: string | null;
	/** What defines it; null for a star kept as written. */
	expr: Json;
	/** Whether it was given a name with `AS`. */
	aliased: boolean;
	/** A star kept as written, and what qualifies it: `e.*`. */
	star: { qualifier: Ident[] } | null;
	/** Its coarse type, where a `*` gave it. */
	label: string | null;
	/** Which projection item it is. */
	index: number;
}

/** A column read through a relation, as a `*` that gives it would read it. */
function columnReference(relation: Relation, name: string): Json {
	const span = { start: { line: 0, column: 0 }, end: { line: 0, column: 0 } };
	const ident = (value: string): Obj => ({ value, quote_style: '"', span });
	return relation.name === null
		? { Identifier: ident(name) }
		: { CompoundIdentifier: [ident(relation.name), ident(name)] };
}

/**
 * An unnamed expression's output name, as DataFusion gives it: a column's
 * own, `e.timestamp` included, and the column a promoted `$property` is read
 * from (`compile.ts`). A path into a JSON column, or any other expression,
 * has none an author could name.
 */
function outputName(expr: Json, leaf: Leaf): string | null {
	if (!isObj(expr)) return null;
	if (expr.Nested !== undefined) return outputName(expr.Nested, leaf);
	if (isIdent(expr.Identifier)) return nameOf(expr.Identifier);
	const parts = expr.CompoundIdentifier;
	if (Array.isArray(parts) && parts.length >= 2 && parts.every(isIdent)) {
		const idents = parts as unknown as Ident[];
		const head = idents.slice(0, -1).map(nameOf).join(".");
		if (!flat(leaf.relations).some((relation) => relation.name === head)) return null;
		const last = idents[idents.length - 1] as Ident;
		if (!last.quote_style && last.value.startsWith("$")) return promotedColumn(last.value) ?? null;
		return nameOf(last);
	}
	if (isObj(expr.Value) && isObj(expr.Value.value)) {
		const placeholder = expr.Value.value.Placeholder;
		if (typeof placeholder === "string" && placeholder.startsWith("$"))
			return promotedColumn(placeholder) ?? null;
	}
	return null;
}

/** A star's qualifier, `e` of `e.*`; null for a star this cannot read. */
function starOf(item: Obj): Ident[] | null {
	const options = (value: Json) =>
		isObj(value) &&
		Object.entries(value).some(
			([key, v]) => key !== "wildcard_token" && v !== undefined && v !== null,
		);
	if ("Wildcard" in item) return options(item.Wildcard) ? null : [];
	const [kind, more] = list(item.QualifiedWildcard);
	if (options(more) || !isObj(kind) || !Array.isArray(kind.ObjectName)) return null;
	const idents = kind.ObjectName.map((part) =>
		isObj(part) && isIdent(part.Identifier) ? (part.Identifier as Ident) : null,
	);
	return idents.length > 0 && idents.every((ident) => ident !== null) ? (idents as Ident[]) : null;
}

/**
 * A `SELECT`'s output columns. `expand`: each `*` as the columns it stands
 * for, as PostHog's resolver expands it — null when any cannot be known; else
 * each `*` as itself, which passes any name through.
 */
function itemsOf(leaf: Leaf, context: Context, expand: boolean): Item[] | null {
	const items: Item[] = [];
	for (const [index, item] of list(leaf.select.projection).entries()) {
		if (!isObj(item)) continue;
		if ("UnnamedExpr" in item) {
			const expr = item.UnnamedExpr;
			items.push({
				name: outputName(expr, leaf),
				expr,
				aliased: false,
				star: null,
				label: null,
				index,
			});
			continue;
		}
		if (isObj(item.ExprWithAlias) && isIdent(item.ExprWithAlias.alias)) {
			items.push({
				name: nameOf(item.ExprWithAlias.alias),
				expr: item.ExprWithAlias.expr,
				aliased: true,
				star: null,
				label: null,
				index,
			});
			continue;
		}
		const qualifier = starOf(item);
		if (!expand) {
			items.push({
				name: "*",
				expr: null,
				aliased: false,
				star: { qualifier: qualifier ?? [] },
				label: null,
				index,
			});
			continue;
		}
		if (qualifier === null) return null;
		const named = qualifier.map(nameOf).join(".");
		const relations =
			qualifier.length === 0
				? leaf.relations
				: flat(leaf.relations).filter((relation) => relation.name === named);
		if (relations.length === 0) return null;
		for (const relation of relations) {
			const columns = columnsOf(relation, context);
			if (!columns) return null;
			for (const column of columns) {
				if (!column.star) continue;
				items.push({
					name: column.name,
					expr: column.name === null ? null : columnReference(relation, column.name),
					aliased: false,
					star: null,
					label: column.label,
					index,
				});
			}
		}
	}
	return items;
}

/** The label of a column read by name: qualified by its relation, or the first relation that has it. */
function columnLabel(parts: Ident[], leaf: Leaf, context: Context): string | null {
	const name = nameOf(parts[parts.length - 1] as Ident);
	const head = parts.slice(0, -1).map(nameOf).join(".");
	const relations =
		parts.length === 1
			? flat(leaf.relations)
			: flat(leaf.relations).filter((relation) => relation.name === head);
	for (const relation of relations) {
		const found = columnsOf(relation, context)?.find((column) => column.name === name);
		if (found) return found.label;
	}
	return null;
}

/** A data type's label: `CAST(x AS DATE)`, `TIMESTAMP '…'`. */
function dataTypeLabel(type: Json): string | null {
	const kind = typeof type === "string" ? type : isObj(type) ? Object.keys(type)[0] : undefined;
	if (!kind) return null;
	const k = kind.toLowerCase();
	if (k.startsWith("timestamp") || k === "datetime") return "datetime";
	if (k === "date" || k === "date32") return "date";
	if (/^(tiny|small|medium|big)?int(eger)?\d*$/.test(k) || /^u?int\d+$/.test(k)) return "integer";
	if (/^(float|double|real)/.test(k)) return "float";
	if (/^(decimal|numeric|dec)/.test(k)) return "decimal";
	if (/^(var)?char|^text$|^string$|^character|^nvarchar/.test(k)) return "string";
	if (k === "boolean" || k === "bool") return "boolean";
	if (k === "array") return "array";
	if (k === "struct") return "struct";
	if (k === "map") return "map";
	if (k === "interval") return "interval";
	if (k === "uuid") return "uuid";
	if (k === "json") return "json";
	return null;
}

const DATETIME_CALLS = new Set([
	"date_trunc",
	"datetrunc",
	"date_bin",
	"to_timestamp",
	"to_timestamp_seconds",
	"to_timestamp_millis",
	"to_timestamp_micros",
	"to_timestamp_nanos",
	"now",
	"current_timestamp",
	"from_unixtime",
]);
const DATE_CALLS = new Set(["to_date", "current_date", "today", "make_date"]);
const INTEGER_CALLS = new Set([
	"count",
	"approx_distinct",
	"regr_count",
	"row_number",
	"rank",
	"dense_rank",
	"ntile",
	"length",
	"char_length",
	"character_length",
	"octet_length",
	"bit_length",
	"strpos",
	"ascii",
	"array_length",
	"cardinality",
	"json_get_int",
]);
const FLOAT_CALLS = new Set([
	"avg",
	"mean",
	"stddev",
	"stddev_samp",
	"stddev_pop",
	"var",
	"var_samp",
	"var_pop",
	"corr",
	"covar_samp",
	"covar_pop",
	"percent_rank",
	"cume_dist",
	"random",
	"sqrt",
	"ln",
	"log",
	"log2",
	"log10",
	"exp",
	"power",
	"pi",
	"json_get_float",
]);
const STRING_CALLS = new Set([
	"concat",
	"concat_ws",
	"lower",
	"upper",
	"trim",
	"ltrim",
	"rtrim",
	"btrim",
	"substr",
	"substring",
	"left",
	"right",
	"lpad",
	"rpad",
	"replace",
	"reverse",
	"repeat",
	"split_part",
	"initcap",
	"to_hex",
	"md5",
	"json_as_text",
	"json_get_str",
	"string_agg",
	"uuid",
	"to_char",
	"chr",
	"translate",
	"regexp_replace",
]);
const BOOLEAN_CALLS = new Set([
	"bool_and",
	"bool_or",
	"starts_with",
	"ends_with",
	"regexp_like",
	"array_has",
	"array_has_all",
	"array_has_any",
	"isnan",
	"iszero",
	"json_get_bool",
]);
const ARRAY_CALLS = new Set(["array_agg", "make_array", "string_to_array", "regexp_match"]);
/** Calls whose answer has the type of what they are given. */
const SAME_CALLS = new Set([
	"sum",
	"min",
	"max",
	"first_value",
	"last_value",
	"median",
	"approx_median",
	"lag",
	"lead",
	"nth_value",
	"coalesce",
	"nullif",
	"greatest",
	"least",
	"abs",
	"round",
	"floor",
	"ceil",
	"trunc",
]);

const BOOLEAN_OPS = new Set([
	"Eq",
	"NotEq",
	"Lt",
	"LtEq",
	"Gt",
	"GtEq",
	"And",
	"Or",
	"Xor",
	"Spaceship",
	"PGRegexMatch",
	"PGRegexIMatch",
	"PGRegexNotMatch",
	"PGRegexNotIMatch",
	"PGLikeMatch",
	"PGILikeMatch",
	"PGNotLikeMatch",
	"PGNotILikeMatch",
]);
const BOOLEAN_NODES = new Set([
	"IsNull",
	"IsNotNull",
	"IsTrue",
	"IsFalse",
	"IsNotTrue",
	"IsNotFalse",
	"IsUnknown",
	"IsNotUnknown",
	"IsDistinctFrom",
	"IsNotDistinctFrom",
	"InList",
	"InSubquery",
	"InUnnest",
	"Between",
	"Like",
	"ILike",
	"SimilarTo",
	"RLike",
	"Exists",
	"AnyOp",
	"AllOp",
]);

/** The arguments a call is given, as expressions. */
function callArgs(fn: Obj): Json[] {
	const args = isObj(fn.args) && isObj(fn.args.List) ? list(fn.args.List.args) : [];
	return args.map((arg) =>
		isObj(arg) && isObj(arg.Unnamed) && "Expr" in arg.Unnamed ? arg.Unnamed.Expr : null,
	);
}

/**
 * An expression's coarse type, where it can be told from the tree and the
 * tables' columns, as PostHog's resolver types one: what its picker's tags
 * and the candidates' filtering read. Unknown is null, and keeps a column a
 * candidate: a wrong exclusion hides a working column.
 */
function labelOf(expr: Json, leaf: Leaf, context: Context): string | null {
	if (!isObj(expr)) return null;
	if (expr.Nested !== undefined) return labelOf(expr.Nested, leaf, context);
	if (isIdent(expr.Identifier)) return columnLabel([expr.Identifier], leaf, context);
	if (Array.isArray(expr.CompoundIdentifier) && expr.CompoundIdentifier.every(isIdent)) {
		const parts = expr.CompoundIdentifier as unknown as Ident[];
		const head = parts.slice(0, -1).map(nameOf).join(".");
		if (flat(leaf.relations).some((relation) => relation.name === head))
			return columnLabel(parts, leaf, context);
		// A path into a JSON column: its text.
		return "string";
	}
	if (isObj(expr.CompoundFieldAccess)) return "string";
	if (isObj(expr.Value) && expr.Value.value !== undefined) {
		const value = expr.Value.value;
		if (isObj(value)) {
			if (Array.isArray(value.Number)) {
				const digits = value.Number[0];
				return typeof digits === "string" && /^\d+$/.test(digits) ? "integer" : "float";
			}
			if (typeof value.Boolean === "boolean") return "boolean";
			if (typeof value.Placeholder === "string") return "string";
			return "string";
		}
		return null;
	}
	if (isObj(expr.TypedString)) return dataTypeLabel(expr.TypedString.data_type);
	if (isObj(expr.Cast)) return dataTypeLabel(expr.Cast.data_type);
	if (isObj(expr.BinaryOp)) {
		const { left, op, right } = expr.BinaryOp;
		if (typeof op === "string" && BOOLEAN_OPS.has(op)) return "boolean";
		if (op === "StringConcat") return "string";
		const a = labelOf(left, leaf, context);
		const b = labelOf(right, leaf, context);
		if (a === "datetime" && b === "interval") return "datetime";
		if (a === "integer" && b === "integer") return "integer";
		if ((a === "float" || a === "integer") && (b === "float" || b === "integer")) return "float";
		return null;
	}
	if (isObj(expr.UnaryOp)) {
		return expr.UnaryOp.op === "Not" ? "boolean" : labelOf(expr.UnaryOp.expr, leaf, context);
	}
	const kind = Object.keys(expr)[0] ?? "";
	if (BOOLEAN_NODES.has(kind)) return "boolean";
	if (kind === "Array") return "array";
	if (kind === "Tuple") return "tuple";
	if (kind === "Struct") return "struct";
	if (kind === "Map" || kind === "Dictionary") return "map";
	if (kind === "Interval") return "interval";
	if (kind === "Substring" || kind === "Trim" || kind === "Overlay") return "string";
	if (kind === "Position") return "integer";
	if (kind === "AtTimeZone") return "datetime";
	if (isObj(expr.Case)) {
		for (const branch of list(expr.Case.conditions)) {
			const label = isObj(branch) ? labelOf(branch.result, leaf, context) : null;
			if (label) return label;
		}
		return labelOf(expr.Case.else_result, leaf, context);
	}
	if (isObj(expr.Function)) {
		const name = functionName(expr.Function);
		if (DATETIME_CALLS.has(name)) return "datetime";
		if (DATE_CALLS.has(name)) return "date";
		if (INTEGER_CALLS.has(name)) return "integer";
		if (FLOAT_CALLS.has(name)) return "float";
		if (STRING_CALLS.has(name)) return "string";
		if (BOOLEAN_CALLS.has(name)) return "boolean";
		if (ARRAY_CALLS.has(name)) return "array";
		if (name === "struct" || name === "named_struct") return "struct";
		if (name === "map") return "map";
		if (name === "json_get_json") return "json";
		if (SAME_CALLS.has(name)) {
			for (const arg of callArgs(expr.Function)) {
				const label = labelOf(arg, leaf, context);
				if (label) return label;
			}
		}
	}
	return null;
}

// ---------------------------------------------------------------------------
// Eligibility: PostHog's `check_incremental_eligibility`.

/**
 * Types that cannot be a watermark, PostHog's: no "highest so far" for a
 * boolean, a list, a map or JSON; a string's order is arbitrary for most; a
 * UUID's is only for v7. A binary's is a string's.
 */
const NON_KEY_LABELS = new Set([
	"boolean",
	"array",
	"tuple",
	"map",
	"interval",
	"aggregate",
	"string",
	"uuid",
	"json",
	"struct",
	"binary",
]);

/** A unique key needs only equality: strings, UUIDs and booleans qualify. */
const NON_UNIQUE_KEY_LABELS = new Set([
	"array",
	"tuple",
	"map",
	"interval",
	"aggregate",
	"json",
	"struct",
]);

interface Analysed {
	leaf: Leaf;
	items: Item[];
}

/** PostHog's `_unique`: a construct met in several places is said once. */
const unique = (messages: string[]): string[] => [...new Set(messages)];

/**
 * Whether a query can be materialized incrementally, and why not: PostHog's
 * `check_incremental_eligibility`. Without `config`, only what is true of the
 * query itself, as the editor's preflight asks.
 */
export function checkIncrementalEligibility(
	query: string,
	config: IncrementalKeys | null,
	options: EligibilityOptions = {},
): EligibilityResult {
	let root: Obj;
	try {
		root = parseQuery(query);
	} catch (error) {
		if (!(error instanceof SqlSyntaxError) && !(error instanceof NotOneQuery)) throw error;
		return {
			eligible: false,
			key_candidates: [],
			unique_key_candidates: [],
			key_candidate_types: {},
			blockers: [`This query could not be parsed: ${error.message}`],
			warnings: [],
		};
	}
	const context = contextOf(options);
	const raw: Analysed[] = leavesOf(root, null).map((leaf) => ({
		leaf,
		items: itemsOf(leaf, context, false) as Item[],
	}));
	const resolved = context.tables ? resolve(root, raw, context) : null;
	const selects = resolved ?? raw;
	const all = keyCandidates(selects);
	const types = resolved ? candidateTypes(resolved, context) : {};
	// A column whose type cannot serve would only ever fail validation, so it is not offered.
	const key_candidates = all.filter((name) => !NON_KEY_LABELS.has(types[name] ?? ""));
	const unique_key_candidates = all.filter((name) => !NON_UNIQUE_KEY_LABELS.has(types[name] ?? ""));

	const blockers: string[] = [];
	const warnings: string[] = [];
	checkPipes(root, blockers);
	checkWindow(root, options.window, blockers);
	// Shape is the query as written: no need for its expanded columns.
	checkTree(root, null, false, blockers);

	if (config !== null) {
		for (const select of selects) {
			checkKey(select, config, context, blockers, warnings);
			checkUniqueKey(select, config, blockers);
		}
	}
	checkDeterminism(root, warnings);
	return {
		eligible: blockers.length === 0,
		key_candidates,
		unique_key_candidates,
		key_candidate_types: types,
		blockers: unique(blockers),
		warnings: unique(warnings),
	};
}

/**
 * The query's leaves with every `*` expanded to real columns, PostHog's
 * resolved selects; null where resolution fails — a table the context does
 * not know, anywhere, or a `*` that cannot be expanded — when the query is
 * checked as written instead.
 */
function resolve(root: Obj, raw: Analysed[], context: Context): Analysed[] | null {
	let known = true;
	eachQuery(root, null, (query, scope) => {
		for (const leaf of leavesOf(query, scope.parent)) {
			for (const relation of flat(leaf.relations)) {
				if (relation.source.kind === "table" && !context.tables?.has(relation.source.table))
					known = false;
			}
		}
	});
	if (!known) return null;
	const out: Analysed[] = [];
	for (const { leaf } of raw) {
		const items = itemsOf(leaf, context, true);
		if (!items) return null;
		out.push({ leaf, items });
	}
	return out;
}

/** Every query in the tree, each with the scope its body is read in. */
function eachQuery(
	query: Obj,
	parent: Scope | null,
	visit: (query: Obj, scope: Scope) => void,
): void {
	const scope = scopeWith(query, parent);
	visit(query, scope);
	for (const cte of scope.ctes.values()) eachQuery(cte.query, cte.scope, visit);
	const walk = (node: Json) => {
		if (Array.isArray(node)) {
			for (const value of node) walk(value);
			return;
		}
		if (!isObj(node)) return;
		if (isQuery(node)) {
			eachQuery(node, scope, visit);
			return;
		}
		for (const value of Object.values(node)) walk(value);
	};
	for (const [key, value] of Object.entries(query)) if (key !== "with") walk(value);
}

/**
 * Output columns that could be the incremental key: named, and not
 * aggregates, in every branch — a key works only if every branch produces it
 * — in the first branch's order.
 */
function keyCandidates(selects: Analysed[]): string[] {
	if (selects.length === 0) return [];
	const perBranch = selects.map(
		({ items }) =>
			new Set(
				items
					.filter((item) => item.name !== null && !hasAggregation(item.expr))
					.map((item) => item.name as string),
			),
	);
	const ordered = (selects[0] as Analysed).items
		.map((item) => item.name)
		.filter((name): name is string => name !== null);
	return [...new Set(ordered)].filter((name) => perBranch.every((names) => names.has(name)));
}

/** Each candidate's coarse type, from the first branch: where the order comes from too. */
function candidateTypes(selects: Analysed[], context: Context): Record<string, string> {
	const first = selects[0];
	const labels: Record<string, string> = {};
	if (!first) return labels;
	for (const item of first.items) {
		if (item.name === null) continue;
		const label = item.label ?? labelOf(item.expr, first.leaf, context);
		if (label !== null) labels[item.name] = label;
	}
	return labels;
}

function checkPipes(root: Obj, blockers: string[]): void {
	let piped = false;
	const walk = (node: Json) => {
		if (piped) return;
		if (Array.isArray(node)) {
			for (const value of node) walk(value);
			return;
		}
		if (!isObj(node)) return;
		if (isQuery(node) && list(node.pipe_operators).length > 0) piped = true;
		if (typeof node.flavor === "string" && "projection" in node && node.flavor !== "Standard")
			piped = true;
		for (const value of Object.values(node)) walk(value);
	};
	walk(root);
	if (piped) {
		blockers.push(
			"Pipe syntax cannot be incremental. Each run adds its window to the query's WHERE, so write the query as SELECT … FROM … instead.",
		);
	}
}

/** An instant that does not move: `all`, epoch milliseconds, a date, or a date-time with an offset. */
const FIXED_START = [
	/^\d+$/,
	/^\d{4}-\d{2}-\d{2}$/,
	/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(?::\d{2}(?:\.\d{1,9})?)?(?:Z|[+-]\d{2}:\d{2})$/,
];

function checkWindow(root: Obj, window: EligibilityOptions["window"], blockers: string[]): void {
	if (window === undefined || window === null) return;
	const from = window.from;
	const fixed =
		from === "all" ||
		typeof from === "number" ||
		(typeof from === "string" && FIXED_START.some((form) => form.test(from)));
	if (fixed) return;
	let events = false;
	eachQuery(root, null, (query, scope) => {
		for (const leaf of leavesOf(query, scope.parent)) {
			for (const relation of flat(leaf.relations)) {
				if (relation.source.kind === "table" && relation.source.table === "events") events = true;
			}
		}
	});
	if (!events) return;
	const start = from === undefined || from === null ? "with no `from`" : `starting \`${from}\``;
	blockers.push(
		`A window ${start} cannot be incremental. Its start moves with every run, and the upsert never deletes, so rows the window leaves behind would stay in the table forever. Start it at a date, or at \`all\`.`,
	);
}

/** PostHog's set operators that block: removing a row on either side changes rows anywhere. */
function setOperatorBlocker(operation: Obj): string | null {
	const op = typeof operation.op === "string" ? operation.op.toUpperCase() : "";
	if (op !== "EXCEPT" && op !== "INTERSECT" && op !== "MINUS") return null;
	const quantifier =
		typeof operation.set_quantifier === "string" && operation.set_quantifier !== "None"
			? ` ${operation.set_quantifier.replace(/([a-z])([A-Z])/g, "$1 $2").toUpperCase()}`
			: "";
	return `${op}${quantifier} cannot be incremental. Removing a row on either side can add or remove output rows anywhere, so a window cannot be recomputed on its own.`;
}

/** PostHog's `_row_slice_blocker`: a construct that keeps some rows, at the top or nested. */
function rowSliceBlocker(construct: string, outerReason: string, nested: boolean): string {
	if (nested) {
		const article = "AEIOU".includes(construct[0] as string) ? "An" : "A";
		return `${article} ${construct} inside a subquery or CTE cannot be incremental. Which rows it lets through changes as data arrives, so a window cannot be recomputed to the same result.`;
	}
	return `${construct} cannot be incremental. ${outerReason}`;
}

/** The clauses a query keeps its rows with: `ORDER BY`, `LIMIT`, `OFFSET`, `LIMIT BY`, `FETCH`. */
function checkQueryClauses(query: Obj, nested: boolean, blockers: string[]): void {
	const clause = isObj(query.limit_clause) ? query.limit_clause : null;
	const limitOffset = clause && isObj(clause.LimitOffset) ? clause.LimitOffset : null;
	const commaLimit = clause && isObj(clause.OffsetCommaLimit) ? clause.OffsetCommaLimit : null;
	const limit = limitOffset?.limit ?? commaLimit?.limit;
	const offset = limitOffset?.offset ?? commaLimit?.offset;
	if (limit !== undefined && limit !== null)
		blockers.push(
			rowSliceBlocker("LIMIT", "A top-N within one window is not a top-N overall.", nested),
		);
	if (offset !== undefined && offset !== null) {
		blockers.push(
			rowSliceBlocker(
				"OFFSET",
				"The rows skipped within one window are not the rows skipped overall.",
				nested,
			),
		);
	}
	if (list(limitOffset?.limit_by).length > 0)
		blockers.push(
			rowSliceBlocker("LIMIT BY", "A per-window limit is not a limit overall.", nested),
		);
	if (query.fetch !== undefined && query.fetch !== null)
		blockers.push(
			rowSliceBlocker("FETCH", "A top-N within one window is not a top-N overall.", nested),
		);
	// Nested, an ORDER BY without a LIMIT changes nothing, and with one the LIMIT is refused.
	if (!nested && query.order_by !== undefined && query.order_by !== null) {
		blockers.push(
			"A top-level ORDER BY has no effect on a materialized table and cannot be incremental. Sort when you query the view instead.",
		);
	}
}

/** Whether a `SELECT` groups: `GROUP BY ALL` too, whose entries are its columns. */
const groupsAll = (select: Obj): boolean => isObj(select.group_by) && "All" in select.group_by;
const isGrouped = (select: Obj): boolean =>
	groupsAll(select) || groupByExpressions(select).length > 0;

function groupByExpressions(select: Obj): Json[] {
	const groupBy = select.group_by;
	if (!isObj(groupBy) || !Array.isArray(groupBy.Expressions)) return [];
	return list(groupBy.Expressions[0]);
}

/** `all`, `rollup`, `cube`, `grouping_sets`, or null: PostHog's `group_by_mode`. */
function groupByMode(select: Obj): string | null {
	const groupBy = select.group_by;
	if (!isObj(groupBy)) return null;
	const modifiers = "All" in groupBy ? list(groupBy.All) : list(list(groupBy.Expressions)[1]);
	for (const modifier of modifiers) {
		if (modifier === "Rollup") return "rollup";
		if (modifier === "Cube") return "cube";
		if (isObj(modifier) && "GroupingSets" in modifier) return "grouping_sets";
	}
	for (const entry of groupByExpressions(select)) {
		if (isObj(entry) && "Rollup" in entry) return "rollup";
		if (isObj(entry) && "Cube" in entry) return "cube";
		if (isObj(entry) && "GroupingSets" in entry) return "grouping_sets";
	}
	return "All" in groupBy ? "all" : null;
}

/** PostHog's `_check_shape` for a `SELECT`: what its own clauses do to its rows. */
function checkSelect(select: Obj, nested: boolean, blockers: string[]): void {
	// A nested DISTINCT commutes with the window's filter: deduplicating before or after is the same.
	if (!nested && typeof select.distinct !== "undefined" && select.distinct !== null) {
		const distinct = select.distinct === "Distinct" || isObj(select.distinct);
		if (distinct && !isGrouped(select)) {
			blockers.push(
				"SELECT DISTINCT cannot be incremental without a GROUP BY. Deduplicating one window says nothing about rows in other windows. Group by the same columns instead.",
			);
		}
	}
	if (select.having !== undefined && select.having !== null) {
		blockers.push(
			"HAVING cannot be incremental. A group can pass the condition on one run and fail it on a later one, and the upsert never deletes, so the row already written would stay forever.",
		);
	}
	const windowed =
		hasWindowCall(select.projection) ||
		(select.qualify !== undefined && select.qualify !== null) ||
		list(select.named_window).length > 0;
	if (windowed) {
		blockers.push(
			"Window functions cannot be incremental. Their frames reach across rows outside the window being recomputed.",
		);
	}
	const mode = groupByMode(select);
	if (mode === "rollup" || mode === "cube" || mode === "grouping_sets") {
		blockers.push(
			`GROUP BY ${mode.replace("_", " ").toUpperCase()} cannot be incremental, because one source row contributes to several output rows at different levels.`,
		);
	}
}

/**
 * A query and every row source under it, PostHog's `_check_set_operators`,
 * `_check_shape` and `_check_nested_shapes`: a shape that breaks incremental
 * at the top breaks it as well any number of levels down. Row sources only —
 * the CTEs a `FROM` reads and its subqueries — as a scalar or `IN` subquery
 * contributes a value, not rows, and a CTE read only there is a value too.
 */
function checkTree(query: Obj, parent: Scope | null, nested: boolean, blockers: string[]): void {
	checkQueryClauses(query, nested, blockers);
	const body = (node: Json, scope: Scope) => {
		if (!isObj(node)) return;
		if (isObj(node.SetOperation)) {
			const blocker = setOperatorBlocker(node.SetOperation);
			if (blocker) blockers.push(blocker);
			body(node.SetOperation.left, scope);
			body(node.SetOperation.right, scope);
		} else if (isObj(node.Query)) {
			checkQueryClauses(node.Query, nested, blockers);
			body(node.Query.body, scopeWith(node.Query, scope));
		} else if (isObj(node.Select)) {
			checkSelect(node.Select, nested, blockers);
			const relations: Relation[] = [];
			for (const twj of list(node.Select.from))
				if (isObj(twj)) tableWithJoins(twj, scope, relations);
			for (const relation of flat(relations)) {
				const source = relation.source;
				if (source.kind === "cte") checkTree(source.cte.query, source.cte.scope, true, blockers);
				else if (source.kind === "derived") checkTree(source.query, source.scope, true, blockers);
			}
		}
	};
	body(query.body, scopeWith(query, parent));
}

/** PostHog's `find_key_expression`: the expression behind an output column, or what a `*` passes through. */
function findKey(items: Item[], key: string): { expr: Json; star: Ident[] | null } | null {
	for (const item of items)
		if (item.star === null && item.name === key) return { expr: item.expr, star: null };
	for (const item of items)
		if (item.star !== null) return { expr: null, star: item.star.qualifier };
	return null;
}

/** PostHog's `_grouping_key_names`: `GROUP BY` entries as output names, by alias, column or expression. */
function groupingNames(select: Obj, items: Item[]): Set<string> {
	const entries = groupByExpressions(select);
	const names = new Set<string>();
	if (entries.length === 0 && groupsAll(select)) {
		for (const item of items)
			if (item.name !== null && !hasAggregation(item.expr)) names.add(item.name);
		return names;
	}
	const outputs = new Set(items.map((item) => item.name).filter((name) => name !== null));
	const byExpression = new Map<string, string>();
	for (const item of items) {
		if (item.aliased && item.name !== null)
			byExpression.set(canonical(locationFree(item.expr)), item.name);
	}
	for (const entry of entries) {
		if (!isObj(entry)) continue;
		if (isIdent(entry.Identifier) && outputs.has(nameOf(entry.Identifier))) {
			names.add(nameOf(entry.Identifier));
			continue;
		}
		const parts = entry.CompoundIdentifier;
		if (Array.isArray(parts) && parts.length > 0 && parts.every(isIdent)) {
			const last = nameOf(parts[parts.length - 1] as unknown as Ident);
			if (outputs.has(last)) {
				names.add(last);
				continue;
			}
		}
		// `GROUP BY 1`: DataFusion's by position.
		const number = isObj(entry.Value) && isObj(entry.Value.value) ? entry.Value.value.Number : null;
		const digits = Array.isArray(number) ? number[0] : null;
		if (typeof digits === "string" && /^\d+$/.test(digits)) {
			const position = Number(digits);
			const at = items.filter((item) => item.index === position - 1);
			const only = at.length === 1 ? at[0] : undefined;
			if (only && only.star === null && only.name !== null) names.add(only.name);
			continue;
		}
		const alias = byExpression.get(canonical(locationFree(entry)));
		if (alias !== undefined) names.add(alias);
	}
	return names;
}

/** The selects a select reads rows from: the CTEs and subqueries its `FROM` reads. */
function sourceSelects(leaf: Leaf, context: Context): Analysed[] {
	const out: Analysed[] = [];
	for (const relation of flat(leaf.relations)) {
		const source = relation.source;
		const leaves =
			source.kind === "cte"
				? leavesOf(source.cte.query, source.cte.scope)
				: source.kind === "derived"
					? leavesOf(source.query, source.scope)
					: [];
		for (const inner of leaves) {
			const items =
				(context.tables ? itemsOf(inner, context, true) : null) ?? itemsOf(inner, context, false);
			out.push({ leaf: inner, items: items as Item[] });
		}
	}
	return out;
}

/** A plain column reference: an identifier, a qualified one, or what a `*` passes through. */
const isField = (expr: Json): boolean =>
	isObj(expr) &&
	(isIdent(expr.Identifier) ||
		(Array.isArray(expr.CompoundIdentifier) && expr.CompoundIdentifier.every(isIdent)));

function checkKey(
	{ leaf, items }: Analysed,
	config: IncrementalKeys,
	context: Context,
	blockers: string[],
	warnings: string[],
): void {
	const key = config.incremental_key;
	const found = findKey(items, key);
	if (!found) {
		blockers.push(
			`"${key}" is not one of this query's output columns, so there is nothing to filter new rows on.`,
		);
		return;
	}
	if (hasAggregation(found.expr)) {
		blockers.push(
			`"${key}" is an aggregate, so it cannot be filtered before grouping. Pick a column the query groups by, or a plain timestamp column.`,
		);
		return;
	}
	if (isGrouped(leaf.select) && !groupingNames(leaf.select, items).has(key)) {
		blockers.push(
			`"${key}" must be one of the GROUP BY columns. Otherwise a run would recompute only part of a group and overwrite the whole row with it.`,
		);
	}
	// The outer query just forwards the key from an aggregating source: correct, but no cheaper.
	if (found.star !== null || isField(found.expr)) {
		for (const source of sourceSelects(leaf, context)) {
			const aggregates =
				isGrouped(source.leaf.select) || source.items.some((item) => hasAggregation(item.expr));
			if (aggregates && source.items.some((item) => item.name === key)) {
				warnings.push(
					`"${key}" comes from a subquery or CTE that aggregates, so the filter cannot be pushed down to the source. Results stay correct, but each run will read as much data as a full refresh.`,
				);
				break;
			}
		}
	}
}

function checkUniqueKey(
	{ leaf, items }: Analysed,
	config: IncrementalKeys,
	blockers: string[],
): void {
	const outputs = new Set(items.map((item) => item.name));
	// A `*` kept as written passes every column through: the run's own check catches one that is not.
	const star = items.some((item) => item.star !== null);
	const missing = config.unique_key.filter((column) => !outputs.has(column) && !star);
	if (missing.length > 0) {
		const many = missing.length > 1;
		blockers.push(
			`Unique key ${many ? "columns" : "column"} ${[...missing].sort().join(", ")} ${many ? "are" : "is"} not in the query's output.`,
		);
		return;
	}
	if (isGrouped(leaf.select)) {
		const declared = new Set(config.unique_key);
		const uncovered = [...groupingNames(leaf.select, items)]
			.filter((name) => !declared.has(name))
			.sort();
		if (uncovered.length > 0) {
			blockers.push(
				`The unique key must include every GROUP BY column. Add ${uncovered.join(", ")}, or rows that differ only by those columns will overwrite each other.`,
			);
		}
	}
}

function checkDeterminism(root: Obj, warnings: string[]): void {
	const found = new Set<string>();
	const walk = (node: Json) => {
		if (Array.isArray(node)) {
			for (const value of node) walk(value);
			return;
		}
		if (!isObj(node)) return;
		if (isObj(node.Function) && NONDETERMINISTIC.has(functionName(node.Function))) {
			const parts = list(node.Function.name);
			const last = parts[parts.length - 1];
			if (isObj(last) && isIdent(last.Identifier)) found.add(last.Identifier.value);
		}
		for (const value of Object.values(node)) walk(value);
	};
	walk(root);
	if (found.size > 0) {
		const names = [...found]
			.sort()
			.map((name) => `${name}()`)
			.join(", ");
		warnings.push(
			`${names} makes each run depend on when it happened, so re-running a window can change rows it already wrote.`,
		);
	}
}

// ---------------------------------------------------------------------------
// The text's tokens: where each clause starts and ends, which the tree does not say.

interface Token {
	from: number;
	to: number;
	/** An unquoted word, in capitals: a keyword or a name. */
	word: string | null;
	/** A bracket, `,`, `;` or `|>`: what nests a query, or ends a clause. */
	mark: string | null;
}

const IDENT_START = /[\p{L}_@#]/u;
const IDENT_PART = /[\p{L}\p{N}_@#$]/u;

/**
 * The text's tokens, as DataFusion's parser reads them closely enough to find
 * a clause: strings — `E'…'` escaping with a backslash, `$tag$…$tag$` — quoted
 * names, nested comments, words and brackets. What it places is checked by
 * parsing the rewrite again, so a misreading is refused, never run.
 */
function lex(text: string): Token[] {
	const tokens: Token[] = [];
	const n = text.length;
	const push = (from: number, to: number, word: string | null = null, mark: string | null = null) =>
		tokens.push({ from, to, word, mark });
	/** From an opening quote, past its closing one: doubled inside, or after a backslash where `escapes`. */
	const quotedEnd = (start: number, quote: string, escapes: boolean): number => {
		let j = start + 1;
		while (j < n) {
			const c = text[j];
			if (escapes && c === "\\") {
				j += 2;
				continue;
			}
			if (c === quote) {
				if (text[j + 1] === quote) {
					j += 2;
					continue;
				}
				return j + 1;
			}
			j++;
		}
		return n;
	};
	let i = 0;
	while (i < n) {
		const c = text[i] as string;
		const next = text[i + 1];
		if (/\s/.test(c)) {
			i++;
		} else if (c === "-" && next === "-") {
			while (i < n && text[i] !== "\n") i++;
		} else if (c === "/" && next === "*") {
			let depth = 1;
			i += 2;
			while (i < n && depth > 0) {
				if (text[i] === "/" && text[i + 1] === "*") {
					depth++;
					i += 2;
				} else if (text[i] === "*" && text[i + 1] === "/") {
					depth--;
					i += 2;
				} else i++;
			}
		} else if (c === "'" || c === '"' || c === "`") {
			const end = quotedEnd(i, c, false);
			push(i, end);
			i = end;
		} else if (c === "$") {
			let j = i + 1;
			while (j < n && /[\p{L}\p{N}_]/u.test(text[j] as string)) j++;
			if (text[j] === "$") {
				// `$$…$$` or `$tag$…$tag$`: a string.
				const tag = text.slice(i, j + 1);
				const close = text.indexOf(tag, j + 1);
				const end = close < 0 ? n : close + tag.length;
				push(i, end);
				i = end;
			} else {
				// `$name`, `$1`: a placeholder.
				const end = Math.max(j, i + 1);
				push(i, end);
				i = end;
			}
		} else if (IDENT_START.test(c)) {
			let j = i + 1;
			while (j < n && IDENT_PART.test(text[j] as string)) j++;
			const word = text.slice(i, j).toUpperCase();
			if (word === "E" && text[j] === "'") {
				const end = quotedEnd(j, "'", true);
				push(i, end);
				i = end;
			} else {
				push(i, j, word);
				i = j;
			}
		} else if (/[0-9]/.test(c) || (c === "." && /[0-9]/.test(next ?? ""))) {
			let j = i + 1;
			while (j < n && /[0-9A-Za-z_.]/.test(text[j] as string)) {
				const e = text[j] === "e" || text[j] === "E";
				j += e && (text[j + 1] === "+" || text[j + 1] === "-") ? 2 : 1;
			}
			push(i, j);
			i = j;
		} else if (c === "|" && next === ">") {
			push(i, i + 2, null, "|>");
			i += 2;
		} else {
			push(i, i + 1, null, "()[]{},;.".includes(c) ? c : null);
			i++;
		}
	}
	return tokens;
}

const OPENS = new Set(["(", "[", "{"]);
const CLOSES = new Set([")", "]", "}"]);

/**
 * The clauses that can follow a `SELECT`'s `WHERE`, by what its tree and its
 * query's have: the words a scan of it stops at, alone or before `BY`. Only
 * those it has, as DataFusion's parser reads most of these words as a name
 * where a name can be: `WHERE window > 1` is a column's.
 */
function clausesAfter(leaf: Leaf): { words: Set<string>; byWords: Set<string> } {
	const { select, owner } = leaf;
	const has = (value: Json) =>
		value !== undefined && value !== null && !(Array.isArray(value) && value.length === 0);
	const words = new Set<string>();
	const byWords = new Set<string>();
	if (isGrouped(select) || groupByMode(select) !== null) byWords.add("GROUP");
	if (has(select.having)) words.add("HAVING");
	if (has(select.named_window)) words.add("WINDOW");
	if (has(select.qualify)) words.add("QUALIFY");
	if (has(select.cluster_by)) byWords.add("CLUSTER");
	if (has(select.distribute_by)) byWords.add("DISTRIBUTE");
	if (has(select.sort_by)) byWords.add("SORT");
	if (has(select.connect_by)) byWords.add("CONNECT");
	if (has(owner.order_by)) byWords.add("ORDER");
	if (has(owner.limit_clause)) {
		words.add("LIMIT");
		words.add("OFFSET");
	}
	if (has(owner.fetch)) words.add("FETCH");
	if (has(owner.locks) || has(owner.for_clause)) words.add("FOR");
	if (leaf.inSet) for (const word of ["UNION", "EXCEPT", "INTERSECT", "MINUS"]) words.add(word);
	return { words, byWords };
}

/** Where a `SELECT`'s parts are in the text, by token. */
interface Layout {
	/** Each projection item's first and last tokens. */
	items: Array<[number, number]>;
	/** The last token before the `WHERE`, or before where one would go. */
	before: number;
	/** The `WHERE`'s expression, its first and last tokens. */
	where: [number, number] | null;
}

/** What the rewrite cannot place, as the error a run rebuilds on. */
const unplaceable = (why: string) =>
	new IncrementalFilterError(`The incremental filter has no place in this query: ${why}.`);

function layoutOf(tokens: Token[], leaf: Leaf, offset: (at: Position) => number): Layout {
	const select = leaf.select;
	const word = (i: number) => tokens[i]?.word ?? null;
	const after = clausesAfter(leaf);
	/** A clause's word: not a part of a dotted name, and one this `SELECT` has, or `also`. */
	const clauseAt = (i: number, also: readonly string[] = []) => {
		const w = word(i);
		if (w === null || tokens[i - 1]?.mark === ".") return false;
		if (after.words.has(w) || also.includes(w)) return true;
		return after.byWords.has(w) && word(i + 1) === "BY";
	};
	const where = select.selection !== undefined && select.selection !== null ? ["WHERE"] : [];
	/** From `start`, the first token at this depth that `stops`, a closing bracket, `;`, `|>` or the end. */
	const scan = (start: number, stops: (i: number) => boolean, commas?: number[]): number => {
		let depth = 0;
		for (let i = start; i < tokens.length; i++) {
			const mark = tokens[i]?.mark;
			if (mark && OPENS.has(mark)) depth++;
			else if (mark && CLOSES.has(mark)) {
				if (depth === 0) return i;
				depth--;
			} else if (depth === 0) {
				if (mark === ";" || mark === "|>") return i;
				if (mark === "," && commas) commas.push(i);
				else if (stops(i)) return i;
			}
		}
		return tokens.length;
	};
	const token = isObj(select.select_token) ? select.select_token : null;
	if (!token || !isObj(token.span)) throw unplaceable("a SELECT without its place in the text");
	const at = offset((token.span as unknown as Span).start);
	let i = tokens.findIndex((t) => t.from === at);
	if (i < 0 || word(i) !== "SELECT") throw unplaceable("a SELECT the text does not show");
	i++;
	if (word(i) === "DISTINCT") {
		i++;
		if (word(i) === "ON") {
			i++;
			if (tokens[i]?.mark !== "(") throw unplaceable("a DISTINCT ON this cannot read");
			i = scan(i + 1, () => false) + 1;
		}
	} else if (word(i) === "ALL") i++;
	const from = list(select.from).length > 0;
	const commas: number[] = [];
	const end = scan(
		i,
		(j) =>
			(from && word(j) === "FROM" && word(j - 1) !== "DISTINCT" && tokens[j - 1]?.mark !== ".") ||
			clauseAt(j, where),
		commas,
	);
	const items: Array<[number, number]> = [];
	let start = i;
	for (const comma of [...commas, end]) {
		items.push([start, comma - 1]);
		start = comma + 1;
	}
	if (items.length !== list(select.projection).length)
		throw unplaceable("a projection this cannot read");
	let before = end - 1;
	let next = end;
	if (from) {
		if (word(end) !== "FROM") throw unplaceable("a FROM the text does not show");
		next = scan(end + 1, (j) => clauseAt(j, where));
		before = next - 1;
	}
	if (where.length === 0) return { items, before, where: null };
	if (word(next) !== "WHERE") throw unplaceable("a WHERE the text does not show");
	const last = scan(next + 1, (j) => clauseAt(j)) - 1;
	if (last < next + 1) throw unplaceable("an empty WHERE");
	return { items, before, where: [next + 1, last] };
}

// ---------------------------------------------------------------------------
// Literals: a watermark written as SQL, parsed alone first.

/** A literal parsed alone, `SELECT <literal>`, holding exactly what `holds` expects. */
function standsAlone(literal: string, holds: (expr: Obj) => boolean): boolean {
	try {
		const statements = parseStatements(`SELECT ${literal}`);
		const query = statements.length === 1 && isObj(statements[0]) ? statements[0].Query : null;
		if (!isObj(query) || query.with != null || query.limit_clause != null || query.order_by != null)
			return false;
		const select = isObj(query.body) ? query.body.Select : null;
		if (!isObj(select) || list(select.from).length > 0 || select.selection != null) return false;
		const projection = list(select.projection);
		const only = projection.length === 1 && isObj(projection[0]) ? projection[0].UnnamedExpr : null;
		return isObj(only) && holds(only);
	} catch {
		return false;
	}
}

const ISO_DATE = /^(\d{4})-(\d{2})-(\d{2})$/;
/** ISO 8601 date-time, its offset `Z` where it has none (`@plovent/modeling`'s reading of a watermark). */
const ISO_INSTANT =
	/^(\d{4})-(\d{2})-(\d{2})[T ](\d{2}):(\d{2})(?::(\d{2})(?:[.,](\d+))?)?(?:(Z)|([+-])(\d{2})(?::?(\d{2}))?)?$/;

/**
 * An instant in epoch milliseconds, a finer fraction cut down, or null for
 * anything else: `Date.parse` would read 30 February as 2 March, and 24:00 as
 * the next day.
 */
function instantOf(value: string): number | null {
	const match = ISO_INSTANT.exec(value);
	if (!match) return null;
	const [y, mo, d, h, mi] = [1, 2, 3, 4, 5].map((i) => Number(match[i])) as [
		number,
		number,
		number,
		number,
		number,
	];
	const s = Number(match[6] ?? "0");
	const ms = Number((match[7] ?? "").slice(0, 3).padEnd(3, "0"));
	if (y < 1000) return null;
	const local = Date.UTC(y, mo - 1, d, h, mi, s, ms);
	const back = new Date(local);
	if (
		back.getUTCFullYear() !== y ||
		back.getUTCMonth() !== mo - 1 ||
		back.getUTCDate() !== d ||
		back.getUTCHours() !== h ||
		back.getUTCMinutes() !== mi ||
		back.getUTCSeconds() !== s
	) {
		return null;
	}
	if (!match[9]) return local;
	const hours = Number(match[10]);
	// DuckDB's text of a TIMESTAMPTZ gives its offset in hours alone: `+00`.
	const minutes = Number(match[11] ?? "0");
	if (hours > 23 || minutes > 59) return null;
	return local - (match[9] === "-" ? -1 : 1) * (hours * 60 + minutes) * 60_000;
}

/** A number's digits as the parser reads them: the literal holds them, a negative one in brackets. */
function holdsDigits(expr: Obj, digits: string, negative: boolean): boolean {
	if (negative) {
		const unary = isObj(expr.Nested) && isObj(expr.Nested.UnaryOp) ? expr.Nested.UnaryOp : null;
		return (
			unary !== null &&
			unary.op === "Minus" &&
			isObj(unary.expr) &&
			holdsDigits(unary.expr, digits, false)
		);
	}
	const value = isObj(expr.Value) && isObj(expr.Value.value) ? expr.Value.value.Number : null;
	return Array.isArray(value) && value[0] === digits && value[1] === false;
}

/**
 * A watermark as SQL, from its type alone: `TIMESTAMP '…'` in UTC, to the
 * millisecond — a finer instant is cut down, which only reads more — `DATE
 * '…'`, a number, or a string in quotes; each parsed alone first, as
 * `variables.ts` parses a variable's.
 */
export function watermarkLiteral(watermark: Watermark): string {
	const refused = () =>
		new IncrementalFilterError(
			`The watermark ${JSON.stringify(watermark.value)} is not a ${watermark.type} SQL can write.`,
		);
	switch (watermark.type) {
		case "datetime": {
			const at = typeof watermark.value === "string" ? instantOf(watermark.value) : null;
			if (at === null) throw refused();
			return sqlLiteral(new Date(at), "the watermark").trim();
		}
		case "date": {
			const match = ISO_DATE.exec(String(watermark.value));
			const day = match
				? new Date(Date.UTC(Number(match[1]), Number(match[2]) - 1, Number(match[3])))
				: null;
			if (!match || !day || day.toISOString().slice(0, 10) !== watermark.value) throw refused();
			const literal = `DATE '${watermark.value}'`;
			const holds = (expr: Obj) =>
				isObj(expr.TypedString) &&
				expr.TypedString.data_type === "Date" &&
				isObj(expr.TypedString.value) &&
				isObj(expr.TypedString.value.value) &&
				expr.TypedString.value.value.SingleQuotedString === watermark.value;
			if (!standsAlone(literal, holds)) throw refused();
			return literal;
		}
		case "int": {
			const value = watermark.value;
			if (typeof value === "number") {
				if (!Number.isSafeInteger(value)) throw refused();
				return sqlLiteral(value, "the watermark").trim();
			}
			if (typeof value !== "string" || !/^-?\d{1,38}$/.test(value)) throw refused();
			const negative = value.startsWith("-");
			const digits = negative ? value.slice(1) : value;
			const literal = negative ? `(-${digits})` : digits;
			if (!standsAlone(literal, (expr) => holdsDigits(expr, digits, negative))) throw refused();
			return literal;
		}
		case "float":
			if (typeof watermark.value !== "number" || !Number.isFinite(watermark.value)) throw refused();
			return sqlLiteral(watermark.value, "the watermark").trim();
		case "string":
			if (typeof watermark.value !== "string") throw refused();
			return sqlLiteral(watermark.value, "the watermark").trim();
	}
}

// ---------------------------------------------------------------------------
// The rewrite: PostHog's `inject_incremental_filter`, in the text.

/** Where the statement ends: its `;`, or the end of the text (`compile.ts`'s `endOf`). */
function endOf(tokens: Token[], text: string): number {
	for (let i = tokens.length - 1; i >= 0; i--)
		if (tokens[i]?.mark === ";") return (tokens[i] as Token).from;
	return text.length;
}

interface Edit {
	from: number;
	to: number;
	text: string;
}

/** The edits made, from the last: at one place, in the order they were made. */
function apply(text: string, edits: Edit[]): string {
	let out = text;
	const ordered = edits
		.map((edit, i) => ({ edit, i }))
		.sort((a, b) => b.edit.from - a.edit.from || b.edit.to - a.edit.to || b.i - a.i);
	for (const { edit } of ordered) out = out.slice(0, edit.from) + edit.text + out.slice(edit.to);
	return out;
}

/** A tree with the node naming `marker` replaced: what a template's placeholder stands for. */
function graft(tree: Json, marker: string, replacement: Json): Json {
	if (Array.isArray(tree)) return tree.map((node) => graft(node, marker, replacement));
	if (!isObj(tree)) return tree;
	if (isObj(tree.Identifier) && tree.Identifier.value === marker && Object.keys(tree).length === 1)
		return replacement;
	const out: Obj = {};
	for (const [key, value] of Object.entries(tree)) out[key] = graft(value, marker, replacement);
	return out;
}

/** The `WHERE` of `SELECT 1 WHERE <condition>`: a condition's tree, parsed alone. */
function conditionOf(condition: string): Json {
	const query = parseQuery(`SELECT 1 WHERE ${condition}`);
	return isObj(query.body) && isObj(query.body.Select) ? query.body.Select.selection : null;
}

export interface FilterOptions {
	/** The output column the window is of. */
	incremental_key: string;
	/** Its start, inclusive: rows with the key at or after it. */
	since?: Watermark | null;
	/** Its end, exclusive: for a full refresh cut into key ranges, `[since, until)`. */
	until?: Watermark | null;
}

/**
 * The query narrowed to the rows whose key is in `[since, until)`, PostHog's
 * `inject_incremental_filter`: in every union branch, the key's defining
 * expression compared in its `WHERE` — `AND (<expr>) >= <literal>`, or a new
 * `WHERE` — so a grouped bucket is either untouched or recomputed from all of
 * its rows; a `*`'s key by name, under its qualifier; and the whole wrapped in
 * a guard on the key's output column, `SELECT * FROM (…) AS __incremental
 * WHERE __incremental."<key>" >= <literal>`, its `WITH` kept in front. The
 * rest of the text is exactly as written. `IncrementalFilterError` where the
 * key is not an output column, is an aggregate, or the query gives the filter
 * no place.
 */
export function injectIncrementalFilter(query: string, options: FilterOptions): string {
	const key = options.incremental_key;
	const since = options.since ?? null;
	const until = options.until ?? null;
	if (since === null && until === null) throw new Error("a window needs a start, an end, or both");
	let root: Obj;
	try {
		root = parseQuery(query);
	} catch (error) {
		if (error instanceof SqlSyntaxError)
			throw new SqlError(
				"syntax",
				error.message,
				error.line === undefined ? undefined : { line: error.line, column: error.column ?? 1 },
			);
		if (error instanceof NotOneQuery) throw new SqlError("refused", error.message);
		throw error;
	}
	if (list(root.pipe_operators).length > 0) throw unplaceable("pipe syntax");
	const low = since === null ? null : watermarkLiteral(since);
	const high = until === null ? null : watermarkLiteral(until);
	const window = (subject: string) =>
		[
			...(low === null ? [] : [`${subject} >= ${low}`]),
			...(high === null ? [] : [`${subject} < ${high}`]),
		].join(" AND ");

	const offset = offsets(query);
	const tokens = lex(query);
	const tokenAt = (at: number) => tokens.findIndex((token) => token.from <= at && at < token.to);
	const edits: Edit[] = [];
	const context: Context = { tables: null };
	// The tree the rewrite must parse back as: each branch's WHERE as it will be.
	const expected = structuredClone(root) as Obj;
	const expectedLeaves = leavesOf(expected, null);
	for (const [n, leaf] of leavesOf(root, null).entries()) {
		const select = leaf.select;
		if (select.flavor !== "Standard") throw unplaceable("pipe syntax");
		if (select.prewhere != null) throw unplaceable("a PREWHERE");
		const items = itemsOf(leaf, context, false) as Item[];
		const found = findKey(items, key);
		if (!found) {
			throw new IncrementalFilterError(
				`Incremental key "${key}" is not one of this query's output columns.`,
			);
		}
		if (hasAggregation(found.expr) || hasWindowCall(found.expr)) {
			throw new IncrementalFilterError(
				`Incremental key "${key}" is an aggregate, so it cannot be filtered before grouping.`,
			);
		}
		const layout = layoutOf(tokens, leaf, offset);
		let subject: string;
		if (found.star) {
			subject = [...found.star.map(sqlName), quoted(key)].join(".");
		} else {
			const item = items.find((one) => one.star === null && one.name === key) as Item;
			const [first, last] = layout.items[item.index] as [number, number];
			let end = last;
			if (item.aliased) {
				const projected = list(select.projection)[item.index];
				const alias =
					isObj(projected) &&
					isObj(projected.ExprWithAlias) &&
					isIdent(projected.ExprWithAlias.alias)
						? projected.ExprWithAlias.alias
						: null;
				const aliasToken = alias ? tokenAt(offset(alias.span.start)) : -1;
				if (aliasToken !== last) throw unplaceable(`an alias of "${key}" this cannot read`);
				end = tokens[last - 1]?.word === "AS" ? last - 2 : last - 1;
			}
			if (end < first) throw unplaceable(`"${key}"'s expression this cannot read`);
			const text = query.slice((tokens[first] as Token).from, (tokens[end] as Token).to);
			// The expression's own text, whole: parsed alone, it is the tree it was.
			const alone = (() => {
				try {
					const inner = parseQuery(`SELECT (${text})`);
					const select = isObj(inner.body) && isObj(inner.body.Select) ? inner.body.Select : null;
					const projection = select ? list(select.projection) : [];
					const only = isObj(projection[0]) ? projection[0].UnnamedExpr : null;
					return isObj(only) ? only.Nested : undefined;
				} catch {
					return undefined;
				}
			})();
			if (alone === undefined || !same(alone, found.expr))
				throw unplaceable(`"${key}"'s expression this cannot read`);
			subject = `(${text})`;
		}
		const predicate = window(subject);
		const target = (expectedLeaves[n] as Leaf).select;
		if (layout.where) {
			const [first, last] = layout.where;
			const from = (tokens[first] as Token).from;
			const to = (tokens[last] as Token).to;
			edits.push({ from, to: from, text: "(" }, { from: to, to, text: `) AND ${predicate}` });
			target.selection = graft(
				conditionOf(`(__incremental_where) AND ${predicate}`),
				"__incremental_where",
				select.selection,
			);
		} else {
			const at = layout.before >= 0 ? (tokens[layout.before] as Token).to : 0;
			edits.push({ from: at, to: at, text: ` WHERE ${predicate}` });
			target.selection = conditionOf(predicate);
		}
	}

	// The guard, around the body; the query's own `WITH` kept in front of it.
	const ctes = isObj(root.with) ? list(root.with.cte_tables) : [];
	const lastCte = ctes[ctes.length - 1];
	const closing =
		isObj(lastCte) && isObj(lastCte.closing_paren_token) && isObj(lastCte.closing_paren_token.span)
			? offset((lastCte.closing_paren_token.span as unknown as Span).end)
			: null;
	if (ctes.length > 0 && closing === null) throw unplaceable("a WITH this cannot read");
	const bodyAt = tokens.find((token) => token.from >= (closing ?? 0));
	if (!bodyAt) throw unplaceable("no body");
	const end = endOf(tokens, query);
	const guard = window(`${GUARD_ALIAS}.${quoted(key)}`);
	edits.push(
		{ from: bodyAt.from, to: bodyAt.from, text: "SELECT * FROM (\n" },
		{ from: end, to: query.length, text: `\n) AS ${GUARD_ALIAS} WHERE ${guard}` },
	);
	const sql = apply(query, edits);

	// Parsed back, it must be exactly the query, each branch's WHERE as meant, in the guard.
	const template = parseQuery(
		`SELECT * FROM (SELECT __incremental_inner) AS ${GUARD_ALIAS} WHERE ${guard}`,
	);
	const inner: Obj = { ...expected, with: undefined };
	const outer = template;
	const relation =
		isObj(outer.body) && isObj(outer.body.Select) && isObj(list(outer.body.Select.from)[0])
			? (list(outer.body.Select.from)[0] as Obj).relation
			: null;
	if (!isObj(relation) || !isObj(relation.Derived))
		throw new Error("the guard's template has no subquery");
	relation.Derived.subquery = inner;
	outer.with = root.with;
	let back: Obj | null = null;
	try {
		back = parseQuery(sql);
	} catch {
		back = null;
	}
	if (!back || !same(back, outer))
		throw unplaceable("the rewrite does not read back as it was meant");
	return sql;
}

// ---------------------------------------------------------------------------
// Event time: a key a full refresh can be cut into ranges of.

/** `date_trunc`'s units, as DataFusion reads them. */
export type DateTruncUnit =
	| "microsecond"
	| "millisecond"
	| "second"
	| "minute"
	| "hour"
	| "day"
	| "week"
	| "month"
	| "quarter"
	| "year";

const UNITS: ReadonlySet<string> = new Set([
	"microsecond",
	"millisecond",
	"second",
	"minute",
	"hour",
	"day",
	"week",
	"month",
	"quarter",
	"year",
]);

/** A key of event time: `events`' `timestamp` itself (`unit: null`), or `date_trunc` of it to `unit`. */
export interface EventTimeKey {
	unit: DateTruncUnit | null;
}

/**
 * Whether the key's defining expression is `events`' `timestamp`, or
 * `date_trunc('<unit>', timestamp)` of it, in every union branch, each
 * reading `events` itself: a key whose ranges `[a, b)` of whole units each
 * read only their own events, so a full refresh can be cut into them, each
 * slice its window. Null for any other key, and for a query that does not
 * parse.
 */
export function eventTimeKey(query: string, incremental_key: string): EventTimeKey | null {
	let root: Obj;
	try {
		root = parseQuery(query);
	} catch {
		return null;
	}
	if (list(root.pipe_operators).length > 0) return null;
	const context: Context = { tables: null };
	const units = new Set<DateTruncUnit | null>();
	const leaves = leavesOf(root, null);
	if (leaves.length === 0) return null;
	for (const leaf of leaves) {
		const events = flat(leaf.relations).filter(
			(relation) => relation.source.kind === "table" && relation.source.table === "events",
		);
		if (events.length !== 1) return null;
		const eventsName = (events[0] as Relation).name;
		/** Whether an expression is the events' `timestamp`, read in this branch. */
		const isTimestamp = (expr: Json): boolean => {
			if (!isObj(expr)) return false;
			if (expr.Nested !== undefined) return isTimestamp(expr.Nested);
			if (isIdent(expr.Identifier)) return nameOf(expr.Identifier) === "timestamp";
			const parts = expr.CompoundIdentifier;
			if (!Array.isArray(parts) || parts.length !== 2 || !parts.every(isIdent)) return false;
			const [head, column] = parts as unknown as [Ident, Ident];
			return nameOf(head) === eventsName && nameOf(column) === "timestamp";
		};
		const items = itemsOf(leaf, context, false) as Item[];
		const found = findKey(items, incremental_key);
		if (!found) return null;
		if (found.star) {
			const qualifier = found.star.map(nameOf).join(".");
			if (incremental_key !== "timestamp" || (qualifier !== "" && qualifier !== eventsName))
				return null;
			units.add(null);
			continue;
		}
		let expr: Json = found.expr;
		while (isObj(expr) && expr.Nested !== undefined) expr = expr.Nested;
		if (isTimestamp(expr)) {
			units.add(null);
			continue;
		}
		const fn = isObj(expr) && isObj(expr.Function) ? expr.Function : null;
		const name = fn ? functionName(fn) : "";
		if (
			!fn ||
			(name !== "date_trunc" && name !== "datetrunc") ||
			fn.over != null ||
			fn.filter != null
		)
			return null;
		const args = callArgs(fn);
		const unitValue =
			args.length === 2 && isObj(args[0]) && isObj(args[0].Value) && isObj(args[0].Value.value)
				? args[0].Value.value.SingleQuotedString
				: undefined;
		const unit = typeof unitValue === "string" ? unitValue.toLowerCase() : "";
		if (!UNITS.has(unit) || !isTimestamp(args[1] ?? null)) return null;
		units.add(unit as DateTruncUnit);
	}
	if (units.size !== 1) return null;
	return { unit: [...units][0] ?? null };
}

const DAY_MS = 86_400_000;

/** The units of a fixed length, in milliseconds, and where their count starts: a week on a Monday. */
const FIXED: Readonly<Record<string, { length: number; anchor: number }>> = {
	// An instant is kept to the millisecond: a microsecond's bounds are a millisecond's.
	microsecond: { length: 1, anchor: 0 },
	millisecond: { length: 1, anchor: 0 },
	second: { length: 1000, anchor: 0 },
	minute: { length: 60_000, anchor: 0 },
	hour: { length: 3_600_000, anchor: 0 },
	day: { length: DAY_MS, anchor: 0 },
	// 1970-01-05, the first Monday after the epoch.
	week: { length: 7 * DAY_MS, anchor: 4 * DAY_MS },
};

/** The months each calendar unit spans. */
const MONTHS: Readonly<Record<string, number>> = { month: 1, quarter: 3, year: 12 };

/**
 * Units as numbers: which one an instant falls in, counted from the epoch,
 * and where the n-th starts — in UTC, as DataFusion's `date_trunc` cuts
 * them: a week from its Monday, a quarter from January, April, July or
 * October. A key of `timestamp` itself (`null`) is cut at whole seconds.
 */
function unitsOf(unit: DateTruncUnit | null): {
	index: (at: number) => number;
	start: (n: number) => number;
} {
	const fixed = FIXED[unit ?? "second"];
	if (fixed) {
		return {
			index: (at) => Math.floor((at - fixed.anchor) / fixed.length),
			start: (n) => fixed.anchor + n * fixed.length,
		};
	}
	const months = MONTHS[unit as string] as number;
	return {
		index: (at) => {
			const date = new Date(at);
			return Math.floor(((date.getUTCFullYear() - 1970) * 12 + date.getUTCMonth()) / months);
		},
		start: (n) => {
			const month = n * months;
			return Date.UTC(1970 + Math.floor(month / 12), ((month % 12) + 12) % 12, 1);
		},
	};
}

/**
 * The start of a whole unit nearest the middle of `[from, to)`, strictly
 * inside it: where a key range of event time is cut in two, each half
 * reading only its own events. Null where none is inside: the range is one
 * unit, or part of one.
 */
export function middleBoundary(
	from: number,
	to: number,
	unit: DateTruncUnit | null,
): number | null {
	if (!(to > from)) return null;
	const { index, start } = unitsOf(unit);
	const first = index(from) + 1;
	const last = index(to - 1);
	if (first > last) return null;
	const middle = from + (to - from) / 2;
	const below = index(middle);
	const nearest =
		Math.abs(start(below + 1) - middle) < Math.abs(middle - start(below)) ? below + 1 : below;
	return start(Math.min(Math.max(nearest, first), last));
}

// ---------------------------------------------------------------------------
// The fingerprint: PostHog's `definition_fingerprint`.

/** A view's query as it is kept: its SQL, and what decides which events it reads. */
export interface ViewQuery {
	query?: unknown;
	window?: unknown;
	timezone?: unknown;
}

/**
 * The tree as its meaning: no positions, no tokens kept for their place, no
 * record of whether `AS` was written or which of `WINDOW` and `QUALIFY` came
 * first, and a function's name folded as DataFusion folds it.
 */
function meaningOf(node: Json): Json {
	if (Array.isArray(node)) return node.map(meaningOf);
	if (!isObj(node)) return node;
	const out: Obj = {};
	for (const [key, value] of Object.entries(node)) {
		if (value === undefined || key === "span" || key === "window_before_qualify" || isPlaced(value))
			continue;
		if (key === "explicit" && "columns" in node && "name" in node) continue;
		out[key] = meaningOf(value);
	}
	if (isObj(out.Function) && Array.isArray(out.Function.name)) {
		out.Function = {
			...out.Function,
			name: out.Function.name.map((part) =>
				isObj(part) &&
				isObj(part.Identifier) &&
				!part.Identifier.quote_style &&
				typeof part.Identifier.value === "string"
					? {
							...part,
							Identifier: { ...part.Identifier, value: part.Identifier.value.toLowerCase() },
						}
					: part,
			),
		};
	}
	return out;
}

/**
 * The definition's fingerprint, PostHog's `definition_fingerprint`: SHA-256
 * of the query's parsed shape — the parser's tree, its positions taken out,
 * so whitespace, comments and keyword case never force a rebuild of a large
 * table — with the incremental key and the unique key, in any order. The
 * lookback is left out: it changes how far runs re-read, not what the rows
 * mean. A view's window and zone decide which events it reads, so they are in
 * it. Null for a query that does not parse, which a full refresh then reports.
 */
export async function definitionFingerprint(
	query: ViewQuery | null | undefined,
	config: IncrementalKeys,
): Promise<string | null> {
	const sql = query?.query;
	if (typeof sql !== "string") return null;
	let tree: unknown[];
	try {
		tree = parseStatements(sql);
	} catch {
		return null;
	}
	const payload = canonical({
		ast: meaningOf(tree as Json),
		config: {
			incremental_key: config.incremental_key,
			unique_key: [...config.unique_key].sort(),
		},
		window: (query?.window ?? null) as Json,
		timezone: (query?.timezone ?? null) as Json,
	});
	const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(payload));
	return [...new Uint8Array(digest)].map((byte) => byte.toString(16).padStart(2, "0")).join("");
}
