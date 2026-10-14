/**
 * PostHog's data warehouse imports (API.md §5.27): a source of rows — Stripe,
 * for now — the tables it offers (its schemas), and their syncs, kept in the
 * project's imports object (`@plovent/warehouse`) and checked as PostHog's
 * views check them, in their words
 * (`products/warehouse_sources/backend/presentation/views/` at `6e7cc9f`,
 * MIT: `external_data_source/source_setup.py`, `schema_operations.py`,
 * `job_runs.py`, `helpers.py`, and `external_data_schema.py`).
 *
 * A source's settings are PostHog's `job_inputs`, shaped as its form shapes
 * them (`{"auth_method": {"selection": "api_key", "stripe_secret_key": …}}`).
 * Its secret ones (`secretFieldNames`) are sealed apart with
 * `ENCRYPTION_KEY`, bound to the source, as `{name: value}`; the rest are
 * kept and read back, PostHog's way, stripped of anything its form does not
 * declare. Whether credentials work is asked of `validate`, which the
 * Worker gives the real check, and tests a stand-in, as PostHog's tests patch
 * `validate_credentials`.
 *
 * There is no Temporal: a schema's schedule is the imports object's, made
 * again whenever the schema is saved, and a sync is a Workflow the object
 * starts. Where PostHog creates a schedule and triggers it at once — a new
 * source's tables, a table turned on that never synced — the object is asked
 * to run it now.
 */

import type { SecretBox } from "@plovent/secrets";
import type { WarehouseTableRef } from "@plovent/sql";
import {
	buildDefaultSchemas,
	curatedColumnNames,
	hogqlTableKey,
	INCREMENTAL_FIELD_TYPES,
	incrementalSyncBlockedReason,
	isStripeWebhookTable,
	liveWebhookSecrets,
	openWebhookSecrets,
	pythonStrip,
	resetSyncTypeConfig,
	restartFullRefreshClock,
	revenueConfigOf,
	SCHEMA_DELETED_JOB_ERROR,
	sealedFor,
	secondsToSyncFrequency,
	secretFieldNames,
	serializeCursorValue,
	type SourceField,
	type SourceSchema,
	type SourceType,
	sourcePrefixClash,
	type StoredCursor,
	STRIPE_API_KEYS_URL,
	STRIPE_API_VERSION,
	STRIPE_NON_RETRYABLE_ERRORS,
	STRIPE_SOURCE_FIELDS,
	STRIPE_SUGGESTED_TABLES,
	STRIPE_WEBHOOK_FIELDS,
	stripeSchemas,
	stripeWebhookRefusal,
	SYNC_TYPES,
	SYNC_DISABLED_JOB_ERROR,
	syncFrequencyToSeconds,
	type SyncType,
	type SyncTypeConfig,
	tableNameWithoutPrefix,
	updateFullRefresh,
	validateSourcePrefix,
	validateSyncFrequency,
	type WarehouseClient,
	type WarehouseJob,
	type WarehouseSchema,
	type WarehouseSource,
	type WarehouseTable,
	WEBHOOK_SYNC_FREQUENCY_SECONDS,
} from "@plovent/warehouse";
import { ApiError, invalid, json, notFound } from "./errors.ts";
import {
	credentialsFromConfig,
	keepSource,
	webhookForDeletedSource,
	webhookForNewSource,
	webhookForSwitch,
} from "./webhooks.ts";

/** What a credentials check answers: PostHog's `(valid, message)`. */
export type CredentialsCheck = { ok: true } | { ok: false; message: string };

/** What the imports' operations need. */
export interface WarehouseDeps {
	/** The project's imports object. */
	store: WarehouseClient;
	/** What seals a source's secret settings; null where `ENCRYPTION_KEY` is not set. */
	box: SecretBox | null;
	/**
	 * Whether a source's settings reach it (`validate_credentials`): the
	 * whole config, its secrets in place, shaped as PostHog's form shapes it;
	 * with a table's name, whether that table can be read too. A check that
	 * throws is answered as PostHog answers one that raised.
	 */
	validate(
		sourceType: SourceType,
		config: Record<string, unknown>,
		schemaName?: string,
	): Promise<CredentialsCheck>;
	/** The tables a source offers (`get_schemas`), only `names` where given: Stripe's fixed catalog unless said. */
	listSchemas?(
		sourceType: SourceType,
		config: Record<string, unknown>,
		names?: readonly string[],
	): Promise<SourceSchema[]>;
	/** Why the credentials cannot read each table, null where they can (`get_endpoint_permissions`); unchecked unless said. */
	permissions?(
		sourceType: SourceType,
		config: Record<string, unknown>,
		names: readonly string[],
	): Promise<Record<string, string | null>>;
	/**
	 * A synced table's highest value in a column (`get_max_value_for_column`),
	 * which a cursor moved to it starts from. Unknown unless said, which
	 * resyncs a table whose cursor column changes, as PostHog does when it
	 * cannot read one.
	 */
	columnMax?(table: WarehouseTable, column: string): Promise<StoredCursor>;
	/**
	 * A synced table's data gone from the catalog — its Iceberg table
	 * dropped, files and all — as PostHog deletes a schema's folder
	 * (`delete_table`) and a deleted source's. Kept until the next sync
	 * replaces it unless said.
	 */
	dropTable?(table: WarehouseTable): Promise<void>;
	/**
	 * What reaches Stripe's API for a source's webhook endpoint: made,
	 * read, reconciled and deleted (`webhooks.ts`). Without it, no webhook
	 * is made here.
	 */
	stripeFetch?: typeof fetch;
}

/**
 * The project's synced tables as SQL reads them (§5.27): by name, and by
 * the dotted key HogQL reads each by (`stripe.charge`), over its Iceberg
 * table, its columns in their order.
 */
export async function sqlTables(deps: WarehouseDeps | undefined): Promise<WarehouseTableRef[]> {
	if (!deps) return [];
	const [tables, sources] = await Promise.all([deps.store.tables(), deps.store.sources()]);
	const byId = new Map(sources.map((source) => [source.id, source]));
	return tables
		.filter((table) => !table.deleted)
		.map((table) => {
			const source = table.external_data_source_id
				? byId.get(table.external_data_source_id)
				: undefined;
			const key = source
				? hogqlTableKey(
						{
							id: source.id,
							sourceType: source.source_type,
							prefix: source.prefix,
							accessMethod: "warehouse",
						},
						table.name,
					)
				: null;
			return {
				name: table.name,
				keys: key && key !== table.name ? [key] : [],
				location: `${table.namespace}.${table.table}`,
				columns: table.column_order,
			};
		});
}

/** Who asks, and when. */
export interface WarehouseCaller {
	/** The token's id: what `created_by` reads. */
	by: string;
	now: number;
	/** A new id, time-ordered as PostHog's are. */
	newId: () => string;
	/** PostHog's `user_access_level`: `manager` for a token that may change imports, `viewer` for one that may only read them. */
	level: "manager" | "viewer";
	/** The deployment's address, `PUBLIC_URL`, which a source's webhook is delivered to: HTTPS, or no webhook is made. */
	publicUrl?: string | null;
	/** The project's id, which its webhooks' URLs name, where the deployment has several (API.md §3.2). */
	project?: string | null;
}

// ---- PostHog's words -------------------------------------------------------

/** `INVALID_CREDENTIALS_FALLBACK_MESSAGE`. */
export const INVALID_CREDENTIALS_FALLBACK_MESSAGE =
	"We couldn't validate those credentials. Check they're correct and have the required access, then try again.";
/** `REFRESH_SCHEMAS_FALLBACK_ERROR_MESSAGE`. */
export const REFRESH_SCHEMAS_FALLBACK_ERROR_MESSAGE = "Could not fetch schemas from source.";

/** `REFRESH_SCHEMAS_EXPECTED_ERROR_MESSAGES`, in its order: what a discovery failure is told as. */
const DISCOVERY_ERROR_MESSAGES: readonly (readonly [string, string])[] = [
	["timeout", "Connection timed out while fetching schemas from the source."],
	["timed out", "Connection timed out while fetching schemas from the source."],
	[
		"connection refused",
		"Could not connect to the source. Check the host, port, and network access.",
	],
	[
		"could not connect",
		"Could not connect to the source. Check the host, port, and network access.",
	],
	["could not translate host name", "Could not resolve the source host."],
	["name or service not known", "Could not resolve the source host."],
	["network is unreachable", "Could not reach the source network."],
	["no route to host", "Could not reach the source host."],
	["access denied", "Could not authenticate with the source. Check the connection credentials."],
	[
		"authentication failed",
		"Could not authenticate with the source. Check the connection credentials.",
	],
	[
		"password authentication failed",
		"Could not authenticate with the source. Check the connection credentials.",
	],
	["unauthorized", "Could not authenticate with the source. Check the connection credentials."],
	["forbidden", "The source credentials do not have permission to fetch schemas."],
	["ssl/tls connection is required", "SSL/TLS is required to connect to the source."],
	[
		"could not establish session to ssh gateway",
		"Could not establish an SSH tunnel to the source.",
	],
	[
		"database host not allowed",
		"PostHog rejected this source's database host because it either couldn't be resolved, or resolves to a private/internal address. Check the host is spelled correctly and reachable from the public internet, then re-enable the sync.",
	],
	[
		"temporary failure resolving",
		"Could not resolve the source host right now. Try again in a moment.",
	],
];

const ACCESS_METHOD_IMMUTABLE = "Access method cannot be changed. Create a new source instead.";
const SCHEMAS_NOT_A_LIST = "The 'schemas' field must be a list of the tables to sync.";
const SCHEMAS_NOT_IN_SOURCE = "Schemas given do not exist in source";
const INCREMENTAL_FIELD_MISSING = "Incremental schemas given do not have an incremental field set";
const INCREMENTAL_TYPE_MISSING =
	"Incremental schemas given do not have an incremental field type set";
const NEVER_SYNCS_WITHOUT_TYPE = "Sync type must be set up first before enabling schema";
const COLUMN_SELECTION_UNSUPPORTED = "Column selection is not supported for this source type.";
const ROW_FILTERS_UNSUPPORTED = "Row filters are not supported for this source type.";
const PRIMARY_KEY_FROZEN =
	"Primary key cannot be changed after data has been synced. Delete the synced data first, then change the primary key.";
const CONNECTION_HOST_CHANGED =
	"Changing the connection host requires re-entering your credentials.";
const NO_RUNNING_SYNC = "No running sync to cancel.";
const STALE_RUNNING_CORRECTED = "No sync was running. The sync status has been updated.";
const SYNC_ALREADY_FINISHED = "The sync already finished.";
const SYNC_NOT_STARTED = "Couldn't start the sync. Try again in a few minutes.";
const TIMESTAMPS_REFUSED = "after and before must be ISO 8601 timestamps.";
const LOOKBACK_LIMIT = 5_184_000;

/** The 60-day lookback bound's message at creation, which names the table. */
const lookbackRefused = (name: string) =>
	`incremental_field_lookback_seconds must be an integer between 0 and 5184000 (60 days) for schema '${name}'.`;

// ---- plovent's own refusals -----------------------------------------------

/** Every source type but Stripe, refused by name. */
const sourceTypeRefused = (type: unknown) =>
	`${pythonText(type)} sources are not supported here: only Stripe is.`;
const DIRECT_QUERY_REFUSED =
	"Direct query is not supported here: a source's tables are synced into the warehouse.";
const DESTINATIONS_REFUSED =
	"Destinations are not supported here: a source's tables sync into the project's warehouse.";

const keyMissing = () =>
	new ApiError(501, {
		type: "server_error",
		code: "not_configured",
		detail:
			"a source's credentials need the ENCRYPTION_KEY secret: 32 random bytes in base64, `wrangler secret put ENCRYPTION_KEY`",
	});

const noSource = (id: string) => notFound(`there is no external data source with the id ${id}`);
const noSchema = (id: string) => notFound(`there is no external data schema with the id ${id}`);

// ---- DRF's field checks, in its words ----------------------------------------

type Json = Record<string, unknown>;

const isRecord = (value: unknown): value is Json =>
	value !== null && typeof value === "object" && !Array.isArray(value);

/** A JSON value's type, as Python names it. */
function pythonType(value: unknown): string {
	if (value === null) return "NoneType";
	if (typeof value === "string") return "str";
	if (typeof value === "boolean") return "bool";
	if (typeof value === "number") return Number.isInteger(value) ? "int" : "float";
	if (Array.isArray(value)) return "list";
	return "dict";
}

/** A value as Python's `str()` writes it in a message. */
function pythonText(value: unknown): string {
	if (value === null || value === undefined) return "None";
	if (value === true) return "True";
	if (value === false) return "False";
	if (typeof value === "string") return value;
	if (typeof value === "number") return String(value);
	return JSON.stringify(value);
}

/** Python's truthiness. */
function truthy(value: unknown): boolean {
	if (value === null || value === undefined || value === false || value === 0 || value === "")
		return false;
	if (Array.isArray(value)) return value.length > 0;
	if (isRecord(value)) return Object.keys(value).length > 0;
	return true;
}

const has = (data: Json, key: string) => Object.hasOwn(data, key);

const DRF = {
	required: "This field is required.",
	null: "This field may not be null.",
	blank: "This field may not be blank.",
	string: "Not a valid string.",
	boolean: "Must be a valid boolean.",
	integer: "A valid integer is required.",
	uuid: "Must be a valid UUID.",
	time: "Time has wrong format. Use one of these formats instead: hh:mm[:ss[.uuuuuu]].",
	dateTime:
		"Datetime has wrong format. Use one of these formats instead: YYYY-MM-DDThh:mm[:ss[.uuuuuu]][+HH:MM|-HH:MM|Z].",
	emptyList: "This list may not be empty.",
	choice: (value: unknown) => `"${pythonText(value)}" is not a valid choice.`,
	dict: (value: unknown) => `Expected a dictionary of items but got type "${pythonType(value)}".`,
	list: (value: unknown) => `Expected a list of items but got type "${pythonType(value)}".`,
	maxLength: (n: number) => `Ensure this field has no more than ${n} characters.`,
	maxItems: (n: number) => `Ensure this field has no more than ${n} elements.`,
	min: (n: number) => `Ensure this value is greater than or equal to ${n}.`,
	max: (n: number) => `Ensure this value is less than or equal to ${n}.`,
	notObject: (value: unknown) =>
		`Invalid data. Expected a dictionary, but got ${pythonType(value)}.`,
};

/** A request's body, which must be an object (DRF's `non_field_errors`). */
function objectBody(body: unknown): Json {
	if (!isRecord(body)) throw invalid("invalid", DRF.notObject(body));
	return body;
}

interface CharOptions {
	max?: number;
	allowNull?: boolean;
	allowBlank?: boolean;
}

/** DRF's `CharField`: a string, or a number as its text; whitespace trimmed. */
function charOf(value: unknown, attr: string, options: CharOptions = {}): string | null {
	if (value === null) {
		if (options.allowNull) return null;
		throw invalid("null", DRF.null, attr);
	}
	if (typeof value !== "string" && typeof value !== "number")
		throw invalid("invalid", DRF.string, attr);
	const text = pythonStrip(String(value));
	if (text === "" && !options.allowBlank) throw invalid("blank", DRF.blank, attr);
	if (options.max !== undefined && [...text].length > options.max)
		throw invalid("max_length", DRF.maxLength(options.max), attr);
	return text;
}

