/**
 * PostHog's tests of its curated Stripe tables
 * (`products/warehouse_sources/backend/tests/test_external_table_definitions.py`
 * at `6e7cc9f`): `TestGetHogqlColumnNameMapping` and
 * `TestResolveExternalTableFields`, all of them. Left out:
 * `TestCuratedExpressionsCallRealFunctions`, which checks names against
 * HogQL's function registry, and `TestRelocatedFieldsResolveTheSameValue`,
 * which runs the expressions in ClickHouse; both belong with whatever
 * writes these expressions as plovent's SQL, which is listed here instead.
 */

import { describe, expect, it } from "vitest";
import {
	CURATED_TABLES,
	type CuratedExpr,
	type CuratedField,
	curatedColumnHints,
	curatedColumnNames,
	curatedFields,
	MOVED_COLUMN_FIELDS,
	referencedFields,
} from "./curated.ts";

const plainColumns = (table: string): Set<string> =>
	new Set(
		Object.values(CURATED_TABLES[table] ?? {}).flatMap((field) =>
			"column" in field ? [field.column] : [],
		),
	);

const reads = (field: CuratedField | undefined): Set<string> =>
	field && "expr" in field ? referencedFields(field.expr) : new Set();

function resolve(table: string, columns: Iterable<string>): Record<string, CuratedField> {
	const fields = curatedFields(table, columns);
	if (fields === null) throw new Error(`${table} is not curated`);
	return fields;
}

describe("TestGetHogqlColumnNameMapping", () => {
	it.each([
		// Direct renames.
		["stripe_charge", "customer", "customer_id"],
		["stripe_charge", "invoice", "invoice_id"],
		["stripe_charge", "payment_intent", "payment_intent_id"],
		["stripe_charge", "balance_transaction", "balance_transaction_id"],
		// Renames through a hidden field an expression wraps.
		["stripe_charge", "created", "created_at"],
		["stripe_invoice", "period_start", "period_start_at"],
		["stripe_invoice", "period_end", "period_end_at"],
		["stripe_creditnote", "voided_at", "voided_at"],
		["stripe_subscription", "latest_invoice", "latest_invoice_id"],
	])("test_maps_raw_column_to_hogql_visible_name %s %s", (table, raw, expected) => {
		expect(curatedColumnNames(table)[raw]).toBe(expected);
	});

	it("test_non_renamed_columns_map_to_themselves", () => {
		const mapping = curatedColumnNames("stripe_charge");
		expect(mapping.amount).toBe("amount");
		expect(mapping.currency).toBe("currency");
	});

	it("test_hidden_alias_field_is_never_a_target", () => {
		expect(Object.values(curatedColumnNames("stripe_charge"))).not.toContain("__created");
	});

	it("test_unknown_table_returns_empty_mapping", () => {
		expect(curatedColumnNames("some_postgres_table")).toEqual({});
	});
});

describe("TestResolveExternalTableFields", () => {
	it.each([
		["stripe_invoice", "subscription_id", "parent"],
		["stripe_subscription", "current_period_start", "items"],
		["stripe_subscription", "current_period_end", "items"],
		["stripe_invoiceitem", "unit_amount", "pricing"],
		["stripe_invoiceitem", "unit_amount_decimal", "pricing"],
	])(
		"test_reads_the_relocated_column_only_when_the_table_has_it %s %s",
		(table, key, relocatedInto) => {
			const columns = plainColumns(table);
			expect(reads(resolve(table, columns)[key])).toContain(relocatedInto);
			// Without the new column the field must stop reading it, or every query on the table fails.
			const without = [...columns].filter((column) => column !== relocatedInto);
			expect(reads(resolve(table, without)[key])).not.toContain(relocatedInto);
		},
	);

	it("test_drops_a_curated_field_whose_column_is_missing", () => {
		const resolved = resolve(
			"stripe_invoice",
			[...plainColumns("stripe_invoice")].filter((c) => c !== "parent"),
		);
		expect(resolved).not.toHaveProperty("parent");
		expect(resolved).toHaveProperty("subscription_id");
	});

	it("test_keeps_every_field_when_all_columns_are_present", () => {
		const resolved = resolve("stripe_invoice", plainColumns("stripe_invoice"));
		expect(new Set(Object.keys(resolved))).toEqual(
			new Set(Object.keys(CURATED_TABLES.stripe_invoice ?? {})),
		);
	});

	it("test_unknown_table_has_no_curated_fields", () => {
		expect(curatedFields("some_postgres_table", [])).toBeNull();
	});
});

describe("the curated tables (from the code)", () => {
	it("curates 17 Stripe tables, three of them with relocated columns", () => {
		expect(Object.keys(CURATED_TABLES)).toEqual([
			"stripe_account",
			"stripe_creditnote",
			"stripe_customer",
			"stripe_invoice",
			"stripe_charge",
			"stripe_price",
			"stripe_product",
			"stripe_subscription",
			"stripe_balancetransaction",
			"stripe_dispute",
			"stripe_invoiceitem",
			"stripe_payout",
			"stripe_refund",
			"stripe_customerbalancetransaction",
			"stripe_customerpaymentmethod",
			"stripe_coupon",
			"stripe_discount",
		]);
		expect(Object.keys(MOVED_COLUMN_FIELDS)).toEqual([
			"stripe_invoice",
			"stripe_subscription",
			"stripe_invoiceitem",
		]);
		const fieldCount = Object.values(CURATED_TABLES).reduce(
			(sum, table) => sum + Object.keys(table).length,
			0,
		);
		expect(fieldCount).toBe(414);
	});

	it("hides an epoch column and shows it as a datetime", () => {
		const charge = CURATED_TABLES.stripe_charge ?? {};
		expect(charge.__created).toEqual({ column: "created", type: "integer", hidden: true });
		const toDateTime: CuratedExpr = {
			call: "toDateTime",
			args: [{ call: "toString", args: [{ field: "__created" }] }],
		};
		expect(charge.created_at).toEqual({ expr: toDateTime });
		expect(charge.customer_id).toEqual({ column: "customer", type: "string" });
	});

	it("doesn't count a lambda's argument as a column it reads", () => {
		const start = MOVED_COLUMN_FIELDS.stripe_subscription?.current_period_start;
		expect(reads(start)).toEqual(new Set(["__current_period_start", "items"]));
	});

	it("types each raw column for the writer, by dlt's names", () => {
		const hints = curatedColumnHints("stripe_invoice");
		expect([hints.id, hints.amount_due, hints.paid, hints.lines, hints.created]).toEqual([
			"text",
			"bigint",
			"bool",
			"json",
			"bigint",
		]);
	});
});
