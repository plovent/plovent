/**
 * Early access features (API.md §5.20), held to PostHog's tests of them at
 * `6e7cc9f` (`products/early_access_features/backend/test/
 * test_early_access_feature.py`), but for what only PostHog's Django has
 * (access control, owners and roles, the activity log, scope auditing, its
 * own team's rules and waitlists). PostHog's flag says it answers opt-ins
 * with `feature_enrollment: true`; here its first two rules do, so each test
 * reads the rules, and `/flags` is asked what they answer.
 */

import { evaluateFlags, MemoryFlagStore, type StoredFlag } from "@plovent/flags";
import { describe, expect, it } from "vitest";
import { type ApiEnv, handleApi } from "./api.ts";
import { MemoryTokenStore } from "./tokens.ts";

const ADMIN = "admin-secret-for-tests";
const ENV: ApiEnv = { ADMIN_TOKEN: ADMIN, PROJECT_ID: "test" };

type Json = Record<string, unknown>;

interface Answer {
	status: number;
	body: Json & { detail?: string; attr?: string };
}

function project(now = "2026-01-01T00:00:00Z") {
	const flags = new MemoryFlagStore();
	const tokens = new MemoryTokenStore();
	const clock = { now: Date.parse(now) };
	const call = async (method: string, path: string, body?: unknown): Promise<Answer> => {
		const response = await handleApi(
			new Request(`https://example.com${path}`, {
				method,
				headers: { authorization: `Bearer ${ADMIN}`, "content-type": "application/json" },
				...(body === undefined ? {} : { body: JSON.stringify(body) }),
			}),
			ENV,
			{ tokens, flags, now: () => clock.now },
		);
		if (!response) throw new Error(`nothing answered ${method} ${path}`);
		const text = await response.text();
		return { status: response.status, body: text ? JSON.parse(text) : {} };
	};
	const create = async (feature: Json) => {
		const made = await call("POST", "/v0/early_access_features", feature);
		expect(made.status, JSON.stringify(made.body)).toBe(201);
		return made.body as Json & { id: string; feature_flag: Json & { id: number; key: string } };
	};
	/** What `/flags` gives this flag for someone with these properties. */
	const answer = async (key: string, properties: Json) => {
		const flag = (await flags.get(key)) as StoredFlag;
		const { flags: results } = await evaluateFlags(
			[flag],
			{ distinctId: "ada", personProperties: properties, complete: true },
			{ timezone: "UTC", now: clock.now, explicitExactMatching: true },
		);
		const outcome = results.get(key)?.outcome as { value?: unknown } | undefined;
		return outcome && "value" in outcome ? outcome.value : undefined;
	};
	return { call, create, flags, answer, clock };
}

const HICK = {
	name: "Hick bondoogling",
	description: 'Boondoogle your hicks with one click. Just click "bazinga"!',
};

/** A flag's rules without the ids the server gives them. */
const rulesOf = (filters: unknown) =>
	((filters as { rules: Json[] }).rules ?? []).map(({ id: _id, seed: _seed, ...rule }) => rule);

/** Whether a flag's first rules answer opt-ins: PostHog's `feature_enrollment: true`. */
const enrolling = (flag: unknown) =>
	rulesOf((flag as { filters: unknown }).filters).some(
		(rule) => (rule.metadata as Json | undefined)?.feature_enrollment === true,
	);

