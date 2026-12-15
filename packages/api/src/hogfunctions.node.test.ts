/**
 * Hog functions (API.md §5.25), held to PostHog's tests of them at `6e7cc9f`
 * (`products/cdp/backend/api/test/test_hog_function.py`): `TestHogFunctionAPI`,
 * and `TestHogFunctionAPIWithoutAvailableFeature` where it means something
 * here. Each test is named after PostHog's, a parameterized one's rows after
 * their names. A project starts as PostHog's test team does after `setUp`:
 * its test-account filters leave out `@posthog.com` people, and it has the
 * action EXAMPLE_FULL's filters name (its id is the store's, not `999999`).
 * A function a test writes with `HogFunction.objects.create` is written
 * straight to the store (`stored`), as the model would save it.
 *
 * Asserted as PostHog asserts, but where Plovent differs by design:
 * - `created_by` is the caller's id (`admin`), not a user; there is no
 *   activity log, so the halves of tests that read one are left out.
 * - A list is `{hog_functions: [...]}`, not paginated.
 * - Only `destination`s and `internal_destination`s are kept. A test whose
 *   function is of another type for no reason of its own makes a destination
 *   (each says so); one about the type is refused, as Plovent refuses other
 *   types. An internal destination hears only the internal events emitted
 *   here, an insight alert's; PostHog's tests' others are refused, and there
 *   is no alert API that makes destinations, so its alert events are not
 *   kept for one.
 * - Errors are this API's: `attr` a path (`inputs.url` for `inputs__url`), a
 *   test invocation's refusals too, where PostHog relays its worker's.
 * - Plovent ships PostHog's real templates, not its tests' mocks:
 *   `template-webhook` is `stable` (the mock's `beta`), and its schema does
 *   not spell out the serializer's defaults, as the mock's does. Templates a
 *   test makes in PostHog's database are added to the registry here.
 * - Statuses come from the project's destinations object, which a test stubs
 *   where PostHog's stubs its plugin server.
 * - A test invocation runs here, not in a worker; a test checks what ran.
 * - Integration inputs are refused whatever they name.
 * - PostHog's test makes two actions of one name; the store keeps names
 *   unique, as PostHog's API does, so the second is named apart.
 *
 * Left out:
 * - Types Plovent does not keep: site apps and site destinations (TypeScript
 *   code), transformations, log transformations (`TestLogTransformationAPI`
 *   whole), warehouse source webhooks, legacy destinations
 *   (`test_create_hog_function_with_site_app_type`,
 *   `…_with_site_destination_type`, `…_with_invalid_typescript`,
 *   `test_create_typescript_destination_with_inputs`, every
 *   `test_transformation_*` and `test_limits_transformation_functions_per_team`,
 *   `test_warehouse_source_webhook_excluded`,
 *   `test_can_disable_a_migrated_legacy_destination`); and destinations an
 *   alert API manages, which Plovent does not make
 *   (`test_generic_api_lists_but_cannot_patch_managed_alert_destinations`).
 * - Warehouse sources (the three `test_a_materialized_view_*` tests and
 *   `test_a_warehouse_source_without_a_table_selection`): there is no data
 *   warehouse, and Plovent refuses the sources.
 * - PostHog's internal destinations' tests name the Slack template, which
 *   needs an integration; here they name the webhook template, and an
 *   insight alert's event where PostHog's names an activity log entry's.
 * - What Plovent does not have: masked secrets
 *   (`test_masked_secrets_lists_only_functions_storing_the_mask`), reruns
 *   (the three `test_rerun_*`), folders (`test_create_in_folder`), batch-export
 *   backfills (the three `test_enable_backfills_*`), pagination
 *   (`test_list_with_custom_limit_parameter`), feature gating and the Slack
 *   template, which needs an integration
 *   (`test_create_hog_function_works_for_free_template`), a worker whose
 *   errors are relayed (two rows of
 *   `test_failed_test_invocation_relays_the_worker_error`), and Fernet: the
 *   secret inputs' ciphertext is Plovent's box's.
 */

import {
	comparableContent,
	compileStoredFilters,
	type HogFunctionTemplate,
	moveSecretInputs,
	RUNTIME_CONTRACT,
	secretBox,
	SqlDestinations,
	type StoredHogFunction,
	templateById,
	WatcherState,
} from "@plovent/destinations";
import { MemoryFlagStore } from "@plovent/flags";
import { describe, expect, it, vi } from "vitest";
import { nodeSql } from "../../destinations/src/sql.fixture.ts";
import { type ApiEnv, handleApi } from "./api.ts";
import { uuidT } from "@plovent/schema";
import { filterContextOf } from "./hogfunctions.ts";
import { MemoryTokenStore } from "./tokens.ts";

/**
 * The templates PostHog's tests make in its database (`HogFunctionTemplate.objects.create`),
 * beside the ones Plovent ships.
 */
const { TEST_TEMPLATES } = vi.hoisted(() => {
	const made = (id: string, fields: Record<string, unknown>) =>
		[
			id,
			{
				id,
				type: "destination",
				code_language: "hog",
				inputs_schema: [],
				category: ["Other"],
				free: true,
				...fields,
			},
		] as const;
	return {
		TEST_TEMPLATES: new Map<string, unknown>([
			made("template-hidden-dest", {
				name: "Hidden destination",
				description: "Internal building block",
				code: "return event",
				status: "hidden",
			}),
			// A deprecated transformation template in PostHog's test; a destination's here.
			made("plugin-deprecated-destination", {
				name: "Deprecated destination",
				description: "Legacy plugin",
				code: "return event",
				status: "deprecated",
			}),
			// Mirrors the real `template-email`: hidden, its code calling the reserved `sendEmail`.
			made("template-email-test", {
				name: "Email",
				description: "Internal building block",
				code: "let res := sendEmail(inputs.email)\nif (not res.success) { throw Error('failed') }",
				status: "hidden",
			}),
			made("template-fk-test", {
				name: "FK Test Template",
				description: "FK Test Template",
				code: "return event",
				status: "alpha",
				category: [],
				free: false,
			}),
		]),
	};
});

vi.mock("@plovent/destinations", async (importOriginal) => {
	const actual = await importOriginal<typeof import("@plovent/destinations")>();
	return {
		...actual,
		templateById: (id: string) =>
			(TEST_TEMPLATES.get(id) as HogFunctionTemplate | undefined) ?? actual.templateById(id),
	};
});

const ADMIN = "admin-secret-for-tests";
const ENV: ApiEnv = {
	ADMIN_TOKEN: ADMIN,
	PROJECT_ID: "test",
	PUBLIC_URL: "https://plovent.example",
};
const KEY = btoa(String.fromCharCode(...new Uint8Array(32).map((_, i) => i)));
/** PostHog's `HOGQL_BYTECODE_VERSION`. */
const HOGQL_BYTECODE_VERSION = 1;

type Json = Record<string, unknown>;

interface Answer {
	status: number;
	body: Json & { detail?: string; attr?: string };
}

/** PostHog's test team's: it leaves out its own people. */
const TEST_ACCOUNT_FILTERS = [
	{ key: "email", value: "@posthog.com", operator: "not_icontains", type: "person" },
];

/**
 * The flags store, where a test may turn a cohort static underneath, as
 * PostHog's tests save `cohort.is_static = True` to the model; the store's
 * own API keeps a cohort static or dynamic as it was made.
 */
class TestFlagStore extends MemoryFlagStore {
	readonly madeStatic = new Set<number>();

	override async list() {
		const listed = await super.list();
		return {
			...listed,
			cohorts: listed.cohorts.map((cohort) =>
				this.madeStatic.has(cohort.id) ? { ...cohort, is_static: true } : cohort,
			),
		};
	}
}

/** PostHog's EXAMPLE_FULL, its action the project's. */
function exampleFull(actionId: number) {
	return {
		name: "HogHook",
		hog: "fetch(inputs.url, {\n  'headers': inputs.headers,\n  'body': inputs.payload,\n  'method': inputs.method\n});",
		type: "destination",
		code_language: "hog",
		enabled: true,
		inputs_schema: [
			{ key: "url", type: "string", label: "Webhook URL", required: true },
			{ key: "payload", type: "json", label: "JSON Payload", required: true },
			{
				key: "method",
				type: "choice",
				label: "HTTP Method",
				choices: [
					{ label: "POST", value: "POST" },
					{ label: "PUT", value: "PUT" },
					{ label: "PATCH", value: "PATCH" },
					{ label: "GET", value: "GET" },
				],
				required: true,
			},
			{ key: "headers", type: "dictionary", label: "Headers", required: false },
		],
		inputs: {
			url: { value: "http://localhost:2080/0e02d917-563f-4050-9725-aad881b69937" },
			method: { value: "POST" },
			headers: { value: { version: "v={event.properties.$lib_version}" } },
			payload: {
				value: {
					event: "{event}",
					groups: "{groups}",
					nested: { foo: "{event.url}" },
					person: "{person}",
					event_url: "{f'{event.url}-test'}",
				},
			},
		},
		filters: {
			events: [{ id: "$pageview", name: "$pageview", type: "events", order: 0 }],
			actions: [{ id: String(actionId), name: "Test Action", type: "actions", order: 1 }],
			filter_test_accounts: true,
		},
	};
}

/** A project as PostHog's test team is set up, asked through the API at a clock a test may move. */
async function project() {
	const flags = new TestFlagStore();
	const tokens = new MemoryTokenStore();
	const clock = { now: Date.parse("2026-10-01T00:00:00Z") };
	await flags.changeProjectSettings({ test_account_filters: TEST_ACCOUNT_FILTERS }, clock.now);
	const object = new SqlDestinations(nodeSql(), () => clock.now);
	const box = await secretBox(KEY);
	const fetched: [string, RequestInit | undefined][] = [];
	const fetch = async (url: string, init?: RequestInit) => {
		fetched.push([url, init]);
		return new Response("{}", { status: 200 });
	};
	const call = async (method: string, path: string, body?: unknown): Promise<Answer> => {
		const response = await handleApi(
			new Request(`https://example.com${path}`, {
				method,
				headers: { authorization: `Bearer ${ADMIN}`, "content-type": "application/json" },
				...(body === undefined ? {} : { body: JSON.stringify(body) }),
			}),
			ENV,
			{ tokens, flags, now: () => clock.now, destinations: { object, box, fetch } },
		);
		if (!response) throw new Error(`nothing answered ${method} ${path}`);
		const text = await response.text();
		return { status: response.status, body: text ? JSON.parse(text) : {} };
	};
	const project = { call, flags, object, box, clock, fetched, example: exampleFull(0) };
	project.example = exampleFull(await action(project, "Test Action"));
	return project;
}

