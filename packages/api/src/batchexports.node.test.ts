/**
 * Batch exports and their integrations (API.md §5.26), held to PostHog's
 * tests of them at `6e7cc9f`: `products/batch_exports/backend/tests/api/`
 * (`test_create.py`, `test_create_s3.py`, `test_delete.py`, `test_get.py`,
 * `test_list.py`, `test_pause.py`, `test_runs.py`, `test_update.py`,
 * `test_update_s3.py`, `test_serializers.py`'s team scoping, and
 * `backfills/`), and `posthog/api/test/test_integration.py`'s `aws-s3` and
 * `s3-compatible` tests. Each test is named after PostHog's, a parameterized
 * one's rows as pytest names them. They run over a project's real
 * `BatchExportsDO`, on `node:sqlite`, with a stand-in for the Workflows it
 * starts, at a clock a test moves. PostHog's integration fixtures are made
 * through the API, AWS STS answering for a key pair; what a test makes with
 * the ORM (`create_run`, `create_backfill`, a model saved) is written
 * straight to the object's tables.
 *
 * Asserted as PostHog asserts, but where plovent differs by design:
 * - Only the `events` and `persons` models, and the `AwsS3` and
 *   `S3Compatible` destinations, writing JSON lines or Parquet. A test whose
 *   destination is another for no reason of its own (Databricks, BigQuery)
 *   uses an S3 one, and says so.
 * - Runs and backfills are their own resources, `/v0/batch_export_runs/{id}`
 *   and `/v0/batch_export_backfills/{id}`; their lists stay under the export.
 * - Lists are `{batch_exports}`, `{runs}` and `{backfills}`, not paginated.
 *   Instants are ISO 8601 with milliseconds; `team_id` and a backfill's
 *   `team` are the project's id. Errors are this API's: `attr` a dotted
 *   path, `destination.integration` for `destination__integration`.
 * - Credentials are always an integration's. A test's other team is another
 *   project, with an object of its own, whose integrations' ids this one
 *   does not have.
 * - There is no Temporal: a run is a Workflow instance, started by the
 *   project's object when the run is due, its alarm the schedule. Where a
 *   test describes a Temporal schedule, it reads the object's: the export's
 *   schedule as kept (`scheduleOf`), and the runs its alarm makes, fired when
 *   set, each a quarter of an hour past its interval's end (`SETTLE_MS`, for
 *   rows to settle, where PostHog jitters a start). A schedule's arguments
 *   are what a run's Workflow is handed: `{project, exportId, runId}`, then
 *   the export, its config as a run takes it and its integration's id, never
 *   credentials. Temporal's static summaries are left out.
 * - A backfill goes on past a run of its own cancelled alone at once, where
 *   PostHog's waits a second for that run's workflow to end: the runs listed
 *   after cancelling one include the backfill's next.
 * - There are no users, so who last saved an export is not kept: the halves
 *   of `test_create_batch_export_with_interval_schedule`, `test_can_put_config`
 *   and `test_can_patch_config` reading `last_modified_by` are left out.
 * - A backfill from the beginning of time is refused, no flag turning it on;
 *   the concurrent backfills' limit is plovent's 100, which the tests of it
 *   write that many backfills to reach.
 *
 * Left out:
 * - Organizations and permissions:
 *   `test_cannot_create_a_batch_export_for_another_organization`,
 *   `test_cannot_get_exports_for_other_organizations` (of `test_get.py` and
 *   `test_runs.py`), `test_cannot_list_batch_exports_for_other_organizations`,
 *   `test_cannot_pause_and_unpause_batch_exports_of_other_organizations`,
 *   `test_cannot_delete_export_of_other_organizations`,
 *   `test_cannot_trigger_backfill_for_another_organization`,
 *   `test_cannot_get_backfills_for_other_organizations`,
 *   `test_cannot_list_batch_export_backfills_for_other_organizations`, and
 *   `test_member_can_create_integration`.
 * - Feature flags: `test_cannot_create_a_batch_export_with_higher_frequencies_if_not_enabled`,
 *   the "Cannot update to high frequency batch exports without feature flag"
 *   row of `test_can_patch_schedule_configuration`, and
 *   `test_batch_export_earliest_backfill_rejected_without_feature_flag`: the
 *   earliest backfill is on for a persons export, off for an events one.
 * - Other models, and custom schemas (a `hogql_query`, which plovent
 *   refuses): `test_create_batch_export_with_custom_schema`,
 *   `test_create_batch_export_fails_with_invalid_query`,
 *   `test_create_batch_export_with_hogql_model`,
 *   `test_create_batch_export_with_hogql_model_allows_query_without_placeholders`,
 *   `test_create_batch_export_with_hogql_model_fails_with_invalid_request`
 *   but for its modifiers-with-events-model row,
 *   `test_cannot_create_batch_export_with_hogql_model_if_not_enabled`,
 *   `test_can_patch_hogql_query`, `test_patch_hogql_model_batch_export`,
 *   `test_patch_hogql_model_batch_export_checks_editor_table_access`,
 *   `test_patch_hogql_model_batch_export_validates_new_query`, the
 *   hogql-events row of `test_patch_rejects_model_change_to_or_from_hogql`,
 *   `test_batch_export_backfill_hogql_interval_validation`, and
 *   `test_serializers.py`'s `TestSerializeHogQLQueryToBatchExportSchema`.
 * - Other destinations: the Databricks and Snowflake rows of
 *   `test_cannot_create_batch_export_with_integration_from_another_team`, the
 *   Snowflake, Postgres and BigQuery rows of
 *   `test_create_batch_export_with_invalid_config`,
 *   `test_serialization_of_destination_config`,
 *   `test_list_filters_workflows_destination`,
 *   `test_updating_legacy_postgres_batch_export_keeps_inline_credentials`,
 *   and the `aws-redshift` rows of the integrations' tests.
 * - What cannot happen here: a schedule gone apart from its export
 *   (`test_delete_batch_export_even_without_underlying_schedule`,
 *   `test_pause_non_existent_batch_export`); credentials left in a config
 *   (`test_updating_migrated_s3_batch_export_ignores_credentials_left_in_stored_config`);
 *   an export grandfathered into PostHog's legacy Parquet names, which no
 *   export made here has
 *   (`test_updating_s3_family_batch_export_pins_naming_from_the_stored_config`,
 *   `test_updating_s3_family_batch_export_lets_a_grandfathered_export_keep_legacy_naming`);
 *   and a role-based AWS integration, which needs PostHog's own AWS role
 *   (`TestAWSRoleBasedIntegration`, but for `test_create_with_valid_config`,
 *   asserting the refusal).
 * - `test_test.py` and the destination tests: not built.
 */

import {
	type BatchExport,
	BatchExportsDO,
	BatchExportsState,
	type KeyPair,
	objectBatchExports,
	scheduleOf,
	sealedFor,
	SETTLE_MS,
} from "@plovent/batch-exports";
import { Zone } from "@plovent/query";
import { rowBytes, uuidT } from "@plovent/schema";
import { secretBox } from "@plovent/secrets";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { nodeSql } from "../../destinations/src/sql.fixture.ts";
import { type ApiEnv, handleApi } from "./api.ts";
import { MAX_CONCURRENT_BACKFILLS } from "./batchexports.ts";
import { MemoryTokenStore } from "./tokens.ts";

const ADMIN = "admin-secret-for-tests";
const KEY = btoa(String.fromCharCode(...new Uint8Array(32).map((_, i) => i)));
/** When each test starts: PostHog's `now`, and its `TEST_TIME`. */
const NOW = Date.parse("2026-10-01T00:00:00Z");
const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
const DAY = 24 * HOUR;

const STS_ACCOUNT =
	"<GetCallerIdentityResponse><GetCallerIdentityResult><Account>123456789012</Account></GetCallerIdentityResult></GetCallerIdentityResponse>";

type Json = Record<string, unknown>;

interface Answer {
	status: number;
	body: Json & { detail?: string; attr?: string; code?: string };
}

beforeEach(() => {
	vi.useFakeTimers({ toFake: ["Date"] });
	vi.setSystemTime(NOW);
});
afterEach(() => vi.useRealTimers());

/** Time passing between two requests, as it does between PostHog's. */
const later = (ms = 1000) => vi.setSystemTime(Date.now() + ms);

/**
 * A project: its batch exports object and its tables, the Workflows the
 * object started and stopped, and AWS STS answering for a key pair.
 */
async function project(id = "test") {
	const env: ApiEnv = { ADMIN_TOKEN: ADMIN, PROJECT_ID: id, PUBLIC_URL: "https://plovent.example" };
	const tokens = new MemoryTokenStore();
	let alarm: number | null = null;
	const started: { project: string; exportId: string; runId: string }[] = [];
	const stopped: string[] = [];
	const sql = nodeSql();
	const ctx = {
		storage: {
			sql,
			getAlarm: async () => alarm,
			setAlarm: async (at: number) => void (alarm = at),
		},
	};
	const workflows = {
		BATCH_EXPORT_RUNS: {
			create: async ({ params }: { id: string; params: (typeof started)[number] }) =>
				void started.push(params),
			get: async (runId: string) => ({ terminate: async () => void stopped.push(runId) }),
		},
	};
	const object = new BatchExportsDO(ctx as never, workflows as never);
	const store = objectBatchExports({ getByName: () => object } as never, id);
	const box = await secretBox(KEY);
	const fetched: string[] = [];
	/** What STS answers: the key pair's account, unless a test says otherwise. */
	const sts = { answer: () => new Response(STS_ACCOUNT, { status: 200 }) };
	const fetch = async (url: string) => {
		fetched.push(url);
		return sts.answer();
	};
	const call = async (method: string, path: string, body?: unknown): Promise<Answer> => {
		const response = await handleApi(
			new Request(`https://example.com${path}`, {
				method,
				headers: { authorization: `Bearer ${ADMIN}`, "content-type": "application/json" },
				...(body === undefined ? {} : { body: JSON.stringify(body) }),
			}),
			env,
			{ tokens, now: () => Date.now(), batchExports: { store, box, fetch } },
		);
		if (!response) throw new Error(`nothing answered ${method} ${path}`);
		const text = await response.text();
		return { status: response.status, body: text ? JSON.parse(text) : {} };
	};
	/** The alarm fired when it is set for, as Cloudflare fires one: the runs the schedule made, or null for no alarm. */
	const fire = async (): Promise<Json[] | null> => {
		const at = alarm;
		if (at === null) return null;
		alarm = null;
		vi.setSystemTime(at);
		const before = started.length;
		await object.alarm();
		return Promise.all(
			started
				.slice(before)
				.map(async ({ runId }) => (await call("GET", `/v0/batch_export_runs/${runId}`)).body),
		);
	};
	return {
		id,
		call,
		object,
		sql,
		tables: new BatchExportsState(sql),
		box,
		started,
		stopped,
		fetched,
		sts,
		fire,
		alarm: () => alarm,
	};
}

type Project = Awaited<ReturnType<typeof project>>;

// ---- PostHog's fixtures (`conftest.py`, `fixtures.py`) ------------------------

async function integration(p: Project, kind: string, config: Json): Promise<number> {
	const made = await p.call("POST", "/v0/integrations", { kind, config });
	expect(made.status, JSON.stringify(made.body)).toBe(201);
	return made.body.id as number;
}

/** `aws_s3_integration`: `prod-aws`, its key pair STS's to answer for. */
const awsS3Integration = (p: Project, name = "prod-aws") =>
	integration(p, "aws-s3", { name, aws_access_key_id: "key", aws_secret_access_key: "secret" });

/** `s3_compatible_integration`: `my-r2`, at R2's endpoint. */
const s3CompatibleIntegration = (p: Project, name = "my-r2") =>
	integration(p, "s3-compatible", {
		name,
		endpoint_url: "https://account.r2.cloudflarestorage.com",
		aws_access_key_id: "key",
		aws_secret_access_key: "secret",
	});

/** `s3_batch_export_data`: a minimal `AwsS3` export. */
const s3BatchExportData = (integrationId: number): Json => ({
	name: "my-production-s3-bucket-destination",
	destination: {
		type: "AwsS3",
		integration: integrationId,
		config: {
			bucket_name: "my-production-s3-bucket",
			region: "us-east-1",
			prefix: "posthog-events/",
		},
	},
	interval: "hour",
});

/** The export as the object keeps it, as PostHog's tests read `BatchExport.objects.get`. */
function kept(p: Project, id: unknown): BatchExport {
	const exported = p.tables.get(String(id));
	if (!exported) throw new Error(`no export ${String(id)}`);
	return exported;
}

/** An export's config saved straight to its table, as PostHog's tests save `destination.config`. */
function saveConfig(p: Project, id: unknown, config: Json) {
	const exported = kept(p, id);
	p.tables.put(
		{ ...exported, destination: { ...exported.destination, given: config } },
		Date.now(),
	);
}

/** A run written straight to its table, as `create_run` writes one: made now unless said. */
function createRun(
	p: Project,
	exportId: unknown,
	run: {
		status: string;
		data_interval_start: number | null;
		data_interval_end: number;
		backfill?: string;
		created_at?: number;
	},
): string {
	const id = uuidT(Date.now());
	const at = run.created_at ?? Date.now();
	p.sql.exec(
		`INSERT INTO runs (id, export_id, status, data_interval_start, data_interval_end, backfill_id, created_at, last_updated_at)
		 VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
		id,
		String(exportId),
		run.status,
		run.data_interval_start,
		run.data_interval_end,
		run.backfill ?? null,
		at,
		at,
	);
	return id;
}

/** A backfill written straight to its table, as `create_backfill` writes one. */
function createBackfill(
	p: Project,
	exportId: unknown,
	backfill: {
		start_at: number | null;
		end_at: number | null;
		status: string;
		finished_at: number | null;
	},
): string {
	const id = uuidT(Date.now());
	p.sql.exec(
		`INSERT INTO backfills (id, export_id, status, start_at, end_at, next_start, created_at, finished_at, last_updated_at)
		 VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
		id,
		String(exportId),
		backfill.status,
		backfill.start_at,
		backfill.end_at,
		backfill.start_at,
		Date.now(),
		backfill.finished_at,
		Date.now(),
	);
	return id;
}

// ---- PostHog's operations (`operations.py`) -------------------------------------

function ok(answer: Answer, status = 200): Json {
	expect(answer.status, JSON.stringify(answer.body)).toBe(status);
	return answer.body;
}

