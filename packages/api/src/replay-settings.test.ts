/**
 * Session replay's settings (API.md §5.16), held to PostHog's tests of its
 * team's at `7ed26223` (`posthog/api/test/test_team.py`): set and unset
 * through `/v0/project/settings`, refused where PostHog's serializer refuses
 * them, and a flag they gate recording on kept from deletion, as PostHog's
 * `session_recording_links.py` keeps it. Remote config's block from them is
 * held in `packages/edge/test/recordings.test.ts`.
 */

import { MemoryFlagStore } from "@plovent/flags";
import { describe, expect, it } from "vitest";
import { type ApiEnv, handleApi } from "./api.ts";
import { MemoryTokenStore } from "./tokens.ts";

const ADMIN = "admin-secret-for-tests";
const ENV: ApiEnv = { ADMIN_TOKEN: ADMIN, PROJECT_ID: "test" };
const NOW = Date.parse("2026-10-08T12:00:00Z");

type Json = Record<string, unknown>;

function project() {
	const flags = new MemoryFlagStore();
	const tokens = new MemoryTokenStore();
	const call = async (method: string, path: string, body?: unknown) => {
		const response = await handleApi(
			new Request(`https://example.com${path}`, {
				method,
				headers: { authorization: `Bearer ${ADMIN}`, "content-type": "application/json" },
				...(body === undefined ? {} : { body: JSON.stringify(body) }),
			}),
			ENV,
			{ tokens, flags, now: () => NOW },
		);
		if (!response) throw new Error(`nothing answered ${method} ${path}`);
		const text = await response.text();
		return { status: response.status, body: (text ? JSON.parse(text) : {}) as Json };
	};
	const patch = (settings: Json) => call("PATCH", "/v0/project/settings", settings);
	const settings = async () => (await call("GET", "/v0/project/settings")).body;
	/** Sets one setting, expecting it taken. */
	const set = async (name: string, value: unknown) => {
		const answer = await patch({ [name]: value });
		expect(answer.status, JSON.stringify(answer.body)).toBe(200);
		return answer.body[name];
	};
	/** Sends one setting, expecting it refused for the field `attr` starts with. */
	const refused = async (name: string, value: unknown, attr = name) => {
		const answer = await patch({ [name]: value });
		expect(answer.status, JSON.stringify(answer.body)).toBe(400);
		expect(String(answer.body.attr)).toMatch(new RegExp(`^${attr.replace(/[[\].]/g, "\\$&")}`));
		return answer.body;
	};
	return { call, flags, patch, settings, set, refused };
}

