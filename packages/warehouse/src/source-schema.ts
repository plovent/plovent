/**
 * A source's tables as discovery describes them, the settings a table
 * starts with, and the key an incremental sync merges on, as PostHog
 * decides them (`products/warehouse_sources/backend/temporal/data_imports/
 * sources/common/schema.py`, `common/primary_keys.py` and
 * `common/sql/base.py`, `_default_primary_key_from_columns`, at `6e7cc9f`,
 * MIT).
 */

import type { IncrementalField, IncrementalFieldType, SyncType } from "./types.ts";

/** One table a source offers (`SourceSchema`); absent fields take PostHog's defaults. */
export interface SourceSchema {
	name: string;
	supportsIncremental: boolean;
	supportsAppend: boolean;
	incrementalFields?: IncrementalField[];
	rowCount?: number | null;
	supportsWebhooks?: boolean;
	/** Syncs by webhook only: no list API (Stripe's `Discount`), or polling would destroy history. */
	webhookOnly?: boolean;
	supportsCdc?: boolean;
	supportsXmin?: boolean;
	/** `(name, type, nullable)`, for sources that introspect. */
	columns?: [string, string, boolean][];
	foreignKeys?: [string, string, string][];
	description?: string | null;
	sourceCatalog?: string | null;
	sourceSchema?: string | null;
	sourceTableName?: string | null;
	/** Default true; false for tables needing grants that creating the source didn't check. */
	shouldSyncDefault?: boolean;
	label?: string | null;
	detectedPrimaryKeys?: string[] | null;
	rlsWarning?: string | null;
	/** The overlap re-read by default, for sources that restate recent rows. */
	defaultIncrementalLookbackSeconds?: number | null;
	schemaMetadata?: Record<string, unknown> | null;
}

/** A table's entry in a create request's `schemas`, as defaults fill it. */
export interface DefaultSchema {
	name: string;
	should_sync: boolean;
	sync_type?: Extract<SyncType, "full_refresh" | "incremental" | "append">;
	incremental_field?: string;
	incremental_field_type?: string;
	incremental_field_lookback_seconds?: number;
	primary_key_columns?: string[];
}

/**
 * Cursor columns, best first: one that moves on every write catches
 * updates that a creation time misses (`_INCREMENTAL_FIELD_PREFERENCE`).
 */
export const INCREMENTAL_FIELD_PREFERENCE = [
	"updated_at",
	"updatedat",
	"modified_at",
	"modifiedat",
	"last_modified",
	"updated",
	"modified",
	"created_at",
	"createdat",
	"created",
] as const;

function preference(field: IncrementalField): number {
	const index = (INCREMENTAL_FIELD_PREFERENCE as readonly string[]).indexOf(
		(field.field || "").toLowerCase(),
	);
	return index === -1 ? INCREMENTAL_FIELD_PREFERENCE.length : index;
}

/** Candidate cursors, preferred ones first, the rest in their order (`rank_incremental_fields`). */
export function rankIncrementalFields(fields: readonly IncrementalField[]): IncrementalField[] {
	return [...fields].sort((a, b) => preference(a) - preference(b));
}

/** The cursor defaults pick: the most preferred name, case-insensitively, else the first (`_select_incremental_field`). */
export function selectIncrementalField(
	fields: readonly IncrementalField[],
): IncrementalField | null {
	const candidates = fields.filter((field) => field.field);
	// A later field of the same lower-cased name replaces an earlier one, as in a dict.
	const byName = new Map(candidates.map((field) => [field.field.toLowerCase(), field]));
	for (const name of INCREMENTAL_FIELD_PREFERENCE) {
		const field = byName.get(name);
		if (field) return field;
	}
	return candidates[0] ?? null;
}

/**
 * A discovered table's default settings (`build_default_sync_settings`):
 * incremental when the source supports it and the table has a cursor, else
 * append, else full refresh; never CDC or webhook, which need setup.
 */
export function buildDefaultSyncSettings(
	schema: SourceSchema,
): Omit<DefaultSchema, "name" | "should_sync"> {
	const chosen = selectIncrementalField(schema.incrementalFields ?? []);
	const syncType =
		schema.supportsIncremental && chosen
			? "incremental"
			: schema.supportsAppend && chosen
				? "append"
				: "full_refresh";
	const settings: Omit<DefaultSchema, "name" | "should_sync"> = { sync_type: syncType };
	if (syncType !== "full_refresh" && chosen) {
		settings.incremental_field = chosen.field;
		settings.incremental_field_type = chosen.field_type || chosen.type;
	}
	if (syncType === "incremental" && schema.defaultIncrementalLookbackSeconds != null) {
		settings.incremental_field_lookback_seconds = schema.defaultIncrementalLookbackSeconds;
	}
	if (schema.detectedPrimaryKeys && schema.detectedPrimaryKeys.length > 0) {
		settings.primary_key_columns = schema.detectedPrimaryKeys;
	}
	return settings;
}