const search = (params: Record<string, string | readonly string[]>) => {
	const query = new URLSearchParams();
	for (const [name, value] of Object.entries(params)) {
		for (const one of [value].flat()) query.append(name, one);
	}
	const text = query.toString();
	return text ? `?${text}` : "";
};

const createBatchExport = (p: Project, data: unknown) => p.call("POST", "/v0/batch_exports", data);
const createBatchExportOk = async (p: Project, data: unknown) =>
	ok(await createBatchExport(p, data), 201);
const pauseBatchExport = (p: Project, id: unknown) =>
	p.call("POST", `/v0/batch_exports/${String(id)}/pause`);
const pauseBatchExportOk = async (p: Project, id: unknown) => ok(await pauseBatchExport(p, id));
const unpauseBatchExport = (p: Project, id: unknown, backfill = false) =>
	p.call("POST", `/v0/batch_exports/${String(id)}/unpause`, { backfill });
const unpauseBatchExportOk = async (p: Project, id: unknown, backfill = false) =>
	ok(await unpauseBatchExport(p, id, backfill));
const getBatchExport = (p: Project, id: unknown) =>
	p.call("GET", `/v0/batch_exports/${String(id)}`);
const getBatchExportOk = async (p: Project, id: unknown) => ok(await getBatchExport(p, id));
const getBatchExportRuns = (
	p: Project,
	id: unknown,
	query: Record<string, string | readonly string[]> = {},
) => p.call("GET", `/v0/batch_exports/${String(id)}/runs${search(query)}`);
const getBatchExportRunsOk = async (
	p: Project,
	id: unknown,
	query: Record<string, string | readonly string[]> = {},
) => ok(await getBatchExportRuns(p, id, query)).runs as Json[];
const deleteBatchExport = (p: Project, id: unknown) =>
	p.call("DELETE", `/v0/batch_exports/${String(id)}`);
const deleteBatchExportOk = async (p: Project, id: unknown) =>
	ok(await deleteBatchExport(p, id), 204);
const listBatchExportsOk = async (p: Project) =>
	ok(await p.call("GET", "/v0/batch_exports")).batch_exports as Json[];
const backfillBatchExport = (p: Project, id: unknown, startAt: string | null, endAt: string) =>
	p.call("POST", `/v0/batch_exports/${String(id)}/backfills`, { start_at: startAt, end_at: endAt });
const backfillBatchExportOk = async (p: Project, id: unknown, startAt: string, endAt: string) =>
	ok(await backfillBatchExport(p, id, startAt, endAt), 201);
const putBatchExport = (p: Project, id: unknown, data: unknown) =>
	p.call("PUT", `/v0/batch_exports/${String(id)}`, data);
const patchBatchExport = (p: Project, id: unknown, data: unknown) =>
	p.call("PATCH", `/v0/batch_exports/${String(id)}`, data);
const cancelBatchExportRun = (p: Project, runId: unknown) =>
	p.call("POST", `/v0/batch_export_runs/${String(runId)}/cancel`);
const cancelBatchExportRunOk = async (p: Project, runId: unknown) =>
	ok(await cancelBatchExportRun(p, runId));
const listBatchExportBackfillsOk = async (p: Project, id: unknown) =>
	ok(await p.call("GET", `/v0/batch_exports/${String(id)}/backfills`)).backfills as Json[];
const getBatchExportBackfill = (p: Project, id: unknown) =>
	p.call("GET", `/v0/batch_export_backfills/${String(id)}`);
const getBatchExportBackfillOk = async (p: Project, id: unknown) =>
	ok(await getBatchExportBackfill(p, id));
const cancelBatchExportBackfillOk = async (p: Project, id: unknown) =>
	ok(await p.call("POST", `/v0/batch_export_backfills/${String(id)}/cancel`));

const iso = (ms: number) => new Date(ms).toISOString();

describe("test_create.py", () => {
	it("test_create_batch_export_with_interval_schedule", async () => {
		// Making an export makes its schedule: here the object's, whose alarm makes each run.
		const p = await project();
		const integrationId = await s3CompatibleIntegration(p);
		const destinationData = {
			type: "S3Compatible",
			config: {
				bucket_name: "my-production-s3-bucket",
				region: "us-east-1",
				prefix: "posthog-events/",
				use_virtual_style_addressing: true,
				legacy_parquet_extension: false,
			},
			integration: integrationId,
		};
		const response = await createBatchExport(p, {
			name: "my-production-s3-bucket-destination",
			destination: destinationData,
			interval: "hour",
			last_modified_by: 2,
		});
		expect(response.status, JSON.stringify(response.body)).toBe(201);
		const data = response.body;
		expect(data.destination).toEqual(destinationData);
		expect({ name: data.name, interval: data.interval }).toEqual({
			name: "my-production-s3-bucket-destination",
			interval: "hour",
		});

		// Every hour, a quarter of an hour past its end.
		expect(scheduleOf(kept(p, data.id)).interval).toBe("hour");
		expect(p.alarm()).toBe(NOW + HOUR + SETTLE_MS);
		const [run] = (await p.fire()) ?? [];
		expect(run).toMatchObject({
			data_interval_start: iso(NOW),
			data_interval_end: iso(NOW + HOUR),
		});

		// What the run's Workflow is handed: the project, the export, and its inputs; never credentials.
		expect(p.started).toEqual([{ project: "test", exportId: data.id, runId: run?.id }]);
		const handed = await p.object.startRun("test", run?.id as string);
		expect(handed?.exported.destination).toMatchObject({
			integration: integrationId,
			config: {
				bucket_name: "my-production-s3-bucket",
				region: "us-east-1",
				prefix: "posthog-events/",
				use_virtual_style_addressing: true,
				legacy_parquet_extension: false,
			},
		});
		expect(JSON.stringify(handed)).not.toContain("aws_access_key_id");
		expect(JSON.stringify(handed)).not.toContain("aws_secret_access_key");
	});

	it.each([
		["every 5 minutes-None-None-None-None", "every 5 minutes", null, null, null, null],
		["hour-UTC-None-None-None", "hour", "UTC", null, null, null],
		// An invalid timezone is refused.
		["hour-invalid-None-None-None", "hour", "invalid", null, null, null],
		["hour-US/Pacific-None-None-None", "hour", "US/Pacific", null, null, null],
		// An offset hour is refused for an hourly export.
		["hour-US/Pacific-None-2-None", "hour", "US/Pacific", null, 2, null],
		// Midnight US/Pacific.
		["day-US/Pacific-None-None-None", "day", "US/Pacific", null, null, null],
		["day-US/Pacific-None-0-0", "day", "US/Pacific", null, 0, 0],
		// 2am Asia/Kathmandu.
		["day-Asia/Kathmandu-None-2-7200", "day", "Asia/Kathmandu", null, 2, 7200],
		// 24 is not an hour.
		["day-Asia/Kathmandu-None-24-None", "day", "Asia/Kathmandu", null, 24, null],
		// An offset day is refused for a daily export.
		["day-Asia/Kathmandu-1-6-None", "day", "Asia/Kathmandu", 1, 6, null],
		// Midnight on Sunday, UTC.
		["week-None-None-None-None", "week", null, null, null, null],
		["week-Asia/Kathmandu-None-None-None", "week", "Asia/Kathmandu", null, null, null],
		["week-Asia/Kathmandu-0-0-0", "week", "Asia/Kathmandu", 0, 0, 0],
		// 2am on Monday, Europe/Berlin: a day and two hours.
		["week-Europe/Berlin-1-2-93600", "week", "Europe/Berlin", 1, 2, 93600],
		// 7 is not a day.
		["week-Europe/Berlin-7-2-None", "week", "Europe/Berlin", 7, 2, null],
	] as const)(
		"test_create_batch_export_with_different_intervals_timezones_and_interval_offsets: %s",
		async (_id, interval, timezone, offsetDay, offsetHour, expectedIntervalOffset) => {
			// A team in another zone has no effect on an export: there is no team here.
			const p = await project();
			const batchExportData: Json = {
				name: "my-production-s3-bucket-destination",
				destination: {
					type: "AwsS3",
					config: {
						bucket_name: "my-production-s3-bucket",
						region: "us-east-1",
						prefix: "posthog-events/",
					},
					integration: await awsS3Integration(p),
				},
				interval,
				timezone,
			};
			if (offsetHour !== null) batchExportData.offset_hour = offsetHour;
			if (offsetDay !== null) batchExportData.offset_day = offsetDay;
			const response = await createBatchExport(p, batchExportData);

			let expectError = false;
			if (offsetDay !== null && offsetDay > 6) expectError = true;
			if (offsetHour !== null && offsetHour > 23) expectError = true;
			if (interval !== "day" && interval !== "week" && (offsetDay !== null || offsetHour !== null))
				expectError = true;
			else if (interval === "day" && offsetDay !== null) expectError = true;
			else if (timezone === "invalid") expectError = true;
			if (expectError) {
				expect(response.status, JSON.stringify(response.body)).toBe(400);
				return;
			}
			expect(response.status, JSON.stringify(response.body)).toBe(201);
			const data = response.body;
			const exported = kept(p, data.id);
			const expectedTimezone = timezone ?? "UTC";
			expect(scheduleOf(exported).timezone).toBe(expectedTimezone);
			expect(exported.timezone).toBe(expectedTimezone);
			expect(exported.interval_offset).toBe(expectedIntervalOffset);
			const expectedDay = offsetDay ?? 0;
			const expectedHour = offsetHour ?? 0;
			if (interval === "day") {
				expect(data.offset_hour).toBe(expectedHour);
			} else if (interval === "week") {
				expect(data.offset_day).toBe(expectedDay);
				expect(data.offset_hour).toBe(expectedHour);
			}

			// The schedule's next two runs: an interval apart, a quarter of an hour past each end.
			const alarm = p.alarm();
			const [first] = (await p.fire()) ?? [];
			const [second] = (await p.fire()) ?? [];
			const nextRun = Date.parse(first?.data_interval_end as string);
			const nextRun2 = Date.parse(second?.data_interval_end as string);
			expect(alarm).toBe(nextRun + SETTLE_MS);
			const zone = Zone.of(expectedTimezone);
			const dstShift = Math.abs(zone.offset(nextRun2) - zone.offset(nextRun));
			const step = { "every 5 minutes": 5 * MINUTE, hour: HOUR, day: DAY, week: 7 * DAY }[interval];
			expect(Math.abs(nextRun2 - nextRun - step)).toBeLessThanOrEqual(dstShift);
			const local = zone.wall(nextRun);
			if (interval === "day") {
				expect([local.hour, local.minute]).toEqual([expectedHour, 0]);
			} else if (interval === "week") {
				expect([local.weekday, local.hour, local.minute]).toEqual([expectedDay, expectedHour, 0]);
			}
		},
	);

	it("test_cannot_create_batch_export_with_integration_from_another_team: AwsS3-aws-s3-config0", async () => {
		// Another team's integration is another project's: an id this one does not have.
		const p = await project();
		const foreign = await awsS3Integration(await project("other"), "foreign");
		const response = await createBatchExport(p, {
			name: "my-export",
			interval: "hour",
			destination: {
				type: "AwsS3",
				config: { bucket_name: "b", region: "us-east-1", prefix: "p/" },
				integration: foreign,
			},
		});
		expect(response.status, JSON.stringify(response.body)).toBe(400);
		expect(response.body.attr).toBe("destination.integration");
		expect(response.body.code).toBe("does_not_exist");
	});

	it("test_create_batch_export_with_hogql_model_fails_with_invalid_request: modifiers-with-events-model", async () => {
		const p = await project();
		const response = await createBatchExport(p, {
			...s3BatchExportData(await awsS3Integration(p)),
			model: "events",
			hogql_query:
				"SELECT uuid AS uuid, event AS event, timestamp AS timestamp FROM events WHERE timestamp >= {data_interval_start} AND timestamp < {data_interval_end}",
			hogql_modifiers: { convertToProjectTimezone: false },
		});
		expect(response.status, JSON.stringify(response.body)).toBe(400);
		expect(response.body.attr).toBe("hogql_modifiers");
		expect(response.body.detail).toMatch(
			/^'hogql_modifiers' are only supported when 'model' is 'hogql'/,
		);
		expect(await listBatchExportsOk(p)).toEqual([]);
	});

	it("test_create_batch_export_with_invalid_config: AwsS3-config1-unknown field/s: 'hello', 'hello2'", async () => {
		const p = await project();
		const response = await createBatchExport(p, {
			name: "destination",
			destination: {
				type: "AwsS3",
				config: {
					bucket_name: "my-s3-bucket",
					region: "us-east-1",
					prefix: "posthog-events/",
					hello: 123,
					hello2: 123,
				},
			},
			interval: "hour",
		});
		expect(response.status).toBe(400);
		expect(response.body.detail).toContain("unknown field/s: 'hello', 'hello2'");
	});

	it.each([
		[
			"filters0-400-should be an array",
			{ filters: { filter_something: 123 } },
			400,
			"should be an array",
		],
		["None-201-None", null, 201, null],
		["filters2-201-None", [], 201, null],
		[
			"filters3-400-not 'filters'. Trigger a backfill",
			[{ data_interval_start: "2025-01-01" }],
			400,
			"not 'filters'. Trigger a backfill",
		],
		// A list of bare strings would crash a run: refused when written.
		["filters4-400-must be an object", ["$pageview"], 400, "must be an object"],
		[
			"filters5-400-must have a 'type'",
			[{ key: "$browser", operator: "exact" }],
			400,
			"must have a 'type'",
		],
		[
			"filters6-201-None",
			[{ key: "$browser", operator: "exact", type: "event", value: ["Firefox"] }],
			201,
			null,
		],
	] as const)(
		"test_creating_batch_export_with_filters: %s",
		async (_id, filters, expectedStatus, expectedError) => {
			const p = await project();
			const response = await createBatchExport(p, {
				name: "my-destination",
				destination: {
					type: "AwsS3",
					integration: await awsS3Integration(p),
					config: { bucket_name: "my-s3-bucket", region: "us-east-1", prefix: "posthog-events/" },
				},
				interval: "hour",
				model: "events",
				filters,
			});
			expect(response.status, JSON.stringify(response.body)).toBe(expectedStatus);
			if (expectedError) expect(response.body.detail).toContain(expectedError);
		},
	);

	it("refuses a filter on a person's revenue now, which no event carries", async () => {
		const p = await project();
		const response = await createBatchExport(p, {
			name: "my-destination",
			destination: {
				type: "AwsS3",
				integration: await awsS3Integration(p),
				config: { bucket_name: "my-s3-bucket", region: "us-east-1", prefix: "posthog-events/" },
			},
			interval: "hour",
			model: "events",
			filters: [{ key: "$virt_revenue", operator: "gt", type: "person", value: 100 }],
		});
		expect(response.status, JSON.stringify(response.body)).toBe(400);
		expect(response.body.detail).toContain("'$virt_revenue' is a person's revenue now");
	});
});