type Project = Awaited<ReturnType<typeof project>>;

/** An action made in the store, as PostHog's tests make one with `Action.objects.create`. */
async function action(p: Pick<Project, "flags" | "clock">, name: string, steps: Json[] = []) {
	const made = await p.flags.createAction({ name, steps }, "admin", p.clock.now);
	if ("refused" in made) throw new Error(JSON.stringify(made.refused));
	return made.action.id;
}

const post = (p: Project, body: unknown) => p.call("POST", "/v0/hog_functions", body);
const patch = (p: Project, id: unknown, body: unknown) =>
	p.call("PATCH", `/v0/hog_functions/${String(id)}`, body);
const get = (p: Project, id: unknown) => p.call("GET", `/v0/hog_functions/${String(id)}`);
const list = (p: Project, query = "") => p.call("GET", `/v0/hog_functions${query}`);
const listed = (answer: Answer) => answer.body.hog_functions as Json[];
const ids = (answer: Answer) => listed(answer).map((fn) => fn.id);
const names = (answer: Answer) => listed(answer).map((fn) => fn.name);

/** A function as kept. */
async function kept(p: Project, id: unknown): Promise<StoredHogFunction> {
	const fn = await p.flags.getHogFunction(String(id));
	if (!fn) throw new Error(`no function ${String(id)}`);
	return fn as unknown as StoredHogFunction;
}

const everyKept = async (p: Project) =>
	(await p.flags.listHogFunctions()) as unknown as StoredHogFunction[];

/**
 * A function written straight to the store, as `HogFunction.objects.create`
 * writes one: the model's defaults, and what its `save` does, the secret
 * inputs split off and the filters compiled; nothing else checked or compiled.
 */
async function stored(p: Project, fields: Partial<StoredHogFunction>): Promise<StoredHogFunction> {
	const fn: StoredHogFunction = {
		id: uuidT(p.clock.now),
		type: "destination",
		name: null,
		description: "",
		created_at: p.clock.now,
		created_by: null,
		updated_at: p.clock.now,
		enabled: false,
		deleted: false,
		hog: "",
		bytecode: null,
		inputs_schema: [],
		inputs: {},
		encrypted_inputs: null,
		filters: {},
		mappings: null,
		masking: null,
		icon_url: null,
		template_id: null,
		execution_order: null,
		version: 1,
		...fields,
	};
	fn.inputs = moveSecretInputs(fn.inputs_schema, fn.inputs).inputs;
	const compiled = compileStoredFilters(fn.filters, await filterContextOf(p.flags), null);
	fn.filters = compiled.filters;
	if (compiled.disable) fn.enabled = false;
	await p.flags.putHogFunction(fn as unknown as Parameters<typeof p.flags.putHogFunction>[0]);
	return fn;
}

/** PostHog's test cohort, which the project's test-account filters come to name. */
async function testUsersCohort(p: Project): Promise<number> {
	const made = await p.flags.createCohort(
		{
			name: "Test users",
			filters: {
				properties: {
					type: "AND",
					values: [{ type: "person", key: "email", operator: "icontains", value: "@example.com" }],
				},
			},
		},
		"admin",
		p.clock.now,
	);
	if (!("cohort" in made)) throw new Error(JSON.stringify(made.refused));
	await p.flags.changeProjectSettings(
		{ test_account_filters: [{ key: "id", type: "cohort", value: made.cohort.id }] },
		p.clock.now,
	);
	return made.cohort.id;
}

/** `template-webhook` as Plovent ships it. */
function webhook(): HogFunctionTemplate {
	const template = templateById("template-webhook");
	if (!template) throw new Error("no template-webhook");
	return template;
}

describe("TestHogFunctionAPIWithoutAvailableFeature", () => {
	it("test_sers_can_update_non_free_templates", async () => {
		// No plan gates a template here: a function from a paid one is changed as any other.
		const p = await project();
		const response = await post(p, {
			name: "Webhook",
			template_id: "template-webhook",
			type: "destination",
			inputs: { url: { value: "https://example.com" } },
		});

		// PostHog's mock of the template is `beta`; the template as PostHog ships it is `stable`.
		expect(response.body).toMatchObject({ template: { status: "stable" } });

		const update = await patch(p, response.body.id, {
			name: "Webhook",
			template_id: "template-webhook",
			inputs: { url: { value: "https://example.com/posthog-webhook-updated" } },
		});

		expect(update.status, JSON.stringify(update.body)).toBe(200);
		expect(update.body).toMatchObject({
			inputs: { url: { value: "https://example.com/posthog-webhook-updated" } },
		});
	});

	it("test_functions_filtered_on_all_events_are_listed_and_retrievable", async () => {
		// An explicit "All events" filter persists as a JSON-null event id. (A transformation in
		// PostHog's test; the filter is what it is about.)
		const p = await project();
		const fn = await stored(p, {
			name: "Drop events",
			hog: "return null",
			enabled: true,
			filters: { events: [{ id: null, name: "All events", type: "events" }] },
		});

		const listResponse = await list(p, "?type=destination");
		const retrieveResponse = await get(p, fn.id);

		expect(listResponse.status).toBe(200);
		expect(ids(listResponse)).toContain(fn.id);
		expect(retrieveResponse.status, JSON.stringify(retrieveResponse.body)).toBe(200);
	});

	it("test_internal_destinations_can_be_managed_without_addon", async () => {
		const p = await project();
		const response = await post(p, {
			name: "My custom function",
			hog: "fetch('https://example.com');",
			type: "internal_destination",
			template_id: "template-webhook",
			inputs: { url: { value: "https://example.com" } },
			filters: { events: [{ id: "$insight_alert_firing", type: "events" }] },
		});
		expect(response.status, JSON.stringify(response.body)).toBe(201);
		expect((response.body.filters as Json).source).toBe("internal-events");
		const functionId = response.body.id;

		// Update it
		const updateResponse = await patch(p, functionId, { name: "New name" });
		expect(updateResponse.status, JSON.stringify(updateResponse.body)).toBe(200);
		expect(updateResponse.body.name).toBe("New name");

		// Delete it
		const deleteResponse = await patch(p, functionId, { deleted: true });
		expect(deleteResponse.status, JSON.stringify(deleteResponse.body)).toBe(200);
	});

	it("test_generic_api_cannot_subscribe_to_managed_alert_events", async () => {
		// PostHog keeps its alert events for the destinations its alert APIs make. Nothing emits a
		// billing alert here, so no internal destination would hear one; an insight alert's errors
		// and auto-disables are emitted here, and any internal destination may hear them.
		const p = await project();
		const response = await post(p, {
			name: "Forged billing destination",
			hog: "fetch('https://example.com');",
			type: "internal_destination",
			enabled: true,
			filters: { events: [{ id: "$billing_alert_firing", type: "events" }] },
		});

		expect(response.status, JSON.stringify(response.body)).toBe(400);
		expect(response.body.attr).toBe("filters");
		expect(response.body.detail).toBe(
			'"$billing_alert_firing" is not emitted here: an internal destination hears "$insight_alert_firing", "$insight_alert_errored", "$insight_alert_auto_disabled", "$live_alert_firing", "$live_alert_resolved", "$live_alert_errored", "$ai_evaluation_auto_disabled", "$experiment_metric_significant", "$subscription_delivered", "$findings_digest", "$error_tracking_issue_created", "$error_tracking_issue_reopened", "$error_tracking_issue_spiking", "$error_tracking_issue_threshold", "$change_request_created", "$change_request_decided", "$agent_gap_reported", "$agent_tool_failed" or "$agent_tool_recovered".',
		);

		for (const event of ["$insight_alert_errored", "$insight_alert_auto_disabled"]) {
			const heard = await post(p, {
				name: `Alert ${event}`,
				hog: "fetch('https://example.com');",
				type: "internal_destination",
				enabled: true,
				filters: { events: [{ id: event, type: "events" }] },
			});
			expect(heard.status, JSON.stringify(heard.body)).toBe(201);
		}
	});

	it("test_generic_api_cannot_subscribe_to_reserved_internal_events", async () => {
		const p = await project();
		const response = await post(p, {
			name: "Workflow result exfiltration",
			hog: "fetch('https://example.com');",
			type: "internal_destination",
			enabled: true,
			filters: { events: [{ id: "$workflow_step_resume", type: "events" }] },
		});

		expect(response.status, JSON.stringify(response.body)).toBe(400);
		expect(response.body.attr).toBe("filters");
		expect(response.body.detail).toContain("reserved for the product that emits it");
		expect(response.body.detail).toBe(
			"$workflow_step_resume is reserved for the product that emits it.",
		);
	});

	it("test_generic_api_can_create_and_list_legacy_insight_alert_destinations", async () => {
		const p = await project();
		const response = await post(p, {
			name: "Insight alert destination",
			type: "internal_destination",
			template_id: "template-webhook",
			enabled: true,
			inputs: { url: { value: "https://example.com/hook" } },
			filters: { events: [{ id: "$insight_alert_firing", type: "events" }] },
		});

		expect(response.status, JSON.stringify(response.body)).toBe(201);
		const functionId = response.body.id;

		const listResponse = await list(p, "?full=true");
		expect(listResponse.status).toBe(200);
		expect(ids(listResponse)).toContain(functionId);
	});
});

