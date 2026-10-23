/**
 * Data warehouse imports' sources and their tables (API.md §5.27), held to
 * PostHog's tests of their API at `6e7cc9f`:
 * `products/warehouse_sources/backend/tests/api/test_external_data_source.py`
 * and `test_external_data_schema.py`, their Stripe ones. Each test is named
 * after PostHog's, a parameterized one's rows as pytest names them. They run
 * over a project's real `WarehouseDO`, on `node:sqlite`, with a stand-in for
 * the Workflows it starts, at a clock a test moves. Where PostHog's tests
 * patch `StripeSource.validate_credentials` or `get_schemas`, these hand the
 * API a `validate` or `listSchemas` of their own; where they write a model
 * with the ORM, these write it straight to the object's tables; where they
 * describe a Temporal schedule, these read the object's (`scheduleOf`).
 *
 * Asserted as PostHog asserts, but where Plovent differs by design:
 * - Only Stripe. A test whose source is Postgres or Redshift for no reason
 *   of its own (prefixes, the full-refresh clock, a schedule, a schema
 *   discovery cannot find) uses a Stripe source, and says so.
 * - Errors are this API's: PostHog's `{"message": …}` and `{"detail": …}`
 *   answers are `detail`, beside `type`, `code` and `attr`. Lists are
 *   `{"external_data_sources"}`, `{"external_data_schemas"}`, `{"jobs"}` and
 *   `{"tables"}`, not paginated; instants are ISO 8601 with milliseconds;
 *   `created_by` is the token's id.
 * - A source's secret settings are sealed apart (`WarehouseSource.sealed`)
 *   with `ENCRYPTION_KEY`, so a test reading `job_inputs` for a secret opens
 *   them. Kept settings are read back as given: an integration id sent as
 *   `"42"` is kept as the number PostHog's config makes it, where PostHog's
 *   encrypted field reads every value back as text. A stored config that
 *   "cannot be parsed" is one sealed with another key.
 * - There is no Temporal: a schema's schedule is made again whenever it is
 *   saved, and stopped while it does not sync, where PostHog pauses it. A
 *   table turned on that never synced is synced at once, as PostHog's
 *   newly made schedule is triggered; a cancel fails the job with PostHog's
 *   "Sync cancelled by user" and stops its Workflow, as PostHog's v3
 *   pipeline does. A table's highest cursor value is asked of `columnMax`.
 * - `cdc` and `xmin` syncs are refused, and so is direct query: PostHog's
 *   own messages where it has them for Stripe. `webhook` syncs, and a
 *   source's webhook, are `warehouse-webhooks.node.test.ts`'s; a source's
 *   answer adds its `webhook`, in brief, after PostHog's keys.
 *
 * Left out:
 * - Other source types, and what only they do: Postgres, MySQL, BigQuery,
 *   Snowflake, Trino, Zendesk, Freshdesk, ServiceNow, Okta, Kafka, Github,
 *   Sentry, Hubspot, Custom and AmazonS3 tests (`test_create_direct_*`,
 *   `test_create_trino_*`, `test_create_external_data_source_bigquery_*`,
 *   `test_create_postgres_*`, `test_database_schema` (a real Postgres),
 *   `test_database_schema_postgres_*`, `test_database_schema_xmin_*`,
 *   `test_database_schema_zendesk_*`, `test_database_schema_captures_only_unexpected_source_errors`,
 *   `test_database_schema_rejects_source_without_schema_discovery`,
 *   `test_internal_postgres`, `test_blocks_internal_host`,
 *   `test_update_*_password_*`, `test_update_with_host_change_*`,
 *   `test_update_*_subdomain_*`, `test_update_servicenow_*`,
 *   `test_update_okta_*`, `test_update_custom_*`, `test_kafka_*`,
 *   `test_update_after_get_preserves_snowflake_keypair_private_key`,
 *   `test_get_github_*`, `test_update_after_get_preserves_github_pat`,
 *   `test_update_with_non_host_job_input_change_revalidates_credentials`,
 *   `test_update_blocks_internal_host*`, `test_snowflake_auth_type_create_and_update`,
 *   `test_bigquery_create_and_update`, `test_create_custom_source_per_team_limit`,
 *   `TestBigQuerySwitchGroups`, `TestGithubMultiRepoPatch`, `TestFanoutParentCreation`,
 *   `TestFanoutParentSelection`, `TestAvailableColumnsAcrossSqlSources`'s SQL
 *   rows, `TestExternalDataSchemaRowFilters`'s Postgres tests,
 *   `test_incremental_fields_postgres`, `test_incremental_fields_cdc_available_gating`,
 *   `test_incremental_fields_xmin_available_gating`, every xmin test, and the
 *   rows of `test_switching_to_incremental_requires_a_key_the_merge_can_use`
 *   that need a source that reads keys off its tables.
 * - Direct query: `test_*direct*`, `test_connections_*`,
 *   `test_refresh_schemas_direct_postgres_*`, `test_update_source_rejects_auto_sync_for_direct_query`,
 *   `test_create_external_data_source_direct_query_enabled`,
 *   `test_patch_external_data_source_toggles_direct_query_enabled`,
 *   `test_source_prefix_rejects_direct_unsupported_source_type`,
 *   `test_source_prefix_accepts_direct_mysql`.
 * - Webhooks, ported in `warehouse-webhooks.node.test.ts`: `TestCreateWebhook`,
 *   `TestWebhookInfo`, `TestDeleteWebhook`, `TestDestroySourceCleansUpWebhook`,
 *   `test_update_schema_to_webhook_*`, `test_update_webhook_schema_reenable_*`,
 *   `test_bulk_update_schemas_webhook_reconcile_raising_does_not_500`.
 * - CDC: every `*cdc*` test, `TestCheckCDCPrerequisitesForSource`,
 *   `TestCheckCDCPrerequisitesWizard`, `TestEnableCDC`, `TestDisableCDC`,
 *   `TestRepairCDC`, `TestUpdateCDCSettings`, `TestCDCJobInputsExposure`,
 *   `TestCDCStatus`, `TestResumeCDC`, `TestDestroySourceCleansUpCompanionTables`,
 *   `TestSerializerLostUpdateProtection` (a CDC extract's writes),
 *   `test_patch_external_data_source_preserves_cdc_config_when_schema_cleared`,
 *   `test_sync_now_leaves_a_halted_cdc_schema_failed`.
 * - OAuth and SSH: `TestOAuthAccountsEndpoint`, `TestGetOAuthIntegrationKinds`,
 *   `TestCredentialAccountsEndpoint`, `TestGetCredentialAccountFieldNames`,
 *   `test_*ssh_tunnel*`.
 * - Billing and revenue analytics: `test_revenue_analytics_*`,
 *   `test_enabling_revenue_analytics_creates_person_join`,
 *   `test_disabling_revenue_analytics_removes_person_join`.
 * - Endpoints not built here: `setup` (`TestExternalDataSourceSetup`),
 *   `store_credentials` and `connect_link` (`TestExternalDataSourceStoreCredentials`,
 *   `TestExternalDataSourceConnectLink`), `preview_resource` and
 *   `draft_custom_manifest` (`TestExternalDataSourcePreviewAndCustomPayload`),
 *   `direct_connection_options` (`TestGetDirectConnectionMetadata`), `destinations`
 *   (`test_destinations_are_attached_before_the_first_sync_is_scheduled`,
 *   `test_a_source_created_without_destinations_is_unchanged`).
 * - Temporal itself: `test_create_external_data_source_creates_discovery_schedule`
 *   and `test_delete_external_data_source_tears_down_discovery_schedule`
 *   (Stripe's catalog is fixed, so there is no discovery schedule),
 *   `test_bulk_update_schemas_fails_when_schedule_update_fails_after_save`
 *   (a schedule is made with the schema, not after it),
 *   `test_cancel_legacy_pipeline_*` (one pipeline here),
 *   `test_missing_schedule_without_a_sync_frequency_is_reported` and the
 *   `enable_without_frequency`, `retime_without_frequency` and
 *   `disable_without_frequency` rows of `test_schedule_needs_a_usable_sync_frequency`
 *   (a schema's interval is never null here).
 * - Organizations, permissions and PostHog's own machinery: query counts
 *   (`test_*query_count*`, `test_list_external_data_source_query_count_does_not_scale_with_sources`),
 *   system-managed sources (`test_system_managed_source_*`), analytics
 *   events (`test_*_reports_analytics_event`), the activity log
 *   (`test_update_schema_sync_type_is_logged_to_activity`), error capture
 *   (the capture halves of the `*capture*` tests, whose messages are held
 *   here), `TestSensitiveFieldClassification` and `TestHasPreservedCredentials`
 *   (PostHog's registry of every source),
 *   `test_direct_connection_options_is_a_read_action`, and MCP transport details:
 *   `test_create_external_data_source_transport_user_agent_upgrades_mcp_created_via`,
 *   `test_create_external_data_source_self_driving_via_proxied_mcp_user_agent`,
 *   `test_unresolved_secret_ref_rejected` (the MCP's `secretRef`).
 * - Versions: `test_api_version_deprecation_surfaces_for_deprecated_pin`,
 *   `test_api_version_deprecation_surfaces_for_deprecated_override_only`,
 *   `test_incremental_fields_probe_uses_schema_pin_over_source_pin`,
 *   `test_sync_type_gate_probes_under_incoming_api_version` and
 *   `test_setting_override_on_unregistered_source_type_returns_400`: one
 *   Stripe version is supported, none deprecated, and the checks are handed
 *   none.
 * - The Stripe check's own messages (`test_database_schema_stripe_permissions_error`),
 *   which are its tests', and row counts discovery is never asked for
 *   (`test_database_schema_does_not_request_row_counts`).
 */

import {
	objectWarehouse,
	sealedFor,
	STRIPE_API_VERSION,
	STRIPE_ENDPOINTS,
	type SourceSchema,
	type SyncParams,
	WarehouseDO,
	type WarehouseJob,
	type WarehouseSchema,
	type WarehouseSource,
	WarehouseState,
	type WarehouseTable,
} from "@plovent/warehouse";
import { uuidT } from "@plovent/schema";
import { secretBox } from "@plovent/secrets";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { nodeSql } from "../../destinations/src/sql.fixture.ts";
import { type ApiEnv, handleApi } from "./api.ts";
import { ApiError } from "./errors.ts";
import { MemoryTokenStore } from "./tokens.ts";
import {
	discoveryProblem,
	INVALID_CREDENTIALS_FALLBACK_MESSAGE,
	type WarehouseDeps,
} from "./warehouse.ts";

const ADMIN = "admin-secret-for-tests";
const KEY = btoa(String.fromCharCode(...new Uint8Array(32).map((_, i) => i)));
const OTHER_KEY = btoa(String.fromCharCode(...new Uint8Array(32).map((_, i) => 255 - i)));
/** When each test starts. */
const NOW = Date.parse("2026-10-01T00:00:00Z");
const MINUTE = 60_000;

type Json = Record<string, unknown>;

interface Answer {
	status: number;
	body: Json;
	headers: Headers;
}

beforeEach(() => {
	vi.useFakeTimers({ toFake: ["Date"] });
	vi.setSystemTime(NOW);
});
afterEach(() => vi.useRealTimers());

/** Time passing between two requests, as it does between PostHog's. */
const later = (ms = 1000) => vi.setSystemTime(Date.now() + ms);

/** A value at a dotted path: `schemas.0.table.name`. */
function at(value: unknown, path: string): unknown {
	let here = value;
	for (const key of path.split(".")) {
		if (here === null || typeof here !== "object") return undefined;
		here = (here as Record<string, unknown>)[key];
	}
	return here;
}

const list = (value: unknown) => (Array.isArray(value) ? (value as Json[]) : []);

/**
 * A project: its imports object and its tables, the Workflows the object
 * started and stopped, and the checks PostHog's tests patch, as stand-ins a
 * test can change.
 */
async function project(id = "test", options: { box?: boolean } = {}) {
	const env: ApiEnv = { ADMIN_TOKEN: ADMIN, PROJECT_ID: id };
	const tokens = new MemoryTokenStore();
	let alarm: number | null = null;
	const started: SyncParams[] = [];
	const stopped: string[] = [];
	/** What the Workflows binding does: start each, or refuse; stop each, or fail to. */
	const workflow = { refuseStart: false, failStop: false };
	const sql = nodeSql();
	const ctx = {
		storage: {
			sql,
			getAlarm: async () => alarm,
			setAlarm: async (at: number) => void (alarm = at),
		},
	};
	const bindings = {
		WAREHOUSE_SYNCS: {
			create: async ({ params }: { id: string; params: SyncParams }) => {
				if (workflow.refuseStart) throw new Error("temporal unavailable");
				started.push(params);
			},
			get: async (jobId: string) => ({
				terminate: async () => {
					if (workflow.failStop) throw new Error("workflow not found");
					stopped.push(jobId);
				},
			}),
		},
	};
	const object = new WarehouseDO(ctx as never, bindings as never);
	const store = objectWarehouse({ getByName: () => object } as never, id);
	const box = await secretBox(KEY);
	const validate = vi.fn<WarehouseDeps["validate"]>(async () => ({ ok: true }));
	const deps: WarehouseDeps = { store, box: options.box === false ? null : box, validate };
	const call = async (
		method: string,
		path: string,
		body?: unknown,
		token = ADMIN,
	): Promise<Answer> => {
		const response = await handleApi(
			new Request(`https://example.com${path}`, {
				method,
				headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
				...(body === undefined ? {} : { body: JSON.stringify(body) }),
			}),
			env,
			{ tokens, now: () => Date.now(), warehouse: deps },
		);
		if (!response) throw new Error(`nothing answered ${method} ${path}`);
		const text = await response.text();
		return {
			status: response.status,
			body: text ? (JSON.parse(text) as Json) : {},
			headers: response.headers,
		};
	};
	/** A token holding only these scopes. */
	const issue = async (scopes: string[]) => {
		const made = await call("POST", "/v0/tokens", { label: "test", scopes });
		expect(made.status, JSON.stringify(made.body)).toBe(201);
		return made.body.token as string;
	};
	const state = new WarehouseState(sql);
	return { id, call, issue, deps, state, store, box, started, stopped, workflow };
}

type Project = Awaited<ReturnType<typeof project>>;

// ---- PostHog's fixtures --------------------------------------------------------

/** Stripe's settings as PostHog's tests send them. */
const STRIPE_KEY = { auth_method: { selection: "api_key", stripe_secret_key: "sk_test_123" } };

/** A create request, as `self.client.post(…/external_data_sources/, data={…})`. */
const createBody = (payload: Json = {}, extra: Json = {}): Json => ({
	source_type: "Stripe",
	created_via: "web",
	payload: { ...STRIPE_KEY, ...payload },
	...extra,
});

const fullRefresh = (...names: string[]) =>
	names.map((name) => ({ name, should_sync: true, sync_type: "full_refresh" }));

/**
 * A source written straight to its table, as `ExternalDataSource.objects.create`
 * writes one; its secret settings sealed, as the API keeps them.
 */
async function sourceRecord(
	p: Project,
	overrides: Partial<WarehouseSource> = {},
	secrets: Json | null = { stripe_secret_key: "sk_test_123" },
): Promise<WarehouseSource> {
	const id = overrides.id ?? uuidT(Date.now());
	const source: WarehouseSource = {
		id,
		source_type: "Stripe",
		job_inputs: { auth_method: { selection: "api_key" } },
		sealed: secrets ? await p.box.seal(secrets, sealedFor(id)) : null,
		api_version: null,
		prefix: "test",
		description: null,
		created_via: "web",
		created_by: "admin",
		created_at: Date.now(),
		updated_at: Date.now(),
		deleted: false,
		deleted_at: null,
		...overrides,
	};
	p.state.putSource(source);
	return source;
}

/** A schema written straight to its table, with `ExternalDataSchema`'s defaults: `Customers`, syncing, of no sync type. */
function schemaRecord(
	p: Project,
	sourceId: string,
	overrides: Partial<WarehouseSchema> = {},
): WarehouseSchema {
	const schema: WarehouseSchema = {
		id: uuidT(Date.now()),
		source_id: sourceId,
		name: "Customers",
		label: null,
		description: null,
		table_id: null,
		should_sync: true,
		auto_disabled_at: null,
		latest_error: null,
		status: null,
		last_synced_at: null,
		sync_type: null,
		sync_type_config: {},
		sync_frequency_interval: 6 * 3600,
		sync_time_of_day: null,
		full_refresh_interval_days: null,
		next_full_refresh_at: null,
		full_refresh_time_of_day: null,
		initial_sync_complete: false,
		enabled_columns: null,
		row_filters: null,
		api_version: null,
		created_at: Date.now(),
		updated_at: Date.now(),
		deleted: false,
		deleted_at: null,
		...overrides,
	};
	p.state.putSchema(schema);
	return schema;
}

/** A synced table written straight to its table, as `DataWarehouseTable.objects.create`. */
function tableRecord(p: Project, overrides: Partial<WarehouseTable> = {}): WarehouseTable {
	const name = overrides.name ?? "test_table";
	const table: WarehouseTable = {
		id: uuidT(Date.now()),
		name,
		namespace: "warehouse",
		table: name,
		external_data_source_id: null,
		columns: {},
		column_order: [],
		row_count: null,
		created_via: "source",
		created_by: null,
		created_at: Date.now(),
		updated_at: Date.now(),
		deleted: false,
		deleted_at: null,
		...overrides,
	};
	p.state.putTable(table);
	return table;
}

/** A job written straight to its table, as `ExternalDataJob.objects.create`: made now unless said. */
function jobRecord(
	p: Project,
	source: WarehouseSource,
	schema: WarehouseSchema,
	overrides: Partial<WarehouseJob> = {},
): WarehouseJob {
	const createdAt = overrides.created_at ?? Date.now();
	const job: WarehouseJob = {
		id: uuidT(createdAt),
		source_id: source.id,
		schema_id: schema.id,
		status: "Completed",
		rows_synced: 0,
		latest_error: null,
		workflow_id: null,
		billable: true,
		created_by: null,
		created_at: createdAt,
		finished_at: null,
		...overrides,
	};
	p.state.createJob(job);
	return job;
}

/** `_make_schema_with_table`: a schema syncing into a table of its name. */
function schemaWithTable(
	p: Project,
	source: WarehouseSource,
	name: string,
	options: {
		status?: WarehouseSchema["status"];
		latest_error?: string;
		should_sync?: boolean;
		row_count?: number;
	} = {},
): WarehouseSchema {
	const table = tableRecord(p, {
		name,
		external_data_source_id: source.id,
		row_count: options.row_count ?? 0,
	});
	return schemaRecord(p, source.id, {
		name,
		table_id: table.id,
		status: options.status ?? null,
		latest_error: options.latest_error ?? null,
		should_sync: options.should_sync ?? true,
	});
}