const S3_FAMILY_BASE_CONFIG = { bucket_name: "my-bucket", region: "us-east-1", prefix: "events/" };

/** The integration a row of `test_create_s3.py` names by its fixture. */
const fixture = (p: Project, name: "aws_s3_integration" | "s3_compatible_integration") =>
	name === "aws_s3_integration" ? awsS3Integration(p) : s3CompatibleIntegration(p);

describe("test_create_s3.py", () => {
	it.each([
		[
			"AwsS3-aws_s3_integration-extra_config0-AwsS3",
			"AwsS3",
			"aws_s3_integration",
			{ encryption: "AES256" },
			"AwsS3",
		],
		[
			"S3Compatible-s3_compatible_integration-extra_config1-S3Compatible",
			"S3Compatible",
			"s3_compatible_integration",
			{ use_virtual_style_addressing: true },
			"S3Compatible",
		],
	] as const)(
		"test_create_s3_family_batch_export: %s",
		async (_id, destinationType, integrationFixture, extraConfig, expectedPersistedType) => {
			const p = await project();
			const response = await createBatchExport(p, {
				name: "my-export",
				interval: "hour",
				destination: {
					type: destinationType,
					config: { ...S3_FAMILY_BASE_CONFIG, ...extraConfig },
					integration: await fixture(p, integrationFixture),
				},
			});
			const data = ok(response, 201);
			expect((data.destination as Json).type).toBe(expectedPersistedType);
			// A destination made now has no Parquet files to grandfather.
			expect(((data.destination as Json).config as Json).legacy_parquet_extension).toBe(false);
		},
	);

	it.each(["AwsS3", "S3Compatible"])(
		"test_create_s3_family_batch_export_requires_an_integration: %s",
		async (destinationType) => {
			const p = await project();
			const response = await createBatchExport(p, {
				name: "my-export",
				interval: "hour",
				destination: { type: destinationType, config: { ...S3_FAMILY_BASE_CONFIG } },
			});
			expect(response.status, JSON.stringify(response.body)).toBe(400);
			expect(response.body.detail).toBe(
				`Integration is required for ${destinationType} batch exports`,
			);
		},
	);

	it.each([
		["AwsS3-aws_s3_integration", "AwsS3", "aws_s3_integration"],
		["S3Compatible-s3_compatible_integration", "S3Compatible", "s3_compatible_integration"],
	] as const)(
		"test_create_s3_family_batch_export_validates_empty_inputs: %s",
		async (_id, destinationType, integrationFixture) => {
			// Credentials are the integration's: what can still come empty is the bucket, region and prefix.
			const p = await project();
			const response = await createBatchExport(p, {
				name: "my-export",
				interval: "hour",
				destination: {
					type: destinationType,
					config: { ...S3_FAMILY_BASE_CONFIG, bucket_name: "", region: "" },
					integration: await fixture(p, integrationFixture),
				},
			});
			expect(response.status).toBe(400);
			expect(response.body.detail).toBe(
				"The following inputs are empty: ['bucket_name', 'region']",
			);
		},
	);

	it.each([
		// Credentials and the endpoint are the integration's, not configuration.
		[
			"AwsS3-extra_config0-aws_access_key_id",
			"AwsS3",
			{ aws_access_key_id: "belongs-in-the-integration" },
			"aws_access_key_id",
		],
		[
			"AwsS3-extra_config1-aws_secret_access_key",
			"AwsS3",
			{ aws_secret_access_key: "belongs-in-the-integration" },
			"aws_secret_access_key",
		],
		[
			"S3Compatible-extra_config2-aws_access_key_id",
			"S3Compatible",
			{ aws_access_key_id: "belongs-in-the-integration" },
			"aws_access_key_id",
		],
		[
			"S3Compatible-extra_config3-aws_secret_access_key",
			"S3Compatible",
			{ aws_secret_access_key: "belongs-in-the-integration" },
			"aws_secret_access_key",
		],
		[
			"S3Compatible-extra_config4-endpoint_url",
			"S3Compatible",
			{ endpoint_url: "https://localhost:9000" },
			"endpoint_url",
		],
		// AwsS3 refuses what only an S3-compatible store takes.
		[
			"AwsS3-extra_config5-endpoint_url",
			"AwsS3",
			{ endpoint_url: "https://localhost:9000" },
			"endpoint_url",
		],
		[
			"AwsS3-extra_config6-use_virtual_style_addressing",
			"AwsS3",
			{ use_virtual_style_addressing: true },
			"use_virtual_style_addressing",
		],
		// S3Compatible refuses what only AWS takes.
		[
			"S3Compatible-extra_config7-kms_key_id",
			"S3Compatible",
			{ kms_key_id: "alias/test" },
			"kms_key_id",
		],
		[
			"S3Compatible-extra_config8-encryption",
			"S3Compatible",
			{ encryption: "aws:kms" },
			"encryption",
		],
	] as const)(
		"test_create_s3_family_batch_export_rejects_inapplicable_fields: %s",
		async (_id, destinationType, extraConfig, offendingField) => {
			const p = await project();
			const response = await createBatchExport(p, {
				name: "my-export",
				interval: "hour",
				destination: {
					type: destinationType,
					config: { ...S3_FAMILY_BASE_CONFIG, ...extraConfig },
				},
			});
			expect(response.status).toBe(400);
			expect(response.body.detail).toContain(offendingField);
		},
	);

	it.each([
		["JSONLines-None-None", "JSONLines", null, null],
		["JSONLines-gzip-None", "JSONLines", "gzip", null],
		[
			"JSONLines-zstd-Compression zstd is not supported for file format JSONLines. Supported compressions are ['gzip', 'brotli']",
			"JSONLines",
			"zstd",
			"Compression zstd is not supported for file format JSONLines. Supported compressions are ['gzip', 'brotli']",
		],
		["Parquet-None-None", "Parquet", null, null],
		["Parquet-gzip-None", "Parquet", "gzip", null],
		["Parquet-brotli-None", "Parquet", "brotli", null],
		["Parquet-zstd-None", "Parquet", "zstd", null],
		[
			"Parquet-unknown-Compression unknown is not supported for file format Parquet. Supported compressions are ['zstd', 'lz4', 'snappy', 'gzip', 'brotli']",
			"Parquet",
			"unknown",
			"Compression unknown is not supported for file format Parquet. Supported compressions are ['zstd', 'lz4', 'snappy', 'gzip', 'brotli']",
		],
		[
			"unknown-gzip-File format unknown is not supported. Supported file formats are ['Parquet', 'JSONLines']",
			"unknown",
			"gzip",
			"File format unknown is not supported. Supported file formats are ['Parquet', 'JSONLines']",
		],
	] as const)(
		"test_create_s3_batch_export_validates_file_format_and_compression: %s",
		async (_id, fileFormat, compression, expectedErrorMessage) => {
			const p = await project();
			const response = await createBatchExport(p, {
				name: "my-s3-bucket",
				destination: {
					type: "AwsS3",
					integration: await awsS3Integration(p),
					config: {
						bucket_name: "my-s3-bucket",
						region: "us-east-1",
						prefix: "posthog-events/",
						file_format: fileFormat,
						compression,
					},
				},
				interval: "hour",
			});
			const expected = expectedErrorMessage;
			if (expected === null) {
				expect(response.status, JSON.stringify(response.body)).toBe(201);
			} else {
				expect(response.status).toBe(400);
				expect(response.body.detail).toBe(expected);
			}
		},
	);

	it.each([
		["AwsS3-aws_s3_integration", "AwsS3", "aws_s3_integration"],
		["S3Compatible-s3_compatible_integration", "S3Compatible", "s3_compatible_integration"],
	] as const)(
		"test_create_s3_family_batch_export_using_integration: %s",
		async (_id, destinationType, integrationFixture) => {
			const p = await project();
			const data = await createBatchExportOk(p, {
				name: "my-export",
				interval: "hour",
				destination: {
					type: destinationType,
					// No credentials, nor an endpoint: they are the integration's.
					config: { bucket_name: "my-bucket", region: "us-east-1", prefix: "events/" },
					integration: await fixture(p, integrationFixture),
				},
			});
			const destination = data.destination as { type: string; config: Json };
			expect(destination.type).toBe(destinationType);
			expect(destination.config).not.toHaveProperty("aws_access_key_id");
			expect(destination.config).not.toHaveProperty("aws_secret_access_key");

			// Its runs are the batch export runs' Workflow's.
			await p.fire();
			expect(p.started.map((params) => params.exportId)).toEqual([data.id]);
		},
	);

	it.each([
		["AwsS3-s3_compatible_integration", "AwsS3", "s3_compatible_integration"],
		["S3Compatible-aws_s3_integration", "S3Compatible", "aws_s3_integration"],
	] as const)(
		"test_create_s3_family_batch_export_rejects_mismatched_integration_kind: %s",
		async (_id, destinationType, integrationFixture) => {
			const p = await project();
			const response = await createBatchExport(p, {
				name: "my-export",
				interval: "hour",
				destination: {
					type: destinationType,
					config: { bucket_name: "my-bucket", region: "us-east-1", prefix: "events/" },
					integration: await fixture(p, integrationFixture),
				},
			});
			expect(response.status, JSON.stringify(response.body)).toBe(400);
		},
	);

	it("test_create_s3_family_batch_export_rejects_an_explicit_legacy_parquet_extension", async () => {
		// A new export has written nothing, so it has no file names to grandfather.
		const p = await project();
		const response = await createBatchExport(p, {
			name: "my-export",
			interval: "hour",
			destination: {
				type: "AwsS3",
				config: {
					...S3_FAMILY_BASE_CONFIG,
					file_format: "Parquet",
					compression: "zstd",
					legacy_parquet_extension: true,
				},
				integration: await awsS3Integration(p),
			},
		});
		expect(response.status, JSON.stringify(response.body)).toBe(400);
		expect(response.body.detail).toContain("legacy_parquet_extension");
	});
});

describe("test_delete.py", () => {
	it("test_delete_batch_export", async () => {
		const p = await project();
		const batchExport = await createBatchExportOk(p, s3BatchExportData(await awsS3Integration(p)));
		await deleteBatchExportOk(p, batchExport.id);
		expect((await getBatchExport(p, batchExport.id)).status).toBe(404);

		// Its schedule is gone: the alarm makes no run, and is not set again.
		expect(await p.fire()).toEqual([]);
		expect(p.alarm()).toBeNull();
	});

	it("test_delete_batch_export_cancels_backfills", async () => {
		// No event is needed: a backfill's range is not checked for data here.
		const p = await project();
		const batchExport = await createBatchExportOk(p, s3BatchExportData(await awsS3Integration(p)));
		const { backfill_id } = await backfillBatchExportOk(
			p,
			batchExport.id,
			"2023-10-23T00:00:00+00:00",
			"2023-10-24T00:00:00+00:00",
		);
		// Running: its first run's Workflow started.
		expect(p.started).toHaveLength(1);

		await deleteBatchExportOk(p, batchExport.id);
		expect((await getBatchExport(p, batchExport.id)).status).toBe(404);
		expect((await getBatchExportBackfillOk(p, backfill_id)).status).toBe("Cancelled");
		expect(p.stopped).toEqual([p.started[0]?.runId]);
		expect(await p.fire()).toEqual([]);
		expect(p.alarm()).toBeNull();
	});

	it("test_deletes_are_partitioned_by_team_id", async () => {
		const p = await project();
		const another = await project("another");
		const batchExport = await createBatchExportOk(p, s3BatchExportData(await awsS3Integration(p)));
		expect((await deleteBatchExport(another, batchExport.id)).status).toBe(404);
		expect((await getBatchExport(p, batchExport.id)).status).toBe(200);
	});
});

describe("test_get.py", () => {
	it.each([
		["hour-UTC-None-None", "hour", "UTC", null, null],
		["day-UTC-None-None", "day", "UTC", null, null],
		["day-US/Pacific-None-2", "day", "US/Pacific", null, 2],
		["week-UTC-1-0", "week", "UTC", 1, 0],
		["week-Asia/Kathmandu-1-2", "week", "Asia/Kathmandu", 1, 2],
	] as const)(
		"test_can_get_exports_for_your_organizations: %s",
		async (_id, interval, timezone, offsetDay, offsetHour) => {
			const p = await project();
			const response = await createBatchExportOk(p, {
				name: "my-production-s3-bucket-destination",
				destination: {
					type: "AwsS3",
					integration: await awsS3Integration(p),
					config: {
						bucket_name: "my-production-s3-bucket",
						region: "us-east-1",
						prefix: "posthog-events/",
					},
				},
				interval,
				timezone,
				offset_day: offsetDay,
				offset_hour: offsetHour,
			});
			const batchExport = await getBatchExportOk(p, response.id);
			const expectedOffsetDay = interval === "week" ? (offsetDay ?? 0) : offsetDay;
			const expectedOffsetHour =
				interval === "day" || interval === "week" ? (offsetHour ?? 0) : offsetHour;
			expect(batchExport.interval).toBe(interval);
			expect(batchExport.timezone).toBe(timezone);
			expect(batchExport.offset_day).toBe(expectedOffsetDay);
			expect(batchExport.offset_hour).toBe(expectedOffsetHour);
			expect((batchExport.destination as Json).config).toEqual({
				bucket_name: "my-production-s3-bucket",
				region: "us-east-1",
				prefix: "posthog-events/",
				legacy_parquet_extension: false,
			});
		},
	);

	it("test_batch_exports_are_partitioned_by_team", async () => {
		const p = await project();
		const another = await project("another");
		const anotherTeamIntegration = await awsS3Integration(another);
		const data = s3BatchExportData(await awsS3Integration(p));
		let batchExport = await createBatchExportOk(p, data);
		expect((await getBatchExport(another, batchExport.id)).status).toBe(404);

		batchExport = await createBatchExportOk(another, {
			...data,
			destination: { ...(data.destination as Json), integration: anotherTeamIntegration },
		});
		expect((await getBatchExport(p, batchExport.id)).status).toBe(404);
	});
});