describe("making one: TestEarlyAccessFeature", () => {
	it("test_can_create_early_access_feature_in_concept_stage", async () => {
		const { create } = project();
		const made = await create({ ...HICK, stage: "concept" });
		expect([made.name, made.description, made.stage]).toEqual([
			HICK.name,
			HICK.description,
			"concept",
		]);
		expect(made.feature_flag.key).toBe("hick-bondoogling");
		expect(made.feature_flag.active).toBe(true);
		expect(enrolling(made.feature_flag)).toBe(false);
		expect(rulesOf(made.feature_flag.filters)).toEqual([
			{
				rule_type: "percentage_rollout",
				targeting: { properties: [] },
				value: true,
				rollout_percentage: 0,
				on_rollout_miss: "continue",
				assignment_algorithm: "sha1_60_v1",
			},
		]);
		expect(made.feature_flag.name).toBe("Feature Flag for Early Access Feature Hick bondoogling");
		expect([made.created_at, made.created_by]).toEqual(["2026-01-01T00:00:00Z", "admin"]);
	});

	it("test_can_create_early_access_feature_in_alpha_stage: whoever opted in gets it, whoever opted out does not", async () => {
		const { create, answer } = project();
		const made = await create({ ...HICK, stage: "alpha" });
		expect(enrolling(made.feature_flag)).toBe(true);
		const key = made.feature_flag.key;
		expect(await answer(key, { "$feature_enrollment/hick-bondoogling": true })).toBe(true);
		expect(await answer(key, { "$feature_enrollment/hick-bondoogling": "true" })).toBe(true);
		expect(await answer(key, { "$feature_enrollment/hick-bondoogling": false })).toBe(false);
		expect(await answer(key, { "$feature_enrollment/hick-bondoogling": "maybe" })).toBe(false);
		// Neither: its conditions, nobody at 0%.
		expect(await answer(key, {})).toBe(false);
	});

	it("test_we_dont_delete_existing_flag_information_when_creating_early_access_feature", async () => {
		const { create, call, flags } = project();
		const rule = {
			rule_type: "targeted_release",
			value: true,
			targeting: { properties: [{ key: "xyz", value: "ok", type: "person", operator: "exact" }] },
		};
		const flag = await call("POST", "/v0/flags", {
			key: "hick-bondoogling",
			filters: { version: 2, return_type: "boolean", default_value: false, rules: [rule] },
		});
		const made = await create({
			...HICK,
			stage: "beta",
			feature_flag_id: (flag.body as { id: number }).id,
		});
		expect(made.feature_flag.key).toBe("hick-bondoogling");
		const rules = rulesOf((await flags.get("hick-bondoogling"))?.filters);
		// Its own rule kept, after the two that answer opt-ins.
		expect(rules.slice(2)).toEqual([rule]);
		expect(rules.slice(0, 2).map((one) => one.value)).toEqual([true, false]);
	});

	it("linking a flag at a stage nobody can opt into leaves the flag alone", async () => {
		const { create, call, flags } = project();
		const flag = await call("POST", "/v0/flags", { key: "quiet" });
		const before = await flags.get("quiet");
		await create({ ...HICK, stage: "concept", feature_flag_id: (flag.body as { id: number }).id });
		expect((await flags.get("quiet"))?.version).toBe(before?.version);
	});

	it("test_cant_link_a_flag_another_product_owns", async () => {
		const { create, call } = project();
		const survey = await call("POST", "/v0/surveys", {
			name: "s",
			type: "popover",
			targeting_flag_filters: {
				version: 2,
				return_type: "boolean",
				default_value: false,
				rules: [
					{
						rule_type: "targeted_release",
						value: true,
						targeting: {
							properties: [{ key: "x", value: "y", type: "person", operator: "exact" }],
						},
					},
				],
			},
		});
		const owned = (survey.body.targeting_flag as { id: number }).id;
		const refused = await call("POST", "/v0/early_access_features", {
			name: "Poacher",
			description: "d",
			stage: "beta",
			feature_flag_id: owned,
		});
		expect(refused.status).toBe(400);
		expect(refused.body.detail).toContain("already belongs to a survey");
		void create;
	});

	it.each([
		["linkable_flag", null, "Rename this feature, or link the existing flag instead."],
		["flag_already_attached", "feature", "Rename this feature."],
	])(
		"test_cant_create_early_access_feature_with_duplicate_key: %s",
		async (_name, owner, remedy) => {
			const { call } = project();
			const flag = await call("POST", "/v0/flags", { key: "hick-bondoogling" });
			if (owner === "feature") {
				await call("POST", "/v0/early_access_features", {
					name: "Hick bondoogling (original)",
					description: "The one that got there first.",
					stage: "beta",
					feature_flag_id: (flag.body as { id: number }).id,
				});
			}
			const refused = await call("POST", "/v0/early_access_features", { ...HICK, stage: "beta" });
			expect([refused.status, refused.body.attr, refused.body.detail]).toEqual([
				400,
				"name",
				`A feature flag with the key 'hick-bondoogling' already exists. ${remedy}`,
			]);
		},
	);

	it.each([
		["non_latin_script", "功能名称"],
		["emoji_only", "🎉🎉🎉"],
		["punctuation_only", "!!!"],
	])(
		"test_cant_create_early_access_feature_whose_name_yields_no_flag_key: %s",
		async (_name, name) => {
			const { call } = project();
			const refused = await call("POST", "/v0/early_access_features", {
				name,
				description: "A feature whose name slugifies to nothing.",
				stage: "beta",
			});
			expect([refused.status, refused.body.attr, refused.body.detail]).toEqual([
				400,
				"name",
				"A feature flag key can't be built from this name. Rename this feature using letters (a-z) or numbers, or link an existing flag instead.",
			]);
		},
	);

	it("test_can_create_new_early_access_feature_with_soft_deleted_flag", async () => {
		const { create, call } = project();
		await call("POST", "/v0/flags", { key: "hick-bondoogling" });
		await call("DELETE", "/v0/flags/hick-bondoogling");
		const made = await create({ ...HICK, stage: "beta" });
		expect(made.feature_flag.key).toBe("hick-bondoogling");
		expect(enrolling(made.feature_flag)).toBe(true);
	});

	it("test_cant_create_early_access_feature_with_group_flag, test_cant_create_early_access_feature_with_multivariate_flag, test_cant_create_early_access_feature_with_flag_with_existing_early_access_feature", async () => {
		const { call } = project();
		await call("PUT", "/v0/group_types", {
			group_types: [{ group_type_index: 0, group_type: "company" }],
		});
		const group = await call("POST", "/v0/flags", {
			key: "group-flag",
			filters: {
				version: 2,
				return_type: "boolean",
				default_value: false,
				rules: [],
				aggregation_group_type_index: 0,
			},
		});
		const grouped = await call("POST", "/v0/early_access_features", {
			...HICK,
			stage: "beta",
			feature_flag_id: (group.body as { id: number }).id,
		});
		expect(grouped.body.detail).toBe(
			"Group-based feature flags are not supported for Early Access Features.",
		);
		const variants = await call("POST", "/v0/flags", {
			key: "variants",
			filters: {
				version: 2,
				return_type: "string",
				default_value: null,
				rules: [{ rule_type: "targeted_release", value: "a", targeting: { properties: [] } }],
			},
		});
		const multivariate = await call("POST", "/v0/early_access_features", {
			...HICK,
			stage: "beta",
			feature_flag_id: (variants.body as { id: number }).id,
		});
		expect(multivariate.body.detail).toBe(
			"Multivariate feature flags are not supported for Early Access Features.",
		);
		const plain = await call("POST", "/v0/flags", { key: "hick-bondoogling" });
		const id = (plain.body as { id: number }).id;
		await call("POST", "/v0/early_access_features", {
			...HICK,
			stage: "beta",
			feature_flag_id: id,
		});
		const twice = await call("POST", "/v0/early_access_features", {
			name: "Again",
			stage: "beta",
			feature_flag_id: id,
		});
		expect(twice.body.detail).toBe(
			"Linked feature flag hick-bondoogling already has a feature attached to it.",
		);
		const missing = await call("POST", "/v0/early_access_features", {
			name: "Missing",
			stage: "beta",
			feature_flag_id: 9999,
		});
		expect(missing.body.detail).toBe("Feature Flag with this ID does not exist");
	});

	it("a name and a stage are needed; a URL must be one", async () => {
		const { call } = project();
		expect((await call("POST", "/v0/early_access_features", { stage: "beta" })).status).toBe(400);
		expect((await call("POST", "/v0/early_access_features", { name: "x" })).status).toBe(400);
		expect(
			(await call("POST", "/v0/early_access_features", { name: "x", stage: "soon" })).status,
		).toBe(400);
		const url = await call("POST", "/v0/early_access_features", {
			name: "x",
			stage: "beta",
			documentation_url: "not a url",
		});
		expect([url.status, url.body.attr]).toEqual([400, "documentation_url"]);
	});
});

