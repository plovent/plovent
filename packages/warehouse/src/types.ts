/**
 * The vocabulary of PostHog's warehouse imports, value for value
 * (`products/warehouse_sources/backend/facade/types.py` at `6e7cc9f`, MIT):
 * the strings a schema's sync type, its cursor's field type and the
 * statuses carry in PostHog's API, so plovent's carry the same.
 */

/** How a table syncs (`ExternalDataSchemaSyncType`). */
export const SYNC_TYPES = [
	"full_refresh",
	"incremental",
	"append",
	"webhook",
	"cdc",
	"xmin",
] as const;
export type SyncType = (typeof SYNC_TYPES)[number];

/** The type of a cursor column (`IncrementalFieldType`): `objectid` is MongoDB's, `xid` Postgres's `xmin`. */
export const INCREMENTAL_FIELD_TYPES = [
	"integer",
	"numeric",
	"datetime",
	"date",
	"timestamp",
	"objectid",
	"xid",
] as const;
export type IncrementalFieldType = (typeof INCREMENTAL_FIELD_TYPES)[number];

/** A column a table can sync incrementally on, as discovery offers it (`IncrementalField`). */
export interface IncrementalField {
	/** Shown in the UI; Stripe's `created` is labelled `created_at`. */
	label: string;
	/** The type shown in the UI. */
	type: IncrementalFieldType;
	/** The column read. */
	field: string;
	/** The column's own type, which the cursor follows. */
	field_type: IncrementalFieldType;
	nullable?: boolean;
	/** Whether the column leads an index; absent counts as indexed. */
	is_indexed?: boolean;
}

/** `ExternalDataSchemaStatus`. */
export const SCHEMA_STATUSES = [
	"Running",
	"Paused",
	"Failed",
	"Completed",
	"BillingLimitReached",
	"BillingLimitTooLow",
] as const;
export type SchemaStatus = (typeof SCHEMA_STATUSES)[number];

/** `ExternalDataJobStatus`: a schema's, but for `Paused`. */
export const JOB_STATUSES = [
	"Running",
	"Failed",
	"Completed",
	"BillingLimitReached",
	"BillingLimitTooLow",
] as const;
export type JobStatus = (typeof JOB_STATUSES)[number];

/** Why an incremental sync cannot merge on its key (`IncrementalSyncBlockedReason`). */
export const INCREMENTAL_SYNC_BLOCKED_REASONS = [
	"missing_primary_key",
	"duplicate_primary_key",
] as const;
export type IncrementalSyncBlockedReason = (typeof INCREMENTAL_SYNC_BLOCKED_REASONS)[number];

/** `ExternalDataSourceAccessMethod`: `direct` sources are queried live and never sync. */
export const ACCESS_METHODS = ["warehouse", "direct"] as const;
export type AccessMethod = (typeof ACCESS_METHODS)[number];

/** `ExternalDataSourceCreatedVia`. */
export const SOURCE_CREATED_VIA = ["web", "api", "mcp", "wizard", "self_driving"] as const;
export type SourceCreatedVia = (typeof SOURCE_CREATED_VIA)[number];

/** `DataWarehouseTableFormat`; `JSONEachRow` is labelled JSON. Synced tables are `DeltaS3Wrapper`. */
export const TABLE_FORMATS = [
	"CSV",
	"CSVWithNames",
	"Parquet",
	"JSONEachRow",
	"Delta",
	"DeltaS3Wrapper",
] as const;
export type TableFormat = (typeof TABLE_FORMATS)[number];
