/**
 * The fields PostHog puts on a synced table in place of its raw columns,
 * for sources whose schema it curates
 * (`products/warehouse_sources/backend/models/external_table_definitions.py`
 * at `6e7cc9f`, MIT): Stripe's 17 tables, keyed by the table's name with
 * its source's prefix taken off (`stripe_charge`). A field is a raw column,
 * maybe renamed (`customer` shown as `customer_id`) or hidden behind an
 * expression (`created`, epoch seconds, hidden as `__created` and shown as
 * `created_at = toDateTime(toString(__created))`). Expressions are HogQL's
 * AST, as data, for whoever writes them as SQL.
 *
 * The `_dlt_id`, `_dlt_load_id`, `_ph_debug` and `_ph_partition_key`
 * columns PostHog hides on every table are left out: plovent writes none of
 * them. Zendesk's and Paddle's curated tables are left for their sources.
 */

import { STRIPE_CURATED_TABLES, STRIPE_MOVED_COLUMN_FIELDS } from "./curated-stripe.ts";

/** The HogQL field a column becomes, by PostHog's field class. */
export type HogQLFieldType =
	| "string"
	| "integer"
	| "boolean"
	| "datetime"
	| "json"
	| "string_array"
	| "float"
	| "date";

/** A HogQL expression: a field, a constant, a call, a lambda, `or` and `==`. */
export type CuratedExpr =
	| { field: string }
	| { constant: string | number }
	| { call: string; args: CuratedExpr[] }
	| { lambda: string[]; body: CuratedExpr }
	| { or: CuratedExpr[] }
	| { eq: [CuratedExpr, CuratedExpr] };

export interface CuratedColumn {
	column: string;
	type: HogQLFieldType;
	hidden?: boolean;
}

/** A field computed in its own scope from the table's other fields (`ExpressionField`, `isolate_scope=True`). */
export interface CuratedExpression {
	expr: CuratedExpr;
}

export type CuratedField = CuratedColumn | CuratedExpression;
export type CuratedTable = Readonly<Record<string, CuratedField>>;

/** Every curated table, by name without prefix (`external_tables`). */
export const CURATED_TABLES: Readonly<Record<string, CuratedTable>> = STRIPE_CURATED_TABLES;

/**
 * Fields that read a column Stripe moved in its 2025-03-31 API, falling back
 * to the old one, since a table holds whichever shape rendered each row
 * (`_MOVED_COLUMN_FIELDS`).
 */
export const MOVED_COLUMN_FIELDS: Readonly<
	Record<string, Readonly<Record<string, CuratedExpression>>>
> = STRIPE_MOVED_COLUMN_FIELDS;

const isExpression = (field: CuratedField): field is CuratedExpression => "expr" in field;

/** The single-name fields an expression reads, but for a lambda's own arguments (`_SingleFieldChainCollector`). */
export function referencedFields(
	expr: CuratedExpr,
	bound: ReadonlySet<string> = new Set(),
): Set<string> {
	if ("field" in expr) return bound.has(expr.field) ? new Set() : new Set([expr.field]);
	if ("constant" in expr) return new Set();
	if ("lambda" in expr) return referencedFields(expr.body, new Set([...bound, ...expr.lambda]));
	const children = "call" in expr ? expr.args : "or" in expr ? expr.or : expr.eq;
	return new Set(children.flatMap((child) => [...referencedFields(child, bound)]));
}

/**
 * A curated table's fields, fitted to the columns it actually synced
 * (`resolve_external_table_fields`), or null for a table with none: a
 * field whose column is missing is dropped, as is an expression over one,
 * since a field reaching outside the synced columns fails every query on
 * the table; a moved column's field is used only when its columns are all there.
 */
export function curatedFields(
	tableNameWithoutPrefix: string,
	presentColumns: Iterable<string>,
): Record<string, CuratedField> | null {
	const fields = CURATED_TABLES[tableNameWithoutPrefix];
	if (fields === undefined) return null;
	const available = new Set(presentColumns);
	const dropped = new Set(
		Object.entries(fields)
			.filter(([, field]) => !isExpression(field) && !available.has(field.column))
			.map(([key]) => key),
	);
	const overrides = MOVED_COLUMN_FIELDS[tableNameWithoutPrefix] ?? {};
	if (dropped.size === 0) return { ...fields, ...overrides };
	const readsDropped = (field: CuratedExpression) =>
		[...referencedFields(field.expr)].some((key) => dropped.has(key));
	const resolved: Record<string, CuratedField> = {};
	for (const [key, field] of Object.entries(fields)) {
		const override = overrides[key];
		if (override !== undefined && !readsDropped(override)) {
			resolved[key] = override;
			continue;
		}
		if (dropped.has(key)) continue;
		if (isExpression(field) && readsDropped(field)) continue;
		resolved[key] = field;
	}
	return resolved;
}

/**
 * Each raw column's name as HogQL shows it (`get_hogql_column_name_mapping`):
 * a hidden column under the expression that reads it (`created` →
 * `created_at`), else under its field (`customer` → `customer_id`); empty
 * for a table that isn't curated.
 */
export function curatedColumnNames(tableNameWithoutPrefix: string): Record<string, string> {
	const fields = CURATED_TABLES[tableNameWithoutPrefix];
	if (fields === undefined) return {};
	const hiddenRaw = new Map(
		Object.entries(fields).flatMap(([key, field]) =>
			!isExpression(field) && field.hidden ? [[key, field.column] as const] : [],
		),
	);
	const mapping: Record<string, string> = {};
	for (const [key, field] of Object.entries(fields)) {
		if (!isExpression(field)) continue;
		for (const referenced of referencedFields(field.expr)) {
			const raw = hiddenRaw.get(referenced);
			if (raw !== undefined) mapping[raw] = key;
		}
	}
	for (const [key, field] of Object.entries(fields)) {
		if (!isExpression(field) && !field.hidden && !(field.column in mapping))
			mapping[field.column] = key;
	}
	return mapping;
}

/** The type each raw column of a curated table is written with, by dlt's names (`HOGQL_FIELD_DLT_TYPE_MAP`). */
const DLT_TYPES: Record<HogQLFieldType, string> = {
	string: "text",
	integer: "bigint",
	boolean: "bool",
	datetime: "timestamp",
	json: "json",
	string_array: "json",
	float: "double",
	date: "date",
};

/**
 * The column types a sync hands the writer for a curated table
 * (`get_dlt_mapping_for_external_table`, as `stripe_source` reads it):
 * empty for a table that isn't curated, whose types come from its rows.
 */
export function curatedColumnHints(tableNameWithoutPrefix: string): Record<string, string> {
	const fields = CURATED_TABLES[tableNameWithoutPrefix] ?? {};
	const hints: Record<string, string> = {};
	for (const field of Object.values(fields))
		if (!isExpression(field)) hints[field.column] = DLT_TYPES[field.type];
	return hints;
}
