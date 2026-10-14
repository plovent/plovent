/**
 * A batch export, its runs and backfills, as PostHog's models hold them
 * (`products/batch_exports/backend/models/batch_export.py` and
 * `facade/enums.py` at `6e7cc9f`, MIT), for the destinations kept here:
 * S3 and S3-compatible storage, Cloudflare R2's included.
 */

import type { Compression, FileFormat, Model } from "./keys.ts";
import type { Interval } from "./interval.ts";

export type DestinationType = "AwsS3" | "S3Compatible";

/** An object storage destination's config, PostHog's `S3BatchExportInputs` and the base inputs: what a run takes. */
export interface S3Config {
	bucket_name: string;
	region: string;
	prefix: string;
	compression: Compression | null;
	file_format: FileFormat;
	max_file_size_mb: number | null;
	/** AWS only. */
	encryption?: "AES256" | "aws:kms" | null;
	kms_key_id?: string | null;
	/** S3-compatible only; the endpoint is its integration's. */
	use_virtual_style_addressing?: boolean;
	/** Whether Parquet files keep their codec in their names: never for an export made here. */
	legacy_parquet_extension?: boolean;
	include_events?: string[];
	exclude_events?: string[];
}

export interface Destination {
	type: DestinationType;
	/** What a run takes: the config given, the inputs' defaults for the rest. */
	config: S3Config;
	/** The config as given, each change merged in, as PostHog keeps it: what reads back. */
	given?: Record<string, unknown>;
	/** The integration holding its credentials: `aws-s3` for AWS, `s3-compatible` for the rest. */
	integration: number | null;
}

export interface BatchExport {
	id: string;
	name: string;
	model: Model;
	destination: Destination;
	interval: Interval;
	paused: boolean;
	deleted: boolean;
	/** Epoch ms. */
	created_at: number;
	last_updated_at: number;
	last_paused_at: number | null;
	start_at: number | null;
	end_at: number | null;
	/** PostHog's property filters: `event`, `person` or `sql`. */
	filters: unknown[] | null;
	timezone: string;
	/** Seconds from the default start: a day's hour, a week's day and hour. */
	interval_offset: number | null;
	created_by: string | null;
}

export const RUN_STATUSES = [
	"Starting",
	"Running",
	"Completed",
	"Failed",
	"FailedRetryable",
	"Cancelled",
] as const;
export type RunStatus = (typeof RUN_STATUSES)[number];

export interface Run {
	id: string;
	batch_export_id: string;
	status: RunStatus;
	records_completed: number | null;
	records_failed: number | null;
	bytes_exported: number | null;
	latest_error: string | null;
	/** Epoch ms; null for a backfill from the beginning of time. */
	data_interval_start: number | null;
	data_interval_end: number;
	records_total_count: number | null;
	backfill_id: string | null;
	created_at: number;
	finished_at: number | null;
	last_updated_at: number;
}

export interface Backfill {
	id: string;
	batch_export_id: string;
	status: "Starting" | "Running" | "Completed" | "Failed" | "FailedRetryable" | "Cancelled";
	start_at: number | null;
	end_at: number | null;
	total_records_count: number | null;
	adjusted_start_at: number | null;
	created_at: number;
	finished_at: number | null;
	last_updated_at: number;
}