const kept = (p: Project, id: unknown) => p.state.schema(String(id)) as WarehouseSchema;
const keptSource = (p: Project, id: unknown) => p.state.source(String(id)) as WarehouseSource;
const opened = async (p: Project, source: WarehouseSource): Promise<Json> =>
	source.sealed === null ? {} : p.box.open<Json>(source.sealed, sealedFor(source.id));

/** Discovery as PostHog's tests patch `get_schemas`. */
const discovered = (...schemas: Partial<SourceSchema>[]): SourceSchema[] =>
	schemas.map((schema) => ({
		name: "",
		supportsIncremental: false,
		supportsAppend: false,
		...schema,
	}));

/** `create_external_data_source_ok`: a Stripe source of seven tables, `Charge` off at 01:00. */
async function createSourceOk(p: Project): Promise<string> {
	const made = await p.call("POST", "/v0/external_data_sources", {
		source_type: "Stripe",
		payload: {
			...STRIPE_KEY,
			schemas: [
				...fullRefresh(
					"BalanceTransaction",
					"Subscription",
					"Customer",
					"Product",
					"Price",
					"Invoice",
				),
				{
					name: "Charge",
					should_sync: false,
					sync_type: "full_refresh",
					sync_time_of_day: "01:00:00",
				},
			],
		},
	});
	expect(made.status, JSON.stringify(made.body)).toBe(201);
	return made.body.id as string;
}

const schemaNamed = (p: Project, sourceId: string, name: string) =>
	p.state.schemas(sourceId).find((schema) => schema.name === name) as WarehouseSchema;

/** The frontend's whole-form PATCH of a schema, as `TestUpdateExternalDataSchema` sends it. */
const formPatch = (schema: WarehouseSchema, change: Json): Json => ({
	id: schema.id,
	name: schema.name,
	should_sync: true,
	incremental: false,
	status: "Completed",
	sync_type: "full_refresh",
	incremental_field: null,
	incremental_field_type: null,
	sync_frequency: "6hour",
	sync_time_of_day: "00:00:00",
	...change,
});

// ---- test_external_data_source.py: TestExternalDataSource ------------------------