describe("its stage, and its flag: TestEarlyAccessFeature", () => {
	it.each(["alpha", "beta", "general-availability"])(
		"test_promote_concept_to_active_stage_adds_feature_enrollment: %s",
		async (stage) => {
			const { create, call } = project();
			const made = await create({ ...HICK, stage: "concept" });
			const moved = await call("PATCH", `/v0/early_access_features/${made.id}`, { stage });
			expect(moved.status).toBe(200);
			expect(enrolling(moved.body.feature_flag)).toBe(true);
		},
	);

	it.each([
		[true, false],
		[false, true],
	])("test_promote_to_ga_rollout_to_all: rollout_to_all %s", async (all, stillEnrolling) => {
		const { create, call, answer } = project();
		const made = await create({ ...HICK, stage: "beta" });
		const moved = await call("PATCH", `/v0/early_access_features/${made.id}`, {
			stage: "general-availability",
			...(all ? { rollout_to_all: true } : {}),
		});
		expect(enrolling(moved.body.feature_flag)).toBe(stillEnrolling);
		if (all) {
			expect(rulesOf((moved.body.feature_flag as Json).filters)).toEqual([
				{ rule_type: "targeted_release", targeting: { properties: [] }, value: true },
			]);
			// Everyone, those who opted out among them.
			expect(
				await answer("hick-bondoogling", { "$feature_enrollment/hick-bondoogling": false }),
			).toBe(true);
		}
	});

	it("test_demote_alpha_to_concept_removes_feature_enrollment, test_archive", async () => {
		const { create, call, flags } = project();
		const made = await create({ ...HICK, stage: "alpha" });
		const demoted = await call("PATCH", `/v0/early_access_features/${made.id}`, {
			stage: "concept",
		});
		expect(enrolling(demoted.body.feature_flag)).toBe(false);
		expect((demoted.body.feature_flag as Json).version).toBe(
			(await flags.get("hick-bondoogling"))?.version,
		);
		const other = await create({ name: "Sprocket", stage: "beta" });
		const archived = await call("PATCH", `/v0/early_access_features/${other.id}`, {
			stage: "archived",
		});
		expect(enrolling(archived.body.feature_flag)).toBe(false);
	});

	it("test_update_doesnt_remove_feature_enrollment, test_can_edit_feature", async () => {
		const { create, call } = project();
		const made = await create({ ...HICK, stage: "beta" });
		const edited = await call("PATCH", `/v0/early_access_features/${made.id}`, {
			name: "Renamed",
			description: "Edited",
		});
		expect([edited.body.name, edited.body.description, edited.body.stage]).toEqual([
			"Renamed",
			"Edited",
			"beta",
		]);
		expect(enrolling(edited.body.feature_flag)).toBe(true);
		// Its flag keeps its key.
		expect((edited.body.feature_flag as Json).key).toBe("hick-bondoogling");
	});

	it("test_deleting_early_access_feature_removes_feature_enrollment_from_flag", async () => {
		const { create, call, flags } = project();
		const made = await create({ ...HICK, stage: "beta" });
		expect((await call("DELETE", `/v0/early_access_features/${made.id}`)).status).toBe(204);
		const flag = await flags.get("hick-bondoogling");
		expect(flag).not.toBeNull();
		expect(enrolling(flag)).toBe(false);
		expect(rulesOf(flag?.filters)).toHaveLength(1);
		expect((await call("GET", `/v0/early_access_features/${made.id}`)).status).toBe(404);
	});

	it("test_cant_soft_delete_flag_with_early_access_feature, and no group aggregation for it", async () => {
		const { create, call } = project();
		await create({ ...HICK, stage: "beta" });
		const deleted = await call("DELETE", "/v0/flags/hick-bondoogling");
		expect([deleted.status, deleted.body.detail]).toEqual([
			400,
			"Cannot delete a feature flag that is in use with early access features. Please delete the early access feature before deleting the flag.",
		]);
		await call("PUT", "/v0/group_types", {
			group_types: [{ group_type_index: 0, group_type: "company" }],
		});
		const grouped = await call("PATCH", "/v0/flags/hick-bondoogling", {
			filters: {
				version: 2,
				return_type: "boolean",
				default_value: false,
				rules: [],
				aggregation_group_type_index: 0,
			},
		});
		expect(grouped.body.detail).toBe(
			"Cannot use group aggregation in any condition set when the flag is linked to an Early Access Feature.",
		);
	});
});