describe("test_list.py", () => {
	it("test_list_batch_exports", async () => {
		const p = await project();
		const data = s3BatchExportData(await awsS3Integration(p));
		const firstExport = await createBatchExportOk(p, data);
		const secondExport = await createBatchExportOk(p, data);
		expect(await listBatchExportsOk(p)).toHaveLength(2);

		// Deleted ones are not listed.
		await deleteBatchExportOk(p, firstExport.id);
		expect(await listBatchExportsOk(p)).toHaveLength(1);
		await deleteBatchExportOk(p, secondExport.id);
		expect(await listBatchExportsOk(p)).toHaveLength(0);
	});

	it("test_list_is_partitioned_by_team", async () => {
		const p = await project();
		const another = await project("another");
		const data = s3BatchExportData(await awsS3Integration(p));
		await createBatchExportOk(p, data);
		await createBatchExportOk(p, data);
		expect(await listBatchExportsOk(p)).toHaveLength(2);
		expect(await listBatchExportsOk(another)).toHaveLength(0);
	});
});

describe("test_pause.py", () => {
	it("test_pause_and_unpause_batch_export", async () => {
		const p = await project();
		const batchExport = await createBatchExportOk(p, s3BatchExportData(await awsS3Integration(p)));
		expect(batchExport.paused).toBe(false);
		// Not paused: its alarm makes a run.
		expect(await p.fire()).toHaveLength(1);

		await pauseBatchExportOk(p, batchExport.id);
		let data = await getBatchExportOk(p, batchExport.id);
		expect(data.paused).toBe(true);
		// Paused: no run, and no alarm after.
		expect(await p.fire()).toEqual([]);
		expect(p.alarm()).toBeNull();

		await unpauseBatchExportOk(p, batchExport.id);
		data = await getBatchExportOk(p, batchExport.id);
		expect(data.paused).toBe(false);
		expect(await p.fire()).toHaveLength(1);
	});

	it("test_pause_and_unpause_are_partitioned_by_team_id", async () => {
		const p = await project();
		const otherTeam = await project("other");
		const batchExport = await createBatchExportOk(p, s3BatchExportData(await awsS3Integration(p)));

		expect((await pauseBatchExport(otherTeam, batchExport.id)).status).toBe(404);
		let data = await getBatchExportOk(p, batchExport.id);
		expect(data.paused).toBe(false);
		expect(scheduleOf(kept(p, batchExport.id)).interval).toBe("hour");
		expect(p.alarm()).not.toBeNull();

		await pauseBatchExportOk(p, batchExport.id);
		expect((await unpauseBatchExport(otherTeam, batchExport.id)).status).toBe(404);
		data = await getBatchExportOk(p, batchExport.id);
		expect(data.paused).toBe(true);
		expect(await p.fire()).toEqual([]);
	});

	it("test_pause_batch_export_that_is_already_paused", async () => {
		const p = await project();
		const batchExport = await createBatchExportOk(p, s3BatchExportData(await awsS3Integration(p)));
		expect(batchExport.paused).toBe(false);

		later();
		await pauseBatchExportOk(p, batchExport.id);
		let data = await getBatchExportOk(p, batchExport.id);
		const lastUpdatedAt = data.last_updated_at as string;
		expect(lastUpdatedAt > (batchExport.last_updated_at as string)).toBe(true);
		expect(data.paused).toBe(true);

		later();
		await pauseBatchExportOk(p, batchExport.id);
		data = await getBatchExportOk(p, batchExport.id);
		expect(data.last_updated_at).toBe(lastUpdatedAt);
	});

	it("test_unpause_batch_export_that_is_already_unpaused", async () => {
		const p = await project();
		const batchExport = await createBatchExportOk(p, s3BatchExportData(await awsS3Integration(p)));
		expect(batchExport.paused).toBe(false);
		later();
		await unpauseBatchExportOk(p, batchExport.id);
		const data = await getBatchExportOk(p, batchExport.id);
		expect(data.last_updated_at).toBe(batchExport.last_updated_at);
	});

	it("test_unpause_can_trigger_a_backfill", async () => {
		const p = await project();
		const batchExport = await createBatchExportOk(p, s3BatchExportData(await awsS3Integration(p)));
		expect(batchExport.paused).toBe(false);
		later();
		await pauseBatchExportOk(p, batchExport.id);
		later();
		await unpauseBatchExportOk(p, batchExport.id, true);

		const data = await getBatchExportOk(p, batchExport.id);
		expect((batchExport.last_updated_at as string) < (data.last_updated_at as string)).toBe(true);
		// The backfill made: from when it was paused to when it was unpaused.
		const backfills = await listBatchExportBackfillsOk(p, batchExport.id);
		expect(backfills).toHaveLength(1);
		expect(backfills[0]).toMatchObject({
			start_at: data.last_paused_at,
			end_at: data.last_updated_at,
		});
	});
});

describe("test_runs.py", () => {
	it("test_can_get_export_runs_for_your_organizations", async () => {
		const p = await project();
		const response = await createBatchExportOk(p, s3BatchExportData(await awsS3Integration(p)));
		expect((await getBatchExportRuns(p, response.id)).status).toBe(200);
	});

	it("test_batch_exports_are_partitioned_by_team", async () => {
		const p = await project();
		const another = await project("another");
		const anotherTeamIntegration = await awsS3Integration(another);
		const data = s3BatchExportData(await awsS3Integration(p));
		let batchExport = await createBatchExportOk(p, data);
		expect((await getBatchExport(another, batchExport.id)).status).toBe(404);

		batchExport = await createBatchExportOk(another, {
			...data,
			destination: { ...(data.destination as Json), integration: anotherTeamIntegration },
		});
		expect((await getBatchExport(p, batchExport.id)).status).toBe(404);
	});

	it("test_cancelling_a_batch_export_run", async () => {
		// No event is needed: a backfill's range is not checked for data here.
		const p = await project();
		const batchExport = await createBatchExportOk(p, s3BatchExportData(await awsS3Integration(p)));
		await backfillBatchExportOk(
			p,
			batchExport.id,
			"2023-10-23T00:00:00+00:00",
			"2023-10-24T00:00:00+00:00",
		);

		// Its first run's Workflow has begun, as PostHog's mocked producer keeps it running.
		await p.object.startRun("test", p.started[0]?.runId as string);
		let runs = await getBatchExportRunsOk(p, batchExport.id);
		expect(runs).toHaveLength(1);
		const run = runs[0] as Json;
		expect(run.status).toBe("Running");

		const data = await cancelBatchExportRunOk(p, run.id);
		expect(data.cancelled).toBe(true);

		// The backfill went on to its next interval at once, so that run is listed too.
		runs = await getBatchExportRunsOk(p, batchExport.id);
		expect(runs).toHaveLength(2);
		expect(runs.find((one) => one.id === run.id)?.status).toBe("Cancelled");
		expect(p.stopped).toEqual([run.id]);
	});

	it.each([
		["None", null],
		["-data_interval_start", "-data_interval_start"],
	] as const)("test_get_batch_export_runs_filtered_by_status: %s", async (_id, ordering) => {
		// PostHog's export is made with the ORM, its credentials inline, which plovent never keeps: an S3 one here.
		const p = await project();
		const batchExport = await createBatchExportOk(p, s3BatchExportData(await awsS3Integration(p)));
		// Listed only where their intervals fall in the last 7 days, the default.
		const intervalEnd = Date.now() - HOUR;
		const runs: Record<string, string> = {};
		for (const [hours, runStatus] of [
			"Completed",
			"Failed",
			"FailedRetryable",
			"Running",
		].entries()) {
			runs[runStatus] = createRun(p, batchExport.id, {
				status: runStatus,
				data_interval_start: intervalEnd - (hours + 1) * HOUR,
				data_interval_end: intervalEnd - hours * HOUR,
			});
		}
		const queryParams: Record<string, string> = ordering ? { ordering } : {};

		let data = await getBatchExportRunsOk(p, batchExport.id, {
			status: ["Failed", "FailedRetryable"],
			...queryParams,
		});
		expect(new Set(data.map((run) => run.id))).toEqual(
			new Set([runs.Failed, runs.FailedRetryable]),
		);

		data = await getBatchExportRunsOk(p, batchExport.id, queryParams);
		expect(new Set(data.map((run) => run.id))).toEqual(new Set(Object.values(runs)));
	});

	it("test_get_batch_export_runs_rejects_unknown_status", async () => {
		const p = await project();
		const batchExport = await createBatchExportOk(p, s3BatchExportData(await awsS3Integration(p)));
		const response = await getBatchExportRuns(p, batchExport.id, { status: ["NotAStatus"] });
		expect(response.status, JSON.stringify(response.body)).toBe(400);
	});

	it("test_get_batch_export_runs_date_filter_depends_on_ordering", async () => {
		const p = await project();
		const batchExport = await createBatchExportOk(p, s3BatchExportData(await awsS3Integration(p)));
		const now = Date.now();
		const daysAgo = (days: number) => now - days * DAY;

		// Backfilled today, for a 40-day-old interval.
		const runOldInterval = createRun(p, batchExport.id, {
			status: "Completed",
			data_interval_start: daysAgo(40) - HOUR,
			data_interval_end: daysAgo(40),
		});
		// Backfilled 10 days ago, for a 20-day-old interval.
		const runMidInterval = createRun(p, batchExport.id, {
			status: "Completed",
			data_interval_start: daysAgo(20) - HOUR,
			data_interval_end: daysAgo(20),
			created_at: daysAgo(10),
		});
		// On schedule: made as its 5-day-old interval ended.
		const runRecentInterval = createRun(p, batchExport.id, {
			status: "Completed",
			data_interval_start: daysAgo(5) - HOUR,
			data_interval_end: daysAgo(5),
			created_at: daysAgo(5),
		});

		// By when they were made, `start` having no effect.
		let data = await getBatchExportRunsOk(p, batchExport.id, { after: "-8d", start: "-25d" });
		expect(data.map((run) => run.id)).toEqual([runOldInterval, runRecentInterval]);

		// By their intervals, `before` having no effect.
		data = await getBatchExportRunsOk(p, batchExport.id, {
			ordering: "-data_interval_start",
			start: "-25d",
			before: "-8d",
		});
		expect(data.map((run) => run.id)).toEqual([runRecentInterval, runMidInterval]);
	});

	it("test_cannot_cancel_completed_batch_export_run", async () => {
		const p = await project();
		const batchExport = await createBatchExportOk(p, s3BatchExportData(await awsS3Integration(p)));
		const run = createRun(p, batchExport.id, {
			status: "Completed",
			data_interval_start: Date.parse("2023-10-23T00:00:00Z"),
			data_interval_end: Date.parse("2023-10-24T00:00:00Z"),
		});

		const response = await cancelBatchExportRun(p, run);
		expect(response.status, JSON.stringify(response.body)).toBe(400);
		expect(response.body.detail).toBe("Cannot cancel a run that is in 'Completed' status");
		expect(p.tables.run(run)?.status).toBe("Completed");
	});
});