describe("TestExternalDataSource", () => {
	it("test_list_serializes_trimmed_schema_shape_while_retrieve_stays_full", async () => {
		const p = await project();
		const source = await sourceRecord(p, { prefix: "trim" });
		schemaWithTable(p, source, "Customers", { row_count: 42 });
		const listed = await p.call("GET", "/v0/external_data_sources");
		expect(listed.status).toBe(200);
		const schema = at(listed.body, "external_data_sources.0.schemas.0") as Json;
		expect(new Set(Object.keys(schema))).toEqual(
			new Set([
				"id",
				"name",
				"label",
				"should_sync",
				"status",
				"sync_type",
				"last_synced_at",
				"latest_error",
				"table",
			]),
		);
		expect(at(schema, "table.row_count")).toBe(42);
		expect(at(schema, "table.name")).toBe("Customers");
		expect(schema).toHaveProperty("sync_type");
		const detail = await p.call("GET", `/v0/external_data_sources/${source.id}`);
		expect(detail.status).toBe(200);
		const whole = at(detail.body, "schemas.0") as Json;
		expect(whole).toHaveProperty("sync_type");
		expect(whole).toHaveProperty("available_columns");
	});

	it("test_list_source_status_and_latest_error_reflect_syncing_schemas", async () => {
		const p = await project();
		const source = await sourceRecord(p, { prefix: "status" });
		schemaWithTable(p, source, "Customers", {
			status: "Failed",
			latest_error: "boom",
			should_sync: true,
		});
		schemaWithTable(p, source, "Old", { status: "Completed", should_sync: false });
		const result = at(
			(await p.call("GET", "/v0/external_data_sources")).body,
			"external_data_sources.0",
		);
		expect(at(result, "status")).toBe("Failed");
		expect(at(result, "latest_error")).toBe("boom");
	});

	describe("test_latest_error_masks_credentials", () => {
		it.each([
			["stored_secret", "Stripe rejected key sk_test_123 for this account", "sk_test_123"],
			[
				"url_query_param",
				"HTTP 503 for https://api.example.com/v1/items?api_key=abc123xyz&page=2",
				"abc123xyz",
			],
			[
				"url_userinfo",
				"could not connect to postgres://admin:hunter2secret@db.example.com:5432",
				"hunter2secret",
			],
			[
				"bearer_header",
				"401 Unauthorized, sent Authorization: Bearer eyJhbGciOiJIUzI1NiJ9.payload",
				"eyJhbGci",
			],
		])("%s", async (_name, error, secret) => {
			const p = await project();
			const source = await sourceRecord(p, { prefix: "redact" });
			schemaWithTable(p, source, "Customers", {
				status: "Failed",
				latest_error: error,
				should_sync: true,
			});
			const listed = at(
				(await p.call("GET", "/v0/external_data_sources")).body,
				"external_data_sources.0",
			);
			const detail = (await p.call("GET", `/v0/external_data_sources/${source.id}`)).body;
			const schemas = (await p.call("GET", "/v0/external_data_schemas")).body;
			const errors = [
				at(listed, "latest_error"),
				at(listed, "schemas.0.latest_error"),
				at(detail, "latest_error"),
				at(detail, "schemas.0.latest_error"),
				at(schemas, "external_data_schemas.0.latest_error"),
			];
			for (const masked of errors) {
				expect(masked).toContain("***");
				expect(masked).not.toContain(secret);
			}
		});
	});

	it("test_create_external_data_source", async () => {
		const p = await project();
		const made = await p.call(
			"POST",
			"/v0/external_data_sources",
			createBody({ schemas: fullRefresh(...STRIPE_ENDPOINTS) }),
		);
		expect(made.status, JSON.stringify(made.body)).toBe(201);
		// Every schema in the request becomes a row: one per Stripe endpoint.
		expect(p.state.schemas(String(made.body.id))).toHaveLength(STRIPE_ENDPOINTS.length);
		// Pinned to the source type's default vendor API version at creation.
		expect(keptSource(p, made.body.id).api_version).toBe("2024-09-30.acacia");
	});

	it("test_create_surfaces_400_when_credential_probe_raises", async () => {
		const p = await project();
		p.deps.validate = vi.fn(async () => {
			throw new TypeError("boom");
		});
		const made = await p.call(
			"POST",
			"/v0/external_data_sources",
			createBody({ schemas: fullRefresh(...STRIPE_ENDPOINTS) }),
		);
		expect(made.status).toBe(400);
		expect(made.body.detail).toBe(INVALID_CREDENTIALS_FALLBACK_MESSAGE);
		expect(p.state.sources(true)).toEqual([]);
	});

	it("test_api_version_pin_is_read_only_via_api", async () => {
		const p = await project();
		const source = await sourceRecord(p);
		const changed = await p.call("PATCH", `/v0/external_data_sources/${source.id}`, {
			api_version: "2099-01-01",
			prefix: source.prefix,
		});
		expect(changed.status, JSON.stringify(changed.body)).toBe(200);
		expect(keptSource(p, source.id).api_version).toBe(source.api_version);
	});

	it("test_create_canonicalizes_incremental_field_label_to_declared_field", async () => {
		const p = await project();
		const made = await p.call(
			"POST",
			"/v0/external_data_sources",
			createBody({
				schemas: [
					{
						name: "Customer",
						should_sync: true,
						sync_type: "append",
						incremental_field: "created_at",
						incremental_field_type: "datetime",
					},
				],
			}),
		);
		expect(made.status, JSON.stringify(made.body)).toBe(201);
		const schema = schemaNamed(p, String(made.body.id), "Customer");
		expect(schema.sync_type_config.incremental_field).toBe("created");
		expect(schema.sync_type_config.incremental_field_type).toBe("integer");
	});

	it("test_create_rejects_row_filters_for_source_without_pushdown", async () => {
		const p = await project();
		const made = await p.call(
			"POST",
			"/v0/external_data_sources",
			createBody({
				schemas: [
					{
						name: "Customer",
						should_sync: true,
						sync_type: "full_refresh",
						row_filters: [{ column: "id", operator: ">", value: "10" }],
					},
				],
			}),
		);
		expect(made.status).toBe(400);
		expect(JSON.stringify(made.body)).toContain("not supported for this source type");
		expect(p.state.sources(true)).toEqual([]);
	});

	it("test_create_external_data_source_delete_on_non_list_schemas", async () => {
		const p = await project();
		const made = await p.call("POST", "/v0/external_data_sources", createBody({ schemas: false }));
		expect(made.status).toBe(400);
		expect(p.state.sources(true)).toEqual([]);
	});

	describe("test_create_external_data_source_defaults_schemas", () => {
		it.each([
			["omitted", {}],
			["empty_list", { schemas: [] }],
		])("%s", async (_name, extra) => {
			const p = await project();
			const made = await p.call("POST", "/v0/external_data_sources", createBody(extra));
			expect(made.status, JSON.stringify(made.body)).toBe(201);
			expect(p.state.schemas(String(made.body.id)).some((schema) => schema.should_sync)).toBe(true);
		});
	});

	it("test_create_external_data_source_delete_on_bad_schema", async () => {
		const p = await project();
		const made = await p.call(
			"POST",
			"/v0/external_data_sources",
			createBody({ schemas: fullRefresh("SomeOtherSchema") }),
		);
		expect(made.status).toBe(400);
		expect(p.state.sources(true)).toEqual([]);
	});

	describe("test_create_external_data_source_persists_created_via", () => {
		it.each(["web", "api", "mcp"])("%s", async (createdVia) => {
			const p = await project();
			const made = await p.call(
				"POST",
				"/v0/external_data_sources",
				createBody({ schemas: fullRefresh("Customer") }, { created_via: createdVia }),
			);
			expect(made.status, JSON.stringify(made.body)).toBe(201);
			expect(keptSource(p, made.body.id).created_via).toBe(createdVia);
		});
	});

	it("test_create_external_data_source_defaults_created_via_to_api_when_missing", async () => {
		const p = await project();
		const made = await p.call("POST", "/v0/external_data_sources", {
			source_type: "Stripe",
			payload: { ...STRIPE_KEY, schemas: fullRefresh("Customer") },
		});
		expect(made.status, JSON.stringify(made.body)).toBe(201);
		expect(keptSource(p, made.body.id).created_via).toBe("api");
	});

	describe("test_create_external_data_source_rejects_invalid_created_via", () => {
		it.each([
			["garbage_value", "hacker"],
			["wizard_is_not_caller_settable", "wizard"],
			["self_driving_is_not_caller_settable", "self_driving"],
		])("%s", async (_name, createdVia) => {
			const p = await project();
			const made = await p.call(
				"POST",
				"/v0/external_data_sources",
				createBody({ schemas: fullRefresh("Customer") }, { created_via: createdVia }),
			);
			expect(made.status).toBe(400);
			expect(made.body.attr).toBe("created_via");
			expect(p.state.sources(true)).toEqual([]);
		});
	});

	it("test_patch_external_data_source_ignores_created_via", async () => {
		const p = await project();
		const source = await sourceRecord(p, { created_via: "web" });
		const changed = await p.call("PATCH", `/v0/external_data_sources/${source.id}`, {
			created_via: "mcp",
		});
		expect(changed.status, JSON.stringify(changed.body)).toBe(200);
		expect(keptSource(p, source.id).created_via).toBe("web");
	});

	it("test_patch_external_data_source_accepts_null_created_via", async () => {
		const p = await project();
		const source = await sourceRecord(p, { created_via: null });
		const changed = await p.call("PATCH", `/v0/external_data_sources/${source.id}`, {
			created_via: null,
			description: "edited",
		});
		expect(changed.status, JSON.stringify(changed.body)).toBe(200);
		expect(keptSource(p, source.id).created_via).toBeNull();
		expect(keptSource(p, source.id).description).toBe("edited");
	});

	it("test_bulk_update_schemas", async () => {
		const p = await project();
		const source = await sourceRecord(p);
		const one = schemaRecord(p, source.id, {
			name: "Customers",
			should_sync: true,
			sync_type: "full_refresh",
		});
		const two = schemaRecord(p, source.id, {
			name: "Invoices",
			should_sync: true,
			sync_type: "full_refresh",
		});
		const changed = await p.call(
			"PATCH",
			`/v0/external_data_sources/${source.id}/bulk_update_schemas`,
			{
				schemas: [
					{ id: one.id, should_sync: false },
					{ id: two.id, should_sync: false },
				],
			},
		);
		expect(changed.status, JSON.stringify(changed.body)).toBe(200);
		expect(
			Object.fromEntries(
				list(changed.body.external_data_schemas).map((schema) => [schema.id, schema.should_sync]),
			),
		).toEqual({ [one.id]: false, [two.id]: false });
		expect(kept(p, one.id).should_sync).toBe(false);
		expect(kept(p, two.id).should_sync).toBe(false);
	});

	it("test_bulk_update_schemas_sets_primary_key_columns", async () => {
		const p = await project();
		const source = await sourceRecord(p);
		const schemas = ["Customers", "Invoices"].map((name) =>
			schemaRecord(p, source.id, {
				name,
				should_sync: true,
				sync_type: "incremental",
				sync_type_config: { incremental_field: "updated_at", incremental_field_type: "datetime" },
			}),
		);
		const changed = await p.call(
			"PATCH",
			`/v0/external_data_sources/${source.id}/bulk_update_schemas`,
			{
				schemas: schemas.map((schema) => ({ id: schema.id, primary_key_columns: ["id"] })),
			},
		);
		expect(changed.status, JSON.stringify(changed.body)).toBe(200);
		expect(
			list(changed.body.external_data_schemas).map((schema) => schema.primary_key_columns),
		).toEqual([["id"], ["id"]]);
		for (const schema of schemas)
			expect(kept(p, schema.id).sync_type_config.primary_key_columns).toEqual(["id"]);
	});

	it("test_bulk_update_schemas_sets_full_refresh_interval", async () => {
		const p = await project();
		const source = await sourceRecord(p);
		const schema = schemaRecord(p, source.id, {
			name: "Customers",
			should_sync: true,
			sync_type: "incremental",
			sync_type_config: { incremental_field: "updated_at", incremental_field_type: "datetime" },
		});
		const changed = await p.call(
			"PATCH",
			`/v0/external_data_sources/${source.id}/bulk_update_schemas`,
			{
				schemas: [
					{ id: schema.id, full_refresh_interval_days: 7, full_refresh_time_of_day: "03:00:00" },
				],
			},
		);
		expect(changed.status, JSON.stringify(changed.body)).toBe(200);
		expect(at(changed.body, "external_data_schemas.0.full_refresh_interval_days")).toBe(7);
		const after = kept(p, schema.id);
		expect(after.full_refresh_interval_days).toBe(7);
		expect(after.full_refresh_time_of_day).toBe("03:00:00");
		expect(after.next_full_refresh_at).not.toBeNull();
		expect(new Date(after.next_full_refresh_at as number).toISOString().slice(11, 19)).toBe(
			"03:00:00",
		);
	});

	it("test_bulk_update_schemas_runs_deferred_temporal_updates", async () => {
		// Enabled schema: a frequency change makes its schedule again at the new cadence.
		const p = await project();
		const source = await sourceRecord(p);
		const schema = schemaRecord(p, source.id, {
			name: "Customers",
			should_sync: true,
			sync_type: "full_refresh",
		});
		const changed = await p.call(
			"PATCH",
			`/v0/external_data_sources/${source.id}/bulk_update_schemas`,
			{
				schemas: [{ id: schema.id, sync_frequency: "7day" }],
			},
		);
		expect(changed.status, JSON.stringify(changed.body)).toBe(200);
		expect(kept(p, schema.id).sync_frequency_interval).toBe(7 * 86_400);
		expect(p.state.scheduleOf(schema.id).schedule?.everySeconds).toBe(7 * 86_400);
	});

	it("test_bulk_update_schemas_runs_source_discovery_outside_transaction", async () => {
		// Whether the table can only sync by webhook is asked of discovery once, before the schema is written.
		const p = await project();
		const listSchemas = vi.fn<NonNullable<WarehouseDeps["listSchemas"]>>(async () => []);
		p.deps.listSchemas = listSchemas;
		const source = await sourceRecord(p);
		const schema = schemaRecord(p, source.id, {
			name: "Customers",
			should_sync: false,
			sync_type: "full_refresh",
		});
		const changed = await p.call(
			"PATCH",
			`/v0/external_data_sources/${source.id}/bulk_update_schemas`,
			{
				schemas: [{ id: schema.id, should_sync: true, sync_type: "full_refresh" }],
			},
		);
		expect(changed.status, JSON.stringify(changed.body)).toBe(200);
		expect(listSchemas).toHaveBeenCalledTimes(1);
		expect(listSchemas.mock.calls[0]?.[2]).toEqual(["Customers"]);
		expect(kept(p, schema.id).should_sync).toBe(true);
	});

	describe("test_bulk_update_schemas_one_schema_failing_does_not_block_others", () => {
		it.each([
			["db_error", new Error("the connection is closed"), 503, "database"],
			[
				"validation_error",
				new ApiError(400, {
					type: "validation_error",
					code: "invalid_input",
					detail: "Table1 cannot be changed",
				}),
				400,
				"cannot be changed",
			],
		])("%s", async (_name, failure, status, detail) => {
			const p = await project();
			const source = await sourceRecord(p);
			const schemas = [0, 1, 2].map((i) =>
				schemaRecord(p, source.id, {
					name: `Table${i}`,
					should_sync: true,
					sync_type: "full_refresh",
				}),
			);
			const original = schemas[1]?.sync_frequency_interval;
			let attempted = 0;
			const store = p.deps.store;
			p.deps.store = {
				...store,
				putSchema: async (schema, options) => {
					attempted++;
					if (attempted === 2) throw failure;
					return store.putSchema(schema, options);
				},
			};
			const changed = await p.call(
				"PATCH",
				`/v0/external_data_sources/${source.id}/bulk_update_schemas`,
				{
					schemas: schemas.map((schema) => ({ id: schema.id, sync_frequency: "7day" })),
				},
			);
			// Every schema is attempted despite the second one failing.
			expect(attempted).toBe(3);
			expect(changed.status).toBe(status);
			const said = String(changed.body.detail);
			expect(said).toContain("Table1");
			expect(said).toContain(detail);
			expect(said).not.toContain("Table0");
			expect(said).not.toContain("Table2");
			// The schemas before and after the failure are kept; the one that failed keeps its frequency.
			expect(kept(p, schemas[0]?.id).sync_frequency_interval).toBe(7 * 86_400);
			expect(kept(p, schemas[2]?.id).sync_frequency_interval).toBe(7 * 86_400);
			expect(kept(p, schemas[1]?.id).sync_frequency_interval).toBe(original);
		});
	});

	it("test_bulk_update_schemas_invalid_payload_rejected_before_any_write", async () => {
		const p = await project();
		const source = await sourceRecord(p);
		const valid = schemaRecord(p, source.id, {
			name: "Valid",
			should_sync: true,
			sync_type: "full_refresh",
		});
		const invalid = schemaRecord(p, source.id, {
			name: "Invalid",
			should_sync: true,
			sync_type: "full_refresh",
		});
		const changed = await p.call(
			"PATCH",
			`/v0/external_data_sources/${source.id}/bulk_update_schemas`,
			{
				schemas: [
					{ id: valid.id, sync_frequency: "7day" },
					{ id: invalid.id, sync_frequency: "not_a_real_frequency" },
				],
			},
		);
		expect(changed.status).toBe(400);
		expect(kept(p, valid.id).sync_frequency_interval).toBe(valid.sync_frequency_interval);
		expect(kept(p, invalid.id).sync_frequency_interval).toBe(invalid.sync_frequency_interval);
	});

	it("test_bulk_update_schemas_apply_sync_defaults_fills_settings_from_source", async () => {
		const p = await project();
		const listSchemas = vi.fn<NonNullable<WarehouseDeps["listSchemas"]>>(async () =>
			discovered({
				name: "Customer",
				supportsIncremental: true,
				supportsAppend: true,
				incrementalFields: [
					{
						label: "updated_at",
						type: "datetime",
						field: "updated_at",
						field_type: "datetime",
						nullable: false,
					},
				],
				detectedPrimaryKeys: ["id"],
			}),
		);
		p.deps.listSchemas = listSchemas;
		const source = await sourceRecord(p);
		const schema = schemaRecord(p, source.id, {
			name: "Customer",
			should_sync: false,
			sync_type: null,
		});
		const changed = await p.call(
			"PATCH",
			`/v0/external_data_sources/${source.id}/bulk_update_schemas`,
			{
				schemas: [{ id: schema.id, should_sync: true, apply_sync_defaults: true }],
			},
		);
		expect(changed.status, JSON.stringify(changed.body)).toBe(200);
		expect(at(changed.body, "external_data_schemas.0.should_sync")).toBe(true);
		expect(at(changed.body, "external_data_schemas.0.sync_type")).toBe("incremental");
		const after = kept(p, schema.id);
		expect(after.should_sync).toBe(true);
		expect(after.sync_type).toBe("incremental");
		expect(after.sync_type_config.incremental_field).toBe("updated_at");
		expect(after.sync_type_config.incremental_field_type).toBe("datetime");
		expect(after.sync_type_config.primary_key_columns).toEqual(["id"]);
		// One discovery round-trip for the whole batch.
		expect(listSchemas).toHaveBeenCalledTimes(1);
		expect(listSchemas.mock.calls[0]?.[2]).toEqual(["Customer"]);
		// The newly enabled schema gets its schedule, and its first sync.
		expect(p.state.scheduleOf(schema.id).schedule).not.toBeNull();
		expect(p.started.map((one) => one.schemaId)).toEqual([schema.id]);
	});

	it("test_bulk_update_schemas_apply_sync_defaults_webhook_only_fails_only_that_schema", async () => {
		const p = await project();
		p.deps.listSchemas = async () =>
			discovered(
				{ name: "Discount", supportsWebhooks: true, webhookOnly: true },
				{ name: "Customer" },
			);
		const source = await sourceRecord(p);
		const webhookOnly = schemaRecord(p, source.id, {
			name: "Discount",
			should_sync: false,
			sync_type: null,
		});
		const normal = schemaRecord(p, source.id, {
			name: "Customer",
			should_sync: false,
			sync_type: null,
		});
		const changed = await p.call(
			"PATCH",
			`/v0/external_data_sources/${source.id}/bulk_update_schemas`,
			{
				schemas: [
					{ id: webhookOnly.id, should_sync: true, apply_sync_defaults: true },
					{ id: normal.id, should_sync: true, apply_sync_defaults: true },
				],
			},
		);
		expect(changed.status).toBe(400);
		expect(changed.body.detail).toContain("Discount");
		expect(changed.body.detail).toContain("webhooks");
		expect(kept(p, webhookOnly.id).should_sync).toBe(false);
		expect(kept(p, webhookOnly.id).sync_type).toBeNull();
		expect(kept(p, normal.id).should_sync).toBe(true);
		expect(kept(p, normal.id).sync_type).toBe("full_refresh");
	});

	it("test_bulk_update_schemas_apply_sync_defaults_discovery_failure_spares_other_items", async () => {
		const p = await project();
		p.deps.listSchemas = async () => {
			throw new Error("connection refused");
		};
		const source = await sourceRecord(p);
		const unconfigured = schemaRecord(p, source.id, {
			name: "Customer",
			should_sync: false,
			sync_type: null,
		});
		const configured = schemaRecord(p, source.id, {
			name: "Invoice",
			should_sync: false,
			sync_type: "full_refresh",
		});
		const changed = await p.call(
			"PATCH",
			`/v0/external_data_sources/${source.id}/bulk_update_schemas`,
			{
				schemas: [
					{ id: unconfigured.id, should_sync: true, apply_sync_defaults: true },
					{ id: configured.id, should_sync: true },
				],
			},
		);
		expect(changed.status).toBe(400);
		expect(changed.body.detail).toContain("Customer");
		expect(changed.body.detail).toContain("could not read the source");
		expect(kept(p, unconfigured.id).should_sync).toBe(false);
		expect(kept(p, configured.id).should_sync).toBe(true);
		expect(p.state.scheduleOf(configured.id).schedule).not.toBeNull();
	});

	it("test_bulk_update_schemas_apply_sync_defaults_noop_for_configured_schema", async () => {
		const p = await project();
		const listSchemas = vi.fn<NonNullable<WarehouseDeps["listSchemas"]>>(async () => []);
		p.deps.listSchemas = listSchemas;
		const source = await sourceRecord(p);
		const schema = schemaRecord(p, source.id, {
			name: "Customer",
			should_sync: false,
			sync_type: "full_refresh",
		});
		const changed = await p.call(
			"PATCH",
			`/v0/external_data_sources/${source.id}/bulk_update_schemas`,
			{
				schemas: [{ id: schema.id, should_sync: true, apply_sync_defaults: true }],
			},
		);
		expect(changed.status, JSON.stringify(changed.body)).toBe(200);
		expect(kept(p, schema.id).should_sync).toBe(true);
		expect(kept(p, schema.id).sync_type).toBe("full_refresh");
		expect(listSchemas).not.toHaveBeenCalled();
	});

	it("test_prefix_external_data_source", async () => {
		const p = await project();
		const schemas = fullRefresh(
			"BalanceTransaction",
			"Subscription",
			"Customer",
			"Product",
			"Price",
			"Invoice",
			"Charge",
			"Refund",
			"CreditNote",
			"InvoiceItem",
			"Payout",
			"Dispute",
		);
		expect(
			(await p.call("POST", "/v0/external_data_sources", createBody({ schemas }))).status,
		).toBe(201);
		// The same type again without a prefix.
		const again = await p.call("POST", "/v0/external_data_sources", createBody({ schemas }));
		expect(again.status).toBe(400);
		expect(again.body.detail).toBe(
			"You already have a source of this type. Add a table prefix so this connection's tables don't clash with your existing source.",
		);
		// With a prefix.
		expect(
			(
				await p.call(
					"POST",
					"/v0/external_data_sources",
					createBody({ schemas }, { prefix: "test_" }),
				)
			).status,
		).toBe(201);
		// The same prefix again.
		const same = await p.call(
			"POST",
			"/v0/external_data_sources",
			createBody({ schemas }, { prefix: "test_" }),
		);
		expect(same.status).toBe(400);
		expect(same.body.detail).toBe(
			"Another source of this type already uses the prefix 'test_'. Choose a different prefix so this connection's tables don't clash.",
		);
	});

	describe("test_source_prefix_validation (Stripe's sources, where PostHog's are Postgres's: the rules are any type's)", () => {
		it.each<[string, [string | null, boolean][], string, number, string | null]>([
			["empty team allows no prefix", [], "", 200, null],
			["empty team allows any prefix", [], "foo_", 200, null],
			[
				"only prefixed sources allow new no-prefix source",
				[
					["foo_", false],
					["bar_", false],
				],
				"",
				200,
				null,
			],
			["only prefixed sources allow new distinct prefix", [["foo_", false]], "baz_", 200, null],
			[
				"duplicate prefix is rejected",
				[["foo_", false]],
				"foo_",
				400,
				"Another source of this type already uses the prefix 'foo_'. Choose a different prefix so this connection's tables don't clash.",
			],
			[
				"no-prefix source (null) blocks another no-prefix",
				[[null, false]],
				"",
				400,
				"You already have a source of this type. Add a table prefix so this connection's tables don't clash with your existing source.",
			],
			[
				"no-prefix source (empty string) blocks another no-prefix",
				[["", false]],
				"",
				400,
				"You already have a source of this type. Add a table prefix so this connection's tables don't clash with your existing source.",
			],
			["no-prefix source still allows a prefixed source", [[null, false]], "foo_", 200, null],
			[
				"soft-deleted no-prefix source does not block recreation",
				[
					[null, true],
					["foo_", false],
					["bar_", false],
				],
				"",
				200,
				null,
			],
			["soft-deleted prefix does not block reuse", [["foo_", true]], "foo_", 200, null],
		])("%s", async (_name, existing, requested, status, message) => {
			const p = await project();
			for (const [prefix, deleted] of existing)
				await sourceRecord(p, { prefix, deleted, job_inputs: {} }, null);
			const answer = await p.call("POST", "/v0/external_data_sources/source_prefix", {
				source_type: "Stripe",
				prefix: requested,
			});
			expect(answer.status).toBe(status);
			if (message !== null) expect(answer.body.detail).toBe(message);
		});
	});

	it("test_can_recreate_no_prefix_source_after_deletion", async () => {
		const p = await project();
		await sourceRecord(p, { prefix: "foo_", job_inputs: {} }, null);
		const made = await p.call(
			"POST",
			"/v0/external_data_sources",
			createBody({ schemas: fullRefresh("Customer") }),
		);
		expect(made.status, JSON.stringify(made.body)).toBe(201);
		expect(
			(await p.call("DELETE", `/v0/external_data_sources/${String(made.body.id)}`)).status,
		).toBe(204);
		const again = await p.call(
			"POST",
			"/v0/external_data_sources",
			createBody({ schemas: fullRefresh("Customer") }),
		);
		expect(again.status, JSON.stringify(again.body)).toBe(201);
	});

	const SEVEN = [
		"BalanceTransaction",
		"Subscription",
		"Customer",
		"Product",
		"Price",
		"Invoice",
		"Charge",
	];

	it("test_create_external_data_source_incremental", async () => {
		const p = await project();
		const made = await p.call(
			"POST",
			"/v0/external_data_sources",
			createBody({
				schemas: SEVEN.map((name) => ({
					name,
					should_sync: true,
					sync_type: "incremental",
					incremental_field: "created",
					incremental_field_type: "integer",
				})),
			}),
		);
		expect(made.status, JSON.stringify(made.body)).toBe(201);
	});

	it("test_create_external_data_source_incremental_missing_field", async () => {
		const p = await project();
		const made = await p.call(
			"POST",
			"/v0/external_data_sources",
			createBody({
				schemas: SEVEN.map((name) => ({
					name,
					should_sync: true,
					sync_type: "incremental",
					incremental_field_type: "integer",
				})),
			}),
		);
		expect(made.status).toBe(400);
		expect(p.state.sources(true)).toEqual([]);
	});

	it("test_create_external_data_source_incremental_missing_type", async () => {
		const p = await project();
		const made = await p.call(
			"POST",
			"/v0/external_data_sources",
			createBody({
				schemas: SEVEN.map((name) => ({
					name,
					should_sync: true,
					sync_type: "incremental",
					incremental_field: "created",
				})),
			}),
		);
		expect(made.status).toBe(400);
		expect(p.state.sources(true)).toEqual([]);
	});

	const incrementalBalance = (lookback: unknown) =>
		createBody({
			schemas: [
				{
					name: "BalanceTransaction",
					should_sync: true,
					sync_type: "incremental",
					incremental_field: "created",
					incremental_field_type: "integer",
					incremental_field_lookback_seconds: lookback,
				},
			],
		});

	describe("test_create_external_data_source_incremental_invalid_lookback", () => {
		it.each([
			["too_large", 5_184_001],
			["negative", -1],
			["non_integer_string", "soon"],
			["non_integer_float", 1.5],
			["boolean", true],
		])("%s", async (_name, lookback) => {
			const p = await project();
			const made = await p.call("POST", "/v0/external_data_sources", incrementalBalance(lookback));
			expect(made.status).toBe(400);
			expect(p.state.sources(true)).toEqual([]);
		});
	});

	describe("test_create_external_data_source_incremental_valid_lookback", () => {
		it.each([
			["max_allowed", 5_184_000],
			["zero", 0],
			["whole_number_float", 3600.0],
			["none", null],
		])("%s", async (_name, lookback) => {
			const p = await project();
			const made = await p.call("POST", "/v0/external_data_sources", incrementalBalance(lookback));
			expect(made.status, JSON.stringify(made.body)).toBe(201);
		});
	});

	it("test_list_omits_table_columns_but_retrieve_includes_them (a Stripe source's table, where PostHog's is a direct Postgres one)", async () => {
		const p = await project();
		const source = await sourceRecord(p);
		const table = tableRecord(p, {
			name: "Accounts",
			external_data_source_id: source.id,
			columns: { id: { hogql: "IntegerDatabaseField", iceberg: "long", valid: true } },
			column_order: ["id"],
		});
		schemaRecord(p, source.id, { name: "Accounts", should_sync: true, table_id: table.id });
		const listed = at(
			(await p.call("GET", "/v0/external_data_sources")).body,
			"external_data_sources.0.schemas.0.table",
		) as Json;
		expect(listed.name).toBe("Accounts");
		expect(listed).not.toHaveProperty("columns");
		const columns = list(
			at(
				(await p.call("GET", `/v0/external_data_sources/${source.id}`)).body,
				"schemas.0.table.columns",
			),
		);
		expect(columns.some((column) => column.key === "id")).toBe(true);
	});

	describe("test_list_external_data_source_search (both sources Stripe's: the Postgres and internal-id rows are left out)", () => {
		it.each([
			["by_source_type", "Stripe", ["analytics", "prod_payments"]],
			["by_prefix_partial", "prod_", ["prod_payments"]],
			["by_prefix_full", "analytics", ["analytics"]],
			["no_match", "nonexistent", []],
		])("%s", async (_name, term, prefixes) => {
			const p = await project();
			await sourceRecord(p, { prefix: "prod_payments" });
			await sourceRecord(p, { prefix: "analytics" });
			const found = await p.call(
				"GET",
				`/v0/external_data_sources?search=${encodeURIComponent(term)}`,
			);
			expect(found.status).toBe(200);
			expect(
				list(found.body.external_data_sources)
					.map((source) => source.prefix)
					.sort(),
			).toEqual(prefixes);
		});
	});

	it("test_dont_expose_job_inputs", async () => {
		const p = await project();
		await sourceRecord(p);
		const listed = list(
			(await p.call("GET", "/v0/external_data_sources")).body.external_data_sources,
		);
		expect(listed).toHaveLength(1);
		// Secret fields like stripe_secret_key are stripped, but auth_method's selection is kept.
		expect(listed[0]?.job_inputs).toEqual({ auth_method: { selection: "api_key" } });
	});

	it("test_update_after_get_preserves_stripe_secret_key", async () => {
		const p = await project();
		const source = await sourceRecord(p);
		const read = await p.call("GET", `/v0/external_data_sources/${source.id}`);
		expect(read.status).toBe(200);
		expect(at(read.body, "job_inputs.auth_method")).not.toHaveProperty("stripe_secret_key");
		// The sanitized settings sent back, as a save without changes sends them.
		const changed = await p.call("PATCH", `/v0/external_data_sources/${source.id}`, {
			job_inputs: read.body.job_inputs,
		});
		expect(changed.status, JSON.stringify(changed.body)).toBe(200);
		expect((await opened(p, keptSource(p, source.id))).stripe_secret_key).toBe("sk_test_123");
	});

	describe("test_patch_external_data_source_probes_connection_only_when_config_changed", () => {
		it.each<[string, Json, number, boolean]>([
			["unchanged_config", {}, 200, false],
			[
				"changed_credential",
				{ auth_method: { selection: "api_key", stripe_secret_key: "sk_test_456" } },
				400,
				true,
			],
		])("%s", async (_name, overrides, status, probed) => {
			const p = await project();
			const validate = vi.fn<WarehouseDeps["validate"]>(async () => ({
				ok: false,
				message: "Could not reach your source.",
			}));
			p.deps.validate = validate;
			const source = await sourceRecord(p);
			const read = (await p.call("GET", `/v0/external_data_sources/${source.id}`)).body;
			const changed = await p.call("PATCH", `/v0/external_data_sources/${source.id}`, {
				job_inputs: { ...(read.job_inputs as Json), ...overrides },
				auto_sync_new_schemas: true,
			});
			expect(changed.status, JSON.stringify(changed.body)).toBe(status);
			expect(validate.mock.calls.length > 0).toBe(probed);
			expect(keptSource(p, source.id).auto_sync_new_schemas ?? false).toBe(status === 200);
		});
	});

	it("test_patch_external_data_source_probes_connection_when_stored_config_cannot_be_parsed (its secrets sealed with another key)", async () => {
		const p = await project();
		const validate = vi.fn<WarehouseDeps["validate"]>(async () => ({
			ok: false,
			message: "Could not reach your source.",
		}));
		p.deps.validate = validate;
		const id = uuidT(Date.now());
		const other = await secretBox(OTHER_KEY);
		const sealed = await other.seal({ stripe_secret_key: "gAAAAA_undecryptable" }, sealedFor(id));
		await sourceRecord(p, { id, sealed }, null);
		const changed = await p.call("PATCH", `/v0/external_data_sources/${id}`, {
			job_inputs: { auth_method: { selection: "api_key", stripe_secret_key: "sk_test_123" } },
			auto_sync_new_schemas: true,
		});
		expect(changed.status, JSON.stringify(changed.body)).toBe(400);
		expect(validate).toHaveBeenCalled();
		// The refused probe means nothing was saved: the secret kept is still the one that cannot be opened.
		expect(keptSource(p, id).sealed).toBe(sealed);
	});

	it("test_switching_auth_method_drops_old_secret_key", async () => {
		const p = await project();
		const source = await sourceRecord(p);
		const changed = await p.call("PATCH", `/v0/external_data_sources/${source.id}`, {
			job_inputs: { auth_method: { selection: "oauth", stripe_integration_id: "42" } },
		});
		expect(changed.status, JSON.stringify(changed.body)).toBe(200);
		const after = keptSource(p, source.id);
		expect(at(after.job_inputs, "auth_method.selection")).toBe("oauth");
		expect(at(after.job_inputs, "auth_method.stripe_integration_id")).toBe(42);
		// The old secret key does not carry over.
		expect((await opened(p, after)).stripe_secret_key ?? null).toBeNull();
	});

	it("test_get_stripe_oauth_preserves_integration_id", async () => {
		const p = await project();
		const source = await sourceRecord(
			p,
			{
				prefix: "st",
				job_inputs: { auth_method: { selection: "oauth", stripe_integration_id: "42" } },
			},
			null,
		);
		const read = await p.call("GET", `/v0/external_data_sources/${source.id}`);
		expect(read.status).toBe(200);
		expect(at(read.body, "job_inputs.auth_method")).toEqual({
			selection: "oauth",
			stripe_integration_id: "42",
		});
	});

	it("test_update_with_malformed_auth_method_returns_400", async () => {
		const p = await project();
		const source = await sourceRecord(p);
		const changed = await p.call("PATCH", `/v0/external_data_sources/${source.id}`, {
			job_inputs: { auth_method: "invalid" },
		});
		expect(changed.status).toBe(400);
	});

	it("test_get_external_data_source_with_schema", async () => {
		const p = await project();
		const source = await sourceRecord(p);
		const schema = schemaRecord(p, source.id);
		const read = await p.call("GET", `/v0/external_data_sources/${source.id}`);
		expect(read.status).toBe(200);
		expect(Object.keys(read.body)).toEqual([
			"id",
			"created_at",
			"created_by",
			"created_via",
			"status",
			"source_type",
			"latest_error",
			"prefix",
			"description",
			"access_method",
			"direct_query_enabled",
			"auto_sync_new_schemas",
			"auto_sync_schema_patterns",
			"engine",
			"last_run_at",
			"schemas",
			"job_inputs",
			"revenue_analytics_config",
			"user_access_level",
			"supports_webhooks",
			"supports_column_selection",
			"api_version",
			"api_version_deprecation",
			// Plovent's, after PostHog's: the source's webhook in brief, none here.
			"webhook",
		]);
		expect(read.body.webhook).toBeNull();
		expect(read.body.engine).toBeNull();
		expect(read.body.schemas).toEqual([
			{
				id: schema.id,
				incremental: false,
				incremental_field: null,
				incremental_field_type: null,
				incremental_field_lookback_seconds: null,
				last_synced_at: null,
				name: schema.name,
				label: schema.label,
				latest_error: schema.latest_error,
				should_sync: schema.should_sync,
				status: schema.status,
				sync_type: schema.sync_type,
				table: null,
				sync_frequency: "6hour",
				sync_time_of_day: schema.sync_time_of_day,
				full_refresh_interval_days: null,
				full_refresh_time_of_day: null,
				next_full_refresh_at: null,
				description: schema.description,
				primary_key_columns: null,
				cdc_table_mode: "consolidated",
				incremental_sync_blocked: null,
				enabled_columns: null,
				row_filters: null,
				available_columns: [],
				source_column_metadata_available: false,
				source: null,
				api_version: null,
				api_version_deprecation: null,
				user_access_level: "manager",
			},
		]);
	});

	describe("test_status_excludes_disabled_schemas_from_negative_statuses", () => {
		it.each<[string, WarehouseSchema["status"], WarehouseSchema["status"], string]>([
			["failed_disabled_schema_ignored", "Failed", "Completed", "Completed"],
			[
				"billing_limit_reached_disabled_schema_ignored",
				"BillingLimitReached",
				"Completed",
				"Completed",
			],
			["billing_limit_too_low_disabled_schema_ignored", "BillingLimitTooLow", "Running", "Running"],
			["failed_enabled_schema_still_propagates", "Completed", "Failed", "Failed"],
		])("%s", async (_name, disabledStatus, enabledStatus, expected) => {
			const p = await project();
			const source = await sourceRecord(p);
			schemaRecord(p, source.id, {
				name: "DisabledWithError",
				should_sync: false,
				status: disabledStatus,
				latest_error: "boom",
			});
			schemaRecord(p, source.id, {
				name: "EnabledHealthy",
				should_sync: true,
				status: enabledStatus,
			});
			const read = await p.call("GET", `/v0/external_data_sources/${source.id}`);
			expect(read.status).toBe(200);
			expect(read.body.status).toBe(expected);
		});
	});

	it("test_delete_external_data_source", async () => {
		const p = await project();
		const source = await sourceRecord(p);
		const schema = schemaRecord(p, source.id);
		expect((await p.call("DELETE", `/v0/external_data_sources/${source.id}`)).status).toBe(204);
		expect(keptSource(p, source.id).deleted).toBe(true);
		expect(kept(p, schema.id).deleted).toBe(true);
	});

	it("test_delete_external_data_source_soft_deletes_even_if_external_cleanup_fails (the cleanup: stopping a running sync's Workflow)", async () => {
		const p = await project();
		const source = await sourceRecord(p);
		const table = tableRecord(p, { name: "test_table", external_data_source_id: source.id });
		const schema = schemaRecord(p, source.id, {
			name: "Customers",
			table_id: table.id,
			status: "Running",
		});
		jobRecord(p, source, schema, { status: "Running", workflow_id: "test-workflow-id" });
		p.workflow.failStop = true;
		expect((await p.call("DELETE", `/v0/external_data_sources/${source.id}`)).status).toBe(204);
		expect(keptSource(p, source.id).deleted).toBe(true);
		expect(kept(p, schema.id).deleted).toBe(true);
		expect(p.state.table(table.id)?.deleted).toBe(true);
	});

	it("test_reload_external_data_source", async () => {
		const p = await project();
		const source = await sourceRecord(p);
		const reloaded = await p.call("POST", `/v0/external_data_sources/${source.id}/reload`);
		expect(reloaded.status).toBe(200);
		expect(keptSource(p, source.id).status).toBe("Running");
	});

	it("test_refresh_schemas_creates_new_schemas_and_returns_counts", async () => {
		const p = await project();
		p.deps.listSchemas = async () => discovered({ name: "table_a" }, { name: "table_b" });
		const source = await sourceRecord(p);
		const refreshed = await p.call(
			"POST",
			`/v0/external_data_sources/${source.id}/refresh_schemas`,
		);
		expect(refreshed.status).toBe(200);
		expect(refreshed.body).toEqual({ added: 2, deleted: 0, auto_enabled: 0, total_tables_seen: 2 });
		expect(
			p.state
				.schemas(source.id)
				.map((schema) => schema.name)
				.sort(),
		).toEqual(["table_a", "table_b"]);
	});

	it("test_refresh_schemas_auto_enables_matching_new_schemas", async () => {
		const p = await project();
		p.deps.listSchemas = async () =>
			discovered(
				{
					name: "raw_events",
					supportsIncremental: true,
					incrementalFields: [
						{ label: "updated_at", type: "datetime", field: "updated_at", field_type: "datetime" },
					],
				},
				{ name: "audit_log" },
			);
		const source = await sourceRecord(p, {
			auto_sync_new_schemas: true,
			auto_sync_schema_patterns: ["raw_*"],
		});
		const refreshed = await p.call(
			"POST",
			`/v0/external_data_sources/${source.id}/refresh_schemas`,
		);
		expect(refreshed.status).toBe(200);
		expect(refreshed.body.added).toBe(2);
		expect(refreshed.body.auto_enabled).toBe(1);
		const enabled = schemaNamed(p, source.id, "raw_events");
		expect(enabled.should_sync).toBe(true);
		expect(enabled.sync_type).toBe("incremental");
		expect(enabled.sync_type_config.incremental_field).toBe("updated_at");
		expect(schemaNamed(p, source.id, "audit_log").should_sync).toBe(false);
		// Its schedule made, and its first sync started at once.
		expect(p.state.scheduleOf(enabled.id).schedule).not.toBeNull();
		expect(p.started.map((one) => one.schemaId)).toEqual([enabled.id]);
	});

	it("test_update_source_auto_sync_new_schemas_fields", async () => {
		const p = await project();
		const source = await sourceRecord(p);
		const changed = await p.call("PATCH", `/v0/external_data_sources/${source.id}`, {
			auto_sync_new_schemas: true,
			auto_sync_schema_patterns: ["raw_*", "billing_?"],
		});
		expect(changed.status, JSON.stringify(changed.body)).toBe(200);
		expect(keptSource(p, source.id).auto_sync_new_schemas).toBe(true);
		expect(keptSource(p, source.id).auto_sync_schema_patterns).toEqual(["raw_*", "billing_?"]);
	});

	it("test_refresh_schemas_creates_new_schemas_and_deletes_missing_schemas", async () => {
		const p = await project();
		p.deps.listSchemas = async () => discovered({ name: "new_table" });
		const source = await sourceRecord(p);
		schemaRecord(p, source.id, { name: "existing", should_sync: false });
		const refreshed = await p.call(
			"POST",
			`/v0/external_data_sources/${source.id}/refresh_schemas`,
		);
		expect(refreshed.status).toBe(200);
		expect(refreshed.body.added).toBe(1);
		expect(refreshed.body.deleted).toBe(1);
		expect(p.state.schemas(source.id).map((schema) => schema.name)).toEqual(["new_table"]);
		expect(p.state.schemas(source.id, true).filter((schema) => schema.deleted)).toHaveLength(1);
	});

	it("test_refresh_schemas_adds_only_new_schemas", async () => {
		const p = await project();
		p.deps.listSchemas = async () => discovered({ name: "existing" }, { name: "new_table" });
		const source = await sourceRecord(p);
		schemaRecord(p, source.id, { name: "existing", should_sync: false });
		const refreshed = await p.call(
			"POST",
			`/v0/external_data_sources/${source.id}/refresh_schemas`,
		);
		expect(refreshed.status).toBe(200);
		expect(refreshed.body.added).toBe(1);
		expect(refreshed.body.deleted).toBe(0);
		expect(p.state.schemas(source.id)).toHaveLength(2);
		expect(p.state.schemas(source.id).some((schema) => schema.name === "new_table")).toBe(true);
	});

	it("test_refresh_schemas_idempotent_no_duplicates", async () => {
		const p = await project();
		p.deps.listSchemas = async () => discovered({ name: "only_one" });
		const source = await sourceRecord(p);
		await p.call("POST", `/v0/external_data_sources/${source.id}/refresh_schemas`);
		const again = await p.call("POST", `/v0/external_data_sources/${source.id}/refresh_schemas`);
		expect(again.status).toBe(200);
		expect(again.body.added).toBe(0);
		expect(p.state.schemas(source.id).filter((schema) => schema.name === "only_one")).toHaveLength(
			1,
		);
	});

	it("test_refresh_schemas_restores_deleted_schema_instead_of_creating_duplicate", async () => {
		const p = await project();
		p.deps.listSchemas = async () => discovered({ name: "restored_table" });
		const source = await sourceRecord(p);
		const gone = schemaRecord(p, source.id, {
			name: "restored_table",
			should_sync: false,
			deleted: true,
			sync_type_config: { legacy_key: "keep" },
		});
		const refreshed = await p.call(
			"POST",
			`/v0/external_data_sources/${source.id}/refresh_schemas`,
		);
		expect(refreshed.status).toBe(200);
		expect(refreshed.body.added).toBe(1);
		expect(refreshed.body.deleted).toBe(0);
		expect(
			p.state.schemas(source.id).filter((schema) => schema.name === "restored_table"),
		).toHaveLength(1);
		expect(
			p.state.schemas(source.id, true).filter((schema) => schema.name === "restored_table"),
		).toHaveLength(1);
		const restored = kept(p, gone.id);
		expect(restored.deleted).toBe(false);
		// Restored schemas come back disabled: the user opts in again.
		expect(restored.should_sync).toBe(false);
		expect(restored.sync_type_config.legacy_key).toBe("keep");
	});

	it("test_refresh_schemas_updates_labels_on_existing_schemas", async () => {
		const p = await project();
		p.deps.listSchemas = async () => discovered({ name: "c123", label: "general" });
		const source = await sourceRecord(p);
		const schema = schemaRecord(p, source.id, { name: "c123", should_sync: false });
		expect(
			(await p.call("POST", `/v0/external_data_sources/${source.id}/refresh_schemas`)).status,
		).toBe(200);
		expect(kept(p, schema.id).label).toBe("general");
	});

	it("test_refresh_schemas_updates_changed_label", async () => {
		const p = await project();
		p.deps.listSchemas = async () => discovered({ name: "c123", label: "renamed-channel" });
		const source = await sourceRecord(p);
		const schema = schemaRecord(p, source.id, {
			name: "c123",
			label: "general",
			should_sync: false,
		});
		expect(
			(await p.call("POST", `/v0/external_data_sources/${source.id}/refresh_schemas`)).status,
		).toBe(200);
		expect(kept(p, schema.id).label).toBe("renamed-channel");
	});

	it("test_refresh_schemas_sets_label_on_new_schema", async () => {
		const p = await project();
		p.deps.listSchemas = async () => discovered({ name: "c456", label: "random" });
		const source = await sourceRecord(p);
		expect(
			(await p.call("POST", `/v0/external_data_sources/${source.id}/refresh_schemas`)).status,
		).toBe(200);
		expect(schemaNamed(p, source.id, "c456").label).toBe("random");
	});

	it("test_refresh_schemas_sets_label_on_restored_deleted_schema", async () => {
		const p = await project();
		p.deps.listSchemas = async () => discovered({ name: "c789", label: "announcements" });
		const source = await sourceRecord(p);
		const gone = schemaRecord(p, source.id, { name: "c789", should_sync: false, deleted: true });
		expect(
			(await p.call("POST", `/v0/external_data_sources/${source.id}/refresh_schemas`)).status,
		).toBe(200);
		expect(kept(p, gone.id).deleted).toBe(false);
		expect(kept(p, gone.id).label).toBe("announcements");
	});

	it("test_refresh_schemas_returns_400_when_no_job_inputs", async () => {
		const p = await project();
		const source = await sourceRecord(p, { job_inputs: {} }, null);
		const refreshed = await p.call(
			"POST",
			`/v0/external_data_sources/${source.id}/refresh_schemas`,
		);
		expect(refreshed.status).toBe(400);
		expect(refreshed.body.detail).toContain("configuration");
	});

	it("test_refresh_schemas_returns_400_when_get_schemas_raises", async () => {
		const p = await project();
		p.deps.listSchemas = async () => {
			throw new Error("Connection failed");
		};
		const source = await sourceRecord(p);
		const refreshed = await p.call(
			"POST",
			`/v0/external_data_sources/${source.id}/refresh_schemas`,
		);
		expect(refreshed.status).toBe(400);
		expect(refreshed.body.detail).toContain("Could not fetch schemas from source");
	});

	it("test_refresh_schemas_returns_zero_total_tables_seen_when_source_returns_nothing", async () => {
		const p = await project();
		p.deps.listSchemas = async () => [];
		const source = await sourceRecord(p);
		const refreshed = await p.call(
			"POST",
			`/v0/external_data_sources/${source.id}/refresh_schemas`,
		);
		expect(refreshed.status).toBe(200);
		expect(refreshed.body).toMatchObject({ added: 0, deleted: 0, total_tables_seen: 0 });
	});

	it("test_refresh_schemas_returns_specific_message_without_capture_for_expected_source_error", async () => {
		const p = await project();
		p.deps.listSchemas = async () => {
			throw Object.assign(new Error("connection timed out"), { name: "TimeoutError" });
		};
		const source = await sourceRecord(p);
		const refreshed = await p.call(
			"POST",
			`/v0/external_data_sources/${source.id}/refresh_schemas`,
		);
		expect(refreshed.status).toBe(400);
		expect(refreshed.body.detail).toBe(
			"Connection timed out while fetching schemas from the source.",
		);
	});

	it("test_refresh_schemas_captures_unexpected_source_error", async () => {
		const p = await project();
		p.deps.listSchemas = async () => {
			throw Object.assign(new Error("schema parser exploded"), { name: "RuntimeError" });
		};
		const source = await sourceRecord(p);
		const refreshed = await p.call(
			"POST",
			`/v0/external_data_sources/${source.id}/refresh_schemas`,
		);
		expect(refreshed.status).toBe(400);
		expect(refreshed.body.detail).toBe("Could not fetch schemas from source.");
	});

	it("test_database_schema_unknown_source_type (refused as every type but Stripe is, in Plovent's words)", async () => {
		const p = await project();
		const answer = await p.call("POST", "/v0/external_data_sources/database_schema", {
			source_type: "GoogleAds-",
		});
		expect(answer.status).toBe(400);
		expect(answer.body.detail).toBe("GoogleAds- sources are not supported here: only Stripe is.");
	});

	it("test_database_schema_stripe_credentials", async () => {
		const p = await project();
		p.deps.permissions = async () => ({});
		const answer = await p.call("POST", "/v0/external_data_sources/database_schema", {
			source_type: "Stripe",
			auth_method: { selection: "api_key", stripe_secret_key: "blah" },
			stripe_account_id: "blah",
		});
		expect(answer.status).toBe(200);
		for (const entry of list(answer.body.tables)) expect(entry.permission_error).toBeNull();
	});

	it("test_database_schema_stripe_credentials_sad_path", async () => {
		const p = await project();
		p.deps.validate = async () => ({ ok: false, message: "Invalid API key" });
		const answer = await p.call("POST", "/v0/external_data_sources/database_schema", {
			source_type: "Stripe",
			auth_method: { selection: "api_key", stripe_secret_key: "invalid_key" },
		});
		expect(answer.status).toBe(400);
		expect(answer.body.detail).toContain("Invalid API key");
	});

	it("test_database_schema_stripe_surfaces_per_endpoint_permission_errors", async () => {
		const p = await project();
		p.deps.permissions = async () => ({ Charge: "Missing rak_charge_read" });
		const answer = await p.call("POST", "/v0/external_data_sources/database_schema", {
			source_type: "Stripe",
			auth_method: { selection: "api_key", stripe_secret_key: "blah" },
			stripe_account_id: "blah",
		});
		expect(answer.status).toBe(200);
		const byTable = Object.fromEntries(
			list(answer.body.tables).map((entry) => [entry.table, entry]),
		);
		expect(byTable.Charge?.permission_error).toBe("Missing rak_charge_read");
		expect(byTable.Customer?.permission_error).toBeNull();
	});

	it("test_database_schema_non_postgres_source", async () => {
		const p = await project();
		const answer = await p.call("POST", "/v0/external_data_sources/database_schema", {
			source_type: "Stripe",
			auth_method: { selection: "api_key", stripe_secret_key: "sk_test_123" },
			stripe_account_id: "blah",
		});
		expect(answer.status).toBe(200);
		const names = list(answer.body.tables).map((entry) => entry.table);
		for (const endpoint of STRIPE_ENDPOINTS) expect(names).toContain(endpoint);
	});

	it("test_list_last_run_at_is_newest_completed_job", async () => {
		const p = await project();
		const source = await sourceRecord(p);
		const schema = schemaRecord(p, source.id);
		const neverCompleted = await sourceRecord(p);
		const other = schemaRecord(p, neverCompleted.id);
		for (const [created, status] of [
			["2024-07-01T12:00:00.000Z", "Completed"],
			["2024-07-01T18:00:00.000Z", "Completed"],
			["2024-07-02T06:00:00.000Z", "Failed"],
		] as const)
			jobRecord(p, source, schema, { status, created_at: Date.parse(created) });
		jobRecord(p, neverCompleted, other, {
			status: "Running",
			created_at: Date.parse("2024-07-02T06:00:00.000Z"),
		});
		const listed = await p.call("GET", "/v0/external_data_sources");
		expect(listed.status).toBe(200);
		expect(
			Object.fromEntries(
				list(listed.body.external_data_sources).map((row) => [row.id, row.last_run_at]),
			),
		).toEqual({ [source.id]: "2024-07-01T18:00:00.000Z", [neverCompleted.id]: null });
	});

	it("test_source_jobs", async () => {
		const p = await project();
		const source = await sourceRecord(p);
		const schema = schemaRecord(p, source.id);
		const job = jobRecord(p, source, schema, {
			status: "Completed",
			rows_synced: 100,
			workflow_id: "test_run_id",
		});
		const jobs = await p.call("GET", `/v0/external_data_sources/${source.id}/jobs`);
		expect(jobs.status).toBe(200);
		const [first] = list(jobs.body.jobs);
		expect(list(jobs.body.jobs)).toHaveLength(1);
		expect(first?.id).toBe(job.id);
		expect(first?.status).toBe("Completed");
		expect(first?.rows_synced).toBe(100);
		expect(at(first, "schema.id")).toBe(schema.id);
		expect(first?.workflow_run_id).not.toBeNull();
		expect(first?.billable).toBe(true);
	});

	it("test_source_jobs_includes_non_billable", async () => {
		const p = await project();
		const source = await sourceRecord(p);
		const schema = schemaRecord(p, source.id);
		const job = jobRecord(p, source, schema, {
			status: "Completed",
			rows_synced: 100,
			workflow_id: "test_run_id",
			billable: false,
		});
		const jobs = list(
			(await p.call("GET", `/v0/external_data_sources/${source.id}/jobs`)).body.jobs,
		);
		expect(jobs).toHaveLength(1);
		expect(jobs[0]?.id).toBe(job.id);
		expect(jobs[0]?.billable).toBe(false);
	});

	it("test_source_jobs_pagination", async () => {
		const p = await project();
		const source = await sourceRecord(p);
		const schema = schemaRecord(p, source.id);
		vi.setSystemTime(Date.parse("2024-07-01T12:00:00.000Z"));
		const job1 = jobRecord(p, source, schema, { rows_synced: 100, workflow_id: "test_run_id" });
		let jobs = list((await p.call("GET", `/v0/external_data_sources/${source.id}/jobs`)).body.jobs);
		expect(jobs.map((job) => job.id)).toEqual([job1.id]);
		// Newer jobs.
		vi.setSystemTime(Date.parse("2024-07-01T18:00:00.000Z"));
		const job2 = jobRecord(p, source, schema, { rows_synced: 100, workflow_id: "test_run_id" });
		jobs = list(
			(
				await p.call(
					"GET",
					`/v0/external_data_sources/${source.id}/jobs?after=2024-07-01T12:00:00.000Z`,
				)
			).body.jobs,
		);
		expect(jobs.map((job) => job.id)).toEqual([job2.id]);
		// Older jobs.
		vi.setSystemTime(Date.parse("2024-07-01T09:00:00.000Z"));
		const job3 = jobRecord(p, source, schema, { rows_synced: 100, workflow_id: "test_run_id" });
		jobs = list(
			(
				await p.call(
					"GET",
					`/v0/external_data_sources/${source.id}/jobs?before=2024-07-01T12:00:00.000Z`,
				)
			).body.jobs,
		);
		expect(jobs.map((job) => job.id)).toEqual([job3.id]);
	});

	describe("test_source_jobs_schema_filter", () => {
		it.each([
			["single_schema", "?schemas=Customers", 1],
			["multiple_schemas", "?schemas=Customers&schemas=Invoices", 2],
			["no_filter", "", 2],
		])("%s", async (_name, query, count) => {
			const p = await project();
			const source = await sourceRecord(p);
			const one = schemaRecord(p, source.id, { name: "Customers" });
			const two = schemaRecord(p, source.id, { name: "Invoices" });
			jobRecord(p, source, one, { rows_synced: 100 });
			jobRecord(p, source, two, { rows_synced: 200 });
			const jobs = await p.call("GET", `/v0/external_data_sources/${source.id}/jobs${query}`);
			expect(jobs.status).toBe(200);
			expect(list(jobs.body.jobs)).toHaveLength(count);
		});
	});

	describe("test_source_jobs_rejects_malformed_timestamp", () => {
		it.each([
			["malformed_after", "?after=yesterday"],
			["malformed_before", "?before=not-a-date"],
			["malformed_both", "?after=yesterday&before=not-a-date"],
		])("%s", async (_name, query) => {
			const p = await project();
			const source = await sourceRecord(p);
			jobRecord(p, source, schemaRecord(p, source.id));
			expect(
				(await p.call("GET", `/v0/external_data_sources/${source.id}/jobs${query}`)).status,
			).toBe(400);
		});
	});

	describe("test_source_jobs_accepts_valid_timestamps", () => {
		it.each([
			["valid_after", "?after=2024-07-01T12:00:00.000Z"],
			["valid_before", "?before=2024-07-01T12:00:00.000Z"],
			["empty_values", "?after=&before="],
		])("%s", async (_name, query) => {
			const p = await project();
			const source = await sourceRecord(p);
			jobRecord(p, source, schemaRecord(p, source.id));
			expect(
				(await p.call("GET", `/v0/external_data_sources/${source.id}/jobs${query}`)).status,
			).toBe(200);
		});
	});

	it("test_trimming_payload", async () => {
		const p = await project();
		const made = await p.call("POST", "/v0/external_data_sources", {
			source_type: "Stripe",
			created_via: "web",
			payload: {
				auth_method: { selection: "api_key", stripe_secret_key: "  sk_test_123   " },
				stripe_account_id: "  blah   ",
				schemas: fullRefresh("BalanceTransaction"),
			},
		});
		expect(made.status, JSON.stringify(made.body)).toBe(201);
		const source = keptSource(p, made.body.id);
		expect(source.job_inputs).not.toBeNull();
		expect((await opened(p, source)).stripe_secret_key).toBe("  sk_test_123   ");
		expect(source.job_inputs.stripe_account_id).toBe("blah");
	});

	it("test_get_wizard_sources", async () => {
		const p = await project();
		const answer = await p.call("GET", "/v0/external_data_sources/wizard");
		expect(answer.status).toBe(200);
		expect(answer.body).not.toBeNull();
		// The deploy-static catalog is browser-cacheable.
		const directives = String(answer.headers.get("cache-control")).split(", ");
		expect(directives).toContain("private");
		expect(directives).toContain("max-age=600");
	});

	describe("test_get_wizard_sources_filtered_by_source_type (the catalog here is Stripe's alone)", () => {
		it.each<[string, string, number, string[] | null]>([
			["unfiltered", "", 200, ["Stripe"]],
			["single_type", "?source_type=Stripe", 200, ["Stripe"]],
			["multi_type", "?source_type=Stripe,Postgres", 400, null],
		])("%s", async (_name, query, status, keys) => {
			const p = await project();
			const answer = await p.call("GET", `/v0/external_data_sources/wizard${query}`);
			expect(answer.status).toBe(status);
			if (keys) expect(Object.keys(answer.body).sort()).toEqual(keys);
		});
	});

	it("test_get_wizard_sources_unknown_source_type_returns_400", async () => {
		const p = await project();
		const answer = await p.call(
			"GET",
			"/v0/external_data_sources/wizard?source_type=NotARealSource",
		);
		expect(answer.status).toBe(400);
		expect(answer.body.detail).toContain("NotARealSource");
	});

	it("test_create_external_data_source_rejects_invalid_prefix", async () => {
		const p = await project();
		for (const [prefix, reason] of [
			["email@domain.com", "@"],
			["test-prefix", "hyphen"],
			["123_start", "number"],
			["test prefix", "space"],
			["test.prefix", "dot"],
			["test/prefix", "slash"],
			["___", "underscores only"],
		]) {
			const made = await p.call(
				"POST",
				"/v0/external_data_sources",
				createBody({ schemas: fullRefresh("Customer") }, { prefix }),
			);
			expect(made.status, `${prefix} (${reason})`).toBe(400);
			const text = JSON.stringify(made.body).toLowerCase();
			expect(
				text.includes("prefix") && (text.includes("letters") || text.includes("underscores")),
				text,
			).toBe(true);
		}
	});

	it("test_create_external_data_source_accepts_valid_prefix", async () => {
		const p = await project();
		for (const prefix of [
			"valid_prefix",
			"_starts_with_underscore",
			"CamelCase",
			"with123numbers",
			"a",
			"a_b",
		]) {
			const made = await p.call(
				"POST",
				"/v0/external_data_sources",
				createBody({ schemas: fullRefresh("Customer") }, { prefix }),
			);
			expect([200, 201], prefix).toContain(made.status);
			expect(keptSource(p, made.body.id).prefix).toBe(prefix);
		}
	});

	it("test_update_source_cannot_change_access_method (a Stripe source, sent `direct`, where PostHog's is a direct Postgres one sent `warehouse`)", async () => {
		const p = await project();
		const source = await sourceRecord(p, { prefix: "Original name" });
		const changed = await p.call("PATCH", `/v0/external_data_sources/${source.id}`, {
			prefix: " Updated name ",
			access_method: "direct",
		});
		expect(changed.status).toBe(400);
		expect(changed.body).toEqual({
			type: "validation_error",
			code: "invalid_input",
			detail: "Access method cannot be changed. Create a new source instead.",
		});
		expect(keptSource(p, source.id).prefix).toBe("Original name");
	});

	it("test_update_without_job_inputs_does_not_revalidate_credentials (a Stripe source, where PostHog's is Postgres)", async () => {
		const p = await project();
		const validate = vi.fn<WarehouseDeps["validate"]>(async () => ({ ok: true }));
		p.deps.validate = validate;
		const source = await sourceRecord(p, { description: "before" });
		const changed = await p.call("PATCH", `/v0/external_data_sources/${source.id}`, {
			description: "after",
		});
		expect(changed.status, JSON.stringify(changed.body)).toBe(200);
		expect(keptSource(p, source.id).description).toBe("after");
		expect(validate).not.toHaveBeenCalled();
	});
});