describe("TestHogFunctionAPI", () => {
	it.each([["non_staff"], ["staff"]])(
		"test_create_from_hidden_template_is_blocked_%s",
		async () => {
			// Hidden templates are internal building blocks, not standalone destinations: nobody can
			// create a function from one, staff included. (No caller here is more than the admin.)
			const p = await project();
			const response = await post(p, {
				type: "destination",
				name: "X",
				template_id: "template-hidden-dest",
				inputs: {},
			});
			expect(response.status, JSON.stringify(response.body)).toBe(400);
			expect(response.body.attr).toBe("template_id");
			expect(
				(await everyKept(p)).filter((fn) => fn.template_id === "template-hidden-dest"),
			).toEqual([]);
		},
	);

	it("test_create_from_deprecated_template_is_allowed", async () => {
		// Deprecated templates are hidden from the listing but stay resolvable by id.
		const p = await project();
		const response = await post(p, {
			type: "destination",
			name: "X",
			template_id: "plugin-deprecated-destination",
			inputs: {},
		});
		expect(response.status, JSON.stringify(response.body)).toBe(201);
		expect(
			(await everyKept(p)).some((fn) => fn.template_id === "plugin-deprecated-destination"),
		).toBe(true);
	});

	it.each([
		// An existing hidden-template function can be disabled or deleted to clean it up, but must
		// never be left enabled: enabling it or editing it while it stays enabled is blocked.
		["enable_blocked", false, { enabled: true }, 400],
		["edit_while_enabled_blocked", true, { name: "renamed" }, 400],
		["disable_allowed", true, { enabled: false }, 200],
		["edit_while_disabled_allowed", false, { name: "renamed" }, 200],
		["delete_allowed", true, { deleted: true }, 200],
	])(
		"test_enabling_function_from_hidden_template_is_blocked_%s",
		async (_name, initialEnabled, change, expected) => {
			const p = await project();
			const fn = await stored(p, {
				name: "Existing email destination",
				template_id: "template-hidden-dest",
				enabled: initialEnabled,
				inputs_schema: [],
				inputs: {},
				hog: "return event",
			});
			const response = await patch(p, fn.id, change);
			expect(response.status, JSON.stringify(response.body)).toBe(expected);
		},
	);

	it.each([
		// A direct call and a bare reference are both refused: the bare name compiles to the same
		// global dispatch once it is called.
		["send_email_call", "let res := sendEmail(inputs.email)\nreturn res"],
		["send_email_reference", "let f := sendEmail\nreturn f(inputs.email)"],
		[
			"send_email_nested",
			"if (true) { for (let i := 0; i < 1; i := i + 1) { sendEmail(inputs.email) } }",
		],
		["send_push_notification", "return sendPushNotification(inputs.message)"],
	])("test_create_calling_reserved_function_is_blocked_%s", async (_name, hog) => {
		const p = await project();
		const response = await post(p, { type: "destination", name: "Sneaky", hog, inputs: {} });
		expect(response.status, JSON.stringify(response.body)).toBe(400);
		expect(response.body.attr).toBe("hog");
		expect(response.body.detail).toContain("Reserved for PostHog's own use");
		expect((await everyKept(p)).filter((fn) => fn.name === "Sneaky")).toEqual([]);
	});

	it.each([
		// Only the two messaging functions are refused.
		["fetch", "let res := fetch('https://example.com', {})\nreturn res"],
		["post_hog_update_account", "return postHogUpdateAccount({'external_id': '1', 'updates': {}})"],
	])("test_create_with_supported_function_is_allowed_%s", async (name, hog) => {
		const p = await project();
		const response = await post(p, { type: "destination", name: `Fine ${name}`, hog, inputs: {} });
		expect(response.status, JSON.stringify(response.body)).toBe(201);
	});

	it.each([
		// A function built from the template that calls the reserved function keeps the template's
		// own calls; adding a call the template does not make is refused.
		["resave_template_code_allowed", "let res := sendEmail(inputs.email)", 200],
		[
			"added_reserved_call_blocked",
			"let res := sendEmail(inputs.email)\nsendPushNotification(inputs.message)",
			400,
		],
	])(
		"test_function_from_template_may_only_keep_the_templates_reserved_calls_%s",
		async (_name, hog, expected) => {
			const p = await project();
			const fn = await stored(p, {
				name: "Workflow email step",
				template_id: "template-email-test",
				enabled: false,
				inputs_schema: [],
				inputs: {},
				hog: "let res := sendEmail(inputs.email)",
			});
			const response = await patch(p, fn.id, { hog });
			expect(response.status, JSON.stringify(response.body)).toBe(expected);
		},
	);

	it.each([
		// The carve-out must never yield a function that runs: the hidden-template rule refuses a
		// save leaving it enabled, and an existing function's type cannot change.
		["enable_blocked", { enabled: true }, "enabled"],
		["retype_blocked", { type: "transformation" }, "type"],
	])("test_template_carve_out_cannot_yield_a_runnable_function_%s", async (_name, change, attr) => {
		const p = await project();
		const fn = await stored(p, {
			name: "Workflow email step",
			template_id: "template-email-test",
			enabled: false,
			inputs_schema: [],
			inputs: {},
			hog: "let res := sendEmail(inputs.email)",
		});
		const response = await patch(p, fn.id, {
			...change,
			hog: "let res := sendEmail(inputs.email)",
		});
		expect(response.status, JSON.stringify(response.body)).toBe(400);
		expect(response.body.attr).toBe(attr);
	});

	it.each([
		// Filters that no longer compile must not trap the function: disabling or deleting it stays
		// possible, while any save that leaves it enabled is still rejected.
		["disable_allowed", true, { enabled: false }, 200],
		["delete_allowed", true, { deleted: true }, 200],
		["edit_while_disabled_allowed", false, { name: "renamed" }, 200],
		["enable_blocked", false, { enabled: true }, 400],
		["edit_while_enabled_blocked", true, { name: "renamed" }, 400],
	])(
		"test_uncompilable_filters_only_block_saves_that_leave_function_enabled_%s",
		async (_name, initialEnabled, change, expected) => {
			const p = await project();
			const cohort = await testUsersCohort(p);
			const fn = await stored(p, {
				name: "Destination with stale filters",
				enabled: initialEnabled,
				inputs_schema: [],
				inputs: {},
				hog: "return event",
				filters: { filter_test_accounts: true },
			});
			// Static only after the save: a save leaving the function enabled and uncompilable is refused.
			p.flags.madeStatic.add(cohort);
			const response = await patch(p, fn.id, change);
			expect(response.status, JSON.stringify(response.body)).toBe(expected);
			if (expected === 400) expect(response.body.detail).toContain("static cohort");
		},
	);

	it("test_a_new_runtime_stamp_alone_is_not_a_content_change", () => {
		// A re-save against a newer runtime rewrites every stamp. That must not version the function.
		const stamped = {
			filters: { events: [{ id: "$pageview" }], bytecode: ["_H", 1], bytecode_contract: "new" },
			inputs: {
				url: { value: "https://example.com", bytecode: ["_H", 1], bytecode_contract: "new" },
			},
			mappings: [
				{
					filters: { bytecode_contract: "new" },
					inputs: { k: { value: 1, bytecode_contract: "new" } },
				},
			],
		};
		const unstamped = {
			filters: { events: [{ id: "$pageview" }], bytecode: ["_H", 1] },
			inputs: { url: { value: "https://example.com", bytecode: ["_H", 1] } },
			mappings: [{ filters: {}, inputs: { k: { value: 1 } } }],
		};
		// PostHog compares the fields given; here every field a function has, the rest alike.
		const content = (fields: Json) =>
			comparableContent({
				hog: "",
				inputs_schema: [],
				masking: null,
				...fields,
			} as unknown as Parameters<typeof comparableContent>[0]);
		expect(content(stamped)).toBe(content(unstamped));
	});

	it("test_kept_bytecode_keeps_the_contract_it_was_compiled_against", async () => {
		// When a save cannot recompile the filters, the model keeps the last working bytecode. The
		// stamp has to stay with that bytecode, or the runtime would read old code as freshly compiled.
		const p = await project();
		const fn = await stored(p, {
			name: "Destination",
			enabled: true,
			inputs_schema: [],
			inputs: {},
			hog: "return event",
			filters: { filter_test_accounts: true },
		});
		const older = { ...fn.filters, bytecode_contract: "older" };
		await p.flags.changeProjectSettings(
			{ test_account_filters: [{ type: "hogql", key: "$virt_is_bot = false" }] },
			p.clock.now,
		);

		// `fn.save()`: the model's compile of the filters as stored (`HogFunction._compile_filters`).
		const { filters } = compileStoredFilters(older, await filterContextOf(p.flags), older);

		expect(filters.bytecode).toEqual(fn.filters.bytecode);
		expect(filters.bytecode_error).toContain("$virt_is_bot");
		expect(filters.bytecode_contract).toBe("older");
	});

	it("test_uncompilable_filters_disable_with_string_boolean_value", async () => {
		// A client may send the boolean as a JSON string ("false"); it is read as one, not by truth.
		const p = await project();
		const cohort = await testUsersCohort(p);
		const fn = await stored(p, {
			name: "Destination with stale filters",
			enabled: true,
			inputs_schema: [],
			inputs: {},
			hog: "return event",
			filters: { filter_test_accounts: true },
		});
		p.flags.madeStatic.add(cohort);
		const response = await patch(p, fn.id, { enabled: "false" });
		expect(response.status, JSON.stringify(response.body)).toBe(200);
		expect((await kept(p, fn.id)).enabled).toBe(false);
	});

	it("test_create_hog_function", async () => {
		const p = await project();
		const response = await post(p, {
			type: "destination",
			name: "Fetch URL",
			description: "Test description",
			hog: "fetch(inputs.url);",
			inputs: {},
		});
		expect(response.status, JSON.stringify(response.body)).toBe(201);
		expect(response.body.created_by).toBe("admin");
		// Plovent's own field beside PostHog's: no delivery limits unless set.
		const { delivery_limits, ...posthogs } = response.body as Record<string, unknown>;
		expect(delivery_limits).toBeNull();
		expect(posthogs).toEqual({
			id: expect.any(String),
			type: "destination",
			name: "Fetch URL",
			description: "Test description",
			created_at: expect.any(String),
			created_by: "admin",
			updated_at: expect.any(String),
			enabled: false,
			hog: "fetch(inputs.url);",
			bytecode: ["_H", HOGQL_BYTECODE_VERSION, 32, "url", 32, "inputs", 1, 2, 2, "fetch", 1, 35],
			transpiled: null,
			inputs_schema: [],
			inputs: {},
			filters: {
				source: "events",
				bytecode: ["_H", HOGQL_BYTECODE_VERSION, 29],
				bytecode_contract: RUNTIME_CONTRACT,
			},
			icon_url: null,
			template: null,
			masking: null,
			mappings: null,
			status: { state: 0, tokens: 0 },
			execution_order: null,
			batch_export_id: null,
			version: 1,
			draft: null,
			draft_updated_at: null,
		});
	});

	it("test_creates_with_template_id", async () => {
		const p = await project();
		const response = await post(p, {
			name: "Fetch URL",
			description: "Test description",
			hog: "fetch(inputs.url);",
			inputs: { url: { value: "https://example.com" } },
			template_id: "template-webhook",
			type: "destination",
		});
		expect(response.status, JSON.stringify(response.body)).toBe(201);

		expect(response.body.hog).toBe("fetch(inputs.url);");
		expect(response.body.template).toEqual({
			type: "destination",
			free: false,
			name: webhook().name,
			description: webhook().description,
			id: "template-webhook",
			status: "stable",
			icon_url: webhook().icon_url,
			category: webhook().category,
			code_language: "hog",
			inputs_schema: webhook().inputs_schema,
			code: webhook().code.trim(),
			filters: null,
			masking: null,
			mapping_templates: null,
		});
	});

	it("test_creates_with_template_values_if_not_provided", async () => {
		const p = await project();
		const payload: Json = { template_id: "template-webhook", type: "destination" };
		let response = await post(p, payload);
		expect(response.status, JSON.stringify(response.body)).toBe(400);
		expect(response.body).toEqual({
			attr: "inputs.url",
			code: "invalid_input",
			detail: "This field is required.",
			type: "validation_error",
		});

		payload.inputs = { url: { value: "https://example.com" } };

		response = await post(p, payload);
		expect(response.status, JSON.stringify(response.body)).toBe(201);
		expect(response.body.hog).toBe(webhook().code.trim());
		// The template's schema with the serializer's defaults, which PostHog's mock spells out.
		expect(response.body.inputs_schema).toEqual(
			webhook().inputs_schema.map((item) => ({
				required: false,
				secret: false,
				hidden: false,
				...item,
			})),
		);
		expect(response.body.name).toBe(webhook().name);
		expect(response.body.description).toBe(webhook().description);
		expect(response.body.icon_url).toBe(webhook().icon_url);
	});

	it("test_deletes_via_update", async () => {
		const p = await project();
		const response = await post(p, { ...p.example, name: "Fetch URL" });
		expect(response.status, JSON.stringify(response.body)).toBe(201);
		const id = response.body.id;

		let listResponse = await list(p);
		expect(listResponse.status, JSON.stringify(listResponse.body)).toBe(200);
		expect(ids(listResponse)).toContain(id);

		const deleted = await patch(p, id, { deleted: true });
		expect(deleted.status, JSON.stringify(deleted.body)).toBe(200);

		listResponse = await list(p);
		expect(listResponse.status, JSON.stringify(listResponse.body)).toBe(200);
		expect(ids(listResponse)).not.toContain(id);
	});

	it("test_can_undelete_hog_function", async () => {
		const p = await project();
		const id = (await post(p, { ...p.example })).body.id;

		let response = await patch(p, id, { deleted: true });
		expect(response.status, JSON.stringify(response.body)).toBe(200);
		expect((await get(p, id)).status).toBe(404);

		response = await patch(p, id, { deleted: false });
		expect(response.status, JSON.stringify(response.body)).toBe(200);
		expect((await get(p, id)).status).toBe(200);
	});

	it("test_inputs_required", async () => {
		const p = await project();
		const payload = {
			name: "Fetch URL",
			hog: "fetch(inputs.url);",
			inputs_schema: [{ key: "url", type: "string", label: "Webhook URL", required: true }],
			type: "destination",
		};
		const res = await post(p, { ...payload });
		expect(res.status, JSON.stringify(res.body)).toBe(400);
		expect(res.body).toEqual({
			type: "validation_error",
			code: "invalid_input",
			detail: "This field is required.",
			attr: "inputs.url",
		});
	});

	it("test_validation_error_on_invalid_type", async () => {
		const p = await project();
		const payload = {
			name: "Fetch URL",
			hog: "fetch(inputs.url);",
			inputs_schema: [{ key: "url", type: "string", label: "Webhook URL", required: true }],
			type: "invalid_type",
		};
		const res = await post(p, { ...payload });
		expect(res.status, JSON.stringify(res.body)).toBe(400);
		expect(res.body).toEqual({
			type: "validation_error",
			code: "invalid_choice",
			detail: '"invalid_type" is not a valid choice.',
			attr: "type",
		});
	});

	it("test_inputs_mismatch_type", async () => {
		const p = await project();
		const payload = {
			name: "Fetch URL",
			hog: "fetch(inputs.url);",
			inputs_schema: [
				{ key: "string", type: "string" },
				{ key: "dictionary", type: "dictionary" },
				{ key: "boolean", type: "boolean" },
			],
			type: "destination",
		};
		const badInputs: Record<string, [unknown, string]> = {
			string: [123, "Value must be a string."],
			dictionary: [123, "Value must be a dictionary."],
			boolean: [123, "Value must be a boolean or a template string."],
		};
		for (const [key, [value, expectedDetail]] of Object.entries(badInputs)) {
			const res = await post(p, { ...payload, inputs: { [key]: { value } } });
			expect(res.body, `Did not get error for ${key}`).toEqual({
				type: "validation_error",
				code: "invalid_input",
				detail: expectedDetail,
				attr: `inputs.${key}`,
			});
			expect(res.status).toBe(400);
		}
	});

	it("test_validates_input_schema", async () => {
		const p = await project();
		const payload = {
			name: "Fetch URL",
			hog: "fetch(inputs.url);",
			inputs_schema: [{ key: "not-a-key", type: "not-valid", label: "Webhook URL" }],
			type: "destination",
		};
		const res = await post(p, { ...payload });
		expect(res.status).toBe(400);
		expect(res.body).toEqual({
			type: "validation_error",
			code: "invalid_choice",
			detail: '"not-valid" is not a valid choice.',
			attr: "inputs_schema[0].type",
		});
	});

	it("test_secret_inputs_not_returned", async () => {
		const p = await project();
		const payload = {
			name: "Fetch URL",
			hog: "fetch(inputs.url);",
			inputs_schema: [
				{ key: "url", type: "string", label: "Webhook URL", secret: true, required: true },
			],
			inputs: { url: { value: "I AM SECRET" } },
			type: "destination",
		};
		const expectation = { url: { secret: true } };
		let res = await post(p, { ...payload });
		expect(res.status, JSON.stringify(res.body)).toBe(201);
		expect(res.body.inputs).toEqual(expectation);
		res = await get(p, res.body.id);
		expect(res.body.inputs).toEqual(expectation);

		// Finally check the store has the real value, sealed.
		const fn = await kept(p, res.body.id);
		expect(fn.inputs).toEqual({});
		expect(fn.encrypted_inputs).not.toContain("I AM SECRET");
		expect(await p.box.open(String(fn.encrypted_inputs), fn.id)).toEqual({
			url: {
				bytecode: ["_H", 1, 32, "I AM SECRET"],
				bytecode_contract: RUNTIME_CONTRACT,
				value: "I AM SECRET",
				order: 0,
			},
		});
	});

	it("test_secret_inputs_not_updated_if_not_changed", async () => {
		const p = await project();
		const payload = {
			type: "destination",
			name: "Fetch URL",
			hog: "fetch(inputs.url);",
			inputs_schema: [
				{ key: "secret1", type: "string", label: "Secret 1", secret: true, required: true },
				{ key: "secret2", type: "string", label: "Secret 2", secret: true, required: false },
			],
			inputs: { secret1: { value: "I AM SECRET" } },
		};
		let res = await post(p, { ...payload });
		expect(res.body.inputs, JSON.stringify(res.body)).toEqual({ secret1: { secret: true } });
		res = await patch(p, res.body.id, {
			inputs: { secret1: { secret: true }, secret2: { value: "I AM ALSO SECRET" } },
		});
		expect(res.body.inputs, JSON.stringify(res.body)).toEqual({
			secret1: { secret: true },
			secret2: { secret: true },
		});

		// Finally check the store has the real values.
		const fn = await kept(p, res.body.id);
		const secrets = await p.box.open(String(fn.encrypted_inputs), fn.id);
		expect(secrets.secret1?.value).toBe("I AM SECRET");
		expect(secrets.secret2?.value).toBe("I AM ALSO SECRET");
	});

	it("test_secret_inputs_updated_if_changed", async () => {
		const p = await project();
		const payload = {
			type: "destination",
			name: "Fetch URL",
			hog: "fetch(inputs.url);",
			inputs_schema: [
				{ key: "secret1", type: "string", label: "Secret 1", secret: true, required: true },
				{ key: "secret2", type: "string", label: "Secret 2", secret: true, required: false },
			],
			inputs: { secret1: { value: "I AM SECRET" } },
		};
		let res = await post(p, { ...payload });
		expect(res.body.inputs, JSON.stringify(res.body)).toEqual({ secret1: { secret: true } });
		res = await patch(p, res.body.id, {
			inputs: { secret1: { value: "I AM CHANGED" }, secret2: { value: "I AM ALSO SECRET" } },
		});
		expect(res.body.inputs, JSON.stringify(res.body)).toEqual({
			secret1: { secret: true },
			secret2: { secret: true },
		});

		// Finally check the store has the real values.
		const fn = await kept(p, res.body.id);
		const secrets = await p.box.open(String(fn.encrypted_inputs), fn.id);
		expect(secrets.secret1?.value).toBe("I AM CHANGED");
		expect(secrets.secret2?.value).toBe("I AM ALSO SECRET");
	});

	it("test_generates_hog_bytecode", async () => {
		const p = await project();
		const response = await post(p, {
			...p.example,
			hog: "let i := 0;\nwhile(i < 3) {\n  i := i + 1;\n  fetch(inputs.url, {\n    'headers': {\n      'x-count': f'{i}'\n    },\n    'body': inputs.payload,\n    'method': inputs.method\n  });\n}",
		});
		expect(response.body.bytecode, JSON.stringify(response.body)).toEqual(
			JSON.parse(
				`["_H", ${HOGQL_BYTECODE_VERSION}, 33, 0, 33, 3, 36, 0, 15, 40, 45, 33, 1, 36, 0, 6, 37, 0, 32, "url", 32, "inputs", 1, 2, 32, "headers", 32, "x-count", 36, 0, 42, 1, 32, "body", 32, "payload", 32, "inputs", 1, 2, 32, "method", 32, "method", 32, "inputs", 1, 2, 42, 3, 2, "fetch", 2, 35, 39, -52, 35]`,
			),
		);
	});

	it("test_generates_inputs_bytecode", async () => {
		const p = await project();
		const response = await post(p, p.example);
		expect(response.status, JSON.stringify(response.body)).toBe(201);
		expect(response.body.inputs).toEqual({
			url: {
				value: "http://localhost:2080/0e02d917-563f-4050-9725-aad881b69937",
				bytecode: [
					"_H",
					HOGQL_BYTECODE_VERSION,
					32,
					"http://localhost:2080/0e02d917-563f-4050-9725-aad881b69937",
				],
				bytecode_contract: RUNTIME_CONTRACT,
				order: 0,
			},
			payload: {
				value: {
					event: "{event}",
					groups: "{groups}",
					nested: { foo: "{event.url}" },
					person: "{person}",
					event_url: "{f'{event.url}-test'}",
				},
				order: 1,
				bytecode: {
					event: ["_H", HOGQL_BYTECODE_VERSION, 32, "event", 1, 1],
					groups: ["_H", HOGQL_BYTECODE_VERSION, 32, "groups", 1, 1],
					nested: { foo: ["_H", HOGQL_BYTECODE_VERSION, 32, "url", 32, "event", 1, 2] },
					person: ["_H", HOGQL_BYTECODE_VERSION, 32, "person", 1, 1],
					event_url: [
						"_H",
						HOGQL_BYTECODE_VERSION,
						32,
						"url",
						32,
						"event",
						1,
						2,
						32,
						"-test",
						2,
						"concat",
						2,
					],
				},
				bytecode_contract: RUNTIME_CONTRACT,
			},
			method: { value: "POST", order: 2 },
			headers: {
				value: { version: "v={event.properties.$lib_version}" },
				bytecode: {
					version: [
						"_H",
						HOGQL_BYTECODE_VERSION,
						32,
						"v=",
						32,
						"$lib_version",
						32,
						"properties",
						32,
						"event",
						1,
						3,
						2,
						"concat",
						2,
					],
				},
				bytecode_contract: RUNTIME_CONTRACT,
				order: 3,
			},
		});
	});

	it("test_generates_filters_bytecode", async () => {
		const p = await project();
		const actionId = await action(p, "test action", [
			{ event: "$pageview", url: "docs", url_matching: "contains" },
		]);
		await p.flags.changeProjectSettings(
			{
				test_account_filters: [
					{ key: "email", value: "@posthog.com", operator: "not_icontains", type: "person" },
				],
			},
			p.clock.now,
		);
		const response = await post(p, {
			...p.example,
			filters: {
				events: [{ id: "$pageview", name: "$pageview", type: "events", order: 0 }],
				actions: [{ id: `${actionId}`, name: "Test Action", type: "actions", order: 1 }],
				filter_test_accounts: true,
			},
		});
		expect(response.status, JSON.stringify(response.body)).toBe(201);

		expect(response.body.filters).toEqual({
			source: "events",
			events: [{ id: "$pageview", name: "$pageview", type: "events", order: 0 }],
			actions: [{ id: `${actionId}`, name: "Test Action", type: "actions", order: 1 }],
			filter_test_accounts: true,
			bytecode: [
				"_H",
				HOGQL_BYTECODE_VERSION,
				32,
				"%@posthog.com%",
				32,
				"email",
				32,
				"properties",
				32,
				"person",
				1,
				3,
				2,
				"toString",
				1,
				20,
				32,
				"$pageview",
				32,
				"event",
				1,
				1,
				11,
				32,
				"$pageview",
				32,
				"event",
				1,
				1,
				11,
				32,
				"%docs%",
				32,
				"$current_url",
				32,
				"properties",
				1,
				2,
				17,
				3,
				2,
				4,
				2,
				3,
				2,
			],
			bytecode_contract: RUNTIME_CONTRACT,
		});
	});

	it("test_saves_masking_config", async () => {
		const p = await project();
		const response = await post(p, {
			...p.example,
			masking: { ttl: 60, threshold: 20, hash: "{person.properties.email}" },
		});
		expect(response.status, JSON.stringify(response.body)).toBe(201);
		expect(response.body.masking).toEqual({
			ttl: 60,
			threshold: 20,
			hash: "{person.properties.email}",
			bytecode: ["_H", HOGQL_BYTECODE_VERSION, 32, "email", 32, "properties", 32, "person", 1, 3],
		});
	});

	it("test_loads_status_when_enabled_and_available", async () => {
		const p = await project();
		vi.spyOn(p.object, "statuses").mockImplementation(async (wanted) =>
			Object.fromEntries(wanted.map((id) => [id, { state: WatcherState.healthy, tokens: 0 }])),
		);

		let response = await post(p, p.example);
		expect(response.status, JSON.stringify(response.body)).toBe(201);

		response = await get(p, response.body.id);
		expect(response.body.status).toEqual({ state: 1, tokens: 0 });
	});

	it("test_does_not_crash_when_status_not_available", async () => {
		const p = await project();
		// The object answering nothing at all.
		vi.spyOn(p.object, "statuses").mockRejectedValue(new Error("oh no"));

		let response = await post(p, p.example);
		expect(response.status, JSON.stringify(response.body)).toBe(201);
		response = await get(p, response.body.id);
		expect(response.body.status).toEqual({ state: 0, tokens: 0 });
	});

	it("test_patches_status_on_enabled_update", async () => {
		const p = await project();
		vi.spyOn(p.object, "statuses").mockImplementation(async (wanted) =>
			Object.fromEntries(wanted.map((id) => [id, { state: WatcherState.disabled, tokens: 0 }])),
		);
		const patched = vi.spyOn(p.object, "setStatus");

		const response = await post(p, { ...p.example, name: "Fetch URL" });
		const id = response.body.id;

		expect(response.body).toMatchObject({ status: { state: WatcherState.disabled } });

		await patch(p, id, { enabled: false });

		expect(patched).toHaveBeenCalledTimes(0);

		await patch(p, id, { enabled: true });

		expect(patched).toHaveBeenCalledTimes(1);
		// PostHog's plugin server is asked for `{"state": 2}`: degraded.
		expect(patched).toHaveBeenCalledWith(id, WatcherState.degraded);
	});

	it("test_list_with_filters_filter", async () => {
		const p = await project();
		const action1 = await action(p, "test action", [
			{ event: "$pageview", url: "docs", url_matching: "contains" },
		]);
		const action2 = await action(p, "test action 2", [
			{ event: "$pageview", url: "docs", url_matching: "contains" },
		]);
		await p.flags.changeProjectSettings(
			{
				test_account_filters: [
					{ key: "email", value: "@posthog.com", operator: "not_icontains", type: "person" },
				],
			},
			p.clock.now,
		);
		const response = await post(p, {
			...p.example,
			filters: {
				events: [{ id: "$pageview", name: "$pageview", type: "events", order: 0 }],
				actions: [
					{ id: `${action1}`, name: "Test Action", type: "actions", order: 1 },
					{ id: `${action2}`, name: "Test Action 2", type: "actions", order: 1 },
				],
				filter_test_accounts: true,
			},
		});
		expect(response.status, JSON.stringify(response.body)).toBe(201);

		const withFilters = (filters: unknown) =>
			list(p, `?filters=${encodeURIComponent(JSON.stringify(filters))}`);

		expect(listed(await withFilters({ filter_test_accounts: true }))).toHaveLength(1);
		expect(listed(await withFilters({ filter_test_accounts: false }))).toHaveLength(0);
		expect(listed(await withFilters({ actions: [{ id: "other" }] }))).toHaveLength(0);
		expect(listed(await withFilters({ actions: [{ id: `${action1}` }] }))).toHaveLength(1);
		expect(listed(await withFilters({ actions: [{ id: `${action2}` }] }))).toHaveLength(1);
	});

	it("test_list_with_filter_groups_filter", async () => {
		const p = await project();
		const action1 = await action(p, "test action", [
			{ event: "$pageview", url: "docs", url_matching: "contains" },
		]);

		let response = await post(p, {
			...p.example,
			filters: { events: [{ id: "$pageview", name: "$pageview", type: "events", order: 0 }] },
		});
		const hogFunctionId1 = response.body.id;
		expect(response.status, JSON.stringify(response.body)).toBe(201);
		response = await post(p, {
			...p.example,
			filters: {
				actions: [{ id: `${action1}`, name: "Test Action", type: "actions", order: 1 }],
			},
		});
		const hogFunctionId2 = response.body.id;
		expect(response.status, JSON.stringify(response.body)).toBe(201);

		const withGroups = (groups: unknown) =>
			list(p, `?filter_groups=${encodeURIComponent(JSON.stringify(groups))}`);

		response = await withGroups([{ events: [{ id: "$pageview", type: "events" }] }]);
		expect(ids(response)).toEqual([hogFunctionId1]);

		response = await withGroups([{ actions: [{ id: `${action1}`, type: "actions" }] }]);
		expect(ids(response)).toEqual([hogFunctionId2]);

		response = await withGroups([
			{ actions: [{ id: `${action1}`, type: "actions" }] },
			{ events: [{ id: "$pageview", type: "events" }] },
		]);
		expect(listed(response)).toHaveLength(2);
	});

	it("test_list_with_type_filter", async () => {
		// PostHog's test lists a transformation beside the destination; Plovent refuses one (here
		// at its template, which it does not ship: a template is read before the type, as PostHog reads it).
		const p = await project();
		const responseDestination = await post(p, {
			...p.example,
			filters: { events: [{ id: "$pageview", name: "$pageview", type: "events", order: 0 }] },
		});
		const destinationId = responseDestination.body.id;

		const responseTransform = await post(p, {
			name: "HogTransform",
			hog: "return event",
			type: "transformation",
			template_id: "template-geoip",
			enabled: true,
		});
		expect(responseTransform.status, JSON.stringify(responseTransform.body)).toBe(400);

		expect(ids(await list(p))).toEqual([destinationId]);
		expect(ids(await list(p, "?type=destination"))).toEqual([destinationId]);
		expect(ids(await list(p, "?type=transformation"))).toEqual([]);
		expect(ids(await list(p, "?type=destination,site_app"))).toEqual([destinationId]);
		expect(ids(await list(p, "?type=destination,transformation"))).toEqual([destinationId]);
	});

	it("test_list_with_enabled_filter", async () => {
		// A disabled destination where PostHog's test makes a disabled transformation.
		const p = await project();
		const responseDestination = await post(p, {
			...p.example,
			filters: { events: [{ id: "$pageview", name: "$pageview", type: "events", order: 0 }] },
		});
		const destinationId = responseDestination.body.id;

		const responseDisabled = await post(p, {
			name: "HogTransform",
			hog: "return event",
			type: "destination",
			enabled: false,
		});
		const disabledId = responseDisabled.body.id;

		expect(listed(await list(p))).toHaveLength(2);
		expect(ids(await list(p, "?enabled=true"))).toEqual([destinationId]);
		expect(ids(await list(p, "?enabled=false"))).toEqual([disabledId]);
		// Not a boolean Django reads: no filter.
		expect(listed(await list(p, "?enabled=true,false"))).toHaveLength(2);
	});

	it("test_cannot_modify_type_of_existing_hog_function", async () => {
		const p = await project();
		let response = await post(p, p.example);
		expect(response.status, JSON.stringify(response.body)).toBe(201);

		response = await patch(p, response.body.id, { type: "site_app" });
		expect(response.status, JSON.stringify(response.body)).toBe(400);
		expect(response.body).toEqual({
			attr: "type",
			detail: "Cannot modify the type of an existing function",
			code: "invalid_input",
			type: "validation_error",
		});
	});

	it("test_cannot_create_warehouse_source_webhook_via_api", async () => {
		const p = await project();
		const response = await post(p, { ...p.example, type: "warehouse_source_webhook" });
		expect(response.status, JSON.stringify(response.body)).toBe(400);
		expect(response.body).toEqual({
			attr: "type",
			detail: "Cannot create or modify warehouse source webhook functions via this API.",
			code: "invalid_input",
			type: "validation_error",
		});
	});

	it("test_cannot_update_to_warehouse_source_webhook_via_api", async () => {
		const p = await project();
		let response = await post(p, p.example);
		expect(response.status, JSON.stringify(response.body)).toBe(201);

		response = await patch(p, response.body.id, { type: "warehouse_source_webhook" });
		expect(response.status, JSON.stringify(response.body)).toBe(400);
		expect(response.body).toEqual({
			attr: "type",
			detail: "Cannot create or modify warehouse source webhook functions via this API.",
			code: "invalid_input",
			type: "validation_error",
		});
	});

	it("test_cannot_create_legacy_destination_via_api", async () => {
		const p = await project();
		const response = await post(p, { ...p.example, type: "legacy_destination" });
		expect(response.status, JSON.stringify(response.body)).toBe(400);
		expect(response.body).toEqual({
			attr: "type",
			detail: "Cannot create legacy destination functions via this API.",
			code: "invalid_input",
			type: "validation_error",
		});
	});

	it("test_transpiled_field_not_populated_for_other_types", async () => {
		const p = await project();
		const response = await post(p, p.example);
		expect(response.status, JSON.stringify(response.body)).toBe(201);
		expect(response.body.bytecode).not.toBeNull();
		expect(response.body.transpiled).toBeNull();
	});

	it("test_validates_mappings", async () => {
		// A site destination in PostHog's test; its mappings are checked as a destination's are.
		const p = await project();
		const payload = {
			name: "TypeScript Destination Function",
			hog: "export function onLoad() { console.log(inputs.message); }",
			type: "destination",
			mappings: [
				{
					inputs: { message: { value: "Hello, TypeScript {arrayMap(a -> a, [1, 2, 3])}!" } },
					inputs_schema: [
						{ key: "message", type: "string", label: "Message", required: true },
						{ key: "required_field", type: "string", label: "Required", required: true },
					],
				},
			],
		};
		const response = await post(p, payload);
		expect(response.status, JSON.stringify(response.body)).toBe(400);
		expect(response.body).toEqual({
			type: "validation_error",
			code: "invalid_input",
			detail: "This field is required.",
			attr: "mappings[0].inputs.required_field",
		});
	});

	it("test_compiles_valid_mappings", async () => {
		const p = await project();
		const payload = {
			name: "TypeScript Destination Function",
			hog: "print(inputs.message)",
			type: "destination",
			mappings: [
				{
					inputs: { message: { value: "Hello, {arrayMap(a -> a, [1, 2, 3])}!" } },
					inputs_schema: [{ key: "message", type: "string", label: "Message", required: true }],
					filters: {
						events: [{ id: "$pageview", name: "$pageview", type: "events", order: 0 }],
						filter_test_accounts: true,
					},
				},
			],
		};
		const response = await post(p, payload);
		expect(response.status, JSON.stringify(response.body)).toBe(201);
		expect(response.body.mappings).toEqual([
			{
				inputs_schema: [
					{
						type: "string",
						key: "message",
						label: "Message",
						required: true,
						secret: false,
						hidden: false,
					},
				],
				inputs: {
					message: {
						value: "Hello, {arrayMap(a -> a, [1, 2, 3])}!",
						bytecode: [
							"_H",
							1,
							32,
							"Hello, ",
							52,
							"lambda",
							1,
							0,
							3,
							36,
							0,
							38,
							53,
							0,
							33,
							1,
							33,
							2,
							33,
							3,
							43,
							3,
							2,
							"arrayMap",
							2,
							32,
							"!",
							2,
							"concat",
							3,
						],
						bytecode_contract: RUNTIME_CONTRACT,
						order: 0,
					},
				},
				filters: {
					source: "events",
					events: [{ id: "$pageview", name: "$pageview", type: "events", order: 0 }],
					bytecode: [
						"_H",
						1,
						32,
						"%@posthog.com%",
						32,
						"email",
						32,
						"properties",
						32,
						"person",
						1,
						3,
						2,
						"toString",
						1,
						20,
						32,
						"$pageview",
						32,
						"event",
						1,
						1,
						11,
						3,
						2,
					],
					bytecode_contract: RUNTIME_CONTRACT,
					filter_test_accounts: true,
				},
			},
		]);
	});

	it("test_list_hog_functions_ordered_by_execution_order_and_updated_at", async () => {
		// Every function made at the same instant: the clock does not move.
		const p = await project();
		for (const [name, order] of [
			["Function 1", 1],
			["Function 2", 1], // The same execution_order as Function 1
			["Function 3", 2],
			["Function 4", null], // No execution order
		] as const) {
			const made = await post(p, { ...p.example, name, execution_order: order });
			expect(made.status, JSON.stringify(made.body)).toBe(201);
		}

		const response = await list(p);
		expect(response.status).toBe(200);

		// Execution order first, nulls last; then the order they were made in.
		expect(names(response)).toEqual(["Function 1", "Function 2", "Function 3", "Function 4"]);
	});

	it("test_can_call_a_test_invocation", async () => {
		// PostHog hands the checked configuration to its worker, mocked; here it runs, `fetch` mocked.
		const p = await project();
		const response = await p.call("POST", "/v0/hog_functions/new/invocations", {
			configuration: { ...p.example },
			globals: {
				event: {
					uuid: "e1",
					event: "$pageview",
					distinct_id: "d",
					properties: { $lib_version: "1.0.0" },
					elements_chain: "",
					timestamp: "2026-10-01T00:00:00Z",
					url: "https://plovent.example/events/e1",
				},
				person: {
					id: "p1",
					properties: { email: "max@example.com" },
					name: "max@example.com",
					url: "https://plovent.example/persons/p1",
				},
				groups: {},
			},
		});

		expect(response.status, JSON.stringify(response.body)).toBe(200);
		expect(response.body).toMatchObject({ status: "success", errors: [] });
		// The configuration was checked as a destination's, its inputs compiled: the URL is the input's.
		const logged = (response.body.logs as Json[]).map((log) => log.message);
		expect(logged).toContain("Async function 'fetch' was mocked with arguments:");
		expect(
			logged.some((message) =>
				String(message).startsWith(
					"fetch('http://localhost:2080/0e02d917-563f-4050-9725-aad881b69937', ",
				),
			),
		).toBe(true);
		expect(p.fetched).toEqual([]);
	});

	it("test_test_invocation_rejects_a_posthog_connection_input", async () => {
		// Plovent keeps no integrations: an integration input is refused whatever it names.
		const p = await project();
		const response = await p.call("POST", "/v0/hog_functions/new/invocations", {
			configuration: {
				...p.example,
				inputs_schema: [
					...p.example.inputs_schema,
					{ key: "connection", type: "integration", integration: "slack" },
				],
				inputs: { ...p.example.inputs, connection: { value: 1 } },
			},
		});

		expect(response.status, JSON.stringify(response.body)).toBe(400);
		expect(response.body).toEqual({
			type: "validation_error",
			code: "invalid_input",
			detail: "Integrations are not supported yet.",
			attr: "configuration.inputs.connection",
		});
	});

	it("test_failed_test_invocation_relays_the_worker_error_error_string", async () => {
		// PostHog's worker refuses an invocation without an event, and its API relays the error as
		// `{"status": "error", "errors": ["Missing event"]}`; here the refusal is this API's.
		const p = await project();
		const response = await p.call("POST", "/v0/hog_functions/new/invocations", {
			configuration: { ...p.example },
		});
		expect(response.status, JSON.stringify(response.body)).toBe(400);
		expect(response.body).toEqual({
			type: "validation_error",
			code: "invalid_input",
			detail: "Missing event",
			attr: "globals",
		});
	});

	it.each([
		[
			"exact match wins over partial matches",
			["Ad Sales", "Email Sales", "Sales", "Sales Funnel", "Weekly Sales", "Unrelated"],
			"Sales",
			"Sales",
			["Unrelated"],
		],
		[
			"typo / transposition still matches via trigram",
			["Slack notification", "Unrelated"],
			"slcak",
			"Slack notification",
			["Unrelated"],
		],
		[
			"prefix-as-you-type",
			["Marketing webhook", "Engineering metrics"],
			"Marke",
			"Marketing webhook",
			["Engineering metrics"],
		],
		[
			"case-insensitive: lower",
			["Revenue webhook", "Engineering metrics"],
			"revenue",
			"Revenue webhook",
			["Engineering metrics"],
		],
		[
			"case-insensitive: upper",
			["Revenue webhook", "Engineering metrics"],
			"REVENUE",
			"Revenue webhook",
			["Engineering metrics"],
		],
	])(
		"test_list_filter_by_search_relevance_%s",
		async (_name, functionNames, search, expectedFirst, excluded) => {
			const p = await project();
			for (const name of functionNames) await stored(p, { name, hog: "return event" });

			const response = await list(p, `?search=${encodeURIComponent(search)}`);
			expect(response.status).toBe(200);
			const resultNames = names(response);

			expect(resultNames.length, `expected at least one match for ${search}`).toBeGreaterThan(0);
			expect(resultNames[0]).toBe(expectedFirst);
			for (const name of excluded) expect(resultNames).not.toContain(name);
		},
	);

	it("test_list_filter_by_search_matches_description_with_lower_rank_than_name", async () => {
		const p = await project();
		const nameMatch = await stored(p, { name: "revenue", hog: "return event" });
		const descriptionMatch = await stored(p, {
			name: "Q4 review",
			description: "Quarterly revenue webhook",
			hog: "return event",
		});
		await stored(p, { name: "Unrelated", hog: "return event" });

		const response = await list(p, "?search=revenue");
		expect(response.status).toBe(200);

		expect(ids(response).slice(0, 2)).toEqual([nameMatch.id, descriptionMatch.id]);
		expect(names(response)).not.toContain("Unrelated");
	});

	it.each([
		["whitespace-only", "   "],
		["empty", ""],
	])("test_list_filter_by_search_blank_returns_all_%s", async (_name, search) => {
		const p = await project();
		const a = await stored(p, { name: "Alpha", hog: "return event" });
		const b = await stored(p, { name: "Beta", hog: "return event" });

		const response = await list(p, `?search=${encodeURIComponent(search)}`);
		expect(response.status).toBe(200);
		expect(ids(response)).toEqual(expect.arrayContaining([a.id, b.id]));
	});

	it.each([
		["plain symbols", "&|!"],
		["sql-injection-shaped", "'; DROP TABLE--"],
	])("test_list_filter_by_search_pathological_input_does_not_500_%s", async (_name, search) => {
		const p = await project();
		await stored(p, { name: "Webhook overview", hog: "return event" });

		const response = await list(p, `?search=${encodeURIComponent(search)}`);
		expect(response.status).toBe(200);
	});

	it("test_list_filter_by_search_nul_bytes_do_not_500", async () => {
		const p = await project();
		await stored(p, { name: "Alpha", hog: "return event" });
		const response = await list(p, `?search=${encodeURIComponent("\u0000\u0000\u0000")}`);
		expect(response.status).toBe(200);
	});

	it("test_list_filter_by_search_handles_null_name_with_description_match", async () => {
		const p = await project();
		const namedMatch = await stored(p, { name: "Marketing webhook", hog: "return event" });
		const unnamedMatch = await stored(p, {
			name: null,
			description: "A marketing-focused destination",
			hog: "return event",
		});

		const response = await list(p, "?search=marketing");
		expect(response.status).toBe(200);
		const resultIds = ids(response);

		expect(resultIds).toContain(namedMatch.id);
		expect(resultIds).toContain(unnamedMatch.id);
		expect(
			resultIds.indexOf(namedMatch.id),
			"named match should rank above unnamed description match",
		).toBeLessThan(resultIds.indexOf(unnamedMatch.id));
	});

	it.each([
		["at cap (200)", 200, 200],
		["just over cap (201)", 201, 400],
		["very long (10k)", 10_000, 400],
	])("test_list_filter_by_search_enforces_length_cap_%s", async (_name, length, expectedStatus) => {
		const p = await project();
		const response = await list(p, `?search=${"a".repeat(length)}`);
		expect(response.status).toBe(expectedStatus);

		if (expectedStatus === 400) {
			expect(response.body.attr, "expected error scoped to 'search'").toBe("search");
			expect(response.body.detail).toContain("200 characters");
		}
	});

	it.each([
		["email in name", "alerts+ops@example.com", "alerts+ops@example.com"],
		[
			"uuid in name",
			"run 1b9d6bcd-bbfd-4b2d-9b5d-ab8dfbbd4bed",
			"1b9d6bcd-bbfd-4b2d-9b5d-ab8dfbbd4bed",
		],
		["dotted identifier", "com.acme.billing webhook", "com.acme.billing"],
	])(
		"test_list_filter_by_search_matches_literal_substring_below_trigram_threshold_%s",
		async (_name, functionName, search) => {
			const p = await project();
			const matching = await stored(p, { name: functionName, hog: "return event" });
			await stored(p, { name: "Totally unrelated", hog: "return event" });

			const response = await list(p, `?search=${encodeURIComponent(search)}`);
			expect(response.status).toBe(200);

			const matchTypeById = Object.fromEntries(
				listed(response).map((fn) => [fn.id, fn.search_match_type]),
			);
			// A literal substring matches, and is labelled exact, below the trigram thresholds too.
			expect(matchTypeById[matching.id]).toBe("exact");
			expect(names(response)).not.toContain("Totally unrelated");
		},
	);

	it("test_list_filter_by_search_hides_similar_matches_when_exact_matches_exist", async () => {
		const p = await project();
		for (const name of [
			"slack notification",
			"notification slack",
			"slcak metrics",
			"Engineering metrics",
		]) {
			await stored(p, { name, hog: "return event" });
		}

		const response = await list(p, "?search=slack");
		expect(response.status).toBe(200);

		const matchTypeByName = Object.fromEntries(
			listed(response).map((fn) => [fn.name, fn.search_match_type]),
		);
		// Similar matches are hidden when exact matches exist.
		expect(matchTypeByName).toEqual({
			"slack notification": "exact",
			"notification slack": "exact",
		});
	});

	it("test_list_filter_by_search_decides_match_tier_after_type_filter", async () => {
		// PostHog's test filters by type, a transformation the similar match; here by `enabled`,
		// another of the filters the tier is decided after.
		const p = await project();
		await stored(p, { name: "slack notification", hog: "return event", enabled: true });
		await stored(p, { name: "slcak transform", hog: "return event" });

		const response = await list(p, "?search=slack&enabled=false");
		expect(response.status).toBe(200);

		// An exact match the filter removed must not suppress the similar matches that survive it.
		expect(listed(response).map((fn) => [fn.name, fn.search_match_type])).toEqual([
			["slcak transform", "similar"],
		]);
	});

	it("test_list_filter_by_search_match_type_absent_without_search", async () => {
		const p = await project();
		await stored(p, { name: "Alpha", hog: "return event" });

		const response = await list(p);
		expect(response.status).toBe(200);
		const results = listed(response);

		expect(results.length).toBeGreaterThan(0);
		expect(results.every((fn) => !("search_match_type" in fn))).toBe(true);
	});

	it("test_list_filter_by_search_surfaces_match_type_on_full_serializer", async () => {
		const p = await project();
		const matching = await stored(p, { name: "alerts+ops@example.com", hog: "return event" });

		const response = await list(
			p,
			`?search=${encodeURIComponent("alerts+ops@example.com")}&full=true`,
		);
		expect(response.status).toBe(200);
		const matchTypeById = Object.fromEntries(
			listed(response).map((fn) => [fn.id, fn.search_match_type]),
		);
		// The full (`?full=true`) shape says how it matched too.
		expect(matchTypeById[matching.id]).toBe("exact");
	});

	it("test_can_update_with_null_filters", async () => {
		const p = await project();
		// First create a function with filters
		let response = await post(p, {
			name: "Test Function",
			type: "destination",
			hog: "print('hello world')",
			filters: {
				events: [{ id: "$pageview", name: "$pageview", type: "events", order: 0 }],
				filter_test_accounts: true,
			},
		});
		expect(response.status, JSON.stringify(response.body)).toBe(201);
		const functionId = response.body.id;

		// Verify filters were saved
		let fn = await kept(p, functionId);
		expect(fn.filters).not.toBeNull();
		expect(fn.filters.events).toBeDefined();
		expect(fn.filters.filter_test_accounts).toBe(true);
		expect(fn.filters.bytecode).toBeTruthy();

		// Now update the function with null filters
		response = await patch(p, functionId, { filters: null });
		expect(response.status, JSON.stringify(response.body)).toBe(200);

		// Verify filters were updated to an empty object with valid bytecode
		fn = await kept(p, functionId);
		expect(fn.filters).not.toBeNull();
		expect(fn.filters.events).toBeUndefined();
		expect(fn.filters.filter_test_accounts).toBeUndefined();
		expect(fn.filters.bytecode).toBeTruthy();

		// Also test with empty object
		response = await patch(p, functionId, { filters: {} });
		expect(response.status, JSON.stringify(response.body)).toBe(200);

		// Verify filters remain an empty object with valid bytecode
		fn = await kept(p, functionId);
		expect(fn.filters).not.toBeNull();
		expect(fn.filters.events).toBeUndefined();
		expect(fn.filters.filter_test_accounts).toBeUndefined();
		expect(fn.filters.bytecode).toBeTruthy();
	});

	it("test_destination_rejects_inputs_referencing_unavailable_globals", async () => {
		const p = await project();
		let response = await post(p, {
			...p.example,
			inputs: { ...p.example.inputs, url: { value: "https://example.com/{distinct_id}" } },
		});
		expect(response.status, JSON.stringify(response.body)).toBe(400);
		expect(response.body.attr).toBe("inputs.url");
		expect(response.body.detail).toBe(
			"Invalid template: Variable not available in inputs: distinct_id. Inputs can read event, person, " +
				"groups, project, source and inputs, and in a workflow also variables.",
		);

		response = await post(p, {
			...p.example,
			inputs: { ...p.example.inputs, url: { value: "https://example.com/{event.distinct_id}" } },
		});
		expect(response.status, JSON.stringify(response.body)).toBe(201);
	});

	it.each([
		// An input saved before this check must not trap the function: disabling or deleting it
		// stays possible, while any save that leaves it enabled is still rejected.
		["disable_allowed", true, { enabled: false }, 200],
		["delete_allowed", true, { deleted: true }, 200],
		["edit_while_disabled_allowed", false, { name: "renamed" }, 200],
		["enable_blocked", false, { enabled: true }, 400],
		["edit_while_enabled_blocked", true, { name: "renamed" }, 400],
	])(
		"test_unavailable_input_global_only_blocks_saves_that_leave_function_enabled_%s",
		async (_name, initialEnabled, change, expected) => {
			const p = await project();
			const fn = await stored(p, {
				name: "Saved before the check",
				hog: "fetch(inputs.url)",
				inputs_schema: [{ key: "url", type: "string", required: true }],
				inputs: { url: { value: "https://example.com/{distinct_id}" } },
				enabled: initialEnabled,
			});
			const response = await patch(p, fn.id, change);
			expect(response.status, JSON.stringify(response.body)).toBe(expected);
			if (expected === 400) expect(response.body.attr).toBe("inputs.url");
		},
	);

	it("test_validates_raw_hog_code_size", async () => {
		// A transformation in PostHog's test; the limit is every function's.
		const p = await project();
		// A large HOG code string that exceeds the maximum allowed size
		const largeHogCode = `return ${"x".repeat(100 * 1024 + 1000)}`;

		const response = await post(p, {
			name: "Large HOG Code Function",
			type: "destination",
			hog: largeHogCode,
		});

		expect(response.status, JSON.stringify(response.body)).toBe(400);
		expect(response.body.detail).toContain("HOG code exceeds maximum size");
		expect(response.body.detail).toContain("100KB");
	});

	it("test_validates_raw_hog_code_size_during_update", async () => {
		// A transformation in PostHog's test; the limit is every function's.
		const p = await project();
		const response = await post(p, {
			name: "Valid HOG Code Function",
			type: "destination",
			hog: "return event",
		});
		expect(response.status, JSON.stringify(response.body)).toBe(201);
		const functionId = response.body.id;

		const largeHogCode = `return ${"x".repeat(100 * 1024 + 1000)}`;

		const updateResponse = await patch(p, functionId, { hog: largeHogCode });

		expect(updateResponse.status, JSON.stringify(updateResponse.body)).toBe(400);
		expect(updateResponse.body.detail).toContain("HOG code exceeds maximum size");
		expect(updateResponse.body.detail).toContain("100KB");
	});

	it("test_hog_function_template_fk_set_on_create", async () => {
		// PostHog keys the function to the template's row; here it keeps the template's id, which
		// its `template` is read from.
		const p = await project();
		let response = await post(p, {
			name: "FK Test Function",
			hog: "return event",
			type: "destination",
			template_id: "template-fk-test",
			inputs: {},
		});
		expect(response.status, JSON.stringify(response.body)).toBe(201);
		expect((await kept(p, response.body.id)).template_id).toBe("template-fk-test");
		expect(response.body).toMatchObject({ template: { id: "template-fk-test" } });

		response = await post(p, {
			name: "No Template FK",
			hog: "return event",
			type: "destination",
			inputs: {},
		});
		expect(response.status, JSON.stringify(response.body)).toBe(201);
		expect((await kept(p, response.body.id)).template_id).toBeNull();
		expect(response.body.template).toBeNull();
	});

	it("test_hog_function_template_fk_validation_error_on_missing_template", async () => {
		// A template_id with no template is refused, and nothing is made.
		const p = await project();
		const initialCount = (await everyKept(p)).length;
		const response = await post(p, {
			name: "Should Fail",
			hog: "return event",
			type: "destination",
			template_id: "nonexistent-template-id",
			inputs: {},
		});
		expect(response.status, JSON.stringify(response.body)).toBe(400);
		expect(response.body.attr).toBe("template_id");
		expect(response.body.detail).toContain("No template found for id 'nonexistent-template-id'");
		expect(await everyKept(p)).toHaveLength(initialCount);
	});
});

