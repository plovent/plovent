/**
 * The names a synced table goes by, as PostHog gives them: the table's name
 * (`temporal/data_imports/pipelines/helpers.py`, `build_table_name` and
 * `resolve_table_and_folder_names`), its storage folder
 * (`models/external_data_schema.py`, `folder_path` and the pinned
 * `s3_folder_name`), the dotted key HogQL also answers to
 * (`posthog/hogql/database/database.py`, `get_data_warehouse_table_name`)
 * and the names a dotted key is looked up by (`models/util.py`,
 * `get_view_or_table_by_name`), at `6e7cc9f`, MIT.
 *
 * Two normalizations on purpose: the folder is snake_cased
 * (`BalanceTransaction` → `balance_transaction`) and the table name only
 * lower-cased (`stripe_balancetransaction`), so existing tables keep their
 * names.
 */

import { normalizeIdentifier, pythonStrip } from "./naming.ts";
import type { AccessMethod } from "./types.ts";

export interface NamedSource {
	/** PostHog's camel-case type, `Stripe` or `Postgres`. */
	sourceType: string;
	prefix: string | null;
}

/**
 * The table's name: the prefix as written, the source type and the schema,
 * lower-cased (`build_table_name`). A dot would read as `<table>.<column>`
 * and a slash is no identifier at all, so they become `__` and `_`. The
 * prefix is not separated: `prod_` names `prod_stripe_charge`, `prod`
 * names `prodstripe_charge`.
 */
export function buildTableName(source: NamedSource, schemaName: string): string {
	const safe = schemaName.replaceAll("/", "_").replaceAll(".", "__");
	return `${source.prefix ?? ""}${source.sourceType}_${safe}`.toLowerCase();
}

/**
 * A schema's storage folder and the name its table is built from
 * (`resolve_table_and_folder_names`). A row whose folder was pinned to
 * another name, as multi-schema migration did (`public.users` kept in
 * `users`), names its table after the folder.
 */
export function resolveTableAndFolderNames(
	schemaName: string,
	resolvedS3FolderName: string | null,
): { tableStorageName: string; folderName: string } {
	const folderName = normalizeIdentifier(resolvedS3FolderName || schemaName);
	const pinned = folderName !== normalizeIdentifier(schemaName);
	return { tableStorageName: pinned ? folderName : schemaName, folderName };
}

/** The folder holding a schema's tables: `team_{team}_{source type}_{schema id}`, lower-cased, `-` as `_`. */
export function folderPath(teamId: number, sourceType: string, schemaId: string): string {
	return `team_${teamId}_${sourceType}_${schemaId}`.toLowerCase().replaceAll("-", "_");
}

/**
 * The schema's pinned folder: its `s3_folder_name`, else the legacy
 * `dwh_storage_key` rows written before that column, else none
 * (`resolved_s3_folder_name`).
 */
export function resolvedS3FolderName(
	s3FolderName: string | null,
	syncTypeConfig: Readonly<Record<string, unknown>> | null,
): string | null {
	if (s3FolderName) return s3FolderName;
	const legacy = syncTypeConfig?.dwh_storage_key;
	return typeof legacy === "string" && legacy !== "" ? legacy : null;
}

/**
 * The folder a schema is saved with: an empty one is filled in with the
 * normalized pinned folder or name, once, and never overwritten
 * (`ExternalDataSchema.save`).
 */
export function s3FolderNameOnSave(
	name: string,
	s3FolderName: string | null,
	syncTypeConfig: Readonly<Record<string, unknown>> | null,
): string | null {
	if (s3FolderName || !name || pythonStrip(name) === "") return s3FolderName;
	return normalizeIdentifier(resolvedS3FolderName(null, syncTypeConfig) || name);
}

export interface KeyedSource extends NamedSource {
	id: string;
	accessMethod?: AccessMethod;
}

/**
 * The dotted key HogQL also reads a synced table by: the source type, the
 * prefix without its underscores, then the table's name with the source's
 * own prefix taken off (`get_data_warehouse_table_name`): `stripe.charge`,
 * `stripe.prod.charge`. A self-managed table, or one queried live, keeps its
 * name.
 */
export function hogqlTableKey(source: KeyedSource | null, tableName: string): string {
	if (source === null || source.accessMethod === "direct") return tableName;
	const sourceType = source.sourceType.toLowerCase();
	const prefix = stripUnderscores(source.prefix ?? "").toLowerCase();
	const stripped = stripSourcePrefix(source, tableName);
	return (
		prefix ? `${sourceType}.${prefix}.${stripped}` : `${sourceType}.${stripped}`
	).toLowerCase();
}

/**
 * A table's name without the prefix its source gives it, whichever of the
 * shapes PostHog has used (`_strip_external_source_prefix`): the first
 * that matches, case-insensitively, is taken off.
 */
export function stripSourcePrefix(source: KeyedSource, tableName: string): string {
	const sourceType = source.sourceType.toLowerCase();
	const rawPrefix = (source.prefix ?? "").toLowerCase();
	const prefix = stripUnderscores(rawPrefix);
	const known = [
		`${sourceType}_${source.id.replaceAll("-", "").toLowerCase()}_`,
		rawPrefix ? `${rawPrefix}${sourceType}_` : null,
		prefix ? `${prefix}_${sourceType}_` : null,
		prefix ? `${prefix}${sourceType}_` : null,
		`${sourceType}_`,
	];
	for (const candidate of known) {
		if (candidate && tableName.toLowerCase().startsWith(candidate)) {
			return [...tableName].slice([...candidate].length).join("");
		}
	}
	return tableName;
}

/**
 * A synced table's name with its source's prefix sliced off, as its curated
 * fields are looked up (`DataWarehouseTable.table_name_without_prefix`):
 * `prod_stripe_charge` with prefix `prod_` is `stripe_charge`. It slices
 * whether or not the name starts with the prefix, as PostHog does.
 */
export function tableNameWithoutPrefix(tableName: string, prefix: string | null): string {
	return [...tableName].slice([...(prefix ?? "")].length).join("");
}

/**
 * The table names a dotted name is looked up by (`get_view_or_table_by_name`):
 * `a.b` is `a_b`; `a.b.c` is `b_a_c` or `ba_c`, the prefix written with or
 * without its underscore; anything else is itself.
 */
export function tableNamesForDottedName(name: string): string[] {
	if (!name.includes(".")) return [name];
	const chain = name.split(".");
	const [a, b, c] = chain;
	if (chain.length === 2) return [`${a}_${b}`];
	if (chain.length === 3) return [`${b}_${a}_${c}`, `${b}${a}_${c}`];
	return [name];
}

function stripUnderscores(text: string): string {
	return text.replace(/^_+|_+$/g, "");
}