describe("test_update.py", () => {
	it("test_can_put_config", async () => {
		const p = await project();
		const integrationId = await awsS3Integration(p);
		const destinationData = {
			type: "AwsS3",
			integration: integrationId,
			config: {
				bucket_name: "my-production-s3-bucket",
				region: "us-east-1",
				prefix: "posthog-events/",
			},
		};
		let batchExport = await createBatchExportOk(p, {
			name: "my-production-s3-bucket-destination",
			destination: destinationData,
			interval: "hour",
			start_at: "2023-07-19T00:00:00+00:00",
			end_at: "2023-07-20T00:00:00+00:00",
		});

		// Without every field, refused.
		const refused = await putBatchExport(p, batchExport.id, {
			name: "my-production-s3-bucket-destination",
			interval: "hour",
		});
		expect(refused.status).toBe(400);
		expect(scheduleOf(kept(p, batchExport.id)).interval).toBe("hour");

		// With every field.
		const response = await putBatchExport(p, batchExport.id, {
			name: "my-production-s3-bucket-destination",
			destination: {
				...destinationData,
				config: { ...destinationData.config, bucket_name: "my-new-production-s3-bucket" },
			},
			interval: "day",
			start_at: "2022-07-19 00:00:00",
			last_modified_by: 2,
		});
		expect(response.status, JSON.stringify(response.body)).toBe(200);

		batchExport = await getBatchExportOk(p, batchExport.id);
		expect(batchExport.interval).toBe("day");
		expect(batchExport.timezone).toBe("UTC");
		expect(batchExport.offset_day).toBeNull();
		expect(batchExport.offset_hour).toBe(0);

		// The schedule: daily at midnight UTC, from the new start to the end kept.
		const exported = kept(p, batchExport.id);
		expect(scheduleOf(exported)).toMatchObject({
			interval: "day",
			timezone: "UTC",
			offsetHour: 0,
			startAt: Date.parse("2022-07-19T00:00:00Z"),
			endAt: Date.parse("2023-07-20T00:00:00Z"),
		});
		expect(exported.destination.config.bucket_name).toBe("my-new-production-s3-bucket");
		expect(exported.destination.integration).toBe(integrationId);
		expect(JSON.stringify(exported)).not.toContain("aws_secret_access_key");
	});

	it.each(["hour", "day"] as const)("test_can_patch_config: %s", async (interval) => {
		const timezone = "Europe/Berlin";
		// An hour's past midnight for a daily export; an hourly one takes none.
		const offsetHour = interval === "hour" ? null : 1;
		const p = await project();
		const integrationId = await awsS3Integration(p);
		const batchExportData: Json = {
			name: "my-production-s3-bucket-destination",
			destination: {
				type: "AwsS3",
				integration: integrationId,
				config: {
					bucket_name: "my-production-s3-bucket",
					region: "us-east-1",
					prefix: "posthog-events/",
				},
			},
			interval,
			timezone,
		};
		if (offsetHour !== null) batchExportData.offset_hour = offsetHour;
		const batchExport = await createBatchExportOk(p, batchExportData);
		const oldSchedule = scheduleOf(kept(p, batchExport.id));

		// The config changes, the rest of what is kept stays.
		const response = await patchBatchExport(p, batchExport.id, {
			name: "my-production-s3-bucket-destination",
			destination: {
				type: "AwsS3",
				integration: integrationId,
				config: {
					bucket_name: "my-new-production-s3-bucket",
					region: "us-east-1",
					prefix: "posthog-events/",
				},
			},
			last_modified_by: 2,
		});
		expect(response.status, JSON.stringify(response.body)).toBe(200);

		const data = await getBatchExportOk(p, batchExport.id);
		expect(data.interval).toBe(interval);
		expect(data.timezone).toBe(timezone);
		expect(data.offset_hour).toBe(interval === "day" ? offsetHour : null);
		expect(data.offset_day).toBeNull();
		expect(((data.destination as Json).config as Json).bucket_name).toBe(
			"my-new-production-s3-bucket",
		);

		const exported = kept(p, batchExport.id);
		const newSchedule = scheduleOf(exported);
		if (interval === "day") {
			expect([oldSchedule.interval, oldSchedule.offsetHour]).toEqual(["day", offsetHour]);
			expect([newSchedule.interval, newSchedule.offsetHour]).toEqual(["day", offsetHour]);
		} else {
			expect([oldSchedule.interval, newSchedule.interval]).toEqual(["hour", "hour"]);
		}
		expect(exported.destination.config.bucket_name).toBe("my-new-production-s3-bucket");
		expect(newSchedule.timezone).toBe(timezone);
	});

	it.each([
		[
			"Changing from hourly to weekly",
			{ interval: "hour", timezone: "UTC", offset_day: null, offset_hour: null },
			{ interval: "week", timezone: "UTC", offset_day: 0, offset_hour: 0 },
			{ interval: "week", timezone: "UTC", offset_day: 0, offset_hour: 0, interval_offset: 0 },
			null,
		],
		[
			"Changing from hourly to weekly (timezone and offset are not provided in update)",
			{ interval: "hour", timezone: null, offset_day: null, offset_hour: null },
			{ interval: "week" },
			// UTC when not given; the offset none.
			{ interval: "week", timezone: "UTC", offset_day: 0, offset_hour: 0, interval_offset: null },
			null,
		],
		[
			"Changing from daily to hourly (timezone and offset are not provided in update)",
			{ interval: "day", timezone: "Europe/Berlin", offset_day: null, offset_hour: 1 },
			{ interval: "hour" },
			// The zone kept; the offsets gone, as an hourly export takes none.
			{
				interval: "hour",
				timezone: "Europe/Berlin",
				offset_day: null,
				offset_hour: null,
				interval_offset: null,
			},
			null,
		],
		[
			"Resetting timezone and offset to default values",
			{ interval: "day", timezone: "Europe/Berlin", offset_day: null, offset_hour: 1 },
			{ interval: "day", timezone: null, offset_day: null, offset_hour: null },
			{ interval: "day", timezone: "UTC", offset_day: null, offset_hour: 0, interval_offset: null },
			null,
		],
		[
			"Interval is None in update data",
			{ interval: "day", timezone: "Europe/Berlin", offset_day: null, offset_hour: 1 },
			{ interval: null, timezone: null, offset_day: null, offset_hour: null },
			null,
			"This field may not be null.",
		],
		[
			"Changing from hourly to daily and updating timezone and offset",
			{ interval: "hour", timezone: null, offset_day: null, offset_hour: null },
			{ interval: "day", timezone: "US/Pacific", offset_hour: 2 },
			{
				interval: "day",
				timezone: "US/Pacific",
				offset_day: null,
				offset_hour: 2,
				interval_offset: 7200,
			},
			null,
		],
		[
			"24 hour offset is invalid for a daily export",
			{ interval: "hour", timezone: "UTC", offset_day: null, offset_hour: null },
			{ interval: "day", timezone: "US/Pacific", offset_hour: 24 },
			null,
			"Ensure this value is less than or equal to 23.",
		],
		[
			"7 day offset is invalid for a weekly export",
			{ interval: "day", timezone: "US/Pacific", offset_day: null, offset_hour: null },
			{ interval: "week", timezone: "UTC", offset_day: 7, offset_hour: 0 },
			null,
			"Ensure this value is less than or equal to 6.",
		],
		[
			"initial_state8-patch_data8-None-offset_hour is not applicable for non-daily/weekly intervals",
			{ interval: "week", timezone: "UTC", offset_day: null, offset_hour: null },
			{ interval: "hour", timezone: "Europe/Berlin", offset_hour: 1 },
			null,
			"offset_hour is not applicable for non-daily/weekly intervals",
		],
	] as const)(
		"test_can_patch_schedule_configuration: %s",
		async (_id, initialState, patchData, expectedState, expectedError) => {
			// A field given as None is not one left out: given, it is used, or its default; left out, it is kept.
			const p = await project();
			const batchExport = await createBatchExportOk(p, {
				name: "my-production-s3-bucket-destination",
				destination: {
					type: "AwsS3",
					integration: await awsS3Integration(p),
					config: {
						bucket_name: "my-production-s3-bucket",
						region: "us-east-1",
						prefix: "posthog-events/",
					},
				},
				...initialState,
			});

			const response = await patchBatchExport(p, batchExport.id, patchData);
			if (expectedError) {
				expect([400, 403]).toContain(response.status);
				expect(response.body.detail).toContain(expectedError);
				return;
			}
			expect(response.status, JSON.stringify(response.body)).toBe(200);
			const expected = expectedState as NonNullable<typeof expectedState>;

			const data = await getBatchExportOk(p, batchExport.id);
			expect(data.interval).toBe(expected.interval);
			expect(data.timezone).toBe(expected.timezone);
			expect(data.offset_day).toBe(expected.offset_day);
			expect(data.offset_hour).toBe(expected.offset_hour);

			const exported = kept(p, batchExport.id);
			expect(exported.interval_offset).toBe(expected.interval_offset);
			const newSchedule = scheduleOf(exported);
			expect(newSchedule.timezone).toBe(expected.timezone);
			expect(newSchedule.interval).toBe(expected.interval);
			if (expected.interval === "day") {
				expect(newSchedule.offsetHour).toBe(expected.offset_hour ?? 0);
			} else if (expected.interval === "week") {
				expect([newSchedule.offsetDay, newSchedule.offsetHour]).toEqual([
					expected.offset_day ?? 0,
					expected.offset_hour ?? 0,
				]);
			}
		},
	);

	it.each(["hour", "day"] as const)(
		"test_can_patch_config_with_invalid_old_values: %s",
		async (interval) => {
			// An export whose kept config holds a key no input takes, saved as PostHog's test saves one.
			const p = await project();
			const integrationId = await awsS3Integration(p);
			const batchExport = await createBatchExportOk(p, {
				name: "my-production-s3-bucket-destination",
				destination: {
					type: "AwsS3",
					integration: integrationId,
					config: {
						bucket_name: "my-production-s3-bucket",
						region: "us-east-1",
						prefix: "posthog-events/",
					},
				},
				interval,
			});
			saveConfig(p, batchExport.id, {
				...((batchExport.destination as Json).config as Json),
				invalid_key: "invalid_value",
			});

			// The config changes for all the invalid key kept.
			const response = await patchBatchExport(p, batchExport.id, {
				name: "my-production-s3-bucket-destination",
				destination: {
					type: "AwsS3",
					integration: integrationId,
					config: {
						bucket_name: "my-new-production-s3-bucket",
						region: "us-east-1",
						prefix: "posthog-events/",
					},
				},
			});
			expect(response.status, JSON.stringify(response.body)).toBe(200);

			const data = await getBatchExportOk(p, batchExport.id);
			expect(data.interval).toBe(interval);
			expect(((data.destination as Json).config as Json).bucket_name).toBe(
				"my-new-production-s3-bucket",
			);

			// What a run takes has the new bucket, and not the invalid key.
			const config = kept(p, batchExport.id).destination.config;
			expect(config.bucket_name).toBe("my-new-production-s3-bucket");
			expect(config).not.toHaveProperty("invalid_key");
		},
	);

	it("test_patch_rejects_destination_type_change", async () => {
		// To S3Compatible, where PostHog's goes to BigQuery: a type kept here, which the change is about.
		const p = await project();
		const batchExport = await createBatchExportOk(p, s3BatchExportData(await awsS3Integration(p)));
		const response = await patchBatchExport(p, batchExport.id, {
			destination: {
				type: "S3Compatible",
				integration_id: await s3CompatibleIntegration(p),
				config: { bucket_name: "test", region: "auto", prefix: "test/" },
			},
		});
		expect(response.status).toBe(400);
		expect(response.body.detail).toContain("Cannot change destination type");

		// The destination as it was.
		const refreshed = await getBatchExportOk(p, batchExport.id);
		expect((refreshed.destination as Json).type).toBe("AwsS3");
		expect(((refreshed.destination as Json).config as Json).bucket_name).toBe(
			"my-production-s3-bucket",
		);
	});

	it("test_put_rejects_destination_type_change", async () => {
		// To S3Compatible, where PostHog's goes to BigQuery.
		const p = await project();
		const batchExport = await createBatchExportOk(p, s3BatchExportData(await awsS3Integration(p)));
		const response = await putBatchExport(p, batchExport.id, {
			name: "my-production-s3-bucket-destination",
			destination: {
				type: "S3Compatible",
				config: { bucket_name: "test", region: "auto", prefix: "test/" },
			},
			interval: "hour",
		});
		expect(response.status).toBe(400);
		expect(response.body.detail).toContain("Cannot change destination type");

		const refreshed = await getBatchExportOk(p, batchExport.id);
		expect((refreshed.destination as Json).type).toBe("AwsS3");
		expect(((refreshed.destination as Json).config as Json).bucket_name).toBe(
			"my-production-s3-bucket",
		);
	});

	it("test_patch_returns_error_on_unsupported_hogql_query", async () => {
		const p = await project();
		const batchExport = await createBatchExportOk(p, {
			name: "my-production-s3-bucket-destination",
			destination: {
				type: "AwsS3",
				integration: await awsS3Integration(p),
				config: {
					bucket_name: "my-production-s3-bucket",
					region: "us-east-1",
					prefix: "posthog-events/",
				},
			},
			interval: "hour",
			start_at: "2023-07-19 00:00:00",
			end_at: "2023-07-20 00:00:00",
		});
		const response = await putBatchExport(p, batchExport.id, {
			name: "my-production-s3-bucket-destination",
			hogql_query: "select toInt32(1+1) as n from events",
		});
		expect(response.status).toBe(400);
	});

	it("test_patch_rejects_model_change_to_or_from_hogql: events-hogql", async () => {
		const p = await project();
		const batchExport = await createBatchExportOk(p, s3BatchExportData(await awsS3Integration(p)));
		const response = await patchBatchExport(p, batchExport.id, { model: "hogql" });
		expect(response.status, JSON.stringify(response.body)).toBe(400);
		expect(response.body.attr).toBe("model");
		expect((await getBatchExportOk(p, batchExport.id)).model).toBe("events");
	});

	it("test_can_update_batch_export_with_integration", async () => {
		// Two `aws-s3` integrations, where PostHog's test takes two Databricks ones for its example.
		const p = await project();
		const integration1 = await awsS3Integration(p, "prod-aws");
		const integration2 = await awsS3Integration(p, "prod-aws-2");
		const config = { bucket_name: "my-bucket", region: "us-east-1", prefix: "events/" };
		const batchExport = await createBatchExportOk(p, {
			name: "my-s3-destination",
			destination: { type: "AwsS3", integration: integration1, config },
			interval: "hour",
		});
		const oldSchedule = scheduleOf(kept(p, batchExport.id));

		const response = await patchBatchExport(p, batchExport.id, {
			destination: { type: "AwsS3", integration: integration2, config },
		});
		expect(response.status, JSON.stringify(response.body)).toBe(200);

		const responseData = await getBatchExportOk(p, batchExport.id);
		expect(responseData.interval).toBe("hour");
		expect((responseData.destination as Json).integration).toBe(integration2);
		expect((responseData.destination as Json).config).toEqual({
			...config,
			legacy_parquet_extension: false,
		});

		const exported = kept(p, batchExport.id);
		expect(scheduleOf(exported).interval).toBe(oldSchedule.interval);
		expect(exported.destination.integration).toBe(integration2);
	});

	it("test_can_update_batch_export_with_integration_to_none", async () => {
		// An `aws-s3` integration, where PostHog's test takes a Databricks one.
		const p = await project();
		const config = { bucket_name: "my-bucket", region: "us-east-1", prefix: "events/" };
		const batchExport = await createBatchExportOk(p, {
			name: "my-s3-destination",
			destination: { type: "AwsS3", integration: await awsS3Integration(p), config },
			interval: "hour",
		});
		const response = await patchBatchExport(p, batchExport.id, {
			destination: { type: "AwsS3", integration: null, config },
		});
		expect(response.status).toBe(400);
		expect(response.body.detail).toContain("Integration is required for AwsS3 batch exports");
	});
});

/** `_S3_FAMILY_INTEGRATIONS`: each destination with an integration of its kind. */
const S3_FAMILY_INTEGRATIONS = [
	["AwsS3", "aws_s3_integration"],
	["S3Compatible", "s3_compatible_integration"],
] as const;

/** `_create_integration_backed_export`. */
async function integrationBackedExport(
	p: Project,
	destinationType: string,
	integrationFixture: "aws_s3_integration" | "s3_compatible_integration",
) {
	const integrationId = await fixture(p, integrationFixture);
	const batchExport = await createBatchExportOk(p, {
		name: "my-export",
		interval: "hour",
		destination: {
			type: destinationType,
			// No credentials, nor an endpoint: they are the integration's.
			config: { bucket_name: "my-bucket", region: "us-east-1", prefix: "events/" },
			integration: integrationId,
		},
	});
	return { integrationId, batchExport, config: (batchExport.destination as Json).config as Json };
}

