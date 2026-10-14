/**
 * What a project keeps of its imports, as PostHog's models keep it
 * (`products/warehouse_sources/backend/models/` at `6e7cc9f`, MIT): a source
 * of rows (`ExternalDataSource`), each of its tables to sync
 * (`ExternalDataSchema`), each sync (`ExternalDataJob`), and the table a
 * sync fills (`DataWarehouseTable`). Field names are PostHog's, so its API
 * reads them back as they are; times are epoch milliseconds.
 *
 * Where plovent's differ: a source's secret settings are sealed apart from
 * the rest of its `job_inputs`, with `ENCRYPTION_KEY`; and a synced table is
 * an Iceberg table in the deployment's own catalog, which plovent writes,
 * where PostHog's is a Delta table in its bucket.
 */

import type { SyncTypeConfig } from "./cursor.ts";
import type { JobStatus, SchemaStatus, SourceCreatedVia, SyncType } from "./types.ts";

/** The sources plovent syncs. */
export const SOURCE_TYPES = ["Stripe"] as const;
export type SourceType = (typeof SOURCE_TYPES)[number];

export interface WarehouseSource {
	/** A UUIDT, as PostHog's. */
	id: string;
	source_type: SourceType;
	/** The source's settings but its secret ones: what reads back. */
	job_inputs: Record<string, unknown>;
	/** Its secret settings, sealed, bound to the source's id; null with none. */
	sealed: string | null;
	/** The vendor API version its syncs pin, Stripe's `2024-09-30.acacia`. */
	api_version: string | null;
	prefix: string | null;
	description: string | null;
	created_via: SourceCreatedVia | null;
	created_by: string | null;
	created_at: number;
	updated_at: number;
	deleted: boolean;
	deleted_at: number | null;
	/** PostHog's own `status` column: `Running` once made or reloaded; what reads back when no schema says otherwise. */
	status?: string | null;
	/** Whether tables a refresh discovers start syncing themselves, those matching the patterns where given. */
	auto_sync_new_schemas?: boolean;
	auto_sync_schema_patterns?: string[] | null;
	/**
	 * Revenue analytics' settings for the source (PostHog's
	 * `ExternalDataSourceRevenueAnalyticsConfig`): whether its revenue views
	 * exist, and whether charges without an invoice count as revenue. Both
	 * true where unset, as PostHog makes them for a Stripe source.
	 */
	revenue_analytics_config?: RevenueAnalyticsSourceConfig;
	/**
	 * Its webhook (API.md §5.27), PostHog's `warehouse_source_webhook` hog
	 * function kept on the source: where Stripe sends it, the endpoint made for
	 * it, and its signing secrets, sealed. Absent until one is made.
	 */
	webhook?: SourceWebhook | null;
}

/** A source's webhook, as the imports object keeps it. */
export interface SourceWebhook {
	/** Where Stripe delivers: `${PUBLIC_URL}/v0/webhooks/stripe/{source_id}`. */
	url: string;
	/** The Stripe endpoint made for it, `we_…`; null for one set up by hand, or not made. */
	endpoint_id: string | null;
	/**
	 * `[{secret, added_at, expires_at}]`, sealed with `ENCRYPTION_KEY` to
	 * `webhookSealedFor(source id)`; null before a secret is known.
	 */
	sealed_secrets: string | null;
	/** Endpoints asked of Stripe, which names its idempotency key (`plovent-webhook-{source}-{n}`). */
	attempts: number;
	created_at: number;
	updated_at: number;
}

/** What a source's webhook signing secrets are sealed to, with `ENCRYPTION_KEY`. */
export const webhookSealedFor = (sourceId: string) => `warehouse-webhook:${sourceId}`;

/** A source's revenue analytics settings, as PostHog keeps them. */
export interface RevenueAnalyticsSourceConfig {
	enabled: boolean;
	include_invoiceless_charges: boolean;
}

/** A source's revenue analytics settings, PostHog's defaults where it has none: on, for Stripe. */
export function revenueConfigOf(source: WarehouseSource): RevenueAnalyticsSourceConfig {
	return {
		enabled: source.revenue_analytics_config?.enabled ?? source.source_type === "Stripe",
		include_invoiceless_charges:
			source.revenue_analytics_config?.include_invoiceless_charges ?? true,
	};
}

export interface WarehouseSchema {
	id: string;
	source_id: string;
	/** The source's name for the table: Stripe's endpoint, `Charge`. */
	name: string;
	label: string | null;
	description: string | null;
	/** The table its syncs fill, once one has. */
	table_id: string | null;
	should_sync: boolean;
	/** Set where plovent turned the schema off after an error retrying cannot mend. */
	auto_disabled_at: number | null;
	latest_error: string | null;
	status: SchemaStatus | null;
	/** When the last sync that completed began. */
	last_synced_at: number | null;
	sync_type: SyncType | null;
	sync_type_config: SyncTypeConfig;
	/** Seconds between syncs: six hours unless said. */
	sync_frequency_interval: number;
	/** `HH:MM:SS` UTC the syncs are anchored to, or null for PostHog's jitter. */
	sync_time_of_day: string | null;
	full_refresh_interval_days: number | null;
	next_full_refresh_at: number | null;
	full_refresh_time_of_day: string | null;
	initial_sync_complete: boolean;
	enabled_columns: string[] | null;
	row_filters: unknown[] | null;
	/** The vendor API version this table syncs at in place of its source's, where the user set one. */
	api_version?: string | null;
	created_at: number;
	updated_at: number;
	deleted: boolean;
	deleted_at: number | null;
}

export interface WarehouseJob {
	id: string;
	source_id: string;
	schema_id: string;
	status: JobStatus;
	rows_synced: number;
	latest_error: string | null;
	/** The Workflow instance that runs it. */
	workflow_id: string | null;
	billable: boolean;
	created_by: string | null;
	created_at: number;
	finished_at: number | null;
	/** Whether the job resets its table (`reset_pipeline`, or the scheduled full refresh); decided once, when it begins. */
	reset?: boolean;
	/** Whether the job drains a webhook table's pending objects (`drain.ts`) rather than reads its list; decided when it is made. */
	drain?: boolean;
}

/** A column as a table describes it: its HogQL type, as PostHog's `columns` do, and its Iceberg type. */
export interface WarehouseColumn {
	hogql: string;
	iceberg: string;
	valid: boolean;
}

export interface WarehouseTable {
	id: string;
	/** The name SQL reads it by: `stripe_charge`, `prod_stripe_charge`. */
	name: string;
	/** Where it lives: an Iceberg table of the deployment's catalog. */
	namespace: string;
	table: string;
	external_data_source_id: string | null;
	columns: Record<string, WarehouseColumn>;
	column_order: string[];
	row_count: number | null;
	/**
	 * A Stripe Invoice table's lines, a row for each month of each line
	 * (`revenue-lines.ts`): the Iceberg table, in the same namespace, that
	 * revenue analytics reads. Absent for every other table.
	 */
	revenue_lines?: string | null;
	created_via: string | null;
	created_by: string | null;
	created_at: number;
	updated_at: number;
	deleted: boolean;
	deleted_at: number | null;
}

/** The namespace synced tables are made in. */
export const WAREHOUSE_NAMESPACE = "warehouse";

/** What a source's secret settings are sealed to, with `ENCRYPTION_KEY`: the source, by id. */
export const sealedFor = (sourceId: string) => `warehouse-source:${sourceId}`;