describe("TestExternalDataSourceCreateSerializerValidation", () => {
	describe("test_create_rejects_invalid_input (Stripe where PostHog names Postgres)", () => {
		it.each([
			["missing_source_type", { payload: { host: "localhost" } }],
			["missing_payload", { source_type: "Stripe" }],
			["invalid_source_type", { source_type: "InvalidType", payload: { host: "localhost" } }],
		])("%s", async (_name, data) => {
			const p = await project();
			expect((await p.call("POST", "/v0/external_data_sources", data)).status).toBe(400);
		});
	});
});

describe("TestExternalDataSourceAPIKeyScopes", () => {
	describe("test_bulk_update_schemas_is_a_write_action", () => {
		it.each([
			["external_data_source:write", true],
			["external_data_source:read", false],
		])("%s", async (scope, allowed) => {
			const p = await project();
			const source = await sourceRecord(p, { job_inputs: {} }, { stripe_secret_key: "123" });
			const schema = schemaRecord(p, source.id, {
				name: "BalanceTransaction",
				sync_type: "full_refresh",
			});
			const token = await p.issue([scope]);
			const changed = await p.call(
				"PATCH",
				`/v0/external_data_sources/${source.id}/bulk_update_schemas`,
				{ schemas: [{ id: schema.id, should_sync: false }] },
				token,
			);
			if (allowed) expect(changed.status, JSON.stringify(changed.body)).not.toBe(403);
			else expect(changed.status).toBe(403);
		});
	});
});