describe("internal destinations here", () => {
	it("are listed by their type, and keep it", async () => {
		const p = await project();
		const internal = await post(p, {
			name: "Alert webhook",
			type: "internal_destination",
			template_id: "template-webhook",
			inputs: { url: { value: "https://example.com/hook" } },
			filters: {
				events: [{ id: "$insight_alert_firing", type: "events" }],
				properties: [{ key: "alert_id", value: "alert-1", operator: "exact", type: "event" }],
			},
		});
		expect(internal.status, JSON.stringify(internal.body)).toBe(201);
		expect(internal.body).toMatchObject({ type: "internal_destination" });
		const destination = await post(p, p.example);
		expect(destination.status, JSON.stringify(destination.body)).toBe(201);

		expect(ids(await list(p, "?type=internal_destination"))).toEqual([internal.body.id]);
		expect(ids(await list(p, "?type=destination"))).toEqual([destination.body.id]);
		const retyped = await patch(p, internal.body.id, { type: "destination" });
		expect(retyped.status).toBe(400);
		expect(retyped.body).toMatchObject({
			attr: "type",
			detail: "Cannot modify the type of an existing function",
		});
	});

	it("refuses internal events to a destination, which runs on events", async () => {
		const p = await project();
		const response = await post(p, {
			...p.example,
			filters: {
				source: "internal-events",
				events: [{ id: "$insight_alert_firing", type: "events" }],
			},
		});
		expect(response.status, JSON.stringify(response.body)).toBe(400);
		expect(response.body).toMatchObject({
			attr: "filters.source",
			detail:
				'Internal events trigger only an "internal_destination": a destination runs on events.',
		});
	});

	it("refuses an internal destination's mappings, as PostHog's serializer does", async () => {
		const p = await project();
		const response = await post(p, {
			name: "Mapped",
			hog: "return event",
			type: "internal_destination",
			filters: { events: [{ id: "$insight_alert_firing", type: "events" }] },
			mappings: [{ name: "One", inputs_schema: [], inputs: {} }],
		});
		expect(response.status, JSON.stringify(response.body)).toBe(400);
		expect(response.body).toMatchObject({
			attr: "mappings",
			detail: "Mappings are only allowed for destinations.",
		});
	});
});

