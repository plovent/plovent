/** A source and a schema as the object keeps them, for tests. */

import type { WarehouseSchema, WarehouseSource } from "./records.ts";

const at = (iso: string) => Date.parse(iso);

export function source(overrides: Partial<WarehouseSource> = {}): WarehouseSource {
	return {
		id: "src-1",
		source_type: "Stripe",
		job_inputs: { stripe_account_id: null },
		sealed: null,
		api_version: "2024-09-30.acacia",
		prefix: null,
		description: null,
		created_via: "api",
		created_by: "admin",
		created_at: at("2026-10-01T00:00:00Z"),
		updated_at: at("2026-10-01T00:00:00Z"),
		deleted: false,
		deleted_at: null,
		...overrides,
	};
}

export function schema(overrides: Partial<WarehouseSchema> = {}): WarehouseSchema {
	return {
		id: "sch-1",
		source_id: "src-1",
		name: "Charge",
		label: null,
		description: null,
		table_id: null,
		should_sync: true,
		auto_disabled_at: null,
		latest_error: null,
		status: null,
		last_synced_at: null,
		sync_type: "append",
		sync_type_config: { incremental_field: "created", incremental_field_type: "integer" },
		sync_frequency_interval: 6 * 3600,
		sync_time_of_day: "01:00:00",
		full_refresh_interval_days: null,
		next_full_refresh_at: null,
		full_refresh_time_of_day: null,
		initial_sync_complete: false,
		enabled_columns: null,
		row_filters: null,
		created_at: at("2026-10-01T00:00:00Z"),
		updated_at: at("2026-10-01T00:00:00Z"),
		deleted: false,
		deleted_at: null,
		...overrides,
	};
}