describe("TestRefreshSchemasErrorClassification", () => {
	it("test_a_rejected_host_returns_the_guidance_without_a_source_registry", () => {
		const rejected = Object.assign(
			new Error("Database host not allowed: resolves to a private address"),
			{ name: "HostNotAllowedError" },
		);
		expect(discoveryProblem(rejected)).toBe(
			"PostHog rejected this source's database host because it either couldn't be resolved, or resolves to a private/internal address. Check the host is spelled correctly and reachable from the public internet, then re-enable the sync.",
		);
	});
});

// ---- test_external_data_schema.py --------------------------------------------------

/** `ExternalDataSource.objects.create(team=…, source_type=STRIPE, job_inputs={"auth_method": …"123"})`. */
const stripeSource = (p: Project, overrides: Partial<WarehouseSource> = {}) =>
	sourceRecord(p, { prefix: null, ...overrides }, { stripe_secret_key: "123" });

describe("TestExternalDataSchema", () => {
	it("test_incremental_fields_stripe", async () => {
		const p = await project();
		const source = await stripeSource(p);
		const schema = schemaRecord(p, source.id, {
			name: "BalanceTransaction",
			status: "Completed",
			sync_type: "full_refresh",
		});
		const answer = await p.call(
			"POST",
			`/v0/external_data_schemas/${schema.id}/incremental_fields`,
		);
		expect(answer.status, JSON.stringify(answer.body)).toBe(200);
		expect(answer.body).toEqual({
			incremental_fields: [
				{ label: "created_at", type: "datetime", field: "created", field_type: "integer" },
			],
			incremental_available: false,
			append_available: true,
			cdc_available: null,
			xmin_available: null,
			full_refresh_available: true,
			supports_webhooks: true,
			webhook_only: false,
			available_columns: [],
			detected_primary_keys: null,
			primary_key_detection_supported: false,
		});
	});

	describe("test_incremental_fields_capture_depends_on_source_error_classification", () => {
		it.each([
			["non_retryable_source_error", new Error("Invalid API Key provided")],
			["retryable_source_error", new Error("Request rate limit exceeded")],
			[
				"unclassified_error",
				Object.assign(new Error("schema parser exploded"), { name: "RuntimeError" }),
			],
		])("%s", async (_name, error) => {
			const p = await project();
			p.deps.listSchemas = async () => {
				throw error;
			};
			const source = await stripeSource(p);
			const schema = schemaRecord(p, source.id, {
				name: "BalanceTransaction",
				status: "Completed",
				sync_type: "full_refresh",
			});
			const answer = await p.call(
				"POST",
				`/v0/external_data_schemas/${schema.id}/incremental_fields`,
			);
			expect(answer.status).toBe(400);
			expect(answer.body.detail).toBe(error.message);
		});
	});

	it("test_incremental_fields_missing_source_type (a source of no type Plovent has, and no settings)", async () => {
		const p = await project();
		const source = await sourceRecord(
			p,
			{ source_type: "bad_source" as never, job_inputs: {} },
			null,
		);
		const schema = schemaRecord(p, source.id, {
			name: "BalanceTransaction",
			status: "Completed",
			sync_type: "full_refresh",
		});
		expect(
			(await p.call("POST", `/v0/external_data_schemas/${schema.id}/incremental_fields`)).status,
		).toBe(400);
	});

	it("test_incremental_fields_missing_table_name", async () => {
		const p = await project();
		const source = await stripeSource(p);
		const schema = schemaRecord(p, source.id, {
			name: "Some_other_non_existent_table",
			status: "Completed",
			sync_type: "full_refresh",
		});
		expect(
			(await p.call("POST", `/v0/external_data_schemas/${schema.id}/incremental_fields`)).status,
		).toBe(400);
	});

	it("test_incremental_fields_matches_schema_by_name", async () => {
		const p = await project();
		p.deps.listSchemas = async () =>
			discovered(
				{ name: "$channels", supportsWebhooks: false },
				{ name: "C123", supportsWebhooks: true },
			);
		const source = await sourceRecord(p, { job_inputs: {} }, { stripe_secret_key: "test_key" });
		const schema = schemaRecord(p, source.id, {
			name: "C123",
			status: "Completed",
			sync_type: "webhook",
		});
		const answer = await p.call(
			"POST",
			`/v0/external_data_schemas/${schema.id}/incremental_fields`,
		);
		expect(answer.status).toBe(200);
		expect(answer.body.supports_webhooks).toBe(true);
	});

	describe("test_incremental_fields_returns_400_when_schema_name_absent (Stripe where PostHog's first two rows are Redshift)", () => {
		it.each<[string, SourceSchema[], string]>([
			[
				"empty_discovery",
				[],
				"Could not discover schema C999. The connection may be missing SELECT or schema access privileges, or discovery may not support this relation type. Check that the relation exists, restore read privileges, or expose it as a supported table or view, then try again.",
			],
			["nonempty_discovery", discovered({ name: "$channels" }), "Schema with name C999 not found"],
			[
				"nonempty_api_discovery",
				discovered({ name: "$channels" }),
				"Schema with name C999 not found",
			],
		])("%s", async (_name, schemas, message) => {
			const p = await project();
			p.deps.listSchemas = async () => schemas;
			const source = await sourceRecord(p, { job_inputs: {} }, { stripe_secret_key: "test_key" });
			const schema = schemaRecord(p, source.id, {
				name: "C999",
				status: "Completed",
				sync_type: "webhook",
			});
			const answer = await p.call(
				"POST",
				`/v0/external_data_schemas/${schema.id}/incremental_fields`,
			);
			expect(answer.status).toBe(400);
			expect(answer.body.detail).toBe(message);
		});
	});

	it("test_update_schema_change_sync_type", async () => {
		const p = await project();
		const source = await stripeSource(p);
		const schema = schemaRecord(p, source.id, {
			name: "BalanceTransaction",
			status: "Completed",
			sync_type: "incremental",
			sync_time_of_day: "12:00:00",
		});
		const changed = await p.call("PATCH", `/v0/external_data_schemas/${schema.id}`, {
			sync_type: "full_refresh",
		});
		expect(changed.status, JSON.stringify(changed.body)).toBe(200);
		expect(p.started).toEqual([]);
		const after = kept(p, schema.id);
		expect(after.sync_type_config.reset_pipeline).toBeUndefined();
		expect(after.sync_type).toBe("full_refresh");
	});

	describe("test_switching_to_incremental_requires_a_key_the_merge_can_use (the rows that hold for a source declaring its key in code, as Stripe does)", () => {
		it.each<[string, Json[], string[] | null, string[] | null, boolean, string, string]>([
			[
				"id_column_is_the_fallback",
				[{ name: "id" }, { name: "amount" }],
				null,
				null,
				true,
				"",
				"full_refresh",
			],
			[
				"key_supplied_in_the_request",
				[{ name: "amount" }, { name: "order_id" }],
				null,
				["order_id"],
				true,
				"",
				"full_refresh",
			],
			["columns_unknown", [], null, null, true, "", "full_refresh"],
			[
				"key_naming_a_missing_column",
				[{ name: "amount" }],
				null,
				["nope"],
				false,
				"no column named",
				"full_refresh",
			],
			[
				"source_declares_its_key_in_code",
				[{ name: "amount" }],
				null,
				null,
				true,
				"",
				"full_refresh",
			],
			[
				"already_incremental_reenable_passes",
				[{ name: "amount" }],
				null,
				null,
				true,
				"",
				"incremental",
			],
		])("%s", async (_name, columns, persisted, requested, ok, error, initial) => {
			const p = await project();
			const source = await stripeSource(p);
			const schema = schemaRecord(p, source.id, {
				name: "orders",
				should_sync: false,
				sync_type: initial as WarehouseSchema["sync_type"],
				sync_type_config: {
					...(persisted ? { primary_key_columns: persisted } : {}),
					schema_metadata: { columns },
				},
			});
			const payload: Json = { should_sync: true };
			if (initial !== "incremental")
				Object.assign(payload, {
					sync_type: "incremental",
					incremental_field: "created_at",
					incremental_field_type: "datetime",
				});
			if (requested !== null) payload.primary_key_columns = requested;
			const changed = await p.call("PATCH", `/v0/external_data_schemas/${schema.id}`, payload);
			if (ok) expect(changed.status, JSON.stringify(changed.body)).toBe(200);
			else {
				expect(changed.status, JSON.stringify(changed.body)).toBe(400);
				expect(JSON.stringify(changed.body).toLowerCase()).toContain(error);
			}
		});
	});

	it("test_update_schema_sets_and_clears_incremental_field_lookback_seconds", async () => {
		const p = await project();
		const source = await stripeSource(p);
		const schema = schemaRecord(p, source.id, {
			name: "BalanceTransaction",
			status: "Completed",
			sync_type: "incremental",
		});
		const set = await p.call("PATCH", `/v0/external_data_schemas/${schema.id}`, {
			sync_type: "incremental",
			incremental_field: "updated_at",
			incremental_field_type: "timestamp",
			incremental_field_lookback_seconds: 3600,
		});
		expect(set.status, JSON.stringify(set.body)).toBe(200);
		expect(set.body.incremental_field_lookback_seconds).toBe(3600);
		expect(kept(p, schema.id).sync_type_config.incremental_field_lookback_seconds).toBe(3600);
		const cleared = await p.call("PATCH", `/v0/external_data_schemas/${schema.id}`, {
			sync_type: "incremental",
			incremental_field: "updated_at",
			incremental_field_type: "timestamp",
			incremental_field_lookback_seconds: null,
		});
		expect(cleared.status, JSON.stringify(cleared.body)).toBe(200);
		expect(cleared.body.incremental_field_lookback_seconds).toBeNull();
		expect(kept(p, schema.id).sync_type_config).toHaveProperty(
			"incremental_field_lookback_seconds",
			null,
		);
	});

	it("test_update_incremental_field_without_sync_type_persists", async () => {
		const p = await project();
		const source = await stripeSource(p);
		const schema = schemaRecord(p, source.id, {
			name: "BalanceTransaction",
			status: "Completed",
			sync_type: "incremental",
			sync_type_config: {
				incremental_field: "created_at",
				incremental_field_type: "timestamp",
				incremental_field_last_value: "2026-06-14T15:33:31.802833",
			},
		});
		const changed = await p.call("PATCH", `/v0/external_data_schemas/${schema.id}`, {
			incremental_field: "updated_at",
		});
		expect(changed.status, JSON.stringify(changed.body)).toBe(200);
		expect(changed.body.incremental_field).toBe("updated_at");
		expect(kept(p, schema.id).sync_type_config.incremental_field).toBe("updated_at");
	});

	it("test_update_incremental_field_on_non_incremental_schema_errors", async () => {
		const p = await project();
		const source = await stripeSource(p);
		const schema = schemaRecord(p, source.id, {
			name: "BalanceTransaction",
			status: "Completed",
			sync_type: "full_refresh",
			sync_type_config: { incremental_field: "old_value", primary_key_columns: ["id"] },
		});
		const field = await p.call("PATCH", `/v0/external_data_schemas/${schema.id}`, {
			incremental_field: "updated_at",
		});
		expect(field.status).toBe(400);
		expect(kept(p, schema.id).sync_type_config.incremental_field).toBe("old_value");
		const key = await p.call("PATCH", `/v0/external_data_schemas/${schema.id}`, {
			primary_key_columns: ["other_id"],
		});
		expect(key.status).toBe(400);
		expect(kept(p, schema.id).sync_type_config.primary_key_columns).toEqual(["id"]);
	});

	it("test_incremental_field_lookback_seconds_survives_reset (reset by `delete_data`, as `delete_table()` resets it)", async () => {
		const p = await project();
		const source = await stripeSource(p);
		const table = tableRecord(p, {
			name: "stripe_balancetransaction",
			external_data_source_id: source.id,
		});
		const schema = schemaRecord(p, source.id, {
			name: "BalanceTransaction",
			sync_type: "incremental",
			table_id: table.id,
			sync_type_config: {
				incremental_field: "updated_at",
				incremental_field_type: "timestamp",
				incremental_field_last_value: "2026-06-14T15:33:31.802833",
				incremental_field_lookback_seconds: 7200,
			},
		});
		expect(
			(await p.call("DELETE", `/v0/external_data_schemas/${schema.id}/delete_data`)).status,
		).toBe(200);
		const after = kept(p, schema.id).sync_type_config;
		expect(after).not.toHaveProperty("incremental_field_last_value");
		expect(after.incremental_field_lookback_seconds).toBe(7200);
	});

	it("test_create_source_persists_lookback_for_incremental_omits_for_non_incremental", async () => {
		const p = await project();
		p.deps.listSchemas = async () =>
			discovered(
				{ name: "Orders", supportsIncremental: true, supportsWebhooks: false },
				{ name: "Products", supportsWebhooks: false },
			);
		const made = await p.call("POST", "/v0/external_data_sources", {
			source_type: "Stripe",
			payload: {
				...STRIPE_KEY,
				schemas: [
					{
						name: "Orders",
						should_sync: true,
						sync_type: "incremental",
						incremental_field: "updated_at",
						incremental_field_type: "timestamp",
						incremental_field_lookback_seconds: 3600,
					},
					{
						name: "Products",
						should_sync: true,
						sync_type: "full_refresh",
						incremental_field_lookback_seconds: 3600,
					},
				],
			},
		});
		expect(made.status, JSON.stringify(made.body)).toBe(201);
		expect(
			schemaNamed(p, String(made.body.id), "Orders").sync_type_config
				.incremental_field_lookback_seconds,
		).toBe(3600);
		expect(schemaNamed(p, String(made.body.id), "Products").sync_type_config).not.toHaveProperty(
			"incremental_field_lookback_seconds",
		);
	});

	it("test_update_schema_rejects_lookback_above_60_days", async () => {
		const p = await project();
		const source = await stripeSource(p);
		const schema = schemaRecord(p, source.id, {
			name: "BalanceTransaction",
			sync_type: "incremental",
		});
		const changed = await p.call("PATCH", `/v0/external_data_schemas/${schema.id}`, {
			sync_type: "incremental",
			incremental_field: "updated_at",
			incremental_field_type: "timestamp",
			incremental_field_lookback_seconds: 5_184_001,
		});
		expect(changed.status).toBe(400);
	});

	it("test_create_source_rejects_lookback_above_60_days", async () => {
		const p = await project();
		p.deps.listSchemas = async () => discovered({ name: "Orders", supportsIncremental: true });
		const made = await p.call("POST", "/v0/external_data_sources", {
			source_type: "Stripe",
			payload: {
				...STRIPE_KEY,
				schemas: [
					{
						name: "Orders",
						should_sync: true,
						sync_type: "incremental",
						incremental_field: "updated_at",
						incremental_field_type: "timestamp",
						incremental_field_lookback_seconds: 5_184_001,
					},
				],
			},
		});
		expect(made.status).toBe(400);
		expect(made.body.detail).toContain("5184000");
		expect(p.state.sources(true)).toEqual([]);
	});

	describe("test_update_schema_replication_sync_type_rejected_for_unsupported_source (Stripe where PostHog's is MySQL)", () => {
		it.each([
			["xmin", "xmin", "postgres"],
			["cdc", "cdc", "cdc is not supported"],
		])("%s", async (_name, syncType, message) => {
			const p = await project();
			const source = await stripeSource(p);
			const schema = schemaRecord(p, source.id, {
				name: "public.orders",
				should_sync: false,
				sync_type: "full_refresh",
				sync_type_config: { primary_key_columns: ["id"] },
			});
			const changed = await p.call("PATCH", `/v0/external_data_schemas/${schema.id}`, {
				sync_type: syncType,
				primary_key_columns: ["id"],
			});
			expect(changed.status).toBe(400);
			expect(JSON.stringify(changed.body).toLowerCase()).toContain(message);
			expect(kept(p, schema.id).sync_type).toBe("full_refresh");
		});
	});

	describe("test_update_schema_sync_frequency_floors_at_five_minutes (its Stripe rows)", () => {
		it.each([
			["incremental_one_minute", "incremental"],
			["full_refresh_one_minute", "full_refresh"],
		])("%s", async (_name, syncType) => {
			const p = await project();
			const source = await stripeSource(p);
			const schema = schemaRecord(p, source.id, {
				name: "public.orders",
				status: "Completed",
				sync_type: syncType as WarehouseSchema["sync_type"],
			});
			const changed = await p.call("PATCH", `/v0/external_data_schemas/${schema.id}`, {
				sync_frequency: "1min",
			});
			expect(changed.status).toBe(400);
			expect(JSON.stringify(changed.body).toLowerCase()).toContain("not a valid sync frequency");
			expect(kept(p, schema.id).sync_frequency_interval).not.toBe(60);
		});
	});

	it("test_stored_one_minute_interval_still_deserializes (a Stripe full-refresh table, where PostHog's is CDC)", async () => {
		const p = await project();
		const source = await stripeSource(p);
		const schema = schemaRecord(p, source.id, {
			name: "public.orders",
			status: "Completed",
			sync_type: "full_refresh",
			sync_frequency_interval: 60,
		});
		const read = await p.call("GET", `/v0/external_data_schemas/${schema.id}`);
		expect(read.status).toBe(200);
		expect(read.body.sync_frequency).toBe("1min");
	});

	it("test_update_schema_frequency_on_disabled_schema_does_not_touch_missing_schedule", async () => {
		const p = await project();
		const source = await stripeSource(p);
		const schema = schemaRecord(p, source.id, {
			name: "public.orders",
			should_sync: false,
			sync_type: "full_refresh",
		});
		const changed = await p.call("PATCH", `/v0/external_data_schemas/${schema.id}`, {
			sync_frequency: "30day",
		});
		expect(changed.status, JSON.stringify(changed.body)).toBe(200);
		expect(kept(p, schema.id).sync_frequency_interval).toBe(30 * 86_400);
		// No schedule is made for a schema that does not sync.
		expect(p.state.scheduleOf(schema.id).schedule).toBeNull();
	});

	it("test_update_schema_frequency_on_enabled_schema_without_schedule_creates_it", async () => {
		const p = await project();
		const source = await stripeSource(p);
		const schema = schemaRecord(p, source.id, {
			name: "public.orders",
			should_sync: true,
			sync_type: "full_refresh",
		});
		expect(p.state.scheduleOf(schema.id).schedule).toBeNull();
		const changed = await p.call("PATCH", `/v0/external_data_schemas/${schema.id}`, {
			sync_frequency: "30day",
		});
		expect(changed.status, JSON.stringify(changed.body)).toBe(200);
		expect(kept(p, schema.id).sync_frequency_interval).toBe(30 * 86_400);
		expect(p.state.scheduleOf(schema.id).schedule?.everySeconds).toBe(30 * 86_400);
	});

	describe("test_full_refresh_interval_schedules_the_next_full_refresh (a Stripe source, where PostHog's is Postgres)", () => {
		const at = (iso: string) => Date.parse(iso);
		it.each<
			[
				string,
				WarehouseSchema["sync_type"],
				number | null,
				Json,
				number,
				[number | null, number | null],
				string | null,
				string | null,
			]
		>([
			[
				"enabling_starts_the_clock",
				"incremental",
				null,
				{ full_refresh_interval_days: 7 },
				200,
				[7, at("2026-10-01T12:00:00Z")],
				null,
				null,
			],
			[
				"changing_the_interval_restarts_the_clock",
				"incremental",
				7,
				{ full_refresh_interval_days: 3 },
				200,
				[3, at("2026-09-27T12:00:00Z")],
				null,
				null,
			],
			[
				"resaving_the_same_interval_keeps_the_clock",
				"incremental",
				7,
				{ full_refresh_interval_days: 7, sync_time_of_day: "05:00:00" },
				200,
				[7, at("2026-09-26T00:00:00Z")],
				null,
				null,
			],
			[
				"clearing_the_interval_clears_the_clock",
				"incremental",
				7,
				{ full_refresh_interval_days: null },
				200,
				[null, null],
				null,
				null,
			],
			[
				"switching_to_full_refresh_turns_it_off",
				"incremental",
				7,
				{ sync_type: "full_refresh" },
				200,
				[null, null],
				null,
				null,
			],
			[
				"switching_to_full_refresh_with_the_saved_interval_resent_turns_it_off",
				"incremental",
				7,
				{ sync_type: "full_refresh", full_refresh_interval_days: 7 },
				200,
				[null, null],
				null,
				null,
			],
			[
				"a_full_refresh_table_rejects_it",
				"full_refresh",
				null,
				{ full_refresh_interval_days: 7 },
				400,
				[null, null],
				null,
				null,
			],
			[
				"an_interval_shorter_than_the_sync_frequency_is_rejected",
				"incremental",
				null,
				{ full_refresh_interval_days: 3, sync_frequency: "7day" },
				400,
				[null, null],
				null,
				null,
			],
			[
				"a_sync_frequency_longer_than_the_interval_is_rejected",
				"incremental",
				3,
				{ sync_frequency: "7day" },
				400,
				[3, at("2026-09-26T00:00:00Z")],
				null,
				null,
			],
			[
				"setting_a_time_moves_the_next_refresh_to_it",
				"incremental",
				7,
				{ full_refresh_interval_days: 7, full_refresh_time_of_day: "03:00:00" },
				200,
				[7, at("2026-10-01T03:00:00Z")],
				null,
				"03:00:00",
			],
			[
				"resaving_the_same_time_keeps_the_clock",
				"incremental",
				7,
				{ full_refresh_interval_days: 7, full_refresh_time_of_day: "03:00:00" },
				200,
				[7, at("2026-09-26T00:00:00Z")],
				"03:00:00",
				"03:00:00",
			],
			[
				"a_time_without_an_interval_is_not_stored",
				"incremental",
				null,
				{ full_refresh_time_of_day: "03:00:00" },
				200,
				[null, null],
				null,
				null,
			],
			[
				"clearing_the_interval_clears_the_time",
				"incremental",
				7,
				{ full_refresh_interval_days: null, full_refresh_time_of_day: "03:00:00" },
				200,
				[null, null],
				"03:00:00",
				null,
			],
		])(
			"%s",
			async (
				_name,
				syncType,
				initialDays,
				payload,
				status,
				expected,
				initialTime,
				expectedTime,
			) => {
				vi.setSystemTime(at("2026-09-24T12:00:00Z"));
				const p = await project();
				const source = await stripeSource(p);
				const schema = schemaRecord(p, source.id, {
					name: "public.orders",
					should_sync: false,
					sync_type: syncType,
					sync_type_config: {
						incremental_field: "updated_at",
						incremental_field_type: "timestamp",
					},
					full_refresh_interval_days: initialDays,
					full_refresh_time_of_day: initialTime,
					next_full_refresh_at: initialDays ? at("2026-09-26T00:00:00Z") : null,
				});
				const changed = await p.call("PATCH", `/v0/external_data_schemas/${schema.id}`, payload);
				expect(changed.status, JSON.stringify(changed.body)).toBe(status);
				const after = kept(p, schema.id);
				expect([after.full_refresh_interval_days, after.next_full_refresh_at]).toEqual(expected);
				expect(after.full_refresh_time_of_day).toBe(expectedTime);
			},
		);
	});

	it("test_update_schema_change_sync_type_incremental_field", async () => {
		const p = await project();
		p.deps.columnMax = async () => 1;
		const source = await stripeSource(p);
		const table = tableRecord(p, {
			name: "stripe_balancetransaction",
			external_data_source_id: source.id,
		});
		const schema = schemaRecord(p, source.id, {
			name: "BalanceTransaction",
			status: "Completed",
			sync_type: "incremental",
			sync_type_config: {
				incremental_field: "some_other_field",
				incremental_field_type: "integer",
			},
			table_id: table.id,
		});
		const changed = await p.call("PATCH", `/v0/external_data_schemas/${schema.id}`, {
			sync_type: "incremental",
			incremental_field: "field",
			incremental_field_type: "integer",
		});
		expect(changed.status, JSON.stringify(changed.body)).toBe(200);
		expect(p.started).toEqual([]);
		const config = kept(p, schema.id).sync_type_config;
		expect(config.reset_pipeline).toBeUndefined();
		expect(config.incremental_field).toBe("field");
		expect(config.incremental_field_type).toBe("integer");
		expect(config.incremental_field_last_value).toBe(1);
	});

	it("test_update_schema_with_primary_key_columns", async () => {
		const p = await project();
		const source = await sourceRecord(p, { job_inputs: {} }, { stripe_secret_key: "123" });
		const schema = schemaRecord(p, source.id, {
			name: "BalanceTransaction",
			status: "Completed",
			sync_type: "incremental",
			sync_type_config: { incremental_field: "created", incremental_field_type: "integer" },
		});
		const changed = await p.call("PATCH", `/v0/external_data_schemas/${schema.id}`, {
			sync_type: "incremental",
			incremental_field: "created",
			incremental_field_type: "integer",
			primary_key_columns: ["_id", "source_id"],
		});
		expect(changed.status, JSON.stringify(changed.body)).toBe(200);
		expect(kept(p, schema.id).sync_type_config.primary_key_columns).toEqual(["_id", "source_id"]);
	});

	describe("test_update_schema_primary_key_change_with_existing_data", () => {
		it.each<[string, string[] | null, number, string[]]>([
			["swapping_an_established_key_is_rejected", ["id"], 400, ["id"]],
			["setting_the_first_key_is_allowed", null, 200, ["_id"]],
		])("%s", async (_name, stored, status, expected) => {
			const p = await project();
			const source = await sourceRecord(p, { job_inputs: {} }, { stripe_secret_key: "123" });
			const table = tableRecord(p, {
				name: "stripe_balancetransaction",
				external_data_source_id: source.id,
			});
			const schema = schemaRecord(p, source.id, {
				name: "BalanceTransaction",
				status: "Completed",
				sync_type: "incremental",
				table_id: table.id,
				sync_type_config: {
					incremental_field: "created",
					incremental_field_type: "integer",
					incremental_field_last_value: 1,
					...(stored ? { primary_key_columns: stored } : {}),
				},
			});
			const changed = await p.call("PATCH", `/v0/external_data_schemas/${schema.id}`, {
				sync_type: "incremental",
				incremental_field: "created",
				incremental_field_type: "integer",
				primary_key_columns: ["_id"],
			});
			expect(changed.status, JSON.stringify(changed.body)).toBe(status);
			expect(kept(p, schema.id).sync_type_config.primary_key_columns).toEqual(expected);
		});
	});

	it("test_update_schema_primary_key_columns_not_reset_on_full_refresh", async () => {
		const p = await project();
		const source = await sourceRecord(p, { job_inputs: {} }, { stripe_secret_key: "123" });
		const schema = schemaRecord(p, source.id, {
			name: "BalanceTransaction",
			status: "Completed",
			sync_type: "incremental",
			sync_type_config: {
				incremental_field: "created",
				incremental_field_type: "integer",
				primary_key_columns: ["_id"],
			},
		});
		const changed = await p.call("PATCH", `/v0/external_data_schemas/${schema.id}`, {
			sync_type: "full_refresh",
		});
		expect(changed.status, JSON.stringify(changed.body)).toBe(200);
		expect(kept(p, schema.id).sync_type_config.primary_key_columns).toEqual(["_id"]);
	});

	it("test_switch_synced_incremental_schema_to_append_with_existing_pk", async () => {
		const p = await project();
		p.deps.columnMax = async () => 1;
		const source = await sourceRecord(p, { job_inputs: {} }, { stripe_secret_key: "123" });
		const table = tableRecord(p, {
			name: "stripe_balancetransaction",
			external_data_source_id: source.id,
		});
		const schema = schemaRecord(p, source.id, {
			name: "BalanceTransaction",
			status: "Completed",
			sync_type: "incremental",
			table_id: table.id,
			sync_type_config: {
				incremental_field: "created",
				incremental_field_type: "integer",
				primary_key_columns: ["id"],
			},
		});
		const changed = await p.call("PATCH", `/v0/external_data_schemas/${schema.id}`, {
			sync_type: "append",
			incremental_field: "created",
			incremental_field_type: "integer",
			primary_key_columns: null,
		});
		expect(changed.status, JSON.stringify(changed.body)).toBe(200);
		expect(kept(p, schema.id).sync_type).toBe("append");
		expect(kept(p, schema.id).sync_type_config.primary_key_columns ?? null).toBeNull();
	});

	it("test_primary_key_columns_returned_in_serializer", async () => {
		const p = await project();
		const source = await sourceRecord(p, { job_inputs: {} }, { stripe_secret_key: "123" });
		schemaRecord(p, source.id, {
			name: "BalanceTransaction",
			status: "Completed",
			sync_type: "incremental",
			sync_type_config: {
				incremental_field: "created",
				incremental_field_type: "integer",
				primary_key_columns: ["_id"],
			},
		});
		const listed = await p.call("GET", "/v0/external_data_schemas");
		expect(listed.status).toBe(200);
		expect(at(listed.body, "external_data_schemas.0.primary_key_columns")).toEqual(["_id"]);
	});
});