describe("test_update_s3.py", () => {
	it.each([
		["None-AwsS3-aws-s3-integration_config0", null, ...S3_FAMILY_INTEGRATIONS[0]],
		["omitted-AwsS3-aws-s3-integration_config0", "omitted", ...S3_FAMILY_INTEGRATIONS[0]],
		["None-S3Compatible-s3-compatible-integration_config1", null, ...S3_FAMILY_INTEGRATIONS[1]],
		[
			"omitted-S3Compatible-s3-compatible-integration_config1",
			"omitted",
			...S3_FAMILY_INTEGRATIONS[1],
		],
	] as const)(
		"test_updating_s3_family_batch_export_requires_an_integration: %s",
		async (_id, integrationValue, destinationType, integrationFixture) => {
			// `integration: null` is refused; leaving it out keeps the one linked.
			const p = await project();
			const { integrationId, batchExport } = await integrationBackedExport(
				p,
				destinationType,
				integrationFixture,
			);
			const destination: Json = { type: destinationType, config: { prefix: "new-prefix/" } };
			if (integrationValue === null) destination.integration = null;

			const response = await patchBatchExport(p, batchExport.id, { destination });
			if (integrationValue === null) {
				expect(response.status, JSON.stringify(response.body)).toBe(400);
				expect(response.body.detail).toBe(
					`Integration is required for ${destinationType} batch exports`,
				);
			} else {
				expect(response.status, JSON.stringify(response.body)).toBe(200);
				expect((response.body.destination as Json).integration).toBe(integrationId);
			}
		},
	);

	it.each([
		["AwsS3-aws-s3-integration_config0", ...S3_FAMILY_INTEGRATIONS[0]],
		["S3Compatible-s3-compatible-integration_config1", ...S3_FAMILY_INTEGRATIONS[1]],
	] as const)(
		"test_updating_integration_backed_s3_export_allows_config_patch_with_integration: %s",
		async (_id, destinationType, integrationFixture) => {
			const p = await project();
			const { integrationId, batchExport } = await integrationBackedExport(
				p,
				destinationType,
				integrationFixture,
			);
			const response = await patchBatchExport(p, batchExport.id, {
				destination: {
					type: destinationType,
					config: { prefix: "new-prefix/" },
					integration: integrationId,
				},
			});
			expect(response.status, JSON.stringify(response.body)).toBe(200);
			expect(((response.body.destination as Json).config as Json).prefix).toBe("new-prefix/");
			expect((response.body.destination as Json).integration).toBe(integrationId);
		},
	);

	it("test_updating_s3_family_batch_export_preserves_legacy_parquet_extension", async () => {
		// A grandfathered export keeps its naming through a change that does not name it.
		const p = await project();
		const { batchExport, config } = await integrationBackedExport(p, ...S3_FAMILY_INTEGRATIONS[0]);
		saveConfig(p, batchExport.id, { ...config, legacy_parquet_extension: true });

		const response = await patchBatchExport(p, batchExport.id, {
			destination: { type: "AwsS3", config: { prefix: "new-prefix/" } },
		});
		expect(response.status, JSON.stringify(response.body)).toBe(200);
		const changed = (response.body.destination as Json).config as Json;
		expect(changed.prefix).toBe("new-prefix/");
		expect(changed.legacy_parquet_extension).toBe(true);
	});

	it("test_updating_s3_family_batch_export_rejects_turning_legacy_naming_back_on", async () => {
		// Moving to `.parquet` is one way.
		const p = await project();
		const { batchExport, config } = await integrationBackedExport(p, ...S3_FAMILY_INTEGRATIONS[0]);
		saveConfig(p, batchExport.id, {
			...config,
			file_format: "Parquet",
			compression: "zstd",
			legacy_parquet_extension: false,
		});

		const response = await patchBatchExport(p, batchExport.id, {
			destination: { type: "AwsS3", config: { legacy_parquet_extension: true } },
		});
		expect(response.status, JSON.stringify(response.body)).toBe(400);
		expect(response.body.detail).toContain("legacy_parquet_extension");
	});
});

describe("test_serializers.py: TestBatchExportDestinationSerializerTeamScoping", () => {
	it.each(["integration", "integration_id"])(
		"test_field_rejects_cross_team_integration: %s",
		async (fieldName) => {
			// An `aws-s3` integration of another project, where PostHog's test takes a Databricks one.
			const p = await project();
			const foreign = await awsS3Integration(await project("foreign"), "server");
			const response = await createBatchExport(p, {
				name: "my-export",
				interval: "hour",
				destination: {
					type: "AwsS3",
					config: { bucket_name: "my-bucket", region: "us-east-1", prefix: "events/" },
					[fieldName]: foreign,
				},
			});
			expect(response.status, JSON.stringify(response.body)).toBe(400);
			expect(response.body.attr).toBe(`destination.${fieldName}`);
		},
	);

	it.each(["integration", "integration_id"])(
		"test_field_accepts_same_team_integration: %s",
		async (fieldName) => {
			const p = await project();
			const own = await awsS3Integration(p, "server");
			const data = await createBatchExportOk(p, {
				name: "my-export",
				interval: "hour",
				destination: {
					type: "AwsS3",
					config: { bucket_name: "my-bucket", region: "us-east-1", prefix: "events/" },
					[fieldName]: own,
				},
			});
			expect((data.destination as Json).integration).toBe(own);
		},
	);
});

/** `_create_batch_export_ok` of `backfills/test_create.py`. */
async function backfillableExport(
	p: Project,
	integrationId: number,
	model: string,
	interval = "hour",
	timezone = "UTC",
	offsetDay: number | null = null,
	offsetHour: number | null = null,
) {
	return createBatchExportOk(p, {
		name: "my-production-s3-bucket-destination",
		destination: {
			type: "AwsS3",
			integration: integrationId,
			config: {
				bucket_name: "my-production-s3-bucket",
				region: "us-east-1",
				prefix: "posthog-events/",
			},
		},
		interval,
		timezone,
		offset_day: offsetDay,
		offset_hour: offsetHour,
		model,
	});
}

describe("backfills/test_create.py", () => {
	it.each(["events", "persons"])("test_batch_export_backfill_success: %s", async (model) => {
		const p = await project();
		const batchExport = await backfillableExport(p, await awsS3Integration(p), model);
		const response = await backfillBatchExport(
			p,
			batchExport.id,
			"2021-01-01T00:00:00+00:00",
			"2021-01-01T01:00:00+00:00",
		);
		expect(response.status, JSON.stringify(response.body)).toBe(201);
	});

	it.each([
		["UTC-None", "UTC", null],
		["US/Pacific-1", "US/Pacific", 1],
		["Asia/Kathmandu-20", "Asia/Kathmandu", 20],
	] as const)(
		"test_batch_export_backfill_for_daily_schedule: %s",
		async (_id, timezone, offsetHour) => {
			// A daily export's bounds are dates.
			const p = await project();
			const batchExport = await backfillableExport(
				p,
				await awsS3Integration(p),
				"events",
				"day",
				timezone,
				null,
				offsetHour,
			);
			const response = await backfillBatchExport(p, batchExport.id, "2026-01-01", "2026-01-02");
			expect(response.status, JSON.stringify(response.body)).toBe(201);
			expect(response.body).toHaveProperty("backfill_id");
		},
	);

	it("test_batch_export_backfill_for_daily_schedule_with_datetime_strings_fails", async () => {
		const p = await project();
		const batchExport = await backfillableExport(p, await awsS3Integration(p), "events", "day");
		const response = await backfillBatchExport(
			p,
			batchExport.id,
			"2021-01-01T00:00:00+00:00",
			"2021-01-01T01:00:00+00:00",
		);
		expect(response.status, JSON.stringify(response.body)).toBe(400);
		expect(response.body.detail).toBe(
			"Input '2021-01-01T00:00:00+00:00' is not a valid ISO formatted date. Daily or weekly batch export backfills expect only the date component, but a time was included.",
		);
	});

	it.each([
		["UTC-0-None", "UTC", 0, null],
		["US/Pacific-0-1", "US/Pacific", 0, 1],
		["Asia/Kathmandu-3-20", "Asia/Kathmandu", 3, 20],
	] as const)(
		"test_batch_export_backfill_for_weekly_schedule: %s",
		async (_id, timezone, offsetDay, offsetHour) => {
			// A weekly export's bounds are dates on its day: 2026-01-04 is a Sunday, 2026-01-07 a Wednesday.
			const [startDate, endDate] =
				offsetDay === 0 ? ["2026-01-04", "2026-01-11"] : ["2026-01-07", "2026-01-14"];
			const p = await project();
			const batchExport = await backfillableExport(
				p,
				await awsS3Integration(p),
				"events",
				"week",
				timezone,
				offsetDay,
				offsetHour,
			);
			const response = await backfillBatchExport(p, batchExport.id, startDate, endDate);
			expect(response.status, JSON.stringify(response.body)).toBe(201);
			expect(response.body).toHaveProperty("backfill_id");
		},
	);

	it("test_batch_export_backfill_for_weekly_schedule_with_datetime_strings_fails", async () => {
		const p = await project();
		const batchExport = await backfillableExport(
			p,
			await awsS3Integration(p),
			"events",
			"week",
			"UTC",
			0,
			0,
		);
		const response = await backfillBatchExport(
			p,
			batchExport.id,
			"2026-01-04T00:00:00+00:00",
			"2026-01-11T00:00:00+00:00",
		);
		expect(response.status, JSON.stringify(response.body)).toBe(400);
		expect(response.body.detail).toBe(
			"Input '2026-01-04T00:00:00+00:00' is not a valid ISO formatted date. Daily or weekly batch export backfills expect only the date component, but a time was included.",
		);
	});

	it("test_batch_export_backfill_for_weekly_schedule_fails_if_day_of_week_is_incorrect", async () => {
		// Weekly on Monday, from a Sunday.
		const p = await project();
		const batchExport = await backfillableExport(
			p,
			await awsS3Integration(p),
			"events",
			"week",
			"UTC",
			1,
			null,
		);
		const response = await backfillBatchExport(p, batchExport.id, "2026-01-04", "2026-01-11");
		expect(response.status, JSON.stringify(response.body)).toBe(400);
		expect(response.body.detail).toBe(
			"Input 2026-01-04 is not on the correct day of the week for this batch export. 2026-01-04 is a Sunday but this batch export is configured to run weekly on Monday.",
		);
	});

	it("test_batch_export_backfill_with_non_isoformatted_dates", async () => {
		const p = await project();
		const batchExport = await backfillableExport(p, await awsS3Integration(p), "events");
		let response = await backfillBatchExport(
			p,
			batchExport.id,
			"not a date",
			"2021-01-01T01:00:00+00:00",
		);
		expect(response.status, JSON.stringify(response.body)).toBe(400);
		response = await backfillBatchExport(
			p,
			batchExport.id,
			"2021-01-01T01:00:00+00:00",
			"not a date",
		);
		expect(response.status, JSON.stringify(response.body)).toBe(400);
	});

	it("test_batch_export_backfill_with_end_at_in_the_future", async () => {
		const p = await project();
		const batchExport = await backfillableExport(p, await awsS3Integration(p), "events");
		const testTime = Date.now();
		const pythonIso = (ms: number) => new Date(ms).toISOString().replace("Z", "+00:00");
		const response = await backfillBatchExport(
			p,
			batchExport.id,
			pythonIso(testTime - 30 * MINUTE),
			pythonIso(testTime + 30 * MINUTE),
		);
		expect(response.status, JSON.stringify(response.body)).toBe(400);
		expect(response.body.detail).toContain("is in the future");
	});

	it("test_batch_export_backfill_with_naive_bounds", async () => {
		const p = await project();
		const batchExport = await backfillableExport(p, await awsS3Integration(p), "events");
		for (let attempt = 0; attempt < 2; attempt++) {
			const response = await backfillBatchExport(
				p,
				batchExport.id,
				"2021-01-01T01:00:00",
				"2021-01-01T01:00:00",
			);
			expect(response.status, JSON.stringify(response.body)).toBe(400);
		}
	});

	it("test_batch_export_backfill_with_start_at_after_end_at", async () => {
		const p = await project();
		const batchExport = await backfillableExport(p, await awsS3Integration(p), "events");
		let response = await backfillBatchExport(
			p,
			batchExport.id,
			"2021-01-01T01:00:00+00:00",
			"2021-01-01T01:00:00+00:00",
		);
		expect(response.status, JSON.stringify(response.body)).toBe(400);
		response = await backfillBatchExport(
			p,
			batchExport.id,
			"2021-01-01T01:00:00+00:00",
			"2020-01-01T01:00:00+00:00",
		);
		expect(response.status, JSON.stringify(response.body)).toBe(400);
	});

	it("test_backfill_is_partitioned_by_team_id", async () => {
		const p = await project();
		const otherTeam = await project("other");
		const batchExport = await backfillableExport(p, await awsS3Integration(p), "events");
		const response = await backfillBatchExport(
			otherTeam,
			batchExport.id,
			"2021-01-01T00:00:00+00:00",
			"2021-01-01T01:00:00+00:00",
		);
		expect(response.status, JSON.stringify(response.body)).toBe(404);
	});

	it("test_batch_export_backfill_created_in_timezone", async () => {
		// Bounds in other zones are kept as instants, and read back in UTC.
		const p = await project();
		const batchExport = await backfillableExport(p, await awsS3Integration(p), "events");
		const response = await backfillBatchExport(
			p,
			batchExport.id,
			"2021-01-01T00:00:00-05:00",
			"2021-10-01T00:00:00-04:00",
		);
		const data = ok(response, 201);
		expect(data).toHaveProperty("backfill_id");
		expect(await getBatchExportBackfillOk(p, data.backfill_id)).toMatchObject({
			start_at: "2021-01-01T05:00:00.000Z",
			end_at: "2021-10-01T04:00:00.000Z",
		});
	});

	it("test_batch_export_earliest_backfill_allowed_with_feature_flag", async () => {
		const p = await project();
		const batchExport = await backfillableExport(p, await awsS3Integration(p), "persons");
		const response = await backfillBatchExport(
			p,
			batchExport.id,
			null,
			"2021-01-01T01:00:00+00:00",
		);
		const data = ok(response, 201);
		expect(data).toHaveProperty("backfill_id");
		// One run, from the beginning of time to the end, started at once.
		expect(await getBatchExportBackfillOk(p, data.backfill_id)).toMatchObject({
			start_at: null,
			end_at: "2021-01-01T01:00:00.000Z",
		});
		const [started] = p.started;
		const run = (await p.call("GET", `/v0/batch_export_runs/${started?.runId}`)).body;
		expect(run).toMatchObject({
			data_interval_start: null,
			data_interval_end: "2021-01-01T01:00:00.000Z",
			backfill: data.backfill_id,
		});
	});

	it("takes a backfill with no end, PostHog's unending one: the export paused until it catches up", async () => {
		const p = await project();
		const batchExport = await backfillableExport(p, await awsS3Integration(p), "events");
		const response = await p.call("POST", `/v0/batch_exports/${String(batchExport.id)}/backfills`, {
			start_at: "2021-01-01T00:00:00+00:00",
		});
		const data = ok(response, 201);
		expect(await getBatchExportBackfillOk(p, data.backfill_id)).toMatchObject({
			start_at: "2021-01-01T00:00:00.000Z",
			end_at: null,
			status: "Running",
		});
		expect((await p.call("GET", `/v0/batch_exports/${String(batchExport.id)}`)).body).toMatchObject(
			{
				paused: true,
			},
		);
		// One at a time: a second backfill with no end is refused while it runs.
		const again = await p.call("POST", `/v0/batch_exports/${String(batchExport.id)}/backfills`, {
			start_at: "2021-02-01T00:00:00+00:00",
		});
		expect(again.status, JSON.stringify(again.body)).toBe(400);
		expect(again.body).toMatchObject({
			attr: "end_at",
			detail:
				"This batch export already has a backfill running until it catches up: cancel it first.",
		});
	});

	it("refuses a backfill with no end that starts in the future", async () => {
		const p = await project();
		const batchExport = await backfillableExport(p, await awsS3Integration(p), "events");
		const response = await p.call("POST", `/v0/batch_exports/${String(batchExport.id)}/backfills`, {
			start_at: "2999-01-01T00:00:00+00:00",
		});
		expect(response.status, JSON.stringify(response.body)).toBe(400);
		expect(response.body).toMatchObject({ attr: "start_at" });
	});

	it("refuses a backfill from the beginning of time of an events export: it needs a start", async () => {
		const p = await project();
		const batchExport = await backfillableExport(p, await awsS3Integration(p), "events");
		const response = await backfillBatchExport(
			p,
			batchExport.id,
			null,
			"2021-01-01T01:00:00+00:00",
		);
		expect(response.status, JSON.stringify(response.body)).toBe(400);
		expect(response.body).toMatchObject({
			attr: "start_at",
			detail:
				"Backfilling from the beginning of time is only enabled for a persons export: give `start_at`.",
		});
	});

	const running = (p: Project, exportId: unknown, status = "Running") =>
		createBackfill(p, exportId, {
			start_at: Date.parse("2021-01-01T00:00:00Z"),
			end_at: Date.parse("2021-01-02T00:00:00Z"),
			status,
			finished_at: null,
		});

	it("test_backfill_rejected_when_team_at_concurrent_limit", async () => {
		const p = await project();
		const batchExport = await backfillableExport(p, await awsS3Integration(p), "events");
		for (let n = 0; n < MAX_CONCURRENT_BACKFILLS; n++) running(p, batchExport.id);

		const response = await backfillBatchExport(
			p,
			batchExport.id,
			"2021-01-01T00:00:00+00:00",
			"2021-01-01T01:00:00+00:00",
		);
		expect(response.status, JSON.stringify(response.body)).toBe(429);
		expect(response.body.detail).toContain(
			`This team already has ${MAX_CONCURRENT_BACKFILLS} batch export backfills running`,
		);
	});

	it("test_backfill_allowed_when_team_below_concurrent_limit", async () => {
		const p = await project();
		const batchExport = await backfillableExport(p, await awsS3Integration(p), "events");
		for (let n = 0; n < MAX_CONCURRENT_BACKFILLS - 1; n++) running(p, batchExport.id);
		// A completed one does not count.
		running(p, batchExport.id, "Completed");

		const response = await backfillBatchExport(
			p,
			batchExport.id,
			"2021-01-01T00:00:00+00:00",
			"2021-01-01T01:00:00+00:00",
		);
		expect(response.status, JSON.stringify(response.body)).toBe(201);
	});

	it("test_other_teams_backfills_do_not_count_toward_concurrent_limit", async () => {
		const p = await project();
		const otherTeam = await project("other");
		const batchExport = await backfillableExport(p, await awsS3Integration(p), "events");
		const otherBatchExport = await backfillableExport(
			otherTeam,
			await awsS3Integration(otherTeam),
			"events",
		);
		for (let n = 0; n < MAX_CONCURRENT_BACKFILLS + 5; n++) running(otherTeam, otherBatchExport.id);

		const response = await backfillBatchExport(
			p,
			batchExport.id,
			"2021-01-01T00:00:00+00:00",
			"2021-01-01T01:00:00+00:00",
		);
		expect(response.status, JSON.stringify(response.body)).toBe(201);
	});
});