describe("session replay's settings", () => {
	it("are none until set, and network timing off, where PostHog's is on", async () => {
		const { settings } = project();
		expect(await settings()).toMatchObject({
			session_recording_sample_rate: null,
			session_recording_minimum_duration_milliseconds: null,
			session_recording_linked_flag: null,
			session_recording_network_payload_capture_config: null,
			session_recording_masking_config: null,
			session_recording_url_trigger_config: [],
			session_recording_url_blocklist_config: [],
			session_recording_event_trigger_config: [],
			session_recording_trigger_match_type_config: null,
			session_recording_trigger_groups: null,
			session_replay_config: null,
			capture_performance_opt_in: false,
		});
	});

	it("change one at a time, keeping the rest", async () => {
		const { set, settings } = project();
		await set("session_recording_event_trigger_config", ["purchase", "$exception"]);
		await set("session_recording_url_trigger_config", [{ url: "/checkout", matching: "regex" }]);
		await set("session_recording_url_blocklist_config", [{ url: "/admin", matching: "regex" }]);
		await set("session_recording_trigger_match_type_config", "any");
		await set("session_recording_minimum_duration_milliseconds", 2500);
		await set("session_recording_masking_config", { maskAllInputs: false, blockSelector: "img" });
		await set("capture_performance_opt_in", true);
		expect(await settings()).toMatchObject({
			session_recording_event_trigger_config: ["purchase", "$exception"],
			session_recording_url_trigger_config: [{ url: "/checkout", matching: "regex" }],
			session_recording_url_blocklist_config: [{ url: "/admin", matching: "regex" }],
			session_recording_trigger_match_type_config: "any",
			session_recording_minimum_duration_milliseconds: 2500,
			session_recording_masking_config: { maskAllInputs: false, blockSelector: "img" },
			capture_performance_opt_in: true,
		});
		await set("session_recording_trigger_match_type_config", null);
		expect((await settings()).session_recording_trigger_match_type_config).toBeNull();
	});

	describe("the sample rate", () => {
		it.each([
			[0.5, "0.50"],
			["0.95", "0.95"],
			[1, "1.00"],
			["0", "0.00"],
			[null, null],
		])("keeps %j as PostHog's API answers it, %j", async (sent, kept) => {
			const { set } = project();
			expect(await set("session_recording_sample_rate", sent)).toBe(kept);
		});

		it.each([
			["non numeric string", "Welwyn Garden City", "A valid number is required."],
			["negative number", "-1", "Ensure this value is greater than or equal to 0."],
			["greater than one", "1.5", "Ensure this value is less than or equal to 1."],
			["too many digits", "0.534", "Ensure that there are no more than 2 decimal places."],
		])("refuses a %s: test_invalid_session_recording_sample_rate", async (_name, value, detail) => {
			const { refused } = project();
			expect((await refused("session_recording_sample_rate", value)).detail).toBe(detail);
		});
	});

	it.each([
		["non numeric string", "Trentham monkey forest"],
		["negative number", -1],
		["greater than 30000", 30001],
		["too many digits", 0.5],
	])(
		"refuses a minimum duration that is a %s: test_invalid_session_recording_minimum_duration",
		async (_name, value) => {
			const { refused } = project();
			await refused("session_recording_minimum_duration_milliseconds", value);
		},
	);

	describe("the linked flag", () => {
		it("can be set and unset: test_can_set_and_unset_session_recording_linked_flag", async () => {
			const { set } = project();
			expect(await set("session_recording_linked_flag", { id: 1, key: "provided_value" })).toEqual({
				id: 1,
				key: "provided_value",
			});
			expect(await set("session_recording_linked_flag", null)).toBeNull();
		});

		it("with a variant: test_can_set_and_unset_session_recording_linked_flag_variant", async () => {
			const { set } = project();
			const linked = { id: 1, key: "provided_value", variant: "test" };
			expect(await set("session_recording_linked_flag", linked)).toEqual(linked);
			expect(await set("session_recording_linked_flag", null)).toBeNull();
		});

		it.each([
			["integer id", { id: 123, key: "flag-key" }, { id: 123, key: "flag-key" }],
			["numeric string id", { id: "123", key: "flag-key" }, { id: 123, key: "flag-key" }],
			[
				"variant survives normalization",
				{ id: "123", key: "flag-key", variant: "test" },
				{ id: 123, key: "flag-key", variant: "test" },
			],
		])(
			"keeps one with an %s: test_valid_session_recording_linked_flag",
			async (_name, value, kept) => {
				const { set } = project();
				expect(await set("session_recording_linked_flag", value)).toEqual(kept);
			},
		);

		it.each([
			["string", "Marple bridge"],
			["numeric string", "-1"],
			["numeric", 1],
			["numeric positive string", "1"],
			["unexpected json - no id", { key: "something" }],
			["unexpected json - no key", { id: 1 }],
			["unexpected json - only variant", { variant: "1" }],
			["unexpected json - variant must be string", { variant: 1 }],
			["unexpected json - missing id", { key: "one", variant: "1" }],
			["unexpected json - missing key", { id: "one", variant: "1" }],
			["unexpected json - neither", { wat: "wat" }],
			["non-numeric string id", { id: "abc", key: "flag-key" }],
			["float id", { id: 12.5, key: "flag-key" }],
			["null id", { id: null, key: null }],
			["boolean id", { id: true, key: "flag-key" }],
		])("refuses a %s: test_invalid_session_recording_linked_flag", async (_name, value) => {
			const { refused } = project();
			await refused("session_recording_linked_flag", value);
		});
	});

	describe("network payload capture", () => {
		it("sets each, and unsets both: test_can_set_and_unset_session_recording_network_payload_capture_config", async () => {
			const { set } = project();
			const name = "session_recording_network_payload_capture_config";
			expect(await set(name, { recordHeaders: true })).toEqual({ recordHeaders: true });
			expect(await set(name, { recordBody: false })).toEqual({ recordBody: false });
			expect(await set(name, null)).toBeNull();
		});

		it.each([
			["string", "Marple bridge"],
			["numeric", "-1"],
			["unexpected json - no recordX", { key: "something" }],
		])(
			"refuses a %s: test_invalid_session_recording_network_payload_capture_config",
			async (_name, value) => {
				const { refused } = project();
				await refused("session_recording_network_payload_capture_config", value);
			},
		);
	});

	it.each([
		["a string", "Marple bridge"],
		["an unknown key", { maskEverything: true }],
		["maskAllInputs not a boolean", { maskAllInputs: "yes" }],
		["maskTextSelector not a string", { maskTextSelector: 1 }],
		["blockSelector not a string", { blockSelector: false }],
	])("refuses masking with %s: validate_session_recording_masking_config", async (_name, value) => {
		const { refused } = project();
		await refused("session_recording_masking_config", value);
	});

	describe("session_replay_config", () => {
		it("can be set and unset: test_can_set_and_unset_session_replay_config", async () => {
			const { set } = project();
			expect(await set("session_replay_config", { record_canvas: true })).toEqual({
				record_canvas: true,
			});
			expect(await set("session_replay_config", null)).toBeNull();
		});

		it("keeps what a change leaves out, one level deep: test_can_set_replay_configs_without_providing_them_all_even_when_either_side_is_none", async () => {
			const { set } = project();
			expect(await set("session_replay_config", { record_canvas: true })).toEqual({
				record_canvas: true,
			});
			expect(await set("session_replay_config", {})).toEqual({ record_canvas: true });
			expect(await set("session_replay_config", { record_canvas: null })).toEqual({
				record_canvas: null,
			});
			expect(await set("session_replay_config", null)).toBeNull();
			expect(await set("session_replay_config", { record_canvas: false })).toEqual({
				record_canvas: false,
			});
		});

		it("takes nothing but `record_canvas`: PostHog's AI summaries are not kept here", async () => {
			const { refused } = project();
			await refused("session_replay_config", { ai_config: { opt_in: true } });
		});
	});

	it("refuses a URL trigger or blocked page JavaScript cannot read", async () => {
		const { refused } = project();
		await refused(
			"session_recording_url_trigger_config",
			[{ url: "[invalid(regex", matching: "regex" }],
			"session_recording_url_trigger_config[0].url",
		);
		await refused(
			"session_recording_url_blocklist_config",
			[
				{ url: "/fine", matching: "regex" },
				{ url: "(?P<python>only)", matching: "regex" },
			],
			"session_recording_url_blocklist_config[1].url",
		);
		await refused("session_recording_url_trigger_config", [{ url: "/a", matching: "exact" }]);
	});

	it.each([["all"], ["any"], [null]])("takes the match type %j", async (value) => {
		const { set } = project();
		expect(await set("session_recording_trigger_match_type_config", value)).toBe(value);
	});

	it("refuses another match type: validate_session_recording_trigger_match_type_config", async () => {
		const { refused } = project();
		await refused("session_recording_trigger_match_type_config", "some");
	});
});