describe("TestUpdateExternalDataSchema", () => {
	it("test_update_schema_change_should_sync_on_without_existing_schedule", async () => {
		const p = await project();
		const sourceId = await createSourceOk(p);
		const schema = schemaNamed(p, sourceId, "Charge");
		expect(schema.should_sync).toBe(false);
		// No schedule while it does not sync.
		expect(p.state.scheduleOf(schema.id).schedule).toBeNull();
		const changed = await p.call(
			"PATCH",
			`/v0/external_data_schemas/${schema.id}`,
			formPatch(schema, { should_sync: true }),
		);
		expect(changed.status, JSON.stringify(changed.body)).toBe(200);
		expect(kept(p, schema.id).should_sync).toBe(true);
		expect(p.state.scheduleOf(schema.id).schedule).not.toBeNull();
	});

	it("test_update_schema_change_should_sync_off", async () => {
		const p = await project();
		const sourceId = await createSourceOk(p);
		const schema = schemaNamed(p, sourceId, "BalanceTransaction");
		expect(p.state.scheduleOf(schema.id).schedule).not.toBeNull();
		const changed = await p.call(
			"PATCH",
			`/v0/external_data_schemas/${schema.id}`,
			formPatch(schema, { should_sync: false }),
		);
		expect(changed.status, JSON.stringify(changed.body)).toBe(200);
		expect(kept(p, schema.id).should_sync).toBe(false);
		// Stopped, where PostHog pauses it.
		expect(p.state.scheduleOf(schema.id).schedule).toBeNull();
	});

	it("test_update_schema_change_should_sync_on_with_existing_schedule", async () => {
		const p = await project();
		const sourceId = await createSourceOk(p);
		const schema = schemaNamed(p, sourceId, "BalanceTransaction");
		expect(p.state.scheduleOf(schema.id).schedule).not.toBeNull();
		const off = await p.call(
			"PATCH",
			`/v0/external_data_schemas/${schema.id}`,
			formPatch(schema, { should_sync: false }),
		);
		expect(off.status).toBe(200);
		expect(kept(p, schema.id).should_sync).toBe(false);
		expect(p.state.scheduleOf(schema.id).schedule).toBeNull();
		const on = await p.call(
			"PATCH",
			`/v0/external_data_schemas/${schema.id}`,
			formPatch(schema, { should_sync: true }),
		);
		expect(on.status).toBe(200);
		expect(kept(p, schema.id).should_sync).toBe(true);
		expect(p.state.scheduleOf(schema.id).schedule).not.toBeNull();
	});

	it("test_update_schema_change_should_sync_on_without_sync_type", async () => {
		const p = await project();
		const sourceId = await createSourceOk(p);
		const schema = schemaNamed(p, sourceId, "Charge");
		p.state.putSchema({ ...schema, sync_type: null });
		const changed = await p.call(
			"PATCH",
			`/v0/external_data_schemas/${schema.id}`,
			formPatch(schema, { should_sync: true, sync_type: null }),
		);
		expect(changed.status).toBe(400);
	});

	it("test_update_schema_change_sync_type_with_invalid_type", async () => {
		const p = await project();
		const sourceId = await createSourceOk(p);
		const schema = schemaNamed(p, sourceId, "BalanceTransaction");
		const changed = await p.call(
			"PATCH",
			`/v0/external_data_schemas/${schema.id}`,
			formPatch(schema, { sync_type: "blah" }),
		);
		expect(changed.status).toBe(400);
	});

	it("test_update_schema_sync_frequency", async () => {
		const p = await project();
		const sourceId = await createSourceOk(p);
		const schema = schemaNamed(p, sourceId, "BalanceTransaction");
		const changed = await p.call(
			"PATCH",
			`/v0/external_data_schemas/${schema.id}`,
			formPatch(schema, { sync_frequency: "7day" }),
		);
		expect(changed.status, JSON.stringify(changed.body)).toBe(200);
		expect(kept(p, schema.id).sync_frequency_interval).toBe(7 * 86_400);
		expect(p.state.scheduleOf(schema.id).schedule?.everySeconds).toBe(7 * 86_400);
	});

	it("test_update_schema_sync_time_of_day_when_previously_not_set", async () => {
		const p = await project();
		const sourceId = await createSourceOk(p);
		const schema = schemaNamed(p, sourceId, "BalanceTransaction");
		expect(schema.sync_time_of_day).toBeNull();
		const changed = await p.call(
			"PATCH",
			`/v0/external_data_schemas/${schema.id}`,
			formPatch(schema, { sync_frequency: "24hour", sync_time_of_day: "15:30:00" }),
		);
		expect(changed.status, JSON.stringify(changed.body)).toBe(200);
		expect(kept(p, schema.id).sync_time_of_day).toBe("15:30:00");
		expect(p.state.scheduleOf(schema.id).schedule?.offsetSeconds).toBe((15 * 60 + 30) * 60);
	});

	it("test_update_schema_sync_time_of_day_when_previously_set", async () => {
		const p = await project();
		const sourceId = await createSourceOk(p);
		const schema = schemaNamed(p, sourceId, "Charge");
		expect(schema.sync_time_of_day).toBe("01:00:00");
		const changed = await p.call(
			"PATCH",
			`/v0/external_data_schemas/${schema.id}`,
			formPatch(schema, { sync_frequency: "24hour", sync_time_of_day: "15:30:00" }),
		);
		expect(changed.status, JSON.stringify(changed.body)).toBe(200);
		expect(kept(p, schema.id).sync_time_of_day).toBe("15:30:00");
		expect(p.state.scheduleOf(schema.id).schedule?.offsetSeconds).toBe((15 * 60 + 30) * 60);
	});
});

