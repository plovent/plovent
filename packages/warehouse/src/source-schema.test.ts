/**
 * PostHog's tests of a discovered table's defaults
 * (`products/warehouse_sources/backend/temporal/data_imports/sources/common/test_source_schema.py`)
 * and of the key an incremental merge uses
 * (`sources/common/test/test_primary_keys.py`), at `6e7cc9f`, all of them.
 */

import { describe, expect, it } from "vitest";
import {
	buildDefaultSchemas,
	buildEndpointSchemas,
	defaultPrimaryKeyFromColumns,
	incrementalField,
	needsFullProbe,
	rankIncrementalFields,
	resolveMergeKeys,
	selectIncrementalField,
	shouldProbeForDuplicates,
	type SourceSchema,
} from "./source-schema.ts";
import type { IncrementalField, IncrementalFieldType } from "./types.ts";

function field(name: string, fieldType: IncrementalFieldType = "datetime"): IncrementalField {
	return { label: name, type: fieldType, field: name, field_type: fieldType, nullable: false };
}

describe("TestSelectIncrementalField", () => {
	it.each([
		["empty", [], null],
		["single", ["created_at"], "created_at"],
		["prefers_updated_at", ["created_at", "updated_at", "id"], "updated_at"],
		["prefers_modified_over_created", ["created_at", "modified_at"], "modified_at"],
		["updated_beats_modified", ["modified_at", "updated_at"], "updated_at"],
		["falls_back_to_first_when_no_known", ["id", "seq"], "id"],
		["case_insensitive", ["CreatedAt", "UpdatedAt"], "UpdatedAt"],
	] as [string, string[], string | null][])("test_selection %s", (_name, names, expected) => {
		expect(selectIncrementalField(names.map((name) => field(name)))?.field ?? null).toBe(expected);
	});

	it("ranks the preferred cursors first and keeps the rest in order (from the code)", () => {
		const ranked = rankIncrementalFields(
			["id", "created", "seq", "updated_at"].map((n) => field(n)),
		);
		expect(ranked.map((f) => f.field)).toEqual(["updated_at", "created", "id", "seq"]);
	});
});