describe("trigger groups", () => {
	const groups = (...entries: Json[]) => ({ version: 2, groups: entries });
	const group = (extra: Json) => ({ id: "test", sampleRate: 0.5, ...extra });

	it("can be set, changed and cleared: test_can_set_session_recording_trigger_groups", async () => {
		const { set, settings } = project();
		const triggerGroups = groups({
			id: "test-group-1",
			name: "Test Group",
			sampleRate: 0.5,
			minDurationMs: 5000,
			conditions: { matchType: "any", events: ["pageview"], flag: "test-flag-key" },
		});
		expect(await set("session_recording_trigger_groups", triggerGroups)).toEqual(triggerGroups);
		expect((await settings()).session_recording_trigger_groups).toEqual(triggerGroups);
		const changed = groups({ ...triggerGroups.groups[0], sampleRate: 1 });
		expect(await set("session_recording_trigger_groups", changed)).toEqual(changed);
		expect(await set("session_recording_trigger_groups", null)).toBeNull();
	});

	it.each([
		["missing_version", { groups: [] }, "session_recording_trigger_groups"],
		["invalid_version", { version: 1, groups: [] }, "session_recording_trigger_groups.version"],
		["missing_groups", { version: 2 }, "session_recording_trigger_groups"],
		[
			"invalid_sample_rate_above_one",
			groups(group({ sampleRate: 1.5, conditions: { matchType: "any" } })),
			"session_recording_trigger_groups.groups[0].sampleRate",
		],
		[
			"negative_sample_rate",
			groups(group({ sampleRate: -0.1, conditions: { matchType: "any" } })),
			"session_recording_trigger_groups.groups[0].sampleRate",
		],
		[
			"invalid_match_type",
			groups(group({ conditions: { matchType: "invalid" } })),
			"session_recording_trigger_groups.groups[0].conditions.matchType",
		],
		[
			"invalid_regex",
			groups(
				group({
					conditions: { matchType: "any", urls: [{ url: "[invalid(regex", matching: "regex" }] },
				}),
			),
			"session_recording_trigger_groups.groups[0].conditions.urls[0].url",
		],
		[
			"invalid_min_duration_negative",
			groups(group({ minDurationMs: -100, conditions: { matchType: "any" } })),
			"session_recording_trigger_groups.groups[0].minDurationMs",
		],
		[
			"invalid_min_duration_too_large",
			groups(group({ minDurationMs: 40000, conditions: { matchType: "any" } })),
			"session_recording_trigger_groups.groups[0].minDurationMs",
		],
		[
			"invalid_min_duration_boolean",
			groups(group({ minDurationMs: true, conditions: { matchType: "any" } })),
			"session_recording_trigger_groups.groups[0].minDurationMs",
		],
		[
			"event_object_missing_name",
			groups(group({ conditions: { matchType: "any", events: [{ properties: [] }] } })),
			"session_recording_trigger_groups.groups[0].conditions.events[0]",
		],
		[
			"event_invalid_type",
			groups(group({ conditions: { matchType: "any", events: [123] } })),
			"session_recording_trigger_groups.groups[0].conditions.events[0]",
		],
		[
			"event_property_missing_type",
			groups(
				group({
					conditions: {
						matchType: "any",
						events: [
							{ name: "purchase", properties: [{ key: "amount", operator: "gt", value: 100 }] },
						],
					},
				}),
			),
			"session_recording_trigger_groups.groups[0].conditions.events[0]",
		],
		[
			"event_property_invalid_type",
			groups(
				group({
					conditions: {
						matchType: "any",
						events: [
							{
								name: "purchase",
								properties: [{ key: "amount", type: "hogql", operator: "gt", value: 100 }],
							},
						],
					},
				}),
			),
			"session_recording_trigger_groups.groups[0].conditions.events[0]",
		],
		[
			"event_property_missing_key",
			groups(
				group({
					conditions: {
						matchType: "any",
						events: [
							{
								name: "purchase",
								properties: [{ type: "event", operator: "exact", value: "foo" }],
							},
						],
					},
				}),
			),
			"session_recording_trigger_groups.groups[0].conditions.events[0]",
		],
		[
			"event_property_invalid_operator",
			groups(
				group({
					conditions: {
						matchType: "any",
						events: [
							{
								name: "purchase",
								properties: [{ key: "amount", type: "event", operator: "banana", value: 100 }],
							},
						],
					},
				}),
			),
			"session_recording_trigger_groups.groups[0].conditions.events[0]",
		],
		[
			"group_level_property_invalid_operator",
			groups(
				group({
					conditions: {
						matchType: "any",
						events: [{ name: "error" }],
						properties: [{ key: "country", type: "person", operator: "banana", value: "US" }],
					},
				}),
			),
			"session_recording_trigger_groups.groups[0].conditions.properties[0].operator",
		],
	])(
		"refuses %s: test_session_recording_trigger_groups_validation_errors",
		async (_name, value, attr) => {
			const { refused } = project();
			await refused("session_recording_trigger_groups", value, attr);
		},
	);

	it.each([
		[
			"test_session_recording_trigger_groups_complex_valid_config",
			groups(
				{
					id: "errors",
					name: "Error Tracking",
					sampleRate: 1.0,
					minDurationMs: 0,
					conditions: {
						matchType: "any",
						events: ["error", "crash"],
						urls: [{ url: "/checkout.*", matching: "regex" }],
					},
				},
				{
					id: "feature-flag",
					name: "Feature Flag Testing",
					sampleRate: 0.5,
					minDurationMs: 10000,
					conditions: { matchType: "all", flag: { key: "variant-test", variant: "control" } },
				},
				{
					id: "simple-flag",
					name: "Simple Flag",
					sampleRate: 0.3,
					conditions: { matchType: "any", flag: "simple-feature-flag" },
				},
			),
		],
		[
			"test_session_recording_trigger_groups_with_event_objects_and_properties",
			groups({
				id: "rich-events",
				name: "Events with WHERE clauses",
				sampleRate: 1.0,
				conditions: {
					matchType: "all",
					events: [
						"simple_event",
						{
							name: "purchase",
							properties: [
								{ key: "amount", type: "event", operator: "gt", value: 100 },
								{ key: "currency", type: "event", operator: "exact", value: "USD" },
							],
						},
						{ name: "$exception" },
					],
					urls: [{ url: "/checkout.*", matching: "regex" }],
				},
			}),
		],
		[
			"test_session_recording_trigger_groups_with_group_level_properties",
			groups({
				id: "us-errors",
				name: "US errors on checkout",
				sampleRate: 1.0,
				conditions: {
					matchType: "any",
					events: [{ name: "$exception" }, { name: "purchase_error" }],
					properties: [
						{
							key: "$current_url",
							type: "event",
							operator: "icontains",
							value: ["checkout.acme.com", "payments.acme.com"],
						},
						{ key: "country", type: "person", operator: "exact", value: "US" },
					],
				},
			}),
		],
	])("keeps a valid one as sent: %s", async (_name, value) => {
		const { set } = project();
		expect(await set("session_recording_trigger_groups", value)).toEqual(value);
	});
});