describe("TestCancelExternalDataSchema", () => {
	async function schemaWithRunningJob(p: Project) {
		const source = await sourceRecord(p, { job_inputs: {} }, { stripe_secret_key: "123" });
		const schema = schemaRecord(p, source.id, {
			name: "BalanceTransaction",
			status: "Running",
			sync_type: "full_refresh",
		});
		const job = jobRecord(p, source, schema, {
			status: "Running",
			workflow_id: "test-workflow-id",
		});
		return { source, schema, job };
	}

	it("test_cancel_running_v3_sync_marks_job_failed", async () => {
		const p = await project();
		const { schema, job } = await schemaWithRunningJob(p);
		const cancelled = await p.call("POST", `/v0/external_data_schemas/${schema.id}/cancel`);
		expect(cancelled.status).toBe(200);
		// The Workflow instance is the job's own id.
		expect(p.stopped).toEqual([job.id]);
		expect(p.state.job(job.id)?.status).toBe("Failed");
		expect(p.state.job(job.id)?.latest_error).toBe("Sync cancelled by user");
		expect(kept(p, schema.id).status).toBe("Failed");
	});

	describe("test_cancel_v3_succeeds_when_cancel_rpc_fails", () => {
		it.each(["workflow_already_finished", "transient_rpc_failure"])("%s", async () => {
			const p = await project();
			const { schema, job } = await schemaWithRunningJob(p);
			p.workflow.failStop = true;
			const cancelled = await p.call("POST", `/v0/external_data_schemas/${schema.id}/cancel`);
			expect(cancelled.status).toBe(200);
			expect(p.state.job(job.id)?.status).toBe("Failed");
			expect(p.state.job(job.id)?.latest_error).toBe("Sync cancelled by user");
			expect(kept(p, schema.id).status).toBe("Failed");
		});
	});

	it("test_cancel_when_no_running_job", async () => {
		const p = await project();
		const source = await sourceRecord(p, { job_inputs: {} }, { stripe_secret_key: "123" });
		const schema = schemaRecord(p, source.id, {
			name: "BalanceTransaction",
			status: "Completed",
			sync_type: "full_refresh",
		});
		const cancelled = await p.call("POST", `/v0/external_data_schemas/${schema.id}/cancel`);
		expect(cancelled.status).toBe(400);
		expect(cancelled.body.detail).toBe("No running sync to cancel.");
		expect(p.stopped).toEqual([]);
	});

	describe("test_cancel_corrects_stale_running_schema", () => {
		it.each<[string, WarehouseJob["status"] | null, WarehouseSchema["status"], string | null]>([
			["no_job", null, "Failed", null],
			["failed_job", "Failed", "Failed", "the source broke"],
			["completed_job", "Completed", "Completed", null],
		])("%s", async (_name, jobStatus, expected, jobError) => {
			const p = await project();
			const source = await sourceRecord(p, { job_inputs: {} }, { stripe_secret_key: "123" });
			const schema = schemaRecord(p, source.id, {
				name: "BalanceTransaction",
				status: "Running",
				sync_type: "full_refresh",
			});
			if (jobStatus !== null)
				jobRecord(p, source, schema, {
					status: jobStatus,
					latest_error: jobError,
					workflow_id: "test-workflow-id",
				});
			const cancelled = await p.call("POST", `/v0/external_data_schemas/${schema.id}/cancel`);
			expect(cancelled.status).toBe(200);
			expect(p.stopped).toEqual([]);
			expect(kept(p, schema.id).status).toBe(expected);
			if (jobError !== null) expect(kept(p, schema.id).latest_error).toBe(jobError);
		});
	});
});

describe("TestTriggerFailureDoesNotPaintRunning", () => {
	async function failedSchema(p: Project) {
		const source = await sourceRecord(p, { job_inputs: {} }, { stripe_secret_key: "123" });
		return schemaRecord(p, source.id, {
			name: "BalanceTransaction",
			status: "Failed",
			sync_type: "full_refresh",
		});
	}

	describe("test_schema_not_marked_running_when_trigger_fails", () => {
		it.each(["reload", "resync"])("%s", async (endpoint) => {
			const p = await project();
			const schema = await failedSchema(p);
			p.workflow.refuseStart = true;
			const answer = await p.call("POST", `/v0/external_data_schemas/${schema.id}/${endpoint}`);
			expect(answer.status).toBe(400);
			expect(kept(p, schema.id).status).toBe("Failed");
		});
	});

	describe("test_missing_schedule_is_created_so_the_sync_starts", () => {
		it.each(["reload", "resync"])("%s", async (endpoint) => {
			const p = await project();
			const schema = await failedSchema(p);
			expect(p.state.scheduleOf(schema.id).schedule).toBeNull();
			const answer = await p.call("POST", `/v0/external_data_schemas/${schema.id}/${endpoint}`);
			expect(answer.status, JSON.stringify(answer.body)).toBe(200);
			expect(p.state.scheduleOf(schema.id).schedule).not.toBeNull();
			expect(kept(p, schema.id).status).toBe("Running");
		});
	});
});

describe("TestExternalDataSchemaAPIKeyScopes", () => {
	describe("test_api_key_scope_gating (another product's scopes for PostHog's `other_scope`)", () => {
		it.each([
			["external_data_source:read", "GET", "list", true],
			["external_data_source:read", "GET", "retrieve", true],
			["external_data_source:read", "PATCH", "partial_update", false],
			["external_data_source:write", "GET", "list", true],
			["external_data_source:write", "PATCH", "partial_update", true],
			["batch_export:read", "GET", "list", false],
			["batch_export:write", "PATCH", "partial_update", false],
		])("%s %s %s", async (scope, method, action, allowed) => {
			const p = await project();
			const source = await sourceRecord(p, { job_inputs: {} }, { stripe_secret_key: "123" });
			const schema = schemaRecord(p, source.id, {
				name: "BalanceTransaction",
				status: "Completed",
			});
			const token = await p.issue([scope]);
			const answer =
				action === "list"
					? await p.call(method, "/v0/external_data_schemas", undefined, token)
					: action === "retrieve"
						? await p.call(method, `/v0/external_data_schemas/${schema.id}`, undefined, token)
						: await p.call(
								method,
								`/v0/external_data_schemas/${schema.id}`,
								{ should_sync: false },
								token,
							);
			if (allowed) expect(answer.status, JSON.stringify(answer.body)).not.toBe(403);
			else expect(answer.status).toBe(403);
		});
	});
});

describe("TestExternalDataSchemaSerializerValidation", () => {
	async function incrementalSchema(p: Project) {
		const source = await sourceRecord(p, { job_inputs: {} }, { stripe_secret_key: "123" });
		return schemaRecord(p, source.id, {
			name: "BalanceTransaction",
			status: "Completed",
			sync_type: "incremental",
			sync_type_config: { incremental_field: "created", incremental_field_type: "integer" },
		});
	}

	it("test_update_sync_type_null_clears_existing_value", async () => {
		const p = await project();
		const schema = await incrementalSchema(p);
		const changed = await p.call("PATCH", `/v0/external_data_schemas/${schema.id}`, {
			sync_type: null,
		});
		expect(changed.status, JSON.stringify(changed.body)).toBe(200);
		expect(kept(p, schema.id).sync_type).toBeNull();
	});

	describe("test_schedule_needs_a_usable_sync_frequency (its never_frequency row)", () => {
		it("never_frequency", async () => {
			const p = await project();
			const schema = await incrementalSchema(p);
			const changed = await p.call("PATCH", `/v0/external_data_schemas/${schema.id}`, {
				sync_frequency: "never",
			});
			expect(changed.status).toBe(400);
			expect(JSON.stringify(changed.body)).toContain("set should_sync to false");
			expect(kept(p, schema.id).sync_frequency_interval).toBe(schema.sync_frequency_interval);
		});
	});

	it("test_update_absent_sync_type_preserves_existing_value", async () => {
		const p = await project();
		const schema = await incrementalSchema(p);
		const changed = await p.call("PATCH", `/v0/external_data_schemas/${schema.id}`, {
			should_sync: true,
		});
		expect(changed.status, JSON.stringify(changed.body)).toBe(200);
		expect(kept(p, schema.id).sync_type).toBe("incremental");
	});
});

