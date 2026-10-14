/**
 * PostHog's tests of a synced table's names, at `6e7cc9f`:
 * `TestResolveTableAndFolderNames`
 * (`temporal/data_imports/pipelines/test_pipeline_sync.py`); the folder
 * cases of `products/warehouse_sources/backend/tests/test_models.py`
 * (`test_resolved_s3_folder_name`, `TestExternalDataSchemaSave`), whose
 * saves are the folder they fill in; and the dotted key's cases of
 * `posthog/hogql/database/test/test_database.py`
 * (`test_get_data_warehouse_table_name`, and the key
 * `test_serialize_database_warehouse_table_source` reads a table by).
 * `TestGetViewOrTableByName` resolves names against the database, which
 * this module has none of; the names a dotted key is looked up by are
 * tested from the code instead, as are the prefix cases marked so.
 */

import { describe, expect, it } from "vitest";
import {
	buildTableName,
	folderPath,
	hogqlTableKey,
	resolvedS3FolderName,
	resolveTableAndFolderNames,
	s3FolderNameOnSave,
	stripSourcePrefix,
	tableNamesForDottedName,
	tableNameWithoutPrefix,
} from "./tables.ts";
import type { AccessMethod } from "./types.ts";

const SOURCE_ID = "0190f1d2-7c3a-7b40-9a52-6f1e2d3c4b5a";

describe("TestResolveTableAndFolderNames", () => {
	it.each([
		// Stripe CamelCase: folder snake_cases, but the table keeps the only-lowercased raw name.
		[
			"stripe_camelcase",
			"BalanceTransaction",
			"balance_transaction",
			"BalanceTransaction",
			"balance_transaction",
		],
		[
			"stripe_compound",
			"CustomerBalanceTransaction",
			"customer_balance_transaction",
			"CustomerBalanceTransaction",
			"customer_balance_transaction",
		],
		// Already snake_case: table and folder match.
		["plain_snake", "charge", "charge", "charge", "charge"],
		// Native multi-schema (never migrated): dotted name drives the table, folder snake_cases the dot.
		["native_multi_schema", "public.orders", "public_orders", "public.orders", "public_orders"],
		// Legacy migrated row: folder is pinned to the original, so the table anchors to it.
		["legacy_pinned", "public.users", "users", "users", "users"],
		// No folder set: behaves like a plain row, table from the raw name.
		["no_folder", "BalanceTransaction", null, "BalanceTransaction", "balance_transaction"],
	] as const)("test_resolve %s", (_name, schemaName, resolvedFolder, expTable, expFolder) => {
		expect(resolveTableAndFolderNames(schemaName, resolvedFolder)).toEqual({
			tableStorageName: expTable,
			folderName: expFolder,
		});
	});

	it("test_table_name_unchanged_for_camelcase_source", () => {
		// A populated (snake_cased) folder must not rename the HogQL table.
		const names = resolveTableAndFolderNames("BalanceTransaction", "balance_transaction");
		expect(buildTableName({ sourceType: "Stripe", prefix: "" }, names.tableStorageName)).toBe(
			"stripe_balancetransaction",
		);
	});

	it.each([
		// The slash flattens and the dot dunders, giving HogQL `github.posthog_posthog__issues`.
		["github_qualified", "GitHub", "posthog/posthog.issues", "github_posthog_posthog__issues"],
		["github_legacy_bare", "GitHub", "issues", "github_issues"],
		["github_dotted_repo", "GitHub", "posthog/next.js.issues", "github_posthog_next__js__issues"],
	])(
		"test_build_table_name_flattens_repo_qualifiers %s",
		(_name, sourceType, schemaName, expected) => {
			const names = resolveTableAndFolderNames(schemaName, null);
			expect(buildTableName({ sourceType, prefix: "" }, names.tableStorageName)).toBe(expected);
		},
	);

	it("concatenates the prefix as written (from the code)", () => {
		expect(buildTableName({ sourceType: "Stripe", prefix: "prod_" }, "Charge")).toBe(
			"prod_stripe_charge",
		);
		expect(buildTableName({ sourceType: "Stripe", prefix: "prod" }, "Charge")).toBe(
			"prodstripe_charge",
		);
		expect(buildTableName({ sourceType: "Stripe", prefix: null }, "Charge")).toBe("stripe_charge");
	});
});