describe("payloads and lists: TestEarlyAccessFeature", () => {
	it("test_can_list_features, test_can_create_early_access_feature_without_payload_defaults_to_empty_dict", async () => {
		const { create, call } = project();
		const made = await create({
			name: "Click counter",
			description: "A fancy new click counter",
			stage: "beta",
		});
		const listed = await call("GET", "/v0/early_access_features");
		expect(listed.body).toEqual({
			early_access_features: [
				{
					id: made.id,
					feature_flag: expect.objectContaining({ key: "click-counter" }),
					name: "Click counter",
					description: "A fancy new click counter",
					stage: "beta",
					documentation_url: "",
					payload: {},
					created_at: "2026-01-01T00:00:00Z",
					created_by: "admin",
				},
			],
		});
	});

	it("test_can_create_early_access_feature_with_payload, test_can_update_payload, test_can_update_payload_to_empty_dict, test_payload_in_list_response", async () => {
		const { create, call, clock } = project();
		const payload = { key: "value", nested: { a: [1, 2, 3] } };
		const made = await create({ ...HICK, stage: "beta", payload });
		expect(made.payload).toEqual(payload);
		const changed = await call("PATCH", `/v0/early_access_features/${made.id}`, {
			payload: { other: true },
		});
		expect(changed.body.payload).toEqual({ other: true });
		clock.now += 1000;
		const second = await create({ name: "Second", stage: "concept", payload: { b: 2 } });
		const listed = (await call("GET", "/v0/early_access_features")).body
			.early_access_features as Json[];
		expect(listed.map((one) => one.payload)).toEqual([{ other: true }, { b: 2 }]);
		const cleared = await call("PATCH", `/v0/early_access_features/${second.id}`, { payload: {} });
		expect(cleared.body.payload).toEqual({});
		const nulled = await call("POST", "/v0/early_access_features", {
			name: "Null",
			stage: "beta",
			payload: null,
		});
		expect([nulled.status, nulled.body.attr]).toEqual([400, "payload"]);
	});
});