describe("backfills/test_cancel.py", () => {
	it("test_cancelling_a_batch_export_backfill", async () => {
		// No event is needed: a backfill's range is not checked for data here.
		const p = await project();
		const batchExport = await createBatchExportOk(p, {
			name: "my-production-s3-bucket-destination",
			destination: {
				type: "AwsS3",
				integration: await awsS3Integration(p),
				config: {
					bucket_name: "my-production-s3-bucket",
					region: "us-east-1",
					prefix: "posthog-events/",
				},
			},
			interval: "hour",
		});
		await backfillBatchExportOk(
			p,
			batchExport.id,
			"2023-10-23T00:00:00+00:00",
			"2023-10-24T00:00:00+00:00",
		);

		const [backfillData] = await listBatchExportBackfillsOk(p, batchExport.id);
		expect(["Running", "Starting"]).toContain(backfillData?.status);
		const backfillId = backfillData?.id;
		// A run made, to see it cancelled too.
		expect(p.started.length).toBeGreaterThan(0);

		const data = await cancelBatchExportBackfillOk(p, backfillId);
		expect(data.cancelled).toBe(true);
		expect((await getBatchExportBackfillOk(p, backfillId)).status).toBe("Cancelled");

		const runs = (await getBatchExportRunsOk(p, batchExport.id)).filter(
			(run) => run.backfill === backfillId,
		);
		expect(runs.length).toBeGreaterThan(0);
		for (const run of runs) expect(run.status).toBe("Cancelled");
	});
});

describe("backfills/test_get.py", () => {
	it.each([
		// Completed with one run, none kept with its backfill: its runs were not always.
		[
			"Completed-start_at0-end_at0-0-expected_progress0",
			"Completed",
			Date.parse("2021-01-01T00:00:00Z"),
			Date.parse("2021-01-01T01:00:00Z"),
			0,
			{ total_runs: 1, finished_runs: 1, progress: 1 },
		],
		[
			"Completed-start_at1-end_at1-1-expected_progress1",
			"Completed",
			Date.parse("2021-01-01T00:00:00Z"),
			Date.parse("2021-01-01T01:00:00Z"),
			1,
			{ total_runs: 1, finished_runs: 1, progress: 1 },
		],
		// Failed or cancelled, its progress means nothing.
		[
			"Failed-start_at2-end_at2-0-None",
			"Failed",
			Date.parse("2021-01-01T00:00:00Z"),
			Date.parse("2021-01-01T01:00:00Z"),
			0,
			null,
		],
		[
			"Cancelled-start_at3-end_at3-1-None",
			"Cancelled",
			Date.parse("2021-01-01T00:00:00Z"),
			Date.parse("2021-01-01T02:00:00Z"),
			1,
			null,
		],
		// Half way through.
		[
			"Running-start_at4-end_at4-1-expected_progress4",
			"Running",
			Date.parse("2021-01-01T00:00:00Z"),
			Date.parse("2021-01-01T02:00:00Z"),
			1,
			{ total_runs: 2, finished_runs: 1, progress: 0.5 },
		],
		[
			"Starting-start_at5-end_at5-0-expected_progress5",
			"Starting",
			Date.parse("2021-01-01T00:00:00Z"),
			Date.parse("2021-01-01T02:00:00Z"),
			0,
			{ total_runs: 2, finished_runs: 0, progress: 0 },
		],
		// One run from the beginning of time: nothing to count.
		["Running-None-end_at6-0-None", "Running", null, Date.parse("2021-01-01T02:00:00Z"), 0, null],
		[
			"Completed-None-end_at7-1-expected_progress7",
			"Completed",
			null,
			Date.parse("2021-01-01T02:00:00Z"),
			1,
			{ total_runs: 1, finished_runs: 1, progress: 1 },
		],
		// Hourly up to now, begun 100 minutes ago: two runs, one finished.
		[
			"Running-start_at8-None-1-expected_progress8",
			"Running",
			NOW - 100 * MINUTE,
			null,
			1,
			{ total_runs: 2, finished_runs: 1, progress: 0.5 },
		],
		// Hourly up to when it completed, 119 minutes after it began: two runs, rounded up, none kept with it.
		[
			"Completed-start_at9-None-0-expected_progress9",
			"Completed",
			NOW - 119 * MINUTE,
			null,
			0,
			{ total_runs: 2, finished_runs: 2, progress: 1 },
		],
	] as const)(
		"test_can_get_backfills_for_your_organizations: %s",
		async (_id, status, startAt, endAt, completedRuns, expectedProgress) => {
			const p = await project();
			const batchExport = await createBatchExportOk(
				p,
				s3BatchExportData(await awsS3Integration(p)),
			);
			const finishedAt = status === "Completed" ? NOW : null;
			const backfill = createBackfill(p, batchExport.id, {
				start_at: startAt,
				end_at: endAt,
				status,
				finished_at: finishedAt,
			});
			for (let n = 0; n < completedRuns; n++) {
				createRun(p, batchExport.id, {
					status: "Completed",
					data_interval_start: startAt,
					data_interval_end: endAt ?? NOW,
					backfill,
				});
			}

			const { created_at, last_updated_at, ...backfillData } = await getBatchExportBackfillOk(
				p,
				backfill,
			);
			expect(typeof created_at).toBe("string");
			expect(typeof last_updated_at).toBe("string");
			expect(backfillData).toEqual({
				id: backfill,
				batch_export: batchExport.id,
				team: "test",
				start_at: startAt === null ? null : iso(startAt),
				end_at: endAt === null ? null : iso(endAt),
				status,
				finished_at: finishedAt === null ? null : iso(finishedAt),
				progress: expectedProgress,
				adjusted_start_at: null,
				total_records_count: null,
			});
		},
	);

	it("test_backfills_are_partitioned_by_team", async () => {
		const p = await project();
		const anotherTeam = await project("another");
		const batchExport = await createBatchExportOk(p, s3BatchExportData(await awsS3Integration(p)));
		const backfill = createBackfill(p, batchExport.id, {
			start_at: Date.parse("2023-01-01T00:00:00Z"),
			end_at: Date.parse("2023-01-02T00:00:00Z"),
			status: "Running",
			finished_at: null,
		});
		expect((await getBatchExportBackfill(anotherTeam, backfill)).status).toBe(404);

		const anotherBatchExport = await createBatchExportOk(
			anotherTeam,
			s3BatchExportData(await awsS3Integration(anotherTeam)),
		);
		const anotherBackfill = createBackfill(anotherTeam, anotherBatchExport.id, {
			start_at: Date.parse("2023-01-01T00:00:00Z"),
			end_at: Date.parse("2023-01-02T00:00:00Z"),
			status: "Running",
			finished_at: null,
		});
		expect((await getBatchExportBackfill(p, anotherBackfill)).status).toBe(404);
	});
});

/** The two completed backfills `backfills/test_list.py` makes. */
function twoBackfills(p: Project, exportId: unknown) {
	for (const [start, end] of [
		["2021-01-01T00:00:00Z", "2021-01-01T01:00:00Z"],
		["2021-01-01T01:00:00Z", "2021-01-01T03:00:00Z"],
	] as const) {
		createBackfill(p, exportId, {
			start_at: Date.parse(start),
			end_at: Date.parse(end),
			status: "Completed",
			finished_at: Date.parse("2025-01-01T01:00:00Z"),
		});
	}
}

describe("backfills/test_list.py", () => {
	it("test_list_batch_export_backfills", async () => {
		const p = await project();
		const batchExport = await createBatchExportOk(p, s3BatchExportData(await awsS3Integration(p)));
		twoBackfills(p, batchExport.id);
		expect(await listBatchExportBackfillsOk(p, batchExport.id)).toHaveLength(2);
	});

	it("test_list_is_partitioned_by_team", async () => {
		const p = await project();
		const anotherTeam = await project("another");
		const batchExport = await createBatchExportOk(p, s3BatchExportData(await awsS3Integration(p)));
		twoBackfills(p, batchExport.id);
		expect(await listBatchExportBackfillsOk(p, batchExport.id)).toHaveLength(2);
		expect(await listBatchExportBackfillsOk(anotherTeam, batchExport.id)).toHaveLength(0);
	});
});

describe("backfills/test_read_only.py", () => {
	async function completedBackfill() {
		const p = await project();
		const batchExport = await createBatchExportOk(p, s3BatchExportData(await awsS3Integration(p)));
		const backfill = createBackfill(p, batchExport.id, {
			start_at: Date.parse("2021-01-01T00:00:00Z"),
			end_at: Date.parse("2021-01-01T01:00:00Z"),
			status: "Completed",
			finished_at: Date.parse("2025-01-01T01:00:00Z"),
		});
		return { p, backfill };
	}

	it("test_cannot_delete_batch_export_backfill", async () => {
		const { p, backfill } = await completedBackfill();
		expect((await p.call("DELETE", `/v0/batch_export_backfills/${backfill}`)).status).toBe(405);
	});

	it("test_cannot_update_batch_export_backfill", async () => {
		const { p, backfill } = await completedBackfill();
		const response = await p.call("PATCH", `/v0/batch_export_backfills/${backfill}`, {
			status: "RUNNING",
		});
		expect(response.status).toBe(405);
	});
});