describe("test_models.py: the schema's folder", () => {
	it.each([
		["legacy_users", { dwh_storage_key: "ignored" }, "legacy_users"],
		[null, { dwh_storage_key: "legacy_users" }, "legacy_users"],
		["", { dwh_storage_key: "legacy_users" }, "legacy_users"],
		[null, { dwh_storage_key: "" }, null],
		[null, { dwh_storage_key: 123 }, null],
		[null, {}, null],
		[null, null, null],
	] as const)("test_resolved_s3_folder_name %j %j", (s3FolderName, config, expected) => {
		// The column wins; rows from before it fall back to the JSON key; junk is none.
		expect(resolvedS3FolderName(s3FolderName, config)).toBe(expected);
	});

	it("test_save_populates_s3_folder_name_from_name", () => {
		expect(s3FolderNameOnSave("My Table", null, {})).toBe("my_table");
	});

	it("test_save_uses_legacy_key_when_present", () => {
		expect(s3FolderNameOnSave("public.users", null, { dwh_storage_key: "users" })).toBe("users");
	});

	it("test_save_does_not_overwrite_existing_folder", () => {
		expect(s3FolderNameOnSave("My Table", "pinned", {})).toBe("pinned");
	});

	it("test_partial_update_backfills_null_folder", () => {
		// A row saved before the column heals on its next save.
		expect(s3FolderNameOnSave("orders", null, null)).toBe("orders");
	});

	it("leaves a blank name's folder empty (from the code)", () => {
		expect(s3FolderNameOnSave("   ", null, {})).toBeNull();
	});

	it("names the folder for the team, source type and schema (from the code)", () => {
		expect(folderPath(2, "Stripe", SOURCE_ID)).toBe(
			"team_2_stripe_0190f1d2_7c3a_7b40_9a52_6f1e2d3c4b5a",
		);
	});
});

describe("test_database.py: the dotted key", () => {
	it.each([
		[
			"warehouse_source_with_prefix",
			"warehouse",
			"Postgres",
			"ph3",
			"ph3_postgres_analytics_platform_preaggregationjob",
			"postgres.ph3.analytics_platform_preaggregationjob",
		],
		[
			"warehouse_source_without_prefix",
			"warehouse",
			"Postgres",
			null,
			"postgres_analytics_platform_preaggregationjob",
			"postgres.analytics_platform_preaggregationjob",
		],
		[
			"warehouse_source_with_leading_underscore_prefix",
			"warehouse",
			"Postgres",
			"_ph3",
			"_ph3postgres_analytics_platform_preaggregationjob",
			"postgres.ph3.analytics_platform_preaggregationjob",
		],
		[
			"direct_source_canonical_with_prefix",
			"direct",
			"Postgres",
			"ph3",
			"analytics_platform_preaggregationjob",
			"analytics_platform_preaggregationjob",
		],
		[
			"direct_source_canonical_without_prefix",
			"direct",
			"Postgres",
			null,
			"analytics_platform_preaggregationjob",
			"analytics_platform_preaggregationjob",
		],
	] as const)(
		"test_get_data_warehouse_table_name %s",
		(_name, accessMethod, sourceType, prefix, tableName, expected) => {
			const source = {
				id: SOURCE_ID,
				sourceType,
				prefix,
				accessMethod: accessMethod as AccessMethod,
			};
			expect(hogqlTableKey(source, tableName)).toBe(expected);
		},
	);

	it("test_serialize_database_warehouse_table_source: stripe_table_1 is stripe.table_1", () => {
		const source = { id: SOURCE_ID, sourceType: "Stripe", prefix: null };
		expect(hogqlTableKey(source, "stripe_table_1")).toBe("stripe.table_1");
	});

	it("keys a prefixed Stripe table either way the prefix was written (from the code)", () => {
		for (const prefix of ["prod_", "prod"]) {
			const source = { id: SOURCE_ID, sourceType: "Stripe", prefix };
			expect(hogqlTableKey(source, buildTableName(source, "BalanceTransaction"))).toBe(
				"stripe.prod.balancetransaction",
			);
		}
	});

	it("strips the legacy source-id prefix, and keeps a self-managed table's name (from the code)", () => {
		const source = { id: SOURCE_ID, sourceType: "Stripe", prefix: null };
		expect(stripSourcePrefix(source, "stripe_0190f1d27c3a7b409a526f1e2d3c4b5a_charge")).toBe(
			"charge",
		);
		expect(hogqlTableKey(null, "my_uploads")).toBe("my_uploads");
	});
});

describe("get_view_or_table_by_name: a dotted name's tables (from the code)", () => {
	it.each([
		["plain", ["plain"]],
		["stripe.charge", ["stripe_charge"]],
		["stripe.prod.charge", ["prod_stripe_charge", "prodstripe_charge"]],
		["a.b.c.d", ["a.b.c.d"]],
	])("%s", (name, expected) => {
		expect(tableNamesForDottedName(name)).toEqual(expected);
	});

	it("slices the prefix off to find a table's curated fields", () => {
		expect(tableNameWithoutPrefix("prod_stripe_charge", "prod_")).toBe("stripe_charge");
		expect(tableNameWithoutPrefix("prodstripe_charge", "prod")).toBe("stripe_charge");
		expect(tableNameWithoutPrefix("stripe_charge", null)).toBe("stripe_charge");
	});
});