const TRUE_VALUES = new Set<unknown>([
	"t",
	"T",
	"y",
	"Y",
	"yes",
	"Yes",
	"YES",
	"true",
	"True",
	"TRUE",
	"on",
	"On",
	"ON",
	"1",
	1,
	true,
]);
const FALSE_VALUES = new Set<unknown>([
	"f",
	"F",
	"n",
	"N",
	"no",
	"No",
	"NO",
	"false",
	"False",
	"FALSE",
	"off",
	"Off",
	"OFF",
	"0",
	0,
	false,
]);

/** DRF's `BooleanField`. */
function boolOf(value: unknown, attr: string): boolean {
	if (TRUE_VALUES.has(value)) return true;
	if (FALSE_VALUES.has(value)) return false;
	if (value === null) throw invalid("null", DRF.null, attr);
	throw invalid("invalid", DRF.boolean, attr);
}

/** DRF's `IntegerField`, `.0` dropped as Python's `int()` of its text allows. */
function intOf(
	value: unknown,
	attr: string,
	options: { min?: number; max?: number; allowNull?: boolean } = {},
): number | null {
	if (value === null) {
		if (options.allowNull) return null;
		throw invalid("null", DRF.null, attr);
	}
	let number: number | null = null;
	if (typeof value === "number" && Number.isFinite(value) && Number.isInteger(value))
		number = value;
	else if (typeof value === "string" || typeof value === "number") {
		const text = String(value).replace(/\.0*\s*$/, "");
		if (/^\s*[+-]?\d+\s*$/.test(text)) number = Number(text.trim());
	}
	if (number === null) throw invalid("invalid", DRF.integer, attr);
	if (options.min !== undefined && number < options.min)
		throw invalid("min_value", DRF.min(options.min), attr);
	if (options.max !== undefined && number > options.max)
		throw invalid("max_value", DRF.max(options.max), attr);
	return number;
}

/** DRF's `ChoiceField`. */
function choiceOf<T extends string>(
	value: unknown,
	choices: readonly T[],
	attr: string,
	allowNull = false,
): T | null {
	if (value === null) {
		if (allowNull) return null;
		throw invalid("null", DRF.null, attr);
	}
	const text = pythonText(value);
	const found = choices.find((choice) => choice === text);
	if (found === undefined || (typeof value !== "string" && typeof value !== "number"))
		throw invalid("invalid_choice", DRF.choice(value), attr);
	return found;
}

/** DRF's `ListField` of `CharField`s. */
function stringsOf(
	value: unknown,
	attr: string,
	options: { allowNull?: boolean; child?: CharOptions; maxItems?: number } = {},
): string[] | null {
	if (value === null) {
		if (options.allowNull) return null;
		throw invalid("null", DRF.null, attr);
	}
	if (!Array.isArray(value)) throw invalid("not_a_list", DRF.list(value), attr);
	if (options.maxItems !== undefined && value.length > options.maxItems)
		throw invalid("max_length", DRF.maxItems(options.maxItems), attr);
	return value.map(
		(item, index) =>
			charOf(item, `${attr}[${index}]`, { allowBlank: true, ...options.child }) ?? "",
	);
}

/** A time of day as DRF's `TimeField` reads it (`parse_time`): `hh:mm[:ss[.uuuuuu]]`, written back as Python's `isoformat()`. */
function timeOf(value: unknown, attr: string): string | null {
	if (value === null) return null;
	const match =
		typeof value === "string"
			? /^(\d{1,2}):(\d{1,2})(?::(\d{1,2})(?:[.,](\d{1,6})\d{0,6})?)?$/.exec(value)
			: null;
	if (!match) throw invalid("invalid", DRF.time, attr);
	const [hour, minute, second] = [match[1], match[2], match[3] ?? "0"].map(Number) as [
		number,
		number,
		number,
	];
	if (hour > 23 || minute > 59 || second > 59) throw invalid("invalid", DRF.time, attr);
	const micros = match[4] ? match[4].padEnd(6, "0") : "";
	const clock = [hour, minute, second].map((n) => String(n).padStart(2, "0")).join(":");
	return micros && Number(micros) > 0 ? `${clock}.${micros}` : clock;
}

/** `strptime(text, "%H:%M:%S")`, as a schema's sync time is read once checked: `HH:MM:SS`, or null. */
function strictTimeOf(text: string): string | null {
	const match = /^(\d{1,2}):(\d{1,2}):(\d{1,2})$/.exec(text);
	if (!match) return null;
	const [hour, minute, second] = match.slice(1).map(Number) as [number, number, number];
	if (hour > 23 || minute > 59 || second > 59) return null;
	return [hour, minute, second].map((n) => String(n).padStart(2, "0")).join(":");
}

const UUID = /^[0-9a-f]{8}-?[0-9a-f]{4}-?[0-9a-f]{4}-?[0-9a-f]{4}-?[0-9a-f]{12}$/i;

// ---- A source's form: Stripe's `StripeSourceConfig` ------------------------------

const STRIPE_SELECTIONS = ["api_key", "oauth"] as const;

/** `str_to_optional_int`; undefined where it cannot convert. */
function optionalInt(value: unknown): number | null | undefined {
	if (value === null || value === undefined) return null;
	if (typeof value === "boolean") return value ? 1 : 0;
	if (typeof value === "number") return Number.isFinite(value) ? Math.trunc(value) : undefined;
	if (typeof value !== "string") return undefined;
	if (pythonStrip(value) === "") return null;
	return /^\s*[+-]?\d+\s*$/.test(value) ? Number(value.trim()) : undefined;
}

/** What is wrong with a Stripe config (`validate_config`), in PostHog's words; empty when nothing. */
export function stripeConfigProblems(config: Json): string[] {
	if (!has(config, "auth_method")) return ["Required field 'auth_method' is missing"];
	const auth = config.auth_method;
	if (typeof auth === "string" && !(STRIPE_SELECTIONS as readonly string[]).includes(auth))
		return [`Field 'auth_method' must be one of: ${STRIPE_SELECTIONS.join(", ")}`];
	const branch = isRecord(auth) ? auth : config;
	if (
		has(branch, "stripe_integration_id") &&
		optionalInt(branch.stripe_integration_id) === undefined
	)
		return ["Field 'stripe_integration_id' has an invalid value"];
	return [];
}

/**
 * A Stripe config as PostHog parses and keeps it (`parse_config(…).to_dict()`):
 * the auth branch nested, its selection `api_key` unless said, and nothing
 * the form does not declare. The branch may be sent flat, beside a bare
 * `auth_method` naming it.
 */
export function stripeConfig(config: Json): Json {
	const auth = config.auth_method;
	const branch: Json = isRecord(auth)
		? auth
		: {
				...Object.fromEntries(
					["stripe_integration_id", "selection", "stripe_secret_key"].flatMap((key) =>
						has(config, `stripe_auth_method_${key}`)
							? [[key, config[`stripe_auth_method_${key}`]]]
							: has(config, key)
								? [[key, config[key]]]
								: [],
					),
				),
				...(typeof auth === "string" ? { selection: auth } : {}),
			};
	return {
		auth_method: {
			stripe_integration_id: optionalInt(branch.stripe_integration_id) ?? null,
			selection: branch.selection ?? "api_key",
			stripe_secret_key: branch.stripe_secret_key ?? null,
		},
		stripe_account_id: config.stripe_account_id ?? null,
	};
}

const STRIPE_SECRETS = new Set(secretFieldNames(STRIPE_SOURCE_FIELDS));

/** A form's field names, those stripped from every answer and those kept (`get_nonsensitive_and_sensitive_field_names`). */
function fieldSensitivity(fields: readonly SourceField[]): {
	nonsensitive: Set<string>;
	sensitive: Set<string>;
} {
	const nonsensitive = new Set<string>();
	const sensitive = new Set<string>();
	const add = (to: Set<string>, name: string) => {
		to.add(name);
		to.add(name.replaceAll("-", "_"));
	};
	for (const field of fields) {
		if (field.type === "select") {
			add(nonsensitive, field.name);
			for (const option of field.options) {
				const nested = fieldSensitivity(option.fields ?? []);
				for (const name of nested.nonsensitive) nonsensitive.add(name);
				for (const name of nested.sensitive) sensitive.add(name);
			}
		} else if (field.type === "oauth") add(nonsensitive, field.name);
		else if (field.type === "password" || field.secret) add(sensitive, field.name);
		else add(nonsensitive, field.name);
	}
	return { nonsensitive, sensitive };
}

const STRIPE_FIELDS = fieldSensitivity(STRIPE_SOURCE_FIELDS);
/** Keys a container keeps whatever its form says (`_CONFIG_META_KEYS`). */
const META_KEYS = new Set(["selection", "enabled"]);
/** Containers whose secrets sit one level down (`_NESTED_AUTH_CONTAINERS`). */
const NESTED_AUTH_CONTAINERS = ["auth_method", "auth_type", "authentication", "registered_app"];
/** Fields naming where a source connects (`_CONNECTION_TARGET_FIELDS`); Stripe declares none of its own. */
const CONNECTION_TARGET_FIELDS = ["host", "instance_url"];

/** `job_inputs` as an answer reads it (`strip_sensitive_from_dict`): secret keys and keys the form does not declare gone. */
function strippedJobInputs(data: Json): Json {
	const out: Json = {};
	for (const [key, value] of Object.entries(data)) {
		if (STRIPE_FIELDS.sensitive.has(key)) continue;
		if (!STRIPE_FIELDS.nonsensitive.has(key) && !META_KEYS.has(key)) continue;
		out[key] = isRecord(value) ? strippedJobInputs(value) : value;
	}
	return out;
}

/** A config split into what is kept and what is sealed: `{name: value}` of its secret fields, wherever they sit. */
function splitSecrets(config: Json): { jobInputs: Json; secrets: Json } {
	const secrets: Json = {};
	const walk = (data: Json): Json => {
		const out: Json = {};
		for (const [key, value] of Object.entries(data)) {
			if (STRIPE_SECRETS.has(key)) {
				if (value !== null && value !== undefined && value !== "" && !has(secrets, key))
					secrets[key] = value;
				continue;
			}
			out[key] = isRecord(value) ? walk(value) : value;
		}
		return out;
	};
	return { jobInputs: walk(config), secrets };
}

/** The kept settings with their secrets back where the form puts them: a select's own inside its container. */
function joinSecrets(jobInputs: Json, secrets: Json): Json {
	const out = structuredClone(jobInputs);
	for (const field of STRIPE_SOURCE_FIELDS) {
		if (field.type === "select") {
			for (const option of field.options) {
				for (const inner of option.fields ?? []) {
					if (inner.type === "oauth" || inner.type === "select") continue;
					if (!inner.secret || !has(secrets, inner.name)) continue;
					const container = out[field.name];
					if (isRecord(container)) container[inner.name] = secrets[inner.name];
					else out[inner.name] = secrets[inner.name];
				}
			}
		} else if (field.type !== "oauth" && field.secret && has(secrets, field.name)) {
			out[field.name] = secrets[field.name];
		}
	}
	return out;
}

/** Whether a source holds any settings at all, PostHog's `if not source.job_inputs`. */
const hasJobInputs = (source: WarehouseSource) =>
	Object.keys(source.job_inputs).length > 0 || source.sealed !== null;

/** A source's sealed settings, opened; null where they cannot be. */
async function openSecrets(deps: WarehouseDeps, source: WarehouseSource): Promise<Json | null> {
	if (source.sealed === null) return {};
	if (!deps.box) return null;
	try {
		return await deps.box.open<Json>(source.sealed, sealedFor(source.id));
	} catch {
		return null;
	}
}

/** A source's whole config, secrets in place where they can be opened. */
async function configOf(deps: WarehouseDeps, source: WarehouseSource): Promise<Json> {
	return joinSecrets(source.job_inputs, (await openSecrets(deps, source)) ?? {});
}

async function seal(deps: WarehouseDeps, sourceId: string, secrets: Json): Promise<string | null> {
	if (Object.keys(secrets).length === 0) return null;
	if (!deps.box) throw keyMissing();
	return deps.box.seal(secrets, sealedFor(sourceId));
}

/** Two configs alike, whatever their keys' order, as Python's `dict` equality. */
const canonical = (value: unknown): string =>
	JSON.stringify(value, (_key, inner: unknown) =>
		isRecord(inner)
			? Object.fromEntries(Object.entries(inner).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)))
			: inner,
	);

// ---- Errors' secrets masked (`redact_error_message`) ---------------------------

const REDACTED = "***";
const SECRET_KEY_NAME =
	/pass(word|wd|phrase)?|secret|token|api[_-]?key|private[_-]?key|credential|connection[_-]?string/i;
const SECRET_PARAMS =
	"api[_-]?key|apikey|access[_-]?key|secret[_-]?key|client[_-]?secret|secret|access[_-]?token|refresh[_-]?token|auth[_-]?token|token|password|passwd|pwd|signature|sig|key";