describe("TestBuildDefaultSchemas", () => {
	it("test_incremental_when_supported_with_field", () => {
		const schemas = buildDefaultSchemas([
			{
				name: "orders",
				supportsIncremental: true,
				supportsAppend: true,
				incrementalFields: [field("created_at"), field("updated_at")],
				detectedPrimaryKeys: ["id"],
			},
		]);
		expect(schemas).toEqual([
			{
				name: "orders",
				should_sync: true,
				sync_type: "incremental",
				incremental_field: "updated_at",
				incremental_field_type: "datetime",
				primary_key_columns: ["id"],
			},
		]);
	});

	it("test_append_when_only_append_supported", () => {
		const [schema] = buildDefaultSchemas([
			{
				name: "events",
				supportsIncremental: false,
				supportsAppend: true,
				incrementalFields: [field("created_at")],
			},
		]);
		expect(schema?.sync_type).toBe("append");
		expect(schema?.incremental_field).toBe("created_at");
		expect(schema).not.toHaveProperty("primary_key_columns");
	});

	it.each([
		["no_incremental_support", false, false, []],
		["incremental_support_but_no_field", true, true, []],
	] as [string, boolean, boolean, IncrementalField[]][])(
		"test_full_refresh_fallback %s",
		(_name, supportsIncremental, supportsAppend, fields) => {
			const [schema] = buildDefaultSchemas([
				{ name: "dim_table", supportsIncremental, supportsAppend, incrementalFields: fields },
			]);
			expect(schema).toEqual({ name: "dim_table", should_sync: true, sync_type: "full_refresh" });
		},
	);

	it("test_webhook_only_table_left_disabled", () => {
		const schemas = buildDefaultSchemas([
			{
				name: "discounts",
				supportsIncremental: false,
				supportsAppend: false,
				supportsWebhooks: true,
				webhookOnly: true,
			},
		]);
		expect(schemas).toEqual([{ name: "discounts", should_sync: false }]);
	});

	it("test_default_off_table_left_disabled", () => {
		// Its sync needs grants beyond what creating the source checked.
		const schemas = buildDefaultSchemas([
			{
				name: "teams",
				supportsIncremental: false,
				supportsAppend: false,
				shouldSyncDefault: false,
			},
		]);
		expect(schemas).toEqual([{ name: "teams", should_sync: false }]);
	});

	it.each([
		["denied", "Requires the Issues permission", false],
		["reachable", null, true],
		["blank_reason_is_not_a_denial", "", true],
	] as [string, string | null, boolean][])(
		"test_permission_error_leaves_table_disabled %s",
		(_name, reason, expected) => {
			const [schema] = buildDefaultSchemas(
				[{ name: "issues", supportsIncremental: false, supportsAppend: false }],
				{ issues: reason },
			);
			expect(schema?.should_sync).toBe(expected);
		},
	);

	it("test_incremental_lookback_default_flows_through", () => {
		const [schema] = buildDefaultSchemas([
			{
				name: "campaign_stats",
				supportsIncremental: true,
				supportsAppend: true,
				incrementalFields: [field("updated_at")],
				defaultIncrementalLookbackSeconds: 86400,
			},
		]);
		expect(schema?.incremental_field_lookback_seconds).toBe(86400);
	});

	it("test_never_defaults_to_cdc", () => {
		const [schema] = buildDefaultSchemas([
			{
				name: "orders",
				supportsIncremental: true,
				supportsAppend: true,
				supportsCdc: true,
				incrementalFields: [field("updated_at")],
				detectedPrimaryKeys: ["id"],
			},
		]);
		expect(schema?.sync_type).toBe("incremental");
	});

	it("test_enables_all_discovered_tables", () => {
		const schemas = buildDefaultSchemas([
			{
				name: "a",
				supportsIncremental: true,
				supportsAppend: true,
				incrementalFields: [field("updated_at")],
			},
			{ name: "b", supportsIncremental: false, supportsAppend: false },
			{
				name: "c",
				supportsIncremental: false,
				supportsAppend: true,
				incrementalFields: [field("created_at")],
			},
		]);
		expect(schemas.map((s) => s.name)).toEqual(["a", "b", "c"]);
		expect(schemas.every((s) => s.should_sync)).toBe(true);
	});
});