describe("Plovent's own: coding agents' templates and delivery limits", () => {
	it("lists the agent templates as internal destinations, and none among PostHog's destinations", async () => {
		const p = await project();
		const internal = await p.call("GET", "/v0/hog_function_templates?type=internal_destination");
		expect(internal.status).toBe(200);
		const listed = internal.body.hog_function_templates as Json[];
		expect(listed.map((template) => template.id).sort()).toEqual([
			"template-claude-code-routine",
			"template-coding-agent-webhook",
			"template-cursor-agent",
			"template-devin-session",
		]);
		expect(listed.every((template) => template.type === "internal_destination")).toBe(true);
		expect(listed[0]).toMatchObject({
			delivery_limits: { per_day: 10, per_subject: { count: 1, period_hours: 24 } },
			filters: { source: "internal-events" },
		});
		const destinations = await p.call("GET", "/v0/hog_function_templates");
		expect(
			(destinations.body.hog_function_templates as Json[]).some(
				(template) => template.type === "internal_destination",
			),
		).toBe(false);
	});

	it("makes one from its id and its secret alone, safe as made, the secret read back as set", async () => {
		const p = await project();
		const made = await post(p, {
			template_id: "template-claude-code-routine",
			enabled: true,
			inputs: {
				routine_id: { value: "trig_01ABCDEFGHJKLMNOPQRSTUVW" },
				token: { value: "sk-ant-oat01-test-token" },
			},
		});
		expect(made.status, JSON.stringify(made.body)).toBe(201);
		expect(made.body).toMatchObject({
			type: "internal_destination",
			name: "Claude Code routine",
			delivery_limits: { per_day: 10, per_subject: { count: 1, period_hours: 24 } },
			inputs: { token: { secret: true } },
		});
		expect((made.body.filters as Json).events).toEqual([
			expect.objectContaining({ id: "$error_tracking_issue_spiking" }),
			expect.objectContaining({ id: "$error_tracking_issue_reopened" }),
			expect.objectContaining({ id: "$error_tracking_issue_threshold" }),
		]);
		expect(JSON.stringify(made.body)).not.toContain("sk-ant-oat01-test-token");
		expect(JSON.stringify(await kept(p, made.body.id))).not.toContain("sk-ant-oat01-test-token");
	});

	it("keeps any destination's delivery limits, refuses ones out of bounds, and counts a change as a version", async () => {
		const p = await project();
		const made = await post(p, { ...p.example, delivery_limits: { per_day: 100 } });
		expect(made.status, JSON.stringify(made.body)).toBe(201);
		expect(made.body.delivery_limits).toEqual({ per_day: 100, per_subject: null });
		const changed = await patch(p, made.body.id, {
			delivery_limits: { per_day: 100, per_subject: { count: 2, period_hours: 12 } },
		});
		expect(changed.body).toMatchObject({
			delivery_limits: { per_subject: { count: 2, period_hours: 12 } },
			version: 2,
		});
		const refused = await patch(p, made.body.id, { delivery_limits: { per_day: 0 } });
		expect(refused.status).toBe(400);
		expect(refused.body).toMatchObject({
			attr: "delivery_limits.per_day",
			detail: "Ensure this value is greater than or equal to 1.",
		});
		expect((await get(p, made.body.id)).body.delivery_limits).toMatchObject({ per_day: 100 });
	});
});

describe("Plovent's own: a function past what one row of the flags object holds", () => {
	it("is refused as the object refuses it: 400, `limit_exceeded`, naming its program", async () => {
		const p = await project();
		const detail =
			"A function, its compiled program among it, holds at most 2000000 bytes, what one row of the project's object holds; this one would hold 2100000.";
		p.flags.putHogFunction = async () => ({
			refused: { status: 400, problems: [{ code: "limit_exceeded", detail, attr: "hog" }] },
		});
		expect(await post(p, p.example)).toEqual({
			status: 400,
			body: { type: "validation_error", code: "limit_exceeded", detail, attr: "hog" },
		});
	});
});