describe("TestAvailableColumnsAcrossSqlSources", () => {
	it("test_available_columns_falls_back_to_synced_table_for_pipeline_projected_source (a Stripe table's Iceberg columns, where PostHog's are a Hubspot table's ClickHouse ones)", async () => {
		const p = await project();
		const source = await stripeSource(p);
		const table = tableRecord(p, {
			name: "billing_customer",
			external_data_source_id: source.id,
			columns: {
				id: { hogql: "StringDatabaseField", iceberg: "string", valid: true },
				balance: { hogql: "IntegerDatabaseField", iceberg: "long", valid: true },
				_dlt_id: { hogql: "StringDatabaseField", iceberg: "string", valid: true },
			},
			column_order: ["id", "balance", "_dlt_id"],
		});
		const schema = schemaRecord(p, source.id, {
			name: "billing_customer",
			table_id: table.id,
			status: "Completed",
		});
		const read = await p.call("GET", `/v0/external_data_schemas/${schema.id}`);
		expect(read.status, JSON.stringify(read.body)).toBe(200);
		expect(
			list(read.body.available_columns).sort((a, b) =>
				String(a.name).localeCompare(String(b.name)),
			),
		).toEqual([
			{ name: "balance", data_type: "long", is_nullable: true },
			{ name: "id", data_type: "string", is_nullable: true },
		]);
	});

	it("test_source_supports_column_selection_flag (its Stripe row)", async () => {
		const p = await project();
		const source = await stripeSource(p);
		const read = await p.call("GET", `/v0/external_data_sources/${source.id}`);
		expect(read.status).toBe(200);
		expect(read.body.supports_column_selection).toBe(false);
	});

	it("test_enabled_columns_rejected_for_managed_schema_source", async () => {
		const p = await project();
		const source = await stripeSource(p);
		const schema = schemaRecord(p, source.id, { name: "Payout" });
		const changed = await p.call("PATCH", `/v0/external_data_schemas/${schema.id}`, {
			enabled_columns: ["id", "status"],
		});
		expect(changed.status).toBe(400);
		expect(JSON.stringify(changed.body)).toContain("Column selection is not supported");
	});
});

describe("TestExternalDataSchemaRetrieveSource", () => {
	it("test_retrieve_includes_source_summary (its Stripe row)", async () => {
		const p = await project();
		const source = await stripeSource(p);
		const schema = schemaRecord(p, source.id, { name: "Customers" });
		const read = await p.call("GET", `/v0/external_data_schemas/${schema.id}`);
		expect(read.status, JSON.stringify(read.body)).toBe(200);
		const summary = read.body.source as Json;
		expect(summary.id).toBe(source.id);
		expect(summary.source_type).toBe("Stripe");
		expect(summary.access_method).toBe("warehouse");
		expect(summary.supports_column_selection).toBe(false);
		expect(summary.supports_row_filters).toBe(false);
		expect(summary).toHaveProperty("user_access_level");
	});

	it("test_list_omits_source_summary", async () => {
		const p = await project();
		const source = await stripeSource(p);
		schemaRecord(p, source.id, { name: "Customers" });
		const listed = await p.call("GET", "/v0/external_data_schemas");
		expect(listed.status).toBe(200);
		const results = list(listed.body.external_data_schemas);
		expect(results.length).toBeGreaterThan(0);
		for (const item of results) expect(item.source).toBeNull();
	});

	it("test_retrieve_cross_team_is_404 (another project, with an imports object of its own)", async () => {
		const p = await project();
		const other = await project("other");
		const source = await sourceRecord(other, { job_inputs: {} }, null);
		const schema = schemaRecord(other, source.id, { name: "Customers" });
		expect((await p.call("GET", `/v0/external_data_schemas/${schema.id}`)).status).toBe(404);
	});
});

describe("TestExternalDataSchemaRowFilters", () => {
	it("test_row_filters_rejected_for_source_without_pushdown", async () => {
		const p = await project();
		const source = await stripeSource(p);
		const schema = schemaRecord(p, source.id, {
			name: "Customers",
			sync_type_config: {
				schema_metadata: { columns: [{ name: "id", data_type: "integer", is_nullable: false }] },
			},
		});
		const changed = await p.call("PATCH", `/v0/external_data_schemas/${schema.id}`, {
			row_filters: [{ column: "id", operator: ">", value: 10 }],
		});
		expect(changed.status).toBe(400);
		expect(JSON.stringify(changed.body)).toContain("not supported for this source type");
	});

	it("test_null_clears_row_filters (a Stripe table, where PostHog's is Postgres's)", async () => {
		const p = await project();
		const source = await stripeSource(p);
		const schema = schemaRecord(p, source.id, {
			name: "Customers",
			row_filters: [{ column: "id", operator: ">", value: 1 }],
		});
		const changed = await p.call("PATCH", `/v0/external_data_schemas/${schema.id}`, {
			row_filters: null,
		});
		expect(changed.status, JSON.stringify(changed.body)).toBe(200);
		expect(kept(p, schema.id).row_filters).toBeNull();
	});
});

describe("TestExternalDataSchemaApiVersionOverride", () => {
	async function schemaFor(
		p: Project,
		syncType: WarehouseSchema["sync_type"] = "full_refresh",
		apiVersion: string | null = null,
	) {
		const source = await stripeSource(p, { api_version: STRIPE_API_VERSION });
		return schemaRecord(p, source.id, {
			name: "Customer",
			should_sync: true,
			sync_type: syncType,
			api_version: apiVersion,
		});
	}

	it("test_create_via_api_is_blocked", async () => {
		const p = await project();
		const source = await stripeSource(p);
		const made = await p.call("POST", "/v0/external_data_schemas", {
			name: "Customer",
			source: source.id,
			api_version: "not-validated",
		});
		expect(made.status).toBe(405);
	});

	it("test_set_and_clear_api_version_override", async () => {
		const p = await project();
		const schema = await schemaFor(p);
		const set = await p.call("PATCH", `/v0/external_data_schemas/${schema.id}`, {
			api_version: STRIPE_API_VERSION,
		});
		expect(set.status, JSON.stringify(set.body)).toBe(200);
		expect(kept(p, schema.id).api_version).toBe(STRIPE_API_VERSION);
		expect(set.body.api_version).toBe(STRIPE_API_VERSION);
		const cleared = await p.call("PATCH", `/v0/external_data_schemas/${schema.id}`, {
			api_version: null,
		});
		expect(cleared.status, JSON.stringify(cleared.body)).toBe(200);
		expect(kept(p, schema.id).api_version).toBeNull();
	});

	describe("test_api_version_override_rejected", () => {
		it.each<[string, WarehouseSchema["sync_type"], string | null]>([
			["unsupported_version", "full_refresh", "1999-01-01"],
			["webhook_schema", "webhook", null],
		])("%s", async (_name, syncType, version) => {
			const p = await project();
			const schema = await schemaFor(p, syncType);
			const changed = await p.call("PATCH", `/v0/external_data_schemas/${schema.id}`, {
				api_version: version ?? STRIPE_API_VERSION,
			});
			expect(changed.status).toBe(400);
			expect(kept(p, schema.id).api_version).toBeNull();
		});
	});

	it("test_switching_to_webhook_blocked_while_override_present", async () => {
		const p = await project();
		const schema = await schemaFor(p, "full_refresh", STRIPE_API_VERSION);
		const changed = await p.call("PATCH", `/v0/external_data_schemas/${schema.id}`, {
			sync_type: "webhook",
		});
		expect(changed.status).toBe(400);
		expect(kept(p, schema.id).sync_type).toBe("full_refresh");
	});

	it("test_unchanged_override_is_not_revalidated_on_full_payload_patch", async () => {
		const p = await project();
		const schema = await schemaFor(p, "full_refresh", "2001-retired");
		const changed = await p.call("PATCH", `/v0/external_data_schemas/${schema.id}`, {
			api_version: "2001-retired",
			should_sync: false,
		});
		expect(changed.status, JSON.stringify(changed.body)).toBe(200);
		expect(kept(p, schema.id).api_version).toBe("2001-retired");
		expect(kept(p, schema.id).should_sync).toBe(false);
	});

	it("test_repin_cancels_running_sync", async () => {
		const p = await project();
		const schema = await schemaFor(p);
		const source = keptSource(p, schema.source_id);
		const job = jobRecord(p, source, schema, {
			status: "Running",
			workflow_id: "test-workflow-id",
		});
		const repinned = await p.call("PATCH", `/v0/external_data_schemas/${schema.id}`, {
			api_version: STRIPE_API_VERSION,
		});
		expect(repinned.status, JSON.stringify(repinned.body)).toBe(200);
		expect(p.stopped).toEqual([job.id]);
		expect(p.state.job(job.id)?.status).toBe("Failed");
		// An edit that leaves the version as it is cancels nothing more.
		const unrelated = await p.call("PATCH", `/v0/external_data_schemas/${schema.id}`, {
			api_version: STRIPE_API_VERSION,
			should_sync: false,
		});
		expect(unrelated.status, JSON.stringify(unrelated.body)).toBe(200);
		expect(p.stopped).toEqual([job.id]);
	});
});

describe("TestSchemaDisplayStatus", () => {
	describe("test_maps_billing_statuses_to_labels (as a schema reads)", () => {
		it.each<[WarehouseSchema["status"], string | null]>([
			["BillingLimitReached", "Billing limits"],
			["BillingLimitTooLow", "Billing limits too low"],
			["Running", "Running"],
			[null, null],
		])("%s", async (status, expected) => {
			const p = await project();
			const source = await stripeSource(p);
			const schema = schemaRecord(p, source.id, { status });
			expect((await p.call("GET", `/v0/external_data_schemas/${schema.id}`)).body.status).toBe(
				expected,
			);
		});
	});
});

// ---- Plovent's own ------------------------------------------------------------------

describe("imports, as Plovent keeps them", () => {
	it("keeps a source's secret settings sealed to it, never in what it keeps or answers", async () => {
		const p = await project();
		const made = await p.call(
			"POST",
			"/v0/external_data_sources",
			createBody({ schemas: fullRefresh("Customer") }),
		);
		expect(made.status, JSON.stringify(made.body)).toBe(201);
		const source = keptSource(p, made.body.id);
		expect(JSON.stringify(source.job_inputs)).not.toContain("sk_test_123");
		expect(source.job_inputs).toEqual({
			auth_method: { stripe_integration_id: null, selection: "api_key" },
			stripe_account_id: null,
		});
		expect(await opened(p, source)).toEqual({ stripe_secret_key: "sk_test_123" });
		// Bound to the source: sealed for another, it does not open.
		await expect(p.box.open(source.sealed as string, sealedFor("another"))).rejects.toThrow();
		const read = await p.call("GET", `/v0/external_data_sources/${source.id}`);
		expect(JSON.stringify(read.body)).not.toContain("sk_test_123");
	});

	it("starts the first sync of each table that syncs as the source is made, and schedules them", async () => {
		const p = await project();
		const made = await p.call(
			"POST",
			"/v0/external_data_sources",
			createBody({
				schemas: [...fullRefresh("Customer", "Charge"), { name: "Invoice", should_sync: false }],
			}),
		);
		expect(made.status, JSON.stringify(made.body)).toBe(201);
		const id = String(made.body.id);
		const syncing = [schemaNamed(p, id, "Charge").id, schemaNamed(p, id, "Customer").id].sort();
		expect(p.started.map((one) => one.schemaId).sort()).toEqual(syncing);
		for (const schemaId of syncing) expect(p.state.scheduleOf(schemaId).schedule).not.toBeNull();
		expect(p.state.scheduleOf(schemaNamed(p, id, "Invoice").id).schedule).toBeNull();
		expect(at(await p.call("GET", `/v0/external_data_sources/${id}`), "body.status")).toBe(
			"Running",
		);
	});

	it("refuses every source type but Stripe, by name", async () => {
		const p = await project();
		const made = await p.call("POST", "/v0/external_data_sources", {
			source_type: "Postgres",
			payload: {},
		});
		expect(made.status).toBe(400);
		expect(made.body).toMatchObject({
			attr: "source_type",
			detail: "Postgres sources are not supported here: only Stripe is.",
		});
	});

	it("refuses webhook syncs for a table no Stripe event carries, and makes no webhook Stripe cannot reach", async () => {
		const p = await project();
		const source = await stripeSource(p);
		const items = schemaRecord(p, source.id, {
			name: "SubscriptionItem",
			sync_type: "full_refresh",
		});
		const refused = await p.call("PATCH", `/v0/external_data_schemas/${items.id}`, {
			sync_type: "webhook",
		});
		expect(refused.status).toBe(400);
		expect(refused.body.detail).toBe(
			"SubscriptionItem can't sync by webhook: no Stripe event carries it",
		);
		// A table webhooks keep, on a deployment with no HTTPS PUBLIC_URL: no webhook, nothing changed.
		const charges = schemaRecord(p, source.id, { name: "Charge", sync_type: "full_refresh" });
		const unreachable = await p.call("PATCH", `/v0/external_data_schemas/${charges.id}`, {
			sync_type: "webhook",
		});
		expect(unreachable.status).toBe(501);
		expect(unreachable.body.code).toBe("not_configured");
		expect(kept(p, charges.id).sync_type).toBe("full_refresh");
		const made = await p.call(
			"POST",
			"/v0/external_data_sources",
			createBody(
				{ schemas: [{ name: "SubscriptionItem", should_sync: true, sync_type: "webhook" }] },
				{ prefix: "hooks_" },
			),
		);
		expect(made.status).toBe(400);
		expect(made.body.detail).toBe(
			"SubscriptionItem can't sync by webhook: no Stripe event carries it",
		);
	});

	it("needs ENCRYPTION_KEY to keep a source's secrets", async () => {
		const p = await project("test", { box: false });
		const made = await p.call(
			"POST",
			"/v0/external_data_sources",
			createBody({ schemas: fullRefresh("Customer") }),
		);
		expect(made.status).toBe(501);
		expect(made.body.code).toBe("not_configured");
		expect(p.state.sources(true)).toEqual([]);
	});

	it("answers not_configured without the imports object, as batch exports do", async () => {
		const response = await handleApi(
			new Request("https://example.com/v0/external_data_sources", {
				headers: { authorization: `Bearer ${ADMIN}` },
			}),
			{ ADMIN_TOKEN: ADMIN, PROJECT_ID: "test" },
			{ tokens: new MemoryTokenStore() },
		);
		expect(response?.status).toBe(404);
		expect(await response?.json()).toMatchObject({ code: "not_configured" });
	});

	it("moves a resynced table's cursor back to nothing, and stops its running sync first", async () => {
		const p = await project();
		const source = await stripeSource(p);
		const schema = schemaRecord(p, source.id, {
			name: "Charge",
			sync_type: "append",
			status: "Running",
			sync_type_config: {
				incremental_field: "created",
				incremental_field_type: "integer",
				incremental_field_last_value: 100,
			},
		});
		const job = jobRecord(p, source, schema, { status: "Running", workflow_id: "running" });
		later(MINUTE);
		const resynced = await p.call("POST", `/v0/external_data_schemas/${schema.id}/resync`);
		expect(resynced.status, JSON.stringify(resynced.body)).toBe(200);
		expect(p.stopped).toEqual([job.id]);
		expect(kept(p, schema.id).sync_type_config.reset_pipeline).toBe(true);
		expect(p.started.map((one) => one.schemaId)).toEqual([schema.id]);
		expect(kept(p, schema.id).status).toBe("Running");
	});
});

describe("stopping a sync, and a table's data (from the code: PostHog's reasons, and Plovent's catalog)", () => {
	it("stops a running sync turned off with PostHog's reason, and one deleted with its own", async () => {
		const p = await project();
		const made = await p.call(
			"POST",
			"/v0/external_data_sources",
			createBody({ schemas: fullRefresh("Charge", "Customer") }),
		);
		expect(made.status, JSON.stringify(made.body)).toBe(201);
		const [charge, customer] = p.state.schemas(String(made.body.id));
		const running = (schemaId: string) => p.state.runningJob(schemaId) as WarehouseJob;
		const chargeJob = running(charge?.id as string);
		const customerJob = running(customer?.id as string);
		expect(
			(await p.call("PATCH", `/v0/external_data_schemas/${charge?.id}`, { should_sync: false }))
				.status,
		).toBe(200);
		expect(p.state.job(chargeJob.id)?.latest_error).toBe(
			"Sync stopped because syncing was turned off",
		);
		expect((await p.call("DELETE", `/v0/external_data_schemas/${customer?.id}`)).status).toBe(204);
		expect(p.state.job(customerJob.id)?.latest_error).toBe(
			"Sync stopped because the table was deleted",
		);
	});

	it("drops a table's data where the deployment can, on delete_data and with its source", async () => {
		const p = await project();
		const dropped: string[] = [];
		p.deps.dropTable = async (table) => void dropped.push(table.name);
		const source = await sourceRecord(p);
		const table: WarehouseTable = {
			id: "tbl-1",
			name: "teststripe_charge",
			namespace: "warehouse",
			table: "teststripe_charge",
			external_data_source_id: source.id,
			columns: {},
			column_order: [],
			row_count: 3,
			created_via: "source",
			created_by: null,
			created_at: Date.now(),
			updated_at: Date.now(),
			deleted: false,
			deleted_at: null,
		};
		p.state.putTable(table);
		const schema = schemaRecord(p, source.id, {
			name: "Charge",
			table_id: table.id,
			sync_type: "full_refresh",
		});
		expect(
			(await p.call("DELETE", `/v0/external_data_schemas/${schema.id}/delete_data`)).status,
		).toBeLessThan(300);
		expect(dropped).toEqual(["teststripe_charge"]);
		p.state.putTable({
			...table,
			id: "tbl-2",
			name: "teststripe_customer",
			table: "teststripe_customer",
		});
		expect((await p.call("DELETE", `/v0/external_data_sources/${source.id}`)).status).toBe(204);
		expect(dropped).toEqual(["teststripe_charge", "teststripe_customer"]);
	});
});