describe("a flag that gates recording", () => {
	const linked = async () => {
		const { call, flags, set } = project();
		const made = await flags.create("record-me", {}, "test", NOW);
		if (!("flag" in made)) throw new Error("no flag");
		await flags.create("unrelated", {}, "test", NOW);
		const remove = (key: string) => call("DELETE", `/v0/flags/${key}`);
		return { set, remove, id: made.flag.id };
	};
	const REFUSAL =
		"This feature flag is used in session replay settings. Please remove it from replay settings before deleting.";

	it("cannot be deleted while it is the linked flag, as PostHog's REPLAY_GATE_DELETE_ERROR", async () => {
		const { set, remove, id } = await linked();
		await set("session_recording_linked_flag", { id, key: "record-me" });
		const refusedDelete = await remove("record-me");
		expect([refusedDelete.status, refusedDelete.body.detail]).toEqual([400, REFUSAL]);
		expect((await remove("unrelated")).status).toBe(204);
		await set("session_recording_linked_flag", null);
		expect((await remove("record-me")).status).toBe(204);
	});

	it.each([
		["by its key", "record-me"],
		["by an object's key", { key: "record-me" }],
		["by an object's id, whatever its key", "id"],
	])("cannot be deleted while a trigger group names it %s", async (_name, flag) => {
		const { set, remove, id } = await linked();
		await set("session_recording_trigger_groups", {
			version: 2,
			groups: [
				{
					id: "g",
					sampleRate: 1,
					conditions: { flag: flag === "id" ? { id, key: "renamed-since" } : flag },
				},
			],
		});
		const refusedDelete = await remove("record-me");
		expect([refusedDelete.status, refusedDelete.body.detail]).toEqual([400, REFUSAL]);
	});
});