/**
 * The `schemas` a source is created with when none are given
 * (`build_default_schemas`): every table on, with its defaults, but for
 * webhook-only tables (their webhook needs the source to exist), tables off
 * by default, and tables the credentials can't read, which `permissionErrors`
 * names with a reason.
 */
export function buildDefaultSchemas(
	schemas: readonly SourceSchema[],
	permissionErrors: Readonly<Record<string, string | null>> = {},
): DefaultSchema[] {
	const denied = new Set(
		Object.entries(permissionErrors)
			.filter(([, reason]) => reason)
			.map(([name]) => name),
	);
	return schemas.map((schema) =>
		schema.webhookOnly || schema.shouldSyncDefault === false || denied.has(schema.name)
			? { name: schema.name, should_sync: false }
			: { name: schema.name, should_sync: true, ...buildDefaultSyncSettings(schema) },
	);
}

/** An endpoint catalog's cursor, labelled by its field unless told otherwise (`incremental_field`). */
export function incrementalField(
	field: string,
	fieldType: IncrementalFieldType = "datetime",
	label?: string | null,
): IncrementalField {
	return { label: label || field, type: fieldType, field, field_type: fieldType };
}

export interface EndpointSchemaOptions {
	/** Endpoints that append but don't merge. */
	appendOnly?: readonly string[];
	/** Endpoints that merge but don't append. */
	mergeOnly?: readonly string[];
	descriptions?: Readonly<Record<string, string>>;
	shouldSyncDefault?: Readonly<Record<string, boolean>>;
	supportsWebhooks?: readonly string[];
}

/**
 * The schemas of a source with a fixed endpoint catalog
 * (`build_endpoint_schemas`): an endpoint with cursor fields syncs
 * incrementally and by append unless told otherwise; `names`, when given,
 * keeps those endpoints, in catalog order.
 */
export function buildEndpointSchemas(
	endpoints: readonly string[],
	incrementalFields: Readonly<Record<string, IncrementalField[]>>,
	names: readonly string[] | null = null,
	options: EndpointSchemaOptions = {},
): SourceSchema[] {
	const schemas = endpoints.map((name): SourceSchema => {
		const fields = incrementalFields[name] ?? [];
		const hasIncremental = fields.length > 0;
		return {
			name,
			supportsIncremental: hasIncremental && !(options.appendOnly ?? []).includes(name),
			supportsAppend: hasIncremental && !(options.mergeOnly ?? []).includes(name),
			incrementalFields: fields,
			description: options.descriptions?.[name] ?? null,
			shouldSyncDefault: options.shouldSyncDefault?.[name] ?? true,
			supportsWebhooks: (options.supportsWebhooks ?? []).includes(name),
		};
	});
	return names === null ? schemas : schemas.filter((schema) => names.includes(schema.name));
}

/**
 * The key an incremental merge matches rows on (`resolve_merge_keys`): the
 * stored one (a customer's choice, or an earlier detection), else the one
 * detected now, else an `id` column, found case-insensitively and returned
 * as the table spells it; else none.
 */
export function resolveMergeKeys(
	persistedKeys: readonly string[] | null,
	detectedKeys: readonly string[] | null,
	availableColumns: Iterable<string>,
): string[] | null {
	if (persistedKeys && persistedKeys.length > 0) return [...persistedKeys];
	if (detectedKeys && detectedKeys.length > 0) return [...detectedKeys];
	for (const name of availableColumns) if (name.toLowerCase() === "id") return [name];
	return null;
}

/**
 * Whether the merge key must still be proven unique against the source
 * (`should_probe_for_duplicates`): only a constraint the engine enforces
 * needs no probe.
 */
export function shouldProbeForDuplicates(
	mergeKeys: readonly string[] | null,
	declaredKeys: readonly string[] | null,
	constraintsEnforced: boolean,
): boolean {
	if (!mergeKeys || mergeKeys.length === 0) return false;
	if (!constraintsEnforced || !declaredKeys || declaredKeys.length === 0) return true;
	return !sameKeys(mergeKeys, declaredKeys);
}

/**
 * Whether this run must probe the whole table rather than the rows it reads
 * (`needs_full_probe`): a key is proven once, and again when it changes.
 */
export function needsFullProbe(
	mergeKeys: readonly string[],
	verifiedKeys: readonly string[] | null,
): boolean {
	return !sameKeys(mergeKeys, verifiedKeys ?? []);
}

/** The `id` column SQL discovery falls back to when no key was detected (`_default_primary_key_from_columns`). */
export function defaultPrimaryKeyFromColumns(
	columns: readonly (readonly [string, string, boolean])[],
): string[] | null {
	const id = columns.find(([name]) => name.toLowerCase() === "id");
	return id ? [id[0]] : null;
}

function sameKeys(a: readonly string[], b: readonly string[]): boolean {
	return a.length === b.length && a.every((key, index) => key === b[index]);
}