const REDACTIONS: readonly (readonly [RegExp, string])[] = [
	[/(\b[a-z][a-z0-9+.-]*:\/\/[^\s:/@?#]+:)[^\s/?#@]+@/gi, `$1${REDACTED}@`],
	[new RegExp(`((?<![a-z0-9_])(?:${SECRET_PARAMS})=)[^\\s&;,'"]+`, "gi"), `$1${REDACTED}`],
	[new RegExp(`(['"](?:${SECRET_PARAMS})['"]\\s*:\\s*['"])[^'"]*`, "gi"), `$1${REDACTED}`],
	[/\b(Bearer|Basic|Token)\s+[a-z0-9._~+/=-]{8,}/gi, `$1 ${REDACTED}`],
];

/** A URL's password, as `urlsplit` finds it. */
function urlPassword(value: string): string | null {
	if (!value.includes("://")) return null;
	try {
		const password = new URL(value).password;
		return password ? decodeURIComponent(password) : null;
	} catch {
		return null;
	}
}

/** The secret values a config holds, 4 characters or longer (`get_error_redaction_values`). */
function secretValues(config: Json): string[] {
	const found = new Set<string>();
	const leaves = (value: unknown) => {
		if (typeof value === "string") {
			found.add(value);
			const password = urlPassword(value);
			if (password) found.add(password);
		} else if (Array.isArray(value)) value.forEach(leaves);
		else if (isRecord(value)) Object.values(value).forEach(leaves);
	};
	const walk = (value: unknown) => {
		if (Array.isArray(value)) value.forEach(walk);
		else if (isRecord(value)) {
			for (const [key, inner] of Object.entries(value)) {
				if (STRIPE_FIELDS.sensitive.has(key) || SECRET_KEY_NAME.test(key)) leaves(inner);
				else walk(inner);
			}
		}
	};
	walk(config);
	return [...found].filter((value) => value.length >= 4);
}

/** An error with the source's secrets and common credential patterns masked. */
export function redactError(message: string | null, secrets: readonly string[]): string | null {
	if (!message) return message;
	let out = message;
	for (const value of [...secrets].sort((a, b) => b.length - a.length))
		out = out.replaceAll(value, REDACTED);
	for (const [pattern, replacement] of REDACTIONS) out = out.replace(pattern, replacement);
	return out;
}

// ---- Discovery -------------------------------------------------------------------

async function discover(
	deps: WarehouseDeps,
	config: Json,
	names?: readonly string[],
): Promise<SourceSchema[]> {
	if (deps.listSchemas) return deps.listSchemas("Stripe", config, names);
	return stripeSchemas(names ?? null);
}

/**
 * A discovery failure told as PostHog tells it (`_classify_refresh_schemas_error`):
 * the source's own message for the first of its errors it matches, else the
 * message for the first common failure, else PostHog's fallback. The text
 * matched is `{Type}: {message}`, as Python writes an exception.
 */
export function discoveryProblem(error: unknown): string {
	const text = (
		error instanceof Error ? `${error.name}: ${error.message}` : `Error: ${pythonText(error)}`
	).toLowerCase();
	for (const [pattern, friendly] of Object.entries(STRIPE_NON_RETRYABLE_ERRORS)) {
		if (friendly && pattern && text.includes(pattern.toLowerCase())) return friendly;
	}
	for (const [pattern, friendly] of DISCOVERY_ERROR_MESSAGES)
		if (text.includes(pattern)) return friendly;
	return REFRESH_SCHEMAS_FALLBACK_ERROR_MESSAGE;
}

/** The credentials checked; refused in the check's words, or PostHog's where it has none or threw. */
async function checkCredentials(
	deps: WarehouseDeps,
	config: Json,
	schemaName?: string,
	fallback = INVALID_CREDENTIALS_FALLBACK_MESSAGE,
): Promise<void> {
	let result: CredentialsCheck;
	try {
		result = await deps.validate("Stripe", config, schemaName);
	} catch {
		result = { ok: false, message: INVALID_CREDENTIALS_FALLBACK_MESSAGE };
	}
	if (!result.ok) throw invalid("invalid_input", result.message || fallback);
}

// ---- Answers -----------------------------------------------------------------

const iso = (ms: number | null | undefined) =>
	ms === null || ms === undefined ? null : new Date(ms).toISOString();

/** A schema's status as it reads (`schema_display_status`). */
function displayStatus(status: string | null): string | null {
	if (status === "BillingLimitReached") return "Billing limits";
	if (status === "BillingLimitTooLow") return "Billing limits too low";
	return status;
}

const frequencyOf = (seconds: number | null) => {
	try {
		return secondsToSyncFrequency(seconds);
	} catch {
		return null;
	}
};

/** Columns PostHog hides on every synced table. */
const HIDDEN_COLUMNS = new Set(["_dlt_id", "_dlt_load_id", "_ph_debug", "_ph_partition_key"]);

/** HogQL's field type for a column's class, as `serialize_fields` names it. */
const FIELD_TYPES: Record<string, string> = {
	StringDatabaseField: "string",
	IntegerDatabaseField: "integer",
	FloatDatabaseField: "float",
	BooleanDatabaseField: "boolean",
	DateTimeDatabaseField: "datetime",
	DateDatabaseField: "date",
	StringJSONDatabaseField: "json",
	StringArrayDatabaseField: "array",
};

const columnNamesOf = (table: WarehouseTable) =>
	(table.column_order.length > 0 ? table.column_order : Object.keys(table.columns)).filter(
		(name) => !HIDDEN_COLUMNS.has(name) && table.columns[name] !== undefined,
	);

const tableSourceOf = (table: WarehouseTable, source: WarehouseSource) =>
	table.external_data_source_id === source.id
		? { id: source.id, sourceType: source.source_type, prefix: source.prefix }
		: null;

/** A synced table as a schema reads it (`SimpleTableSerializer`); null once deleted. */
function tableJson(table: WarehouseTable | null, source: WarehouseSource, level: string) {
	if (!table || table.deleted) return null;
	return {
		id: table.id,
		name: table.name,
		hogql_name: hogqlTableKey(tableSourceOf(table, source), table.name),
		columns: columnNamesOf(table).map((name) => {
			const column = table.columns[name];
			return {
				key: name,
				name,
				type: FIELD_TYPES[column?.hogql ?? ""] ?? "string",
				schema_valid: column?.valid ?? true,
				fields: null,
				table: null,
				chain: null,
			};
		}),
		row_count: table.row_count,
		user_access_level: level,
	};
}

/** A schema's columns (`available_columns`): discovery's where it recorded them, else its synced table's. */
function availableColumns(
	schema: WarehouseSchema,
	source: WarehouseSource,
	table: WarehouseTable | null,
) {
	const metadata = schema.sync_type_config.schema_metadata;
	const columns = isRecord(metadata) ? metadata.columns : undefined;
	if (Array.isArray(columns)) {
		const listed = columns
			.filter((column): column is Json => isRecord(column) && typeof column.name === "string")
			.map((column) => ({
				name: column.name,
				data_type: column.data_type ?? null,
				is_nullable: column.is_nullable ?? null,
			}));
		if (listed.length > 0) return listed;
	}
	if (!table) return [];
	const shown = curatedColumnNames(tableNameWithoutPrefix(table.name, source.prefix));
	return columnNamesOf(table).map((name) => ({
		name: shown[name] ?? name,
		data_type: table.columns[name]?.iceberg ?? "unknown",
		is_nullable: true,
	}));
}

interface SchemaAnswering {
	source: WarehouseSource;
	tables: ReadonlyMap<string, WarehouseTable>;
	secrets: readonly string[];
	level: string;
	/** The parent source's summary: only a schema read by itself carries it. */
	includeSource?: boolean;
}

/** A schema, whole (`ExternalDataSchemaSerializer`). */
export function schemaJson(schema: WarehouseSchema, at: SchemaAnswering) {
	const config = schema.sync_type_config;
	const table = schema.table_id === null ? null : (at.tables.get(schema.table_id) ?? null);
	const metadata = config.schema_metadata;
	return {
		id: schema.id,
		name: schema.name,
		label: schema.label,
		table: tableJson(table, at.source, at.level),
		should_sync: schema.should_sync,
		last_synced_at: iso(schema.last_synced_at),
		latest_error: redactError(schema.latest_error, at.secrets),
		incremental: schema.sync_type === "incremental",
		status: displayStatus(schema.status),
		sync_type: schema.sync_type,
		incremental_field: config.incremental_field ?? null,
		incremental_field_type: config.incremental_field_type ?? null,
		incremental_field_lookback_seconds: config.incremental_field_lookback_seconds ?? null,
		sync_frequency: frequencyOf(schema.sync_frequency_interval),
		sync_time_of_day: schema.sync_time_of_day,
		full_refresh_interval_days: schema.full_refresh_interval_days,
		full_refresh_time_of_day: schema.full_refresh_time_of_day,
		next_full_refresh_at: iso(schema.next_full_refresh_at),
		description: schema.description,
		primary_key_columns: config.primary_key_columns ?? null,
		cdc_table_mode: config.cdc_table_mode ?? "consolidated",
		incremental_sync_blocked: incrementalSyncBlockedReason(schema.latest_error),
		enabled_columns: schema.enabled_columns,
		row_filters: schema.row_filters,
		available_columns: availableColumns(schema, at.source, table),
		source_column_metadata_available: isRecord(metadata) && Array.isArray(metadata.columns),
		source: at.includeSource
			? {
					id: at.source.id,
					source_type: at.source.source_type,
					access_method: "warehouse",
					supports_column_selection: false,
					supports_row_filters: false,
					requires_exact_column_metadata: false,
					user_access_level: at.level,
					api_version: at.source.api_version || STRIPE_API_VERSION,
					supported_api_versions: [STRIPE_API_VERSION],
				}
			: null,
		api_version: schema.api_version ?? null,
		api_version_deprecation: null,
		user_access_level: at.level,
	};
}

/** A schema as a list of sources embeds it (`ExternalDataSchemaListSerializer`). */
function listedSchemaJson(schema: WarehouseSchema, at: SchemaAnswering) {
	const table = schema.table_id === null ? null : (at.tables.get(schema.table_id) ?? null);
	return {
		id: schema.id,
		name: schema.name,
		label: schema.label,
		should_sync: schema.should_sync,
		status: displayStatus(schema.status),
		sync_type: schema.sync_type,
		last_synced_at: iso(schema.last_synced_at),
		latest_error: redactError(schema.latest_error, at.secrets),
		table:
			table && !table.deleted
				? { id: table.id, name: table.name, row_count: table.row_count }
				: null,
	};
}

/** A source's status, from its tables' (`get_status`): failures of tables turned off ignored. */
function sourceStatus(source: WarehouseSource, schemas: readonly WarehouseSchema[]): string | null {
	const active = schemas.filter((schema) => schema.should_sync || schema.latest_error !== null);
	const syncing = active.filter((schema) => schema.should_sync);
	if (syncing.some((schema) => schema.status === "Failed")) return "Failed";
	if (syncing.some((schema) => schema.status === "BillingLimitReached")) return "Billing limits";
	if (syncing.some((schema) => schema.status === "BillingLimitTooLow"))
		return "Billing limits too low";
	if (active.some((schema) => schema.status === "Paused")) return "Paused";
	if (active.some((schema) => schema.status === "Running")) return "Running";
	if (active.some((schema) => schema.status === "Completed")) return "Completed";
	return source.status ?? null;
}

/** The secrets a source's errors are masked of, opened only where there is an error to mask. */
async function secretsToMask(
	deps: WarehouseDeps,
	source: WarehouseSource,
	schemas: readonly WarehouseSchema[],
): Promise<string[]> {
	if (!schemas.some((schema) => schema.latest_error)) return [];
	return secretValues(await configOf(deps, source));
}

const byName = (a: WarehouseSchema, b: WarehouseSchema) =>
	a.name < b.name ? -1 : a.name > b.name ? 1 : 0;

/**
 * A source's webhook in brief, as its answer shows it (`webhook_info` says
 * the rest): where Stripe sends it, the inputs it still needs, when a
 * delivery was last noted, and the objects each table has waiting to be
 * read. Null without one.
 */
async function webhookSummary(
	deps: WarehouseDeps,
	source: WarehouseSource,
	schemas: readonly WarehouseSchema[],
	now: number,
) {
	const webhook = source.webhook;
	if (!webhook) return null;
	const status = await deps.store.webhookStatus(source.id, now);
	let live: string[] = [];
	if (webhook.sealed_secrets !== null && deps.box) {
		try {
			live = liveWebhookSecrets(
				await openWebhookSecrets(deps.box, source.id, webhook.sealed_secrets),
				now,
			);
		} catch {
			live = [];
		}
	}
	const names = new Map(schemas.map((schema) => [schema.id, schema.name]));
	return {
		webhook_url: webhook.url,
		missing_inputs: live.length > 0 ? [] : ["signing_secret"],
		last_received_at: iso(status.deliveries.last_received_at),
		pending: Object.fromEntries(
			Object.entries(status.pending).map(([id, n]) => [names.get(id) ?? id, n]),
		),
	};
}

/** A source (`ExternalDataSourceSerializers`), in PostHog's key order; its schemas trimmed in a list. */
async function sourceJson(
	deps: WarehouseDeps,
	source: WarehouseSource,
	schemas: readonly WarehouseSchema[],
	tables: ReadonlyMap<string, WarehouseTable>,
	level: string,
	listed: boolean,
	now: number = Date.now(),
) {
	const ordered = [...schemas].sort(byName);
	const secrets = await secretsToMask(deps, source, ordered);
	const lastRun = await deps.store.lastCompletedJob(source.id);
	const at: SchemaAnswering = { source, tables, secrets, level };
	const failing = ordered.find((schema) => schema.latest_error !== null);
	return {
		id: source.id,
		created_at: iso(source.created_at),
		created_by: source.created_by,
		created_via: source.created_via,
		status: sourceStatus(source, ordered),
		source_type: source.source_type,
		latest_error: failing ? redactError(failing.latest_error, secrets) : null,
		prefix: source.prefix,
		description: source.description,
		access_method: "warehouse",
		direct_query_enabled: false,
		auto_sync_new_schemas: source.auto_sync_new_schemas ?? false,
		auto_sync_schema_patterns: source.auto_sync_schema_patterns ?? null,
		engine: null,
		last_run_at: iso(lastRun?.created_at),
		schemas: ordered.map((schema) =>
			listed ? listedSchemaJson(schema, at) : schemaJson(schema, at),
		),
		job_inputs: strippedJobInputs(source.job_inputs),
		revenue_analytics_config: revenueConfigOf(source),
		user_access_level: level,
		supports_webhooks: true,
		supports_column_selection: false,
		api_version: source.api_version,
		api_version_deprecation: null,
		webhook: await webhookSummary(deps, source, ordered, now),
	};
}

async function tablesById(deps: WarehouseDeps): Promise<Map<string, WarehouseTable>> {
	return new Map((await deps.store.tables(true)).map((table) => [table.id, table]));
}

export async function sourceAt(deps: WarehouseDeps, id: string): Promise<WarehouseSource> {
	const source = await deps.store.source(id);
	if (!source || source.deleted) throw noSource(id);
	return source;
}

export async function schemaAt(deps: WarehouseDeps, id: string): Promise<WarehouseSchema> {
	const schema = await deps.store.schema(id);
	if (!schema || schema.deleted) throw noSchema(id);
	return schema;
}

/** `?search=`, as DRF's `SearchFilter` reads it: every term in one of the fields, any case. */
function searched<T>(
	items: readonly T[],
	search: string | null,
	fields: (item: T) => (string | null)[],
) {
	const terms = (search ?? "")
		.split(/[\s,]+/)
		.map((term) => term.trim().toLowerCase())
		.filter(Boolean);
	if (terms.length === 0) return [...items];
	return items.filter((item) => {
		const texts = fields(item).map((text) => (text ?? "").toLowerCase());
		return terms.every((term) => texts.some((text) => text.includes(term)));
	});
}

/** `GET /v0/external_data_sources`: newest first, their schemas trimmed; `search` by type or prefix. */
export async function listSources(deps: WarehouseDeps, url: URL, caller: WarehouseCaller) {
	const sources = searched(await deps.store.sources(), url.searchParams.get("search"), (source) => [
		source.source_type,
		source.prefix,
	]);
	const [schemas, tables] = await Promise.all([deps.store.schemas(), tablesById(deps)]);
	return {
		external_data_sources: await Promise.all(
			sources.map((source) =>
				sourceJson(
					deps,
					source,
					schemas.filter((schema) => schema.source_id === source.id),
					tables,
					caller.level,
					true,
					caller.now,
				),
			),
		),
	};
}

/** `GET /v0/external_data_sources/{id}`: with its schemas, whole. */
export async function getSource(deps: WarehouseDeps, id: string, caller: WarehouseCaller) {
	const source = await sourceAt(deps, id);
	return sourceOut(deps, source, caller);
}

async function sourceOut(deps: WarehouseDeps, source: WarehouseSource, caller: WarehouseCaller) {
	const [schemas, tables] = await Promise.all([deps.store.schemas(source.id), tablesById(deps)]);
	return sourceJson(deps, source, schemas, tables, caller.level, false, caller.now);
}

// ---- Creating a source -------------------------------------------------------

const SIX_HOURS = 6 * 3600;

/** A schema's settings as a source is made with them, checked as PostHog's create checks them. */
interface PlannedSchema {
	name: string;
	discovered: SourceSchema | undefined;
	shouldSync: boolean;
	syncType: SyncType | null;
	config: SyncTypeConfig;
	syncTimeOfDay: string | null;
	enabledColumns: string[] | null;
	rowFilters: unknown[] | null;
}

function planSchema(
	entry: Json,
	index: number,
	discovered: SourceSchema | undefined,
): PlannedSchema {
	const attr = (key: string) => `payload.schemas[${index}].${key}`;
	const name = entry.name as string;
	const shouldSync = has(entry, "should_sync")
		? boolOf(entry.should_sync, attr("should_sync"))
		: false;
	const rawType = entry.sync_type ?? null;
	const syncType = rawType === null ? null : choiceOf(rawType, SYNC_TYPES, attr("sync_type"));
	if (syncType === "webhook") {
		const refusal = stripeWebhookRefusal(name);
		if (refusal) throw invalid("invalid_input", refusal, attr("sync_type"));
	}
	if (syncType === "xmin")
		throw invalid(
			"invalid_input",
			"xmin replication is only available for Postgres sources.",
			attr("sync_type"),
		);
	const requiresIncremental = syncType === "incremental" || syncType === "append";
	let field = entry.incremental_field ?? null;
	let fieldType = entry.incremental_field_type ?? null;
	if (shouldSync && requiresIncremental && field === null)
		throw invalid("invalid_input", INCREMENTAL_FIELD_MISSING);
	if (shouldSync && requiresIncremental && fieldType === null)
		throw invalid("invalid_input", INCREMENTAL_TYPE_MISSING);
	if (field !== null && typeof field !== "string")
		throw invalid("invalid", DRF.string, attr("incremental_field"));
	if (fieldType !== null)
		choiceOf(fieldType, INCREMENTAL_FIELD_TYPES, attr("incremental_field_type"));
	const keys = has(entry, "primary_key_columns")
		? stringsOf(entry.primary_key_columns, attr("primary_key_columns"), { allowNull: true })
		: null;
	// A table discovery read columns of, with no key and no `id`, cannot be merged on.
	const columns = discovered?.columns ?? [];
	if (
		shouldSync &&
		syncType === "incremental" &&
		!(keys && keys.length > 0) &&
		columns.length > 0 &&
		!(discovered?.detectedPrimaryKeys && discovered.detectedPrimaryKeys.length > 0) &&
		!columns.some(([column]) => String(column).toLowerCase() === "id")
	) {
		throw invalid(
			"invalid_input",
			`Table '${name}' has no primary key to sync incrementally on. Choose a primary key for it, or switch it to full table replication.`,
		);
	}
	const filters =
		Array.isArray(entry.row_filters) && entry.row_filters.length > 0 ? entry.row_filters : null;
	if (filters !== null)
		throw invalid(
			"invalid_input",
			`Row filter not allowed for schema '${name}': row filters are not supported for this source type.`,
		);
	let config: SyncTypeConfig = { schema_metadata: {} };
	if (requiresIncremental) {
		let lookback: unknown = entry.incremental_field_lookback_seconds ?? null;
		if (lookback === null && discovered)
			lookback = discovered.defaultIncrementalLookbackSeconds ?? null;
		if (lookback !== null) {
			if (
				typeof lookback !== "number" ||
				!Number.isInteger(lookback) ||
				lookback < 0 ||
				lookback > LOOKBACK_LIMIT
			)
				throw invalid("invalid_input", lookbackRefused(name));
		}
		// The label discovery shows (`created_at`) is stored as the field it stands for (`created`).
		if (field !== null && discovered) {
			const declared = (discovered.incrementalFields ?? []).find(
				(one) => one.field === field || one.label === field,
			);
			if (declared) {
				field = declared.field;
				fieldType = declared.field_type;
			}
		}
		const effectiveKeys =
			keys && keys.length > 0 ? keys : (discovered?.detectedPrimaryKeys ?? null);
		config = {
			incremental_field: field as string,
			incremental_field_type: fieldType as SyncTypeConfig["incremental_field_type"],
			schema_metadata: {},
			...(effectiveKeys && effectiveKeys.length > 0 ? { primary_key_columns: effectiveKeys } : {}),
			...(syncType === "incremental" && lookback !== null
				? { incremental_field_lookback_seconds: lookback as number }
				: {}),
		};
	}
	const time = entry.sync_time_of_day ?? null;
	let syncTimeOfDay: string | null = null;
	if (time !== null) {
		syncTimeOfDay = typeof time === "string" ? strictTimeOf(time) : null;
		if (syncTimeOfDay === null)
			throw invalid("invalid_input", "Invalid sync time of day", attr("sync_time_of_day"));
	}
	const enabled = Array.isArray(entry.enabled_columns)
		? entry.enabled_columns.filter((column): column is string => typeof column === "string")
		: null;
	return {
		name,
		discovered,
		shouldSync,
		syncType: syncType === "cdc" && !shouldSync ? null : syncType,
		config,
		syncTimeOfDay,
		enabledColumns: enabled,
		rowFilters: null,
	};
}

/**
 * `POST /v0/external_data_sources`: a source made as PostHog makes one, step
 * by step: its fields, its prefix, its config and credentials, discovery, the
 * tables asked for (every one, with defaults, where none are), each checked;
 * then the source, its schemas, and their schedules, the first sync of each
 * that syncs started at once. Nothing is kept where anything is refused.
 */
export async function createSource(
	deps: WarehouseDeps,
	body: unknown,
	caller: WarehouseCaller,
): Promise<{ id: string; webhook?: Json }> {
	const data = objectBody(body);
	if (!has(data, "source_type")) throw invalid("required", DRF.required, "source_type");
	if (data.source_type === null) throw invalid("null", DRF.null, "source_type");
	if (data.source_type !== "Stripe")
		throw invalid("invalid_choice", sourceTypeRefused(data.source_type), "source_type");
	if (!has(data, "payload")) throw invalid("required", DRF.required, "payload");
	if (data.payload === null) throw invalid("null", DRF.null, "payload");
	if (!isRecord(data.payload)) throw invalid("not_a_dict", DRF.dict(data.payload), "payload");
	const prefix = has(data, "prefix")
		? charOf(data.prefix, "prefix", { max: 100, allowNull: true, allowBlank: true })
		: null;
	const description = has(data, "description")
		? charOf(data.description, "description", { max: 400, allowNull: true, allowBlank: true })
		: null;
	const accessMethod = has(data, "access_method")
		? choiceOf(data.access_method, ["warehouse", "direct"], "access_method")
		: "warehouse";
	const createdVia =
		(has(data, "created_via")
			? choiceOf(data.created_via, ["web", "api", "mcp"], "created_via")
			: null) ?? "api";
	const directQuery = has(data, "direct_query_enabled")
		? boolOf(data.direct_query_enabled, "direct_query_enabled")
		: false;
	// Its webhook is made with it unless asked not to (decision 2).
	const withWebhook = has(data, "webhook") ? boolOf(data.webhook, "webhook") : true;
	if (has(data, "destination_ids")) {
		const ids = stringsOf(data.destination_ids, "destination_ids") ?? [];
		for (const [index, id] of ids.entries())
			if (!UUID.test(id)) throw invalid("invalid", DRF.uuid, `destination_ids[${index}]`);
		if (ids.length > 0) throw invalid("invalid_input", DESTINATIONS_REFUSED, "destination_ids");
	}
	const payload: Json = { ...data.payload };
	// Connection details stored beforehand are not kept here, so none can be named.
	if (has(payload, "credential_id")) {
		const credential = payload.credential_id;
		delete payload.credential_id;
		if (credential !== null)
			throw invalid(
				"invalid_input",
				`Stored credential '${pythonText(credential)}' not found or expired`,
			);
	}
	if (accessMethod === "direct" || directQuery)
		throw invalid(
			"invalid_input",
			DIRECT_QUERY_REFUSED,
			accessMethod === "direct" ? "access_method" : "direct_query_enabled",
		);

	const prefixProblem = validateSourcePrefix(prefix);
	if (prefixProblem) throw invalid("invalid_input", prefixProblem, "prefix");
	const existing = await deps.store.sources();
	const clash = sourcePrefixClash(
		existing.map((source) => ({ sourceType: source.source_type, prefix: source.prefix })),
		"Stripe",
		prefix,
	);
	if (clash) throw invalid("invalid_input", clash, "prefix");

	for (const [key, value] of Object.entries(payload))
		if (typeof value === "string") payload[key] = pythonStrip(value);
	const problems = stripeConfigProblems(payload);
	if (problems.length > 0)
		throw invalid("invalid_input", `Invalid source config: ${problems.join(", ")}`);
	const config = stripeConfig(payload);
	const { jobInputs, secrets } = splitSecrets(config);
	if (Object.keys(secrets).length > 0 && !deps.box) throw keyMissing();
	await checkCredentials(deps, config);

	let discovered: SourceSchema[];
	try {
		discovered = await discover(deps, config);
	} catch (error) {
		throw invalid("invalid_input", discoveryProblem(error));
	}
	const offered = new Map(discovered.map((schema) => [schema.name, schema]));
	let wanted = payload.schemas;
	if (wanted !== undefined && wanted !== null && !Array.isArray(wanted))
		throw invalid("invalid_input", SCHEMAS_NOT_A_LIST, "payload.schemas");
	if (!Array.isArray(wanted) || wanted.length === 0) wanted = buildDefaultSchemas(discovered);
	const entries = wanted as unknown[];
	if (
		entries.some(
			(entry) => !isRecord(entry) || typeof entry.name !== "string" || !offered.has(entry.name),
		)
	)
		throw invalid("invalid_input", SCHEMAS_NOT_IN_SOURCE, "payload.schemas");
	const records = entries as Json[];
	const cdc = [
		...new Set(
			records
				.filter((entry) => entry.sync_type === "cdc" && truthy(entry.should_sync))
				.map((entry) => entry.name as string),
		),
	].sort();
	if (cdc.length > 0)
		throw invalid(
			"invalid_input",
			`CDC must be enabled on the source before selecting it as a sync type. The following schemas requested CDC: ${cdc.join(", ")}.`,
		);
	const planned = records.map((entry, index) =>
		planSchema(entry, index, offered.get(entry.name as string)),
	);

	const id = caller.newId();
	const source: WarehouseSource = {
		id,
		source_type: "Stripe",
		job_inputs: jobInputs,
		sealed: await seal(deps, id, secrets),
		api_version: STRIPE_API_VERSION,
		prefix,
		description,
		created_via: createdVia,
		created_by: caller.by,
		created_at: caller.now,
		updated_at: caller.now,
		deleted: false,
		deleted_at: null,
		status: "Running",
		auto_sync_new_schemas: false,
		auto_sync_schema_patterns: null,
	};
	await keepSource(deps, source);
	// Its webhook, before any table's first read, so what changes during it is delivered and drained after.
	const webhooked = planned.filter((plan) => plan.shouldSync && isStripeWebhookTable(plan.name));
	const registered =
		withWebhook && webhooked.length > 0
			? await webhookForNewSource(
					deps,
					source,
					credentialsFromConfig(config),
					{ publicUrl: caller.publicUrl, project: caller.project ?? null },
					caller.now,
				)
			: null;
	if (registered?.webhook) {
		await keepSource(deps, { ...source, webhook: registered.webhook });
		// Every table that syncs and webhooks can keep, kept by them.
		for (const plan of webhooked) plan.syncType = "webhook";
	}
	for (const plan of planned) {
		const schema = newSchema(caller, id, plan.name, {
			label: plan.discovered?.label ?? null,
			description: plan.discovered?.description ?? null,
			should_sync: plan.shouldSync,
			sync_type: plan.syncType,
			sync_type_config: plan.config,
			sync_time_of_day: plan.syncTimeOfDay,
			enabled_columns: plan.enabledColumns,
			row_filters: plan.rowFilters,
			// A webhook table drains hourly (decision 4).
			...(plan.syncType === "webhook"
				? { sync_frequency_interval: WEBHOOK_SYNC_FREQUENCY_SECONDS }
				: {}),
		});
		// A schedule made for a table that syncs runs at once, as Temporal's is triggered on creation.
		await deps.store.putSchema(schema, { runNow: plan.shouldSync, by: caller.by });
	}
	return { id, ...(registered ? { webhook: registered.answer } : {}) };
}

function newSchema(
	caller: WarehouseCaller,
	sourceId: string,
	name: string,
	fields: Partial<WarehouseSchema>,
): WarehouseSchema {
	return {
		id: caller.newId(),
		source_id: sourceId,
		name,
		label: null,
		description: null,
		table_id: null,
		should_sync: false,
		auto_disabled_at: null,
		latest_error: null,
		status: null,
		last_synced_at: null,
		sync_type: null,
		sync_type_config: {},
		sync_frequency_interval: SIX_HOURS,
		sync_time_of_day: null,
		full_refresh_interval_days: null,
		next_full_refresh_at: null,
		full_refresh_time_of_day: null,
		initial_sync_complete: false,
		enabled_columns: null,
		row_filters: null,
		api_version: null,
		created_at: caller.now,
		updated_at: caller.now,
		deleted: false,
		deleted_at: null,
		...fields,
	};
}

// ---- Changing a source --------------------------------------------------------

/** Whether the change of where a source connects would send a kept secret there (`has_preserved_credentials`). */
function hasPreservedCredentials(existing: Json, incoming: Json): boolean {
	const sensitive = [...STRIPE_FIELDS.sensitive];
	if (sensitive.some((key) => truthy(existing[key]) && !truthy(incoming[key]))) return true;
	for (const container of NESTED_AUTH_CONTAINERS) {
		const kept = existing[container];
		if (!isRecord(kept)) continue;
		const given = incoming[container];
		if (!isRecord(given)) {
			if (sensitive.some((key) => truthy(kept[key]))) return true;
			continue;
		}
		if ((kept.selection ?? null) !== (given.selection ?? null)) continue;
		if (sensitive.some((key) => truthy(kept[key]) && !truthy(given[key]))) return true;
	}
	return false;
}

/**
 * The settings sent merged over those kept, as PostHog merges them
 * (`ExternalDataSourceSerializers.update`): a secret left out, null or empty
 * keeps the one kept, a nested container is merged the same way unless its
 * selection changed, and a change of where it connects needs its credentials
 * again.
 */
function mergedJobInputs(existing: Json, incoming: Json): Json {
	const merged: Json = { ...existing, ...incoming };
	const targetText = (value: unknown) =>
		value === null || value === undefined ? "" : pythonText(value);
	const retargeted = CONNECTION_TARGET_FIELDS.some(
		(field) => has(incoming, field) && targetText(existing[field]) !== targetText(incoming[field]),
	);
	if (retargeted && hasPreservedCredentials(existing, incoming))
		throw invalid("invalid_input", CONNECTION_HOST_CHANGED);
	for (const key of STRIPE_FIELDS.sensitive)
		if (truthy(existing[key]) && !truthy(incoming[key])) merged[key] = existing[key];
	for (const container of NESTED_AUTH_CONTAINERS) {
		const kept = existing[container];
		const given = incoming[container];
		if (given !== undefined && given !== null && !isRecord(given))
			throw invalid("invalid", "Must be an object.", `job_inputs.${container}`);
		if (!isRecord(kept) || !isRecord(given)) continue;
		if ((kept.selection ?? null) !== (given.selection ?? null)) {
			merged[container] = given;
			continue;
		}
		const inner: Json = { ...kept, ...given };
		for (const key of STRIPE_FIELDS.sensitive)
			if (truthy(kept[key]) && !truthy(given[key])) inner[key] = kept[key];
		merged[container] = inner;
	}
	return merged;
}

/** DRF's checks of a source's writable fields, in its serializer's order. */
function checkSourceFields(data: Json) {
	if (has(data, "created_via"))
		choiceOf(
			data.created_via,
			["web", "api", "mcp", "wizard", "self_driving"],
			"created_via",
			true,
		);
	if (has(data, "prefix"))
		charOf(data.prefix, "prefix", { max: 100, allowNull: true, allowBlank: true });
	const description = has(data, "description")
		? {
				value: charOf(data.description, "description", {
					max: 400,
					allowNull: true,
					allowBlank: true,
				}),
			}
		: null;
	const directQuery = has(data, "direct_query_enabled")
		? boolOf(data.direct_query_enabled, "direct_query_enabled")
		: null;
	const autoSync = has(data, "auto_sync_new_schemas")
		? boolOf(data.auto_sync_new_schemas, "auto_sync_new_schemas")
		: null;
	const patterns = has(data, "auto_sync_schema_patterns")
		? {
				value: stringsOf(data.auto_sync_schema_patterns, "auto_sync_schema_patterns", {
					allowNull: true,
					maxItems: 100,
					child: { max: 250, allowBlank: false },
				}),
			}
		: null;
	return { description, directQuery, autoSync, patterns };
}

/**
 * `PATCH /v0/external_data_sources/{id}/revenue_analytics_config`: whether
 * the source's revenue views exist, and whether charges with no invoice are
 * revenue (API.md §5.35), each sent replacing its own, as PostHog's
 * `revenue_analytics_config` action saves them; the source answered whole.
 * Nothing else follows: the views read the setting when they are read.
 */
export async function updateRevenueConfig(
	deps: WarehouseDeps,
	id: string,
	body: unknown,
	caller: WarehouseCaller,
) {
	const source = await sourceAt(deps, id);
	const data = objectBody(body);
	const config = revenueConfigOf(source);
	if (has(data, "enabled")) config.enabled = boolOf(data.enabled, "enabled");
	if (has(data, "include_invoiceless_charges"))
		config.include_invoiceless_charges = boolOf(
			data.include_invoiceless_charges,
			"include_invoiceless_charges",
		);
	const fresh = (await deps.store.source(source.id)) ?? source;
	const next: WarehouseSource = {
		...fresh,
		revenue_analytics_config: config,
		updated_at: caller.now,
	};
	await keepSource(deps, next);
	return sourceOut(deps, next, caller);
}

/**
 * `PATCH /v0/external_data_sources/{id}`: its description, auto-sync and
 * settings. The settings are merged over those kept, and the credentials
 * checked again only where what it connects with changed. Its prefix,
 * access method, type and `created_via` are not changed.
 */
export async function updateSource(
	deps: WarehouseDeps,
	id: string,
	body: unknown,
	caller: WarehouseCaller,
) {
	const source = await sourceAt(deps, id);
	const data = objectBody(body);
	const fields = checkSourceFields(data);
	if (
		data.access_method !== undefined &&
		data.access_method !== null &&
		data.access_method !== "warehouse"
	)
		throw invalid("invalid_input", ACCESS_METHOD_IMMUTABLE);
	if (fields.directQuery === true)
		throw invalid("invalid_input", DIRECT_QUERY_REFUSED, "direct_query_enabled");
	let jobInputs = source.job_inputs;
	let sealed = source.sealed;
	if (has(data, "job_inputs")) {
		const incoming = data.job_inputs;
		if (!isRecord(incoming)) throw invalid("invalid", "Must be an object.", "job_inputs");
		const secrets = await openSecrets(deps, source);
		const existing = joinSecrets(source.job_inputs, secrets ?? {});
		const merged = mergedJobInputs(existing, incoming);
		const problems = stripeConfigProblems(merged);
		if (problems.length > 0)
			throw invalid("invalid_input", `Invalid source config: ${problems.join(", ")}`);
		const validated = stripeConfig(merged);
		// A config kept that cannot be read is no config to compare with: its credentials are checked.
		const stored =
			secrets === null || stripeConfigProblems(existing).length > 0 ? null : stripeConfig(existing);
		if (stored === null || canonical(stored) !== canonical(validated))
			await checkCredentials(deps, validated);
		const split = splitSecrets(validated);
		jobInputs = split.jobInputs;
		const unchanged = secrets !== null && canonical(split.secrets) === canonical(secrets);
		if (!unchanged)
			sealed =
				secrets === null && Object.keys(split.secrets).length === 0
					? source.sealed
					: await seal(deps, source.id, split.secrets);
	}
	const fresh = (await deps.store.source(source.id)) ?? source;
	const next: WarehouseSource = {
		...fresh,
		job_inputs: jobInputs,
		sealed,
		...(fields.description ? { description: fields.description.value } : {}),
		...(fields.autoSync === null ? {} : { auto_sync_new_schemas: fields.autoSync }),
		...(fields.patterns ? { auto_sync_schema_patterns: fields.patterns.value } : {}),
		updated_at: caller.now,
	};
	await keepSource(deps, next);
	return sourceOut(deps, next, caller);
}

/**
 * `DELETE /v0/external_data_sources/{id}`: the source, its schemas and the
 * tables they filled deleted, softly, as PostHog deletes them; then its
 * running syncs cancelled and their schedules gone with them.
 */
export async function deleteSource(deps: WarehouseDeps, id: string, caller: WarehouseCaller) {
	const source = await sourceAt(deps, id);
	const schemas = await deps.store.schemas(source.id);
	const tables = await deps.store.tables();
	const linked = new Set(schemas.flatMap((schema) => (schema.table_id ? [schema.table_id] : [])));
	const gone: WarehouseTable[] = [];
	for (const table of tables) {
		if (linked.has(table.id) || table.external_data_source_id === source.id) {
			await deps.store.putTable({
				...table,
				deleted: true,
				deleted_at: caller.now,
				updated_at: caller.now,
			});
			gone.push(table);
		}
	}
	for (const schema of schemas) {
		const fresh = (await deps.store.schema(schema.id)) ?? schema;
		await deps.store.putSchema({
			...fresh,
			deleted: true,
			deleted_at: caller.now,
			updated_at: caller.now,
		});
	}
	const fresh = (await deps.store.source(source.id)) ?? source;
	await keepSource(deps, {
		...fresh,
		deleted: true,
		deleted_at: caller.now,
		updated_at: caller.now,
	});
	for (const schema of schemas) await deps.store.cancel(schema.id, SCHEMA_DELETED_JOB_ERROR);
	// The tables' files, as PostHog deletes the source's folders: at most once, and no failure of it fails the delete.
	if (deps.dropTable)
		await Promise.allSettled(gone.map(async (table) => dropWithLines(deps, table)));
	// Its webhook's endpoint at Stripe, as PostHog deletes it: best effort.
	await webhookForDeletedSource(deps, fresh);
}

/** A table's data dropped, and an Invoice table's lines with it (§5.35), which nothing else reads. */
async function dropWithLines(deps: WarehouseDeps, table: WarehouseTable): Promise<void> {
	await deps.dropTable?.(table);
	if (table.revenue_lines) await deps.dropTable?.({ ...table, table: table.revenue_lines });
}

/** `POST /v0/external_data_sources/{id}/reload`: a sync of every table that syncs, now, and the source `Running`. */
export async function reloadSource(deps: WarehouseDeps, id: string, caller: WarehouseCaller) {
	const source = await sourceAt(deps, id);
	for (const schema of await deps.store.schemas(source.id)) {
		if (!schema.should_sync) continue;
		await deps.store.putSchema(schema, { runNow: true, by: caller.by });
	}
	const fresh = (await deps.store.source(source.id)) ?? source;
	await keepSource(deps, { ...fresh, status: "Running", updated_at: caller.now });
}

// ---- Discovering a source's tables ------------------------------------------------

/** A discovered table's name matches the source's auto-sync globs (`schema_name_matches_auto_sync_patterns`). */
function matchesPatterns(name: string, patterns: readonly string[] | null | undefined): boolean {
	const cleaned = (patterns ?? [])
		.filter((pattern) => typeof pattern === "string" && pythonStrip(pattern) !== "")
		.map((pattern) => pythonStrip(pattern).toLowerCase());
	if (cleaned.length === 0) return true;
	const candidates = [name.toLowerCase(), (name.split(".").pop() ?? name).toLowerCase()];
	return cleaned.some((pattern) => {
		const glob = fnmatch(pattern);
		return candidates.some((candidate) => glob.test(candidate));
	});
}

/** Python's `fnmatch` pattern as a regular expression: `*`, `?` and `[…]`, `[!…]` negated. */
function fnmatch(pattern: string): RegExp {
	let out = "";
	for (let i = 0; i < pattern.length; i++) {
		const char = pattern[i] as string;
		if (char === "*") out += ".*";
		else if (char === "?") out += ".";
		else if (char === "[") {
			const end = pattern.indexOf("]", i + 2);
			if (end === -1) out += "\\[";
			else {
				let set = pattern.slice(i + 1, end).replaceAll("\\", "\\\\");
				if (set.startsWith("!")) set = `^${set.slice(1)}`;
				else if (set.startsWith("^")) set = `\\${set}`;
				out += `[${set}]`;
				i = end;
			}
		} else out += char.replace(/[.+^${}()|\\/]/g, "\\$&");
	}
	return new RegExp(`^${out}$`, "s");
}

/** Whether two names are one table: equal, or one qualified and their last parts equal (`_same_table`). */
function sameTable(a: string, b: string): boolean {
	if (a === b) return true;
	if (a.includes(".") === b.includes(".")) return false;
	return a.slice(a.lastIndexOf(".") + 1) === b.slice(b.lastIndexOf(".") + 1);
}

/**
 * The source's schemas brought in line with what discovery found
 * (`sync_old_schemas_with_new_schemas`): descriptions and labels updated, a
 * new table added off — a deleted one of its name restored instead — and a
 * table no longer offered deleted where nobody turned it on, turned off
 * where somebody did.
 */
async function syncSchemasWithDiscovered(
	deps: WarehouseDeps,
	source: WarehouseSource,
	discovered: readonly SourceSchema[],
	caller: WarehouseCaller,
): Promise<{ created: string[]; deleted: string[] }> {
	const all = await deps.store.schemas(source.id, true);
	const old = all.filter((schema) => !schema.deleted);
	const labels = new Map(discovered.map((schema) => [schema.name, schema.label ?? null]));
	const descriptions = new Map(
		discovered.map((schema) => [schema.name, schema.description ?? null]),
	);
	const save = (schema: WarehouseSchema, change: Partial<WarehouseSchema>) =>
		deps.store.putSchema({ ...schema, ...change, updated_at: caller.now });
	for (const schema of old) {
		const change: Partial<WarehouseSchema> = {};
		if (descriptions.size > 0) {
			const description = descriptions.get(schema.name) ?? null;
			if (schema.description !== description) change.description = description;
		}
		const label = labels.get(schema.name);
		if (label !== undefined && label !== null && schema.label !== label) change.label = label;
		if (Object.keys(change).length > 0) await save(schema, change);
	}
	const names = [...labels.keys()];
	const created: string[] = [];
	const deleted: string[] = [];
	for (const name of names) {
		if (old.some((schema) => sameTable(name, schema.name))) continue;
		const gone = all
			.filter((schema) => schema.deleted && schema.name === name)
			.sort((a, b) => b.updated_at - a.updated_at || b.created_at - a.created_at)[0];
		if (gone) {
			await save(gone, {
				deleted: false,
				deleted_at: null,
				description: descriptions.get(name) ?? null,
				label: labels.get(name) ?? null,
			});
		} else {
			await deps.store.putSchema(
				newSchema(caller, source.id, name, {
					description: descriptions.get(name) ?? null,
					label: labels.get(name) ?? null,
				}),
			);
		}
		created.push(name);
	}
	for (const schema of old) {
		if (names.some((name) => sameTable(schema.name, name))) continue;
		const fresh = (await deps.store.schema(schema.id)) ?? schema;
		if (fresh.table_id === null && !fresh.should_sync) {
			await save(fresh, { deleted: true, deleted_at: caller.now });
			deleted.push(schema.name);
		} else if (fresh.should_sync) {
			await save(fresh, { should_sync: false, status: "Completed" });
		} else {
			await save(fresh, { status: "Completed" });
		}
	}
	return { created, deleted };
}

/**
 * Tables just discovered turned on with their defaults, where the source
 * auto-syncs them (`auto_enable_new_schemas`): only those still as discovery
 * left them, matching its patterns, that sync by default; each scheduled and
 * run at once.
 */
async function autoEnable(
	deps: WarehouseDeps,
	source: WarehouseSource,
	created: readonly string[],
	discovered: ReadonlyMap<string, SourceSchema>,
	caller: WarehouseCaller,
): Promise<string[]> {
	if (created.length === 0 || !source.auto_sync_new_schemas) return [];
	const enabled: string[] = [];
	const candidates = (await deps.store.schemas(source.id)).filter(
		(schema) => created.includes(schema.name) && !schema.should_sync && schema.sync_type === null,
	);
	for (const schema of candidates) {
		if (!matchesPatterns(schema.name, source.auto_sync_schema_patterns)) continue;
		const offered = discovered.get(schema.name);
		if (!offered) continue;
		const [defaults] = buildDefaultSchemas([offered]);
		if (!defaults?.should_sync || !defaults.sync_type) continue;
		const config: SyncTypeConfig = { ...schema.sync_type_config };
		if (defaults.incremental_field !== undefined) {
			config.incremental_field = defaults.incremental_field;
			config.incremental_field_type =
				defaults.incremental_field_type as SyncTypeConfig["incremental_field_type"];
		}
		if (defaults.primary_key_columns && defaults.primary_key_columns.length > 0)
			config.primary_key_columns = defaults.primary_key_columns;
		if (defaults.sync_type === "incremental" && offered.defaultIncrementalLookbackSeconds != null)
			config.incremental_field_lookback_seconds = offered.defaultIncrementalLookbackSeconds;
		await deps.store.putSchema(
			{
				...schema,
				sync_type: defaults.sync_type,
				sync_type_config: config,
				should_sync: true,
				updated_at: caller.now,
			},
			{ runNow: true, by: caller.by },
		);
		enabled.push(schema.name);
	}
	return enabled;
}

/** `POST /v0/external_data_sources/{id}/refresh_schemas`: the tables discovered again, and how many changed. */
export async function refreshSchemas(deps: WarehouseDeps, id: string, caller: WarehouseCaller) {
	const source = await sourceAt(deps, id);
	if (!hasJobInputs(source)) throw invalid("invalid_input", "Source has no configuration.");
	let discovered: SourceSchema[];
	try {
		discovered = await discover(deps, await configOf(deps, source));
	} catch (error) {
		throw invalid("invalid_input", discoveryProblem(error));
	}
	const { created, deleted } = await syncSchemasWithDiscovered(deps, source, discovered, caller);
	const auto = await autoEnable(
		deps,
		source,
		created,
		new Map(discovered.map((schema) => [schema.name, schema])),
		caller,
	);
	return {
		added: created.length,
		deleted: deleted.length,
		auto_enabled: auto.length,
		total_tables_seen: discovered.length,
	};
}

/** A table as the source-setup step lists it (`database_schema`). */
function discoveredJson(schema: SourceSchema, permissionError: string | null) {
	const fields = schema.incrementalFields ?? [];
	return {
		table: schema.name,
		label: schema.label ?? null,
		should_sync: false,
		incremental_fields: fields,
		incremental_available: schema.supportsIncremental,
		append_available: schema.supportsAppend,
		cdc_available: null,
		xmin_available: null,
		incremental_field: fields[0]?.field ? fields[0].field : null,
		sync_type: null,
		rows: schema.rowCount ?? null,
		supports_webhooks: schema.supportsWebhooks ?? false,
		webhook_only: schema.webhookOnly ?? false,
		description: schema.description ?? null,
		should_sync_default: schema.shouldSyncDefault ?? true,
		available_columns: (schema.columns ?? []).map(([field, type, nullable]) => ({
			field,
			label: field,
			type,
			nullable,
		})),
		detected_primary_keys: schema.detectedPrimaryKeys ?? null,
		primary_key_detection_supported: false,
		permission_error: permissionError,
		rls_warning: schema.rlsWarning ?? null,
	};
}

/**
 * `POST /v0/external_data_sources/database_schema`: the tables a source not
 * yet made would offer, its credentials checked first, and which of them the
 * credentials cannot read.
 */
export async function databaseSchema(deps: WarehouseDeps, body: unknown) {
	const data = isRecord(body) ? body : {};
	const sourceType = data.source_type ?? null;
	if (sourceType === null)
		throw invalid("invalid_input", "Missing required parameter: source_type", "source_type");
	if (sourceType !== "Stripe")
		throw invalid("invalid_input", sourceTypeRefused(sourceType), "source_type");
	const problems = stripeConfigProblems(data);
	if (problems.length > 0)
		throw invalid("invalid_input", `Invalid source config: ${problems.join(", ")}`);
	const config = stripeConfig(data);
	await checkCredentials(deps, config);
	let discovered: SourceSchema[];
	try {
		discovered = await discover(deps, config);
	} catch (error) {
		throw invalid("invalid_input", discoveryProblem(error));
	}
	let denied: Record<string, string | null> = {};
	if (deps.permissions) {
		try {
			denied = await deps.permissions(
				"Stripe",
				config,
				discovered.map((schema) => schema.name),
			);
		} catch {
			denied = {};
		}
	}
	return {
		tables: discovered.map((schema) =>
			discoveredJson(
				schema,
				Object.hasOwn(denied, schema.name) ? (denied[schema.name] ?? null) : null,
			),
		),
	};
}

/** `POST /v0/external_data_sources/source_prefix`: whether a new source of the type may take the prefix. */
export async function checkSourcePrefix(deps: WarehouseDeps, body: unknown): Promise<void> {
	const data = isRecord(body) ? body : {};
	if (!has(data, "source_type")) throw invalid("required", DRF.required, "source_type");
	const accessMethod = data.access_method ?? "warehouse";
	if (accessMethod === "direct")
		throw invalid("invalid_input", DIRECT_QUERY_REFUSED, "access_method");
	if (data.source_type !== "Stripe")
		throw invalid("invalid_input", sourceTypeRefused(data.source_type), "source_type");
	const prefix =
		typeof data.prefix === "string"
			? data.prefix
			: truthy(data.prefix)
				? pythonText(data.prefix)
				: null;
	const clash = sourcePrefixClash(
		(await deps.store.sources()).map((source) => ({
			sourceType: source.source_type,
			prefix: source.prefix,
		})),
		"Stripe",
		prefix,
	);
	if (clash) throw invalid("invalid_input", clash, "prefix");
}

// ---- The wizard -------------------------------------------------------------------

/** A form's field, dumped as PostHog's `SourceConfig` dumps it: every key, in its model's order. */
function fieldDump(field: SourceField): Json {
	if (field.type === "select") {
		return {
			caption: field.caption ?? null,
			converter: null,
			defaultValue: field.defaultValue,
			label: field.label,
			multiple: null,
			name: field.name,
			options: field.options.map((option) => ({
				fields: option.fields ? option.fields.map(fieldDump) : null,
				label: option.label,
				value: option.value,
			})),
			required: field.required,
			type: "select",
		};
	}
	if (field.type === "oauth") {
		return {
			kind: field.kind,
			label: field.label,
			name: field.name,
			required: field.required,
			requiredScopes: null,
			type: "oauth",
		};
	}
	return {
		caption: field.caption ?? null,
		label: field.label,
		name: field.name,
		placeholder: field.placeholder,
		required: field.required,
		secret: field.secret,
		type: field.type,
	};
}

/** Stripe's `SourceConfig`, as the wizard dumps it (`build_source_configs`), with its versions. */
function stripeWizardConfig(): Json {
	return {
		caption: `Connect your Stripe account to automatically sync your Stripe data into PostHog. You can choose between OAuth (recommended) or legacy RAK Stripe keys. If you choose the latter, you will need your [Stripe account ID](https://dashboard.stripe.com/settings/account), and create a [restricted API key](${STRIPE_API_KEYS_URL})`,
		category: "Payments & billing",
		disabledReason: null,
		docsUrl: "https://posthog.com/docs/cdp/sources/stripe",
		existingSource: null,
		featureFlag: null,
		featured: true,
		fields: STRIPE_SOURCE_FIELDS.map(fieldDump),
		iconClassName: null,
		iconPath: "/static/services/stripe.png",
		keywords: null,
		label: null,
		name: "Stripe",
		permissionsCaption:
			'Currently, **read permissions are required** for the following resources:\n            - Under the **Core** resource type, select *read* for **Balance transaction sources**, **Charges**, **Customers**, **Disputes**, **Payment methods**, **Payouts**, and **Products**\n            - Under the **Billing** resource type, select *read* for **Credit notes**, **Invoices**, **Prices**, and **Subscriptions**\n            - Under the **Connect** resource type, select *read* for the **entire resource**\n            - Under the **Webhooks** resource type, select *write* for **Webhook endpoints** (required for automatic webhook creation)\n            These permissions are automatically pre-filled in the API key creation form if you use the link above, so all you need to do is scroll down and click "Create Key".\n            ',
		releaseStatus: null,
		suggestedTables: STRIPE_SUGGESTED_TABLES.map((one) => ({
			table: one.table,
			tooltip: one.tooltip,
		})),
		supportsColumnSelection: false,
		unreleasedSource: null,
		webhookFields: STRIPE_WEBHOOK_FIELDS.map(fieldDump),
		webhookManualOnly: null,
		webhookSetupCaption:
			"To set up the webhook manually:\n\n1. Go to your [Stripe Dashboard > Developers > Webhooks](https://dashboard.stripe.com/webhooks)\n2. Click **Add endpoint**\n3. Paste the webhook URL shown below into the **Endpoint URL** field\n4. Under **Events to send**, select **All events** (or choose specific events matching your synced tables)\n5. Click **Add endpoint**\n\nOnce created, copy the **Signing secret** from the webhook details page and add it to your source configuration for signature verification.\n\nIf automatic creation failed with a permissions error, the fix depends on how you connected:\n\n- **Restricted API key**: give the key **Write** access on **Webhook endpoints** in your [Stripe API keys settings](https://dashboard.stripe.com/apikeys), then reconnect the source.\n- **OAuth**: Stripe doesn't let apps create webhooks, so reconnecting won't fix this. Use the manual steps above.",
		versions: [STRIPE_API_VERSION],
		defaultVersion: STRIPE_API_VERSION,
		apiDocsUrl: "https://docs.stripe.com/changelog",
		deprecatedVersions: [],
	};
}

/**
 * `GET /v0/external_data_sources/wizard`: each source type's form, by type,
 * `source_type` choosing some, comma-separated; the browser may keep it 10
 * minutes, as PostHog's.
 */
export function wizard(url: URL): Response {
	let configs: Record<string, Json> = { Stripe: stripeWizardConfig() };
	const requested = url.searchParams.get("source_type");
	if (requested) {
		const types = requested
			.split(",")
			.map((type) => type.trim())
			.filter(Boolean);
		const unknown = types.filter((type) => !Object.hasOwn(configs, type));
		if (unknown.length > 0) {
			throw invalid(
				"invalid_input",
				`Unknown source_type(s): ${[...unknown].sort().join(", ")}. Omit source_type to list every available type.`,
				"source_type",
			);
		}
		configs = Object.fromEntries(Object.entries(configs).filter(([type]) => types.includes(type)));
	}
	return json(configs, 200, { "cache-control": "private, max-age=600" });
}

// ---- Jobs and logs ----------------------------------------------------------------

/** An instant query parameter, ISO 8601, UTC where it names no zone; undefined where absent or empty. */
function instantParam(url: URL, name: string, message: string): number | undefined {
	const value = url.searchParams.get(name);
	if (!value) return undefined;
	const match =
		/^\d{4}-\d{2}-\d{2}(?:[T ]\d{2}:\d{2}(?::\d{2}(?:[.,]\d+)?)?)?(Z|[+-]\d{2}(?::?\d{2})?)?$/i.exec(
			value.trim(),
		);
	const text = value.trim().replace(",", ".");
	const ms = match
		? Date.parse(
				match[1] ? text : `${text}${text.includes("T") || text.includes(" ") ? "Z" : "T00:00:00Z"}`,
			)
		: Number.NaN;
	if (Number.isNaN(ms)) throw invalid("invalid_input", message, name);
	return ms;
}

/** A job (`ExternalDataJobSerializers`): its schema in brief. */
function jobJson(job: WarehouseJob, schema: WarehouseSchema | null) {
	return {
		id: job.id,
		created_at: iso(job.created_at),
		created_by: job.created_by,
		finished_at: iso(job.finished_at),
		status:
			job.status === "BillingLimitReached"
				? "Billing limits"
				: job.status === "BillingLimitTooLow"
					? "Billing limit too low"
					: job.status,
		schema: schema
			? {
					id: schema.id,
					name: schema.name,
					label: schema.label,
					should_sync: schema.should_sync,
					last_synced_at: iso(schema.last_synced_at),
					sync_type: schema.sync_type,
				}
			: null,
		rows_synced: job.rows_synced,
		latest_error: job.latest_error,
		workflow_run_id: job.workflow_id,
		cdc_write_mode: null,
		billable: job.billable,
		destination_ids: [],
	};
}

/**
 * `GET /v0/external_data_sources/{id}/jobs`: its syncs, at most 50, newest
 * first; `after` and `before` bound when they were made, both exclusive;
 * `schemas`, repeatable, their tables by name.
 */
export async function sourceJobs(deps: WarehouseDeps, id: string, url: URL) {
	const source = await sourceAt(deps, id);
	const after = instantParam(url, "after", TIMESTAMPS_REFUSED);
	const before = instantParam(url, "before", TIMESTAMPS_REFUSED);
	const names = url.searchParams.getAll("schemas");
	let schemaIds: string[] | undefined;
	if (names.length > 0) {
		schemaIds = (await deps.store.schemas(source.id, true))
			.filter((schema) => names.includes(schema.name))
			.map((schema) => schema.id);
		if (schemaIds.length === 0) return { jobs: [] };
	}
	const jobs = await deps.store.jobs(source.id, {
		...(after === undefined ? {} : { after: after + 1 }),
		...(before === undefined ? {} : { before }),
		...(schemaIds ? { schemas: schemaIds } : {}),
		limit: 50,
	});
	const schemas = new Map<string, WarehouseSchema | null>();
	for (const job of jobs) {
		if (!schemas.has(job.schema_id))
			schemas.set(job.schema_id, await deps.store.schema(job.schema_id));
	}
	return { jobs: jobs.map((job) => jobJson(job, schemas.get(job.schema_id) ?? null)) };
}

/** `GET /v0/external_data_schemas/{id}/logs`: PostHog's `LogEntryRequestSerializer`. */
export async function schemaLogs(deps: WarehouseDeps, id: string, url: URL, now: number) {
	const schema = await schemaAt(deps, id);
	const params = url.searchParams;
	const limitText = params.get("limit");
	const limit =
		limitText === null ? 50 : (intOf(limitText, "limit", { min: 1, max: 500 }) as number);
	const at = (name: string) => {
		const value = params.get(name);
		if (value === null) return undefined;
		const ms = /^\d{4}-\d{2}-\d{2}[T ]\d{2}:\d{2}/.test(value) ? Date.parse(value) : Number.NaN;
		if (Number.isNaN(ms)) throw invalid("invalid", DRF.dateTime, name);
		return ms;
	};
	const before = at("before");
	const after = at("after") ?? (before ?? now) - 7 * 86_400_000;
	const levels = params.get("level")?.split(",").filter(Boolean);
	const search = params.get("search") ?? undefined;
	const instanceId = params.get("instance_id") ?? undefined;
	return {
		results: await deps.store.logs(schema.id, {
			limit,
			after,
			...(before === undefined ? {} : { before }),
			...(levels?.length ? { levels } : {}),
			...(search ? { search } : {}),
			...(instanceId ? { instanceId } : {}),
		}),
	};
}

// ---- Schemas ------------------------------------------------------------------------

/** `GET /v0/external_data_schemas`: newest first, whole; `search` by name. */
export async function listSchemas(deps: WarehouseDeps, url: URL, caller: WarehouseCaller) {
	const [schemas, sources, tables] = await Promise.all([
		deps.store.schemas(),
		deps.store.sources(true),
		tablesById(deps),
	]);
	const byId = new Map(sources.map((source) => [source.id, source]));
	const listed = searched(schemas, url.searchParams.get("search"), (schema) => [schema.name]).sort(
		(a, b) => b.created_at - a.created_at || (a.id < b.id ? 1 : a.id > b.id ? -1 : 0),
	);
	const masks = new Map<string, string[]>();
	const out = [];
	for (const schema of listed) {
		const source = byId.get(schema.source_id);
		if (!source) continue;
		if (!masks.has(source.id)) masks.set(source.id, await secretsToMask(deps, source, [schema]));
		out.push(
			schemaJson(schema, {
				source,
				tables,
				secrets: masks.get(source.id) ?? [],
				level: caller.level,
			}),
		);
	}
	return { external_data_schemas: out };
}

async function schemaOut(
	deps: WarehouseDeps,
	schema: WarehouseSchema,
	caller: WarehouseCaller,
	includeSource: boolean,
) {
	const source = (await deps.store.source(schema.source_id)) as WarehouseSource;
	return schemaJson(schema, {
		source,
		tables: await tablesById(deps),
		secrets: await secretsToMask(deps, source, [schema]),
		level: caller.level,
		includeSource,
	});
}

/** `GET /v0/external_data_schemas/{id}`: with its source in brief. */
export async function getSchema(deps: WarehouseDeps, id: string, caller: WarehouseCaller) {
	return schemaOut(deps, await schemaAt(deps, id), caller, true);
}

/** A schema change's fields, checked as DRF checks them, in the serializer's order. */
interface SchemaFields {
	should_sync?: boolean;
	sync_type?: SyncType | null;
	incremental_field?: string | null;
	incremental_field_type?: string | null;
	incremental_field_lookback_seconds?: number | null;
	sync_frequency?: string | null;
	sync_time_of_day?: string | null;
	full_refresh_interval_days?: number | null;
	full_refresh_time_of_day?: string | null;
	primary_key_columns?: string[] | null;
	cdc_table_mode?: string | null;
	enabled_columns?: string[] | null;
	row_filters?: unknown;
	api_version?: string | null;
}

/** `ExternalDataSchemaSerializer`'s fields and `validate()`, for the schema it would change. */
function checkSchemaFields(data: Json, schema: WarehouseSchema): SchemaFields {
	const v: SchemaFields = {};
	if (has(data, "should_sync")) v.should_sync = boolOf(data.should_sync, "should_sync");
	if (has(data, "sync_type")) v.sync_type = choiceOf(data.sync_type, SYNC_TYPES, "sync_type", true);
	if (has(data, "incremental_field"))
		v.incremental_field = charOf(data.incremental_field, "incremental_field", { allowNull: true });
	if (has(data, "incremental_field_type"))
		v.incremental_field_type = choiceOf(
			data.incremental_field_type,
			INCREMENTAL_FIELD_TYPES,
			"incremental_field_type",
			true,
		);
	if (has(data, "incremental_field_lookback_seconds"))
		v.incremental_field_lookback_seconds = intOf(
			data.incremental_field_lookback_seconds,
			"incremental_field_lookback_seconds",
			{ min: 0, max: LOOKBACK_LIMIT, allowNull: true },
		);
	if (has(data, "sync_frequency")) {
		const frequency = data.sync_frequency;
		const problem = validateSyncFrequency(frequency);
		if (problem)
			throw invalid(
				frequency === "never" ? "invalid" : "invalid_choice",
				problem,
				"sync_frequency",
			);
		v.sync_frequency = frequency === null ? null : pythonText(frequency);
	}
	if (has(data, "sync_time_of_day"))
		v.sync_time_of_day = timeOf(data.sync_time_of_day, "sync_time_of_day");
	if (has(data, "full_refresh_interval_days"))
		v.full_refresh_interval_days = intOf(
			data.full_refresh_interval_days,
			"full_refresh_interval_days",
			{
				min: 1,
				max: 90,
				allowNull: true,
			},
		);
	if (has(data, "full_refresh_time_of_day"))
		v.full_refresh_time_of_day = timeOf(data.full_refresh_time_of_day, "full_refresh_time_of_day");
	if (has(data, "primary_key_columns"))
		v.primary_key_columns = stringsOf(data.primary_key_columns, "primary_key_columns", {
			allowNull: true,
		});
	if (has(data, "cdc_table_mode"))
		v.cdc_table_mode = choiceOf(
			data.cdc_table_mode,
			["consolidated", "cdc_only", "both"],
			"cdc_table_mode",
			true,
		);
	if (has(data, "enabled_columns"))
		v.enabled_columns = stringsOf(data.enabled_columns, "enabled_columns", { allowNull: true });
	if (has(data, "row_filters")) v.row_filters = data.row_filters;
	if (has(data, "api_version"))
		v.api_version = charOf(data.api_version, "api_version", { allowNull: true, max: 128 });
	// `validate()`: an override's rules.
	const override = has(data, "api_version")
		? (v.api_version ?? null)
		: (schema.api_version ?? null);
	if (override) {
		const syncType = has(data, "sync_type") ? (v.sync_type ?? null) : schema.sync_type;
		if (syncType === "webhook")
			throw invalid(
				"invalid",
				"API version overrides are not available for webhook-sync schemas — webhook payload versions are configured on the source at the vendor.",
				"api_version",
			);
		if (
			has(data, "api_version") &&
			override !== (schema.api_version ?? null) &&
			override !== STRIPE_API_VERSION
		)
			throw invalid(
				"invalid",
				`'${override}' is not a supported Stripe API version. Supported versions: ${STRIPE_API_VERSION}`,
				"api_version",
			);
	}
	return v;
}

/** What a schema change keeps, and what it sets off. */
interface SchemaPlan {
	/** The top-level fields it sets. */
	fields: Partial<WarehouseSchema>;
	/** `sync_type_config`'s keys it sets, and those it removes. */
	set: Json;
	remove: string[];
	/** A sync, now, from scratch (`trigger_refresh`). */
	refresh: boolean;
	turnedOn: boolean;
	turnedOff: boolean;
	apiVersionChanged: boolean;
	/** Switched to webhook: its source's webhook made first, or its events reconciled (`webhooks.ts`). */
	toWebhook?: boolean;
}

/** Whether a schema's table can only sync by webhook (`_is_webhook_only_schema`); false where discovery fails. */
async function webhookOnly(deps: WarehouseDeps, schema: WarehouseSchema, source: WarehouseSource) {
	if (!hasJobInputs(source)) return false;
	try {
		const found = await discover(deps, await configOf(deps, source), [schema.name]);
		return found.some((one) => one.name === schema.name && one.webhookOnly === true);
	} catch {
		return false;
	}
}

const sameList = (a: unknown, b: unknown) => canonical(a ?? null) === canonical(b ?? null);

/**
 * `ExternalDataSchemaSerializer.update`: a schema's change checked, in
 * PostHog's order and words, and planned — the fields and config keys it
 * sets — without writing anything. Whether the table syncs only by webhook
 * is asked of discovery unless the caller already knows
 * (`seed_webhook_only_check`).
 */
async function planSchemaChange(
	deps: WarehouseDeps,
	schema: WarehouseSchema,
	source: WarehouseSource,
	data: Json,
	v: SchemaFields,
	now: number,
	knownWebhookOnly?: boolean,
): Promise<SchemaPlan> {
	const fields: Partial<WarehouseSchema> = {};
	const config: SyncTypeConfig = structuredClone(schema.sync_type_config);
	const apiVersionChanged =
		has(data, "api_version") && (v.api_version ?? null) !== (schema.api_version ?? null);
	if (has(data, "enabled_columns") && v.enabled_columns !== null)
		throw invalid("invalid_input", COLUMN_SELECTION_UNSUPPORTED, "enabled_columns");
	if (has(data, "row_filters") && v.row_filters !== null)
		throw invalid("invalid_input", ROW_FILTERS_UNSUPPORTED, "row_filters");
	const syncType = has(data, "sync_type") ? (v.sync_type ?? null) : null;
	if (syncType === "cdc")
		throw invalid(
			"invalid_input",
			`CDC is not supported for ${source.source_type} sources.`,
			"sync_type",
		);
	if (syncType === "xmin")
		throw invalid(
			"invalid_input",
			"xmin replication is only available for Postgres sources.",
			"sync_type",
		);
	// Webhooks keep a table Stripe's events carry and its API reads back; the rest are refused, saying why.
	const webhookRefusal = syncType === "webhook" ? stripeWebhookRefusal(schema.name) : null;
	if (webhookRefusal) throw invalid("invalid_input", webhookRefusal, "sync_type");
	const toWebhook = syncType === "webhook" && schema.sync_type !== "webhook";
	if (
		has(data, "sync_type") &&
		syncType !== "webhook" &&
		(knownWebhookOnly ?? (await webhookOnly(deps, schema, source)))
	)
		throw invalid(
			"invalid_input",
			`${schema.name} can only be synced via webhooks — pick the Webhook sync method.`,
			"sync_type",
		);
	if (has(data, "sync_type")) fields.sync_type = syncType;
	const resulting = has(data, "sync_type") ? syncType : schema.sync_type;
	const incrementalStyle =
		resulting === "incremental" || resulting === "append" || resulting === "webhook";
	if (!has(data, "sync_type") && !incrementalStyle) {
		const unappliable = [
			"incremental_field",
			"incremental_field_type",
			"incremental_field_lookback_seconds",
			"primary_key_columns",
		].filter((field) => has(data, field) && data[field] !== null);
		if (unappliable.length > 0)
			throw invalid(
				"invalid_input",
				`${unappliable.join(", ")} cannot be applied to a schema with sync type ${resulting ?? "not set"} on its own. Include sync_type in the same request to change the sync type.`,
			);
	}
	// A table made incremental, or given a key, needs a key its merge can use.
	const switchesToIncremental = resulting === "incremental" && schema.sync_type !== "incremental";
	if (switchesToIncremental || (resulting === "incremental" && has(data, "primary_key_columns"))) {
		const metadata = config.schema_metadata;
		const known = isRecord(metadata) && Array.isArray(metadata.columns) ? metadata.columns : [];
		const columnNames = new Set(
			known.filter(isRecord).map((column) => pythonText(column.name ?? "").toLowerCase()),
		);
		const requested = has(data, "primary_key_columns") ? (v.primary_key_columns ?? null) : null;
		const unknownKeys = (requested ?? []).filter((key) => !columnNames.has(key.toLowerCase()));
		if (columnNames.size > 0 && unknownKeys.length > 0)
			throw invalid(
				"invalid_input",
				`'${schema.name}' has no column named ${unknownKeys.join(", ")} to merge on.`,
			);
	}
	let refresh = false;
	if (incrementalStyle) {
		if (has(data, "primary_key_columns")) {
			const next = v.primary_key_columns ?? null;
			const kept = config.primary_key_columns;
			if (
				resulting === "incremental" &&
				truthy(kept) &&
				!sameList(next, kept) &&
				schema.table_id !== null
			)
				throw invalid("invalid_input", PRIMARY_KEY_FROZEN);
			config.primary_key_columns = next;
		}
		const field = has(data, "incremental_field") ? (v.incremental_field ?? null) : undefined;
		const fieldChanged =
			(resulting === "incremental" || resulting === "append") &&
			has(data, "incremental_field") &&
			((config.incremental_field ?? null) !== field || config.incremental_field_last_value == null);
		const toWebhook = resulting === "webhook";
		if (has(data, "incremental_field") && !(toWebhook && field === null))
			config.incremental_field = field as string;
		if (has(data, "incremental_field_type") && !(toWebhook && v.incremental_field_type === null))
			config.incremental_field_type =
				v.incremental_field_type as SyncTypeConfig["incremental_field_type"];
		if (resulting === "incremental" && has(data, "incremental_field_lookback_seconds"))
			config.incremental_field_lookback_seconds = v.incremental_field_lookback_seconds ?? null;
		if (fieldChanged && schema.table_id !== null && typeof field === "string") {
			// The cursor moves to the table's highest value of the new field, or the table syncs again from scratch.
			const table = await deps.store.table(schema.table_id);
			let highest: StoredCursor = null;
			if (table && deps.columnMax) highest = await deps.columnMax(table, field).catch(() => null);
			let moved = false;
			if (truthy(highest)) {
				try {
					config.incremental_field_last_value = serializeCursorValue(
						highest,
						config.incremental_field_type ?? null,
					);
					moved = true;
				} catch {
					moved = false;
				}
			}
			if (!moved) {
				config.incremental_field_last_value = null;
				refresh = true;
			}
		}
	}
	const shouldSync = has(data, "should_sync") ? (v.should_sync as boolean) : null;
	// Frequency: a legacy one-minute cadence is lifted to the floor as the schema leaves it.
	let frequency = has(data, "sync_frequency") ? (v.sync_frequency ?? null) : null;
	let interval = schema.sync_frequency_interval;
	const resultingFrequency = frequency || frequencyOf(interval);
	if (resultingFrequency === "1min" && resulting !== "cdc") frequency = "5min";
	let frequencyChanged = false;
	if (frequency) {
		const seconds = syncFrequencyToSeconds(frequency);
		if (seconds !== null && seconds !== interval) {
			frequencyChanged = true;
			fields.sync_frequency_interval = seconds;
			interval = seconds;
		}
	}
	// A table switched to webhook drains hourly unless told (decision 4).
	if (toWebhook && !frequency && interval !== WEBHOOK_SYNC_FREQUENCY_SECONDS) {
		frequencyChanged = true;
		fields.sync_frequency_interval = WEBHOOK_SYNC_FREQUENCY_SECONDS;
		interval = WEBHOOK_SYNC_FREQUENCY_SECONDS;
	}
	if (has(data, "sync_time_of_day") && data.sync_time_of_day !== null) {
		const time = strictTimeOf(pythonText(data.sync_time_of_day));
		if (time === null)
			throw invalid("invalid_input", "Invalid sync time of day", "sync_time_of_day");
		if (time !== schema.sync_time_of_day) fields.sync_time_of_day = time;
	} else if (has(data, "sync_time_of_day") && schema.sync_time_of_day !== null) {
		fields.sync_time_of_day = null;
	}
	const fullRefresh = updateFullRefresh({
		syncType: resulting,
		current: {
			fullRefreshIntervalDays: schema.full_refresh_interval_days,
			fullRefreshTimeOfDay: schema.full_refresh_time_of_day,
			nextFullRefreshAt: schema.next_full_refresh_at,
			syncFrequencySeconds: interval,
		},
		requested: {
			...(has(data, "full_refresh_interval_days")
				? { fullRefreshIntervalDays: v.full_refresh_interval_days ?? null }
				: {}),
			...(has(data, "full_refresh_time_of_day")
				? { fullRefreshTimeOfDay: v.full_refresh_time_of_day ?? null }
				: {}),
		},
		syncFrequencyChanged: frequencyChanged,
		now,
	});
	if (!fullRefresh.ok) throw invalid("invalid_input", fullRefresh.message, fullRefresh.field);
	if (
		fullRefresh.fullRefreshIntervalDays !== schema.full_refresh_interval_days ||
		fullRefresh.fullRefreshTimeOfDay !== schema.full_refresh_time_of_day ||
		fullRefresh.nextFullRefreshAt !== schema.next_full_refresh_at
	) {
		fields.full_refresh_interval_days = fullRefresh.fullRefreshIntervalDays;
		fields.full_refresh_time_of_day = fullRefresh.fullRefreshTimeOfDay;
		fields.next_full_refresh_at = fullRefresh.nextFullRefreshAt;
	}
	if (shouldSync === true && syncType === null && schema.sync_type === null)
		throw invalid("invalid_input", NEVER_SYNCS_WITHOUT_TYPE);
	// Switched to webhook, it is read whole once: what an append sync kept was never read again.
	if (toWebhook) refresh = true;
	// A webhook table turned on again is read whole, as PostHog resets it: what changed while it was off was never noted.
	if (
		shouldSync === true &&
		!schema.should_sync &&
		schema.sync_type === "webhook" &&
		schema.initial_sync_complete
	)
		refresh = true;
	if (refresh) config.reset_pipeline = true;
	if (shouldSync !== null) fields.should_sync = shouldSync;
	if (has(data, "enabled_columns")) fields.enabled_columns = v.enabled_columns ?? null;
	if (has(data, "row_filters")) fields.row_filters = null;
	if (has(data, "api_version")) fields.api_version = v.api_version ?? null;
	// Only the config keys this change sets or removes are written, over the schema as it is then.
	const original = schema.sync_type_config;
	const set: Json = {};
	for (const [key, value] of Object.entries(config))
		if (!has(original, key) || canonical(original[key]) !== canonical(value)) set[key] = value;
	const remove = Object.keys(original).filter((key) => !has(config, key));
	return {
		fields,
		set,
		remove,
		refresh,
		turnedOn: shouldSync === true && !schema.should_sync,
		turnedOff: shouldSync === false && schema.should_sync,
		apiVersionChanged,
		toWebhook,
	};
}

/** Whether a schema ever had a sync: PostHog's schedule exists from its first. */
async function everSynced(deps: WarehouseDeps, schema: WarehouseSchema): Promise<boolean> {
	return (await deps.store.jobs(schema.source_id, { schemas: [schema.id], limit: 1 })).length > 0;
}

/**
 * A planned change written over the schema as it is now, as PostHog writes
 * only what a request changed: a sync turned off, or repinned, is stopped
 * first; the schedule made again; and a sync run now where PostHog's would
 * be triggered — a reset, or a table turned on that never had a schedule.
 */
async function applySchemaChange(
	deps: WarehouseDeps,
	schema: WarehouseSchema,
	plan: SchemaPlan,
	caller: WarehouseCaller,
): Promise<WarehouseSchema> {
	// Its source's webhook before it is switched to one: nothing is written where that is refused.
	if (plan.toWebhook) {
		const source = await sourceAt(deps, schema.source_id);
		await webhookForSwitch(
			deps,
			source,
			{ publicUrl: caller.publicUrl, project: caller.project ?? null },
			caller.now,
		);
	}
	if (plan.turnedOff) await deps.store.cancel(schema.id, SYNC_DISABLED_JOB_ERROR);
	else if (plan.apiVersionChanged) await deps.store.cancel(schema.id);
	const runNow = plan.refresh || (plan.turnedOn && !(await everSynced(deps, schema)));
	const fresh = (await deps.store.schema(schema.id)) ?? schema;
	const config: SyncTypeConfig = { ...fresh.sync_type_config, ...plan.set };
	for (const key of plan.remove) delete config[key];
	const { schema: kept } = await deps.store.putSchema(
		{ ...fresh, ...plan.fields, sync_type_config: config, updated_at: caller.now },
		{ runNow, by: caller.by },
	);
	return kept;
}

/** `PATCH /v0/external_data_schemas/{id}`: its sync settings, checked as PostHog checks them; its schedule made again. */
export async function updateSchema(
	deps: WarehouseDeps,
	id: string,
	body: unknown,
	caller: WarehouseCaller,
) {
	const schema = await schemaAt(deps, id);
	const source = await sourceAt(deps, schema.source_id);
	const data = objectBody(body);
	const v = checkSchemaFields(data, schema);
	const plan = await planSchemaChange(deps, schema, source, data, v, caller.now);
	const kept = await applySchemaChange(deps, schema, plan, caller);
	return schemaOut(deps, kept, caller, false);
}

/** The reason a schema in a batch was not saved, as PostHog writes it (`_validation_error_message`). */
const reasonOf = (error: ApiError) =>
	error.body.attr ? `${error.body.attr}: ${error.body.detail}` : error.body.detail;

/**
 * `PATCH /v0/external_data_sources/{id}/bulk_update_schemas`: several of the
 * source's schemas changed at once. Each item is checked first, and the batch
 * refused whole where one is malformed; then each is changed on its own, one
 * that fails reported with why while the rest are kept. Items asking for
 * `apply_sync_defaults` on a table never set up get discovery's defaults.
 */
export async function bulkUpdateSchemas(
	deps: WarehouseDeps,
	id: string,
	body: unknown,
	caller: WarehouseCaller,
) {
	const source = await sourceAt(deps, id);
	const data = objectBody(body);
	if (!has(data, "schemas")) throw invalid("required", DRF.required, "schemas");
	if (data.schemas === null) throw invalid("null", DRF.null, "schemas");
	if (!Array.isArray(data.schemas)) throw invalid("not_a_list", DRF.list(data.schemas), "schemas");
	if (data.schemas.length === 0) throw invalid("empty", DRF.emptyList, "schemas");
	const items = data.schemas.map((item, index) => {
		const attr = (key: string) => `schemas[${index}].${key}`;
		if (!isRecord(item)) throw invalid("invalid", DRF.notObject(item), `schemas[${index}]`);
		if (!has(item, "id")) throw invalid("required", DRF.required, attr("id"));
		if (typeof item.id !== "string" || !UUID.test(item.id))
			throw invalid("invalid", DRF.uuid, attr("id"));
		if (has(item, "apply_sync_defaults"))
			boolOf(item.apply_sync_defaults, attr("apply_sync_defaults"));
		return { ...item } as Json & { id: string };
	});
	const ids = items.map((item) => item.id.toLowerCase());
	if (new Set(ids).size !== ids.length)
		throw invalid("invalid_input", "Schema updates must contain unique ids");
	const found = new Map(
		(await deps.store.schemas(source.id, true)).map((schema) => [schema.id.toLowerCase(), schema]),
	);
	if (ids.some((schemaId) => !found.has(schemaId)))
		throw invalid("invalid_input", "One or more schemas could not be found for this source");
	const schemaOf = (item: { id: string }) => found.get(item.id.toLowerCase()) as WarehouseSchema;

	// Defaults, discovered once for every item that asks for them.
	const failed = new Map<string, { name: string; reason: string }>();
	const defaulted = new Set<string>();
	const needing = items.filter(
		(item) =>
			truthy(item.apply_sync_defaults) &&
			(item.sync_type ?? null) === null &&
			schemaOf(item).sync_type === null,
	);
	if (needing.length > 0) {
		let discovered: SourceSchema[] | null = null;
		try {
			discovered = await discover(
				deps,
				await configOf(deps, source),
				needing.map((item) => schemaOf(item).name),
			);
		} catch {
			for (const item of needing)
				failed.set(schemaOf(item).id, {
					name: schemaOf(item).name,
					reason:
						"could not read the source to pick default sync settings; check the source credentials",
				});
		}
		if (discovered) {
			const named = new Map(discovered.map((one) => [one.name, one]));
			for (const item of needing) {
				const schema = schemaOf(item);
				const offered = named.get(schema.name);
				if (!offered) {
					failed.set(schema.id, {
						name: schema.name,
						reason: "not found on the source; pull new schemas to refresh the table list",
					});
					continue;
				}
				if (offered.webhookOnly) {
					failed.set(schema.id, {
						name: schema.name,
						reason: "can only be synced via webhooks; set up the webhook sync method instead",
					});
					continue;
				}
				const [defaults] = buildDefaultSchemas([
					{ ...offered, webhookOnly: false, shouldSyncDefault: true },
				]);
				for (const [key, value] of Object.entries(defaults ?? {})) {
					if (key === "name" || key === "should_sync") continue;
					if ((item[key] ?? null) === null) item[key] = value;
				}
				// Discovery just said it is not webhook-only: not asked again.
				defaulted.add(schema.id);
			}
		}
	}
	// Every item's fields checked before anything is written.
	const prepared: { schema: WarehouseSchema; data: Json; v: SchemaFields }[] = [];
	for (const item of items) {
		const schema = schemaOf(item);
		if (failed.has(schema.id)) continue;
		const { id: _id, apply_sync_defaults: _defaults, ...change } = item;
		prepared.push({ schema, data: change, v: checkSchemaFields(change, schema) });
	}
	const updated: WarehouseSchema[] = [];
	let onlyValidation = true;
	for (const { schema, data: change, v } of prepared) {
		try {
			const plan = await planSchemaChange(
				deps,
				schema,
				source,
				change,
				v,
				caller.now,
				defaulted.has(schema.id) ? false : undefined,
			);
			updated.push(await applySchemaChange(deps, schema, plan, caller));
		} catch (error) {
			if (error instanceof ApiError && error.status === 400) {
				failed.set(schema.id, { name: schema.name, reason: reasonOf(error) });
				continue;
			}
			onlyValidation = false;
			// A webhook the deployment cannot make says so, rather than blaming the database.
			if (error instanceof ApiError && error.status === 501) {
				failed.set(schema.id, { name: schema.name, reason: reasonOf(error) });
				continue;
			}
			failed.set(schema.id, {
				name: schema.name,
				reason: "a database error occurred while saving",
			});
		}
	}
	if (failed.size > 0) {
		const reasons = [...failed.values()].map((one) => `${one.name} (${one.reason})`).join("; ");
		throw new ApiError(onlyValidation ? 400 : 503, {
			type: onlyValidation ? "validation_error" : "server_error",
			code: "bulk_schema_save_failed",
			detail: `These schemas in the batch could not be saved: ${reasons}. Any other schemas in the batch were saved successfully — retry the ones listed here.`,
		});
	}
	const tables = await tablesById(deps);
	const secrets = await secretsToMask(deps, source, updated);
	return {
		external_data_schemas: updated.map((schema) =>
			schemaJson(schema, { source, tables, secrets, level: caller.level }),
		),
	};
}

/** `DELETE /v0/external_data_schemas/{id}`: the schema and its table deleted, softly; a running sync stopped. */
export async function deleteSchema(deps: WarehouseDeps, id: string, caller: WarehouseCaller) {
	const schema = await schemaAt(deps, id);
	if (schema.table_id) {
		const table = await deps.store.table(schema.table_id);
		if (table && !table.deleted)
			await deps.store.putTable({
				...table,
				deleted: true,
				deleted_at: caller.now,
				updated_at: caller.now,
			});
	}
	const fresh = (await deps.store.schema(schema.id)) ?? schema;
	await deps.store.putSchema({
		...fresh,
		deleted: true,
		deleted_at: caller.now,
		updated_at: caller.now,
	});
	await deps.store.cancel(schema.id, SCHEMA_DELETED_JOB_ERROR);
}

/**
 * A sync of the schema, now: its schedule made again first where it syncs,
 * as PostHog recovers a schedule that is missing; the job, or null where none
 * was started.
 */
async function syncNow(deps: WarehouseDeps, schema: WarehouseSchema, caller: WarehouseCaller) {
	if (schema.should_sync && schema.sync_type !== null) {
		const { job } = await deps.store.putSchema(schema, { runNow: true, by: caller.by });
		return job;
	}
	return deps.store.startSync(schema.id, caller.by);
}

const notStarted = () =>
	new ApiError(400, {
		type: "validation_error",
		code: "sync_not_started",
		detail: SYNC_NOT_STARTED,
	});

/** `POST /v0/external_data_schemas/{id}/reload`: a sync now, its method kept; 400 where it could not start. */
export async function reloadSchema(deps: WarehouseDeps, id: string, caller: WarehouseCaller) {
	const schema = await schemaAt(deps, id);
	const job = await syncNow(deps, (await deps.store.schema(schema.id)) ?? schema, caller);
	if (!job || job.status === "Failed") throw notStarted();
}

/**
 * `POST /v0/external_data_schemas/{id}/resync`: a running sync stopped, the
 * schema's cursor and table to be read again from scratch (`reset_pipeline`),
 * and a sync now.
 */
export async function resyncSchema(deps: WarehouseDeps, id: string, caller: WarehouseCaller) {
	const schema = await schemaAt(deps, id);
	await deps.store.cancel(schema.id);
	const fresh = (await deps.store.schema(schema.id)) ?? schema;
	const reset: WarehouseSchema = {
		...fresh,
		sync_type_config: { ...fresh.sync_type_config, reset_pipeline: true },
		updated_at: caller.now,
	};
	if (!(reset.should_sync && reset.sync_type !== null)) await deps.store.putSchema(reset);
	const job = await syncNow(deps, reset, caller);
	if (!job || job.status === "Failed") throw notStarted();
}

/**
 * `POST /v0/external_data_schemas/{id}/cancel`: the running sync failed with
 * PostHog's "Sync cancelled by user", and its Workflow stopped. A schema
 * still saying `Running` with nothing running is put right instead.
 */
export async function cancelSchemaSync(deps: WarehouseDeps, id: string, caller: WarehouseCaller) {
	const schema = await schemaAt(deps, id);
	const [latest] = await deps.store.jobs(schema.source_id, { schemas: [schema.id], limit: 1 });
	if (!latest || latest.status !== "Running" || !latest.workflow_id) {
		const running = latest?.status === "Running";
		if (schema.status === "Running" && !running) {
			const fresh = (await deps.store.schema(schema.id)) ?? schema;
			await deps.store.putSchema({
				...fresh,
				status: latest ? latest.status : "Failed",
				latest_error: latest ? latest.latest_error : fresh.latest_error,
				updated_at: caller.now,
			});
			return { detail: STALE_RUNNING_CORRECTED };
		}
		throw new ApiError(400, {
			type: "validation_error",
			code: "no_running_sync",
			detail: NO_RUNNING_SYNC,
		});
	}
	const ended = await deps.store.cancel(schema.id);
	if (!ended || ended.status !== "Failed")
		throw new ApiError(400, {
			type: "validation_error",
			code: "sync_finished",
			detail: SYNC_ALREADY_FINISHED,
		});
	return null;
}

/**
 * `DELETE /v0/external_data_schemas/{id}/delete_data`: the schema's table
 * deleted, softly, its data dropped from the catalog where the deployment
 * can (`dropTable`), and its sync state reset, as `delete_table()` resets
 * it — its cursor, its status and when it last synced gone, its first sync
 * to come again (`reset_pipeline`).
 */
export async function deleteSchemaData(deps: WarehouseDeps, id: string, caller: WarehouseCaller) {
	const schema = await schemaAt(deps, id);
	if (schema.table_id === null) return;
	const table = await deps.store.table(schema.table_id);
	if (table && !table.deleted) {
		await deps.store.putTable({
			...table,
			deleted: true,
			deleted_at: caller.now,
			updated_at: caller.now,
		});
		await dropWithLines(deps, table);
	}
	const fresh = (await deps.store.schema(schema.id)) ?? schema;
	await deps.store.putSchema({
		...fresh,
		table_id: null,
		last_synced_at: null,
		status: null,
		initial_sync_complete: false,
		sync_type_config: { ...resetSyncTypeConfig(fresh.sync_type_config), reset_pipeline: true },
		next_full_refresh_at: restartFullRefreshClock(
			fresh.full_refresh_interval_days,
			fresh.full_refresh_time_of_day,
			caller.now,
		),
		updated_at: caller.now,
	});
}

/**
 * `POST /v0/external_data_schemas/{id}/incremental_fields`: the table
 * discovered again, its credentials checked first: the columns it can sync
 * incrementally on, and the methods it can sync by.
 */
export async function incrementalFields(deps: WarehouseDeps, id: string) {
	const schema = await schemaAt(deps, id);
	const source = await sourceAt(deps, schema.source_id);
	if (!hasJobInputs(source)) throw invalid("invalid_input", "Missing job inputs");
	const config = await configOf(deps, source);
	await checkCredentials(deps, config, schema.name, "Invalid credentials");
	let found: SourceSchema[];
	try {
		found = await discover(deps, config, [schema.name]);
	} catch (error) {
		throw invalid("invalid_input", error instanceof Error ? error.message : pythonText(error));
	}
	if (found.length === 0)
		throw invalid(
			"invalid_input",
			`Could not discover schema ${schema.name}. The connection may be missing SELECT or schema access privileges, or discovery may not support this relation type. Check that the relation exists, restore read privileges, or expose it as a supported table or view, then try again.`,
		);
	const table = found.find((one) => one.name === schema.name);
	if (!table) throw invalid("invalid_input", `Schema with name ${schema.name} not found`);
	return {
		incremental_fields: table.incrementalFields ?? [],
		incremental_available: table.supportsIncremental,
		append_available: table.supportsAppend,
		cdc_available: null,
		xmin_available: null,
		full_refresh_available: !(table.webhookOnly ?? false),
		supports_webhooks: table.supportsWebhooks ?? false,
		webhook_only: table.webhookOnly ?? false,
		available_columns: (table.columns ?? []).map(([field, type, nullable]) => ({
			field,
			label: field,
			type,
			nullable,
		})),
		detected_primary_keys: table.detectedPrimaryKeys ?? null,
		primary_key_detection_supported: false,
	};
}