describe("test_integration.py", () => {
	const createIntegration = (p: Project, kind: string, config: Json) =>
		p.call("POST", "/v0/integrations", { kind, config });

	/** The key pair an integration keeps, opened: PostHog's `sensitive_config`. */
	async function keyPair(p: Project, id: unknown): Promise<KeyPair> {
		const kept = p.tables.integration(Number(id));
		if (!kept) throw new Error(`no integration ${String(id)}`);
		return p.box.open<KeyPair>(kept.sealed, sealedFor(kept.kind, kept.config.name));
	}

	describe("TestAWSIntegration: aws-s3", () => {
		it("test_create_with_valid_config", async () => {
			const p = await project();
			const response = await createIntegration(p, "aws-s3", {
				name: "prod-aws",
				aws_access_key_id: "AKIAEXAMPLE",
				aws_secret_access_key: "secret",
			});
			expect(response.status, JSON.stringify(response.body)).toBe(201);
			expect(response.body.kind).toBe("aws-s3");
			expect(response.body.config).toEqual({ name: "prod-aws", aws_account_id: "123456789012" });
			expect(await keyPair(p, response.body.id)).toEqual({
				aws_access_key_id: "AKIAEXAMPLE",
				aws_secret_access_key: "secret",
			});
			// Never anywhere in what is answered.
			const responseBody = JSON.stringify(response.body);
			expect(responseBody).not.toContain("aws_access_key_id");
			expect(responseBody).not.toContain("aws_secret_access_key");
			expect(responseBody).not.toContain("AKIAEXAMPLE");
		});

		it("test_create_rejects_invalid_credentials", async () => {
			const p = await project();
			p.sts.answer = () =>
				new Response(
					"<ErrorResponse><Error><Type>Sender</Type><Code>InvalidClientTokenId</Code><Message>nope</Message></Error></ErrorResponse>",
					{ status: 403 },
				);
			const response = await createIntegration(p, "aws-s3", {
				name: "prod-aws",
				aws_access_key_id: "AKIAEXAMPLE",
				aws_secret_access_key: "wrong",
			});
			expect(response.status).toBe(400);
			expect(response.body.detail).toContain("AWS credentials are not valid");
		});

		it("test_create_rejects_duplicate_name", async () => {
			const p = await project();
			const config = {
				name: "prod-aws",
				aws_access_key_id: "AKIAEXAMPLE",
				aws_secret_access_key: "secret",
			};
			const first = await createIntegration(p, "aws-s3", config);
			expect(first.status, JSON.stringify(first.body)).toBe(201);

			const second = await createIntegration(p, "aws-s3", config);
			expect(second.status).toBe(400);
			expect(second.body.detail).toContain("An integration named 'prod-aws' already exists");
			expect(p.tables.integrations().filter((one) => one.config.name === "prod-aws")).toHaveLength(
				1,
			);
		});

		it.each([
			[
				"invalid_config0-A name is required for AWS integration",
				{ aws_access_key_id: "k", aws_secret_access_key: "s" },
				"A name is required for AWS integration",
			],
			[
				"invalid_config1-Access key ID is required for AWS integration",
				{ name: "n", aws_secret_access_key: "s" },
				"Access key ID is required for AWS integration",
			],
			[
				"invalid_config2-Secret access key is required for AWS integration",
				{ name: "n", aws_access_key_id: "k" },
				"Secret access key is required for AWS integration",
			],
			[
				"invalid_config3-A name is required for AWS integration",
				{},
				"A name is required for AWS integration",
			],
			[
				"invalid_config4-Secret access key is required for AWS integration",
				{ name: "n", aws_access_key_id: "k", aws_secret_access_key: 1 },
				"Secret access key is required for AWS integration",
			],
		] as const)(
			"test_create_with_invalid_config: %s",
			async (_id, invalidConfig, expectedErrorMessage) => {
				const p = await project();
				const response = await createIntegration(p, "aws-s3", invalidConfig);
				expect(response.status).toBe(400);
				expect(response.body.detail).toBe(expectedErrorMessage);
			},
		);
	});

	describe("TestAWSRoleBasedIntegration: aws-s3", () => {
		it("test_create_with_valid_config", async () => {
			// A role is assumed with PostHog's own AWS role, which plovent has not: refused.
			const p = await project();
			const response = await createIntegration(p, "aws-s3", {
				name: "prod-aws",
				aws_role_arn: "arn:aws:iam::123456789012:role/my-role",
			});
			expect(response.status).toBe(400);
			expect(response.body.detail).toBe(
				"Role-based AWS integrations are not supported here: give an access key pair.",
			);
			expect(p.tables.integrations()).toEqual([]);
		});
	});

	describe("TestS3CompatibleIntegration", () => {
		const config = {
			name: "my-r2",
			endpoint_url: "https://account.r2.cloudflarestorage.com",
			aws_access_key_id: "key",
			aws_secret_access_key: "secret",
		};

		it("test_create_with_valid_config", async () => {
			const p = await project();
			const response = await createIntegration(p, "s3-compatible", config);
			expect(response.status, JSON.stringify(response.body)).toBe(201);
			expect(response.body.kind).toBe("s3-compatible");
			expect(response.body.config).toEqual({
				name: "my-r2",
				endpoint_url: "https://account.r2.cloudflarestorage.com",
			});
			expect(await keyPair(p, response.body.id)).toEqual({
				aws_access_key_id: "key",
				aws_secret_access_key: "secret",
			});
			const responseBody = JSON.stringify(response.body);
			expect(responseBody).not.toContain("aws_access_key_id");
			expect(responseBody).not.toContain("aws_secret_access_key");
		});

		it("test_create_rejects_duplicate_name", async () => {
			const p = await project();
			const first = await createIntegration(p, "s3-compatible", config);
			expect(first.status, JSON.stringify(first.body)).toBe(201);

			const second = await createIntegration(p, "s3-compatible", config);
			expect(second.status).toBe(400);
			expect(second.body.detail).toContain("An integration named 'my-r2' already exists");
			expect(p.tables.integrations().filter((one) => one.config.name === "my-r2")).toHaveLength(1);
		});

		it("test_create_rejects_invalid_endpoint_url", async () => {
			const p = await project();
			const response = await createIntegration(p, "s3-compatible", {
				...config,
				name: "bad",
				endpoint_url: "https://169.254.169.254",
			});
			expect(response.status).toBe(400);
			expect(response.body.detail).toContain("Invalid endpoint URL");
		});

		it.each([
			[
				"invalid_config0-A name is required for S3-compatible integration",
				{ endpoint_url: "https://e.com", aws_access_key_id: "k", aws_secret_access_key: "s" },
				"A name is required for S3-compatible integration",
			],
			[
				"invalid_config1-Endpoint URL is required for S3-compatible integration",
				{ name: "n", aws_access_key_id: "k", aws_secret_access_key: "s" },
				"Endpoint URL is required for S3-compatible integration",
			],
			[
				"invalid_config2-A name is required for S3-compatible integration",
				{},
				"A name is required for S3-compatible integration",
			],
		] as const)(
			"test_create_with_invalid_config: %s",
			async (_id, invalidConfig, expectedErrorMessage) => {
				const p = await project();
				const response = await createIntegration(p, "s3-compatible", invalidConfig);
				expect(response.status).toBe(400);
				expect(response.body.detail).toBe(expectedErrorMessage);
			},
		);
	});

	describe("TestIntegrationDeletionHogFunctionGuard", () => {
		it("test_destroy_blocked_message_includes_batch_exports", async () => {
			// An `s3-compatible` integration, where PostHog's guard takes a Slack one: batch exports take only S3's.
			const p = await project();
			const integrationId = await s3CompatibleIntegration(p);
			await createBatchExportOk(p, {
				name: "Test batch export",
				destination: {
					type: "S3Compatible",
					config: S3_FAMILY_BASE_CONFIG,
					integration: integrationId,
				},
				interval: "hour",
			});

			const response = await p.call("DELETE", `/v0/integrations/${integrationId}`);
			expect(response.status).toBe(400);
			expect(response.body.detail).toContain("Test batch export");
			expect((await p.call("GET", `/v0/integrations/${integrationId}`)).status).toBe(200);
		});
	});
});

describe("batch exports through the API", () => {
	it("makes, reads, lists, pauses, unpauses and deletes one", async () => {
		const p = await project();
		const integrationId = await s3CompatibleIntegration(p, "R2");
		const made = await createBatchExport(p, {
			name: "my S3 destination",
			destination: {
				type: "S3Compatible",
				config: { bucket_name: "my-bucket", region: "auto", prefix: "posthog-events/" },
				integration_id: integrationId,
			},
			interval: "hour",
		});
		expect(made.status, JSON.stringify(made.body)).toBe(201);
		expect(made.body).toMatchObject({
			name: "my S3 destination",
			model: "events",
			interval: "hour",
			paused: false,
			destination: { type: "S3Compatible", integration: integrationId },
			timezone: "UTC",
			latest_runs: [],
		});
		const id = made.body.id as string;
		expect(p.alarm()).toBe(Date.parse("2026-10-01T01:15:00Z"));
		expect((await getBatchExport(p, id)).body.id).toBe(id);
		expect((await listBatchExportsOk(p)).map((one) => one.id)).toEqual([id]);
		expect((await pauseBatchExport(p, id)).body).toEqual({ paused: true });
		expect((await getBatchExport(p, id)).body.paused).toBe(true);
		expect((await p.call("POST", `/v0/batch_exports/${id}/unpause`, {})).body).toEqual({
			paused: false,
		});
		expect((await deleteBatchExport(p, id)).status).toBe(204);
		expect((await getBatchExport(p, id)).status).toBe(404);
		expect(await listBatchExportsOk(p)).toEqual([]);
	});

	it("backfills one interval at a time, and reads the backfill and its runs", async () => {
		const p = await project();
		const id = (await createBatchExportOk(p, s3BatchExportData(await awsS3Integration(p)))).id;
		const created = await backfillBatchExport(
			p,
			id,
			"2026-09-30T00:00:00+00:00",
			"2026-09-30T03:00:00+00:00",
		);
		expect(created.status, JSON.stringify(created.body)).toBe(201);
		const backfillId = created.body.backfill_id as string;
		expect(p.started).toHaveLength(1);
		expect((await getBatchExportBackfill(p, backfillId)).body).toMatchObject({
			id: backfillId,
			status: "Running",
			batch_export: id,
			start_at: "2026-09-30T00:00:00.000Z",
			end_at: "2026-09-30T03:00:00.000Z",
			progress: { total_runs: 3, finished_runs: 0, progress: 0 },
		});
		const runs = await getBatchExportRunsOk(p, id);
		expect(runs).toHaveLength(1);
		expect(runs[0]).toMatchObject({
			status: "Starting",
			backfill: backfillId,
			data_interval_end: "2026-09-30T01:00:00.000Z",
		});
		expect((await p.call("GET", `/v0/batch_export_runs/${runs[0]?.id as string}`)).body.id).toBe(
			runs[0]?.id,
		);
		expect(await cancelBatchExportBackfillOk(p, backfillId)).toEqual({ cancelled: true });
		expect((await getBatchExportBackfill(p, backfillId)).body.status).toBe("Cancelled");
		expect(p.stopped).toEqual([runs[0]?.id]);
	});

	it("checks an AWS key pair with STS", async () => {
		const p = await project();
		const made = await p.call("POST", "/v0/integrations", {
			kind: "aws-s3",
			config: {
				name: "AWS",
				aws_access_key_id: "AKIAEXAMPLE",
				aws_secret_access_key: "secret-example",
			},
		});
		expect(made.status, JSON.stringify(made.body)).toBe(201);
		expect(made.body.config).toEqual({ name: "AWS", aws_account_id: "123456789012" });
		expect(p.fetched).toEqual(["https://sts.amazonaws.com/"]);
	});

	it("deletes an integration once no export names it", async () => {
		const p = await project();
		const integrationId = await s3CompatibleIntegration(p, "R2");
		const read = await p.call("GET", `/v0/integrations/${integrationId}`);
		expect(read.body).toMatchObject({
			id: integrationId,
			kind: "s3-compatible",
			config: { name: "R2", endpoint_url: "https://account.r2.cloudflarestorage.com" },
			display_name: "R2",
		});
		const id = (
			await createBatchExportOk(p, {
				name: "my S3 destination",
				destination: {
					type: "S3Compatible",
					config: S3_FAMILY_BASE_CONFIG,
					integration_id: integrationId,
				},
				interval: "hour",
			})
		).id;
		const refused = await p.call("DELETE", `/v0/integrations/${integrationId}`);
		expect([refused.status, refused.body.detail]).toEqual([
			400,
			"This integration is used by batch exports: my S3 destination. Update them to use a different integration before disconnecting it.",
		]);
		await deleteBatchExportOk(p, id);
		expect((await p.call("DELETE", `/v0/integrations/${integrationId}`)).status).toBe(204);
		expect((await p.call("GET", "/v0/integrations")).body.integrations).toEqual([]);
	});
});

describe("plovent's own: an export within one row of its object", () => {
	it("merges a destination's config PATCH after PATCH, and refuses the one that would pass what one row holds", async () => {
		const p = await project();
		const integrationId = await awsS3Integration(p);
		const made = await createBatchExportOk(p, s3BatchExportData(integrationId));
		const patch = (encryption: Json) =>
			patchBatchExport(p, made.id, {
				destination: { type: "AwsS3", integration: integrationId, config: { encryption } },
			});
		// Each PATCH merges one more key into `encryption`, PostHog's `recursive_dict_merge`,
		// and the export keeps it twice: as sent, and as read.
		for (let i = 0; i < 16; i++) ok(await patch({ [`k${i}`]: "x".repeat(60_000) }));
		const held = (detail: unknown) =>
			Number(/this one would hold (\d+),/.exec(String(detail))?.[1]);
		const past = await patch({ last: "y".repeat(60_000) });
		expect(past).toMatchObject({
			status: 400,
			body: { type: "validation_error", code: "limit_exceeded", attr: "destination" },
		});
		// The edge, where the refusal's own count says: each character is two bytes, kept twice.
		const n = 60_000 - Math.ceil((held(past.body.detail) - 2_000_000) / 2);
		const over = await patch({ last: "y".repeat(n + 1) });
		expect(over.status).toBe(400);
		expect(held(over.body.detail) - 2_000_000).toBeOneOf([1, 2]);
		expect(String(over.body.detail)).toMatch(
			/^A batch export holds at most 2000000 bytes, what one row of its Durable Object holds; this one would hold 200000[12], \d+ of them in `destination`\.$/,
		);
		ok(await patch({ last: "y".repeat(n) }));
		const exported = kept(p, made.id);
		const encryption = exported.destination.config as { encryption?: Json };
		expect(Object.keys(encryption.encryption ?? {})).toHaveLength(17);
		// Kept with 16,000 bytes of room, for a pause and a backfill's marks after: a byte or two less.
		const row = rowBytes(exported.id, JSON.stringify(exported), 0, 0);
		expect(2_000_000 - 16_000 - row).toBeOneOf([0, 1]);
	});
});