describe("TestBuildEndpointSchemas", () => {
	const ENDPOINTS = ["campaigns", "contacts", "events"];
	const INCREMENTAL = { contacts: [field("updated_at")] };
	const build = (names: string[] | null = null, options = {}): Record<string, SourceSchema> =>
		Object.fromEntries(
			buildEndpointSchemas(ENDPOINTS, INCREMENTAL, names, options).map((s) => [s.name, s]),
		);

	it("test_only_endpoints_with_tracking_fields_sync_incrementally", () => {
		const schemas = build();
		expect([schemas.contacts?.supportsIncremental, schemas.contacts?.supportsAppend]).toEqual([
			true,
			true,
		]);
		expect(schemas.contacts?.incrementalFields).toEqual(INCREMENTAL.contacts);
		expect([schemas.campaigns?.supportsIncremental, schemas.campaigns?.supportsAppend]).toEqual([
			false,
			false,
		]);
		expect(schemas.campaigns?.incrementalFields).toEqual([]);
	});

	it.each([
		["append_only", { appendOnly: ["contacts"] }, false, true],
		["merge_only", { mergeOnly: ["contacts"] }, true, false],
	])("test_sync_mode_overrides %s", (_name, options, incremental, append) => {
		const contacts = build(null, options).contacts;
		expect([contacts?.supportsIncremental, contacts?.supportsAppend]).toEqual([
			incremental,
			append,
		]);
	});

	it.each([
		["subset", ["contacts"], ["contacts"]],
		["preserves_catalog_order", ["events", "campaigns"], ["campaigns", "events"]],
		["unknown_name", ["nope"], []],
		["empty_list", [], []],
		["none_means_everything", null, ENDPOINTS],
	] as [string, string[] | null, string[]][])("test_names_filter %s", (_name, names, expected) => {
		expect(buildEndpointSchemas(ENDPOINTS, INCREMENTAL, names).map((s) => s.name)).toEqual(
			expected,
		);
	});

	it("test_per_endpoint_metadata_reaches_the_schema", () => {
		// should_sync_default decides which tables a new source syncs on its first run.
		const schemas = build(null, {
			descriptions: { campaigns: "Every campaign" },
			shouldSyncDefault: { events: false },
			supportsWebhooks: ["contacts"],
		});
		expect(schemas.campaigns?.description).toBe("Every campaign");
		expect(schemas.contacts?.description).toBeNull();
		expect([schemas.events?.shouldSyncDefault, schemas.campaigns?.shouldSyncDefault]).toEqual([
			false,
			true,
		]);
		expect([schemas.contacts?.supportsWebhooks, schemas.campaigns?.supportsWebhooks]).toEqual([
			true,
			false,
		]);
	});

	it("labels a catalog cursor by its field unless told otherwise (from the code)", () => {
		expect(incrementalField("updated_at")).toEqual({
			label: "updated_at",
			type: "datetime",
			field: "updated_at",
			field_type: "datetime",
		});
		expect(incrementalField("created", "integer", "created_at").label).toBe("created_at");
	});
});

describe("TestResolveMergeKeys", () => {
	it.each([
		["stored_wins_over_detection", ["order_id"], ["id"], ["id", "order_id"], ["order_id"]],
		["detection_when_nothing_stored", null, ["id"], ["id"], ["id"]],
		["id_is_the_last_resort", null, null, ["id", "name"], ["id"]],
		["id_matched_case_insensitively", null, null, ["ID", "NAME"], ["ID"]],
		["no_key_at_all", null, null, ["name"], null],
	] as [string, string[] | null, string[] | null, string[], string[] | null][])(
		"test_precedence %s",
		(_name, persisted, detected, columns, expected) => {
			expect(resolveMergeKeys(persisted, detected, columns)).toEqual(expected);
		},
	);

	it("falls back to the id column a SQL source introspected (from the code)", () => {
		expect(
			defaultPrimaryKeyFromColumns([
				["name", "text", true],
				["Id", "bigint", false],
			]),
		).toEqual(["Id"]);
		expect(defaultPrimaryKeyFromColumns([["name", "text", true]])).toBeNull();
	});
});

describe("TestShouldProbeForDuplicates", () => {
	it.each([
		["enforced_declared_key_is_already_unique", ["id"], ["id"], true, false],
		["unenforced_declared_key_proves_nothing", ["id"], ["id"], false, true],
		["customer_key_is_not_a_constraint", ["email"], ["id"], true, true],
		["id_guess_is_not_a_constraint", ["id"], null, true, true],
		["nothing_to_probe", null, ["id"], false, false],
	] as [string, string[] | null, string[] | null, boolean, boolean][])(
		"test_gate %s",
		(_name, mergeKeys, declaredKeys, constraintsEnforced, expected) => {
			expect(shouldProbeForDuplicates(mergeKeys, declaredKeys, constraintsEnforced)).toBe(expected);
		},
	);
});

describe("TestNeedsFullProbe", () => {
	it.each([
		["never_verified", ["id"], null, true],
		["verified_the_same_key", ["id"], ["id"], false],
		["verified_a_different_key", ["order_id"], ["id"], true],
		["verified_a_narrower_key", ["tenant", "id"], ["id"], true],
	] as [string, string[], string[] | null, boolean][])(
		"test_cadence %s",
		(_name, mergeKeys, verified, expected) => {
			expect(needsFullProbe(mergeKeys, verified)).toBe(expected);
		},
	);
});
