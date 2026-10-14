/**
 * Web experiments (API.md §5.21), held to PostHog's tests of them at
 * `6e7cc9f` (`posthog/api/test/test_web_experiment.py`), but for what only
 * PostHog's Django has: its telemetry, its activity log, and soft-deleted
 * experiments, which only its experiments API makes. Its flag is v1, a
 * multivariate split; here it is one Rules v2 experiment rule, so each test
 * reads that rule, and `/flags` is asked what it answers. Launching and
 * ending are PostHog's experiments API's (`experiment_service.py`).
 */

import { evaluateFlags, MemoryFlagStore, sdkWebExperiments, type StoredFlag } from "@plovent/flags";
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

interface Experiment extends Json {
	id: number;
	name: string;
	feature_flag_key: string;
	variants: Record<string, Json>;
	status: string;
}

/** PostHog's fixture: `control` 70% and `test` 30%, each changing the header's text. */
const SUPERMAN = {
	control: {
		transforms: [
			{ html: "", text: "There goes Superman!", selector: "#page > #body > .header h1" },
		],
		rollout_percentage: 70,
	},
	test: {
		transforms: [{ html: "", text: "Up, UP and Away!", selector: "#page > #body > .header h1" }],
		rollout_percentage: 30,
	},
};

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
	const create = async (name = "Zero to Web Experiment", variants: unknown = SUPERMAN) => {
		const made = await call("POST", "/v0/web_experiments", { name, variants });
		expect(made.status, JSON.stringify(made.body)).toBe(201);
		return made.body as Experiment;
	};
	const flagOf = async (key: string) => {
		const found = await call("GET", `/v0/flags/${key}`);
		expect(found.status).toBe(200);
		return found.body as Json & { filters: { rules: Json[] }; active: boolean; name: string };
	};
	/** A change to a flag's experiment rule through the flags API, as a person makes one. */
	const changeRule = async (key: string, change: (rule: Json) => Json) => {
		const flag = await flagOf(key);
		const rules = flag.filters.rules.map((rule) =>
			rule.rule_type === "experiment" ? change(rule) : rule,
		);
		return call("PATCH", `/v0/flags/${key}`, { filters: { ...flag.filters, rules } });
	};
	/** What posthog-js reads from `/api/web_experiments`. */
	const served = async () => {
		const listed = await flags.list();
		return sdkWebExperiments(listed.webExperiments, listed.flags) as Experiment[];
	};
	/** What `/flags` gives this flag for someone. */
	const answer = async (key: string, distinctId = "ada") => {
		const flag = (await flags.get(key)) as StoredFlag;
		const { flags: results } = await evaluateFlags(
			[flag],
			{ distinctId, personProperties: {}, complete: true },
			{ timezone: "UTC", now: clock.now, explicitExactMatching: true },
		);
		const outcome = results.get(key)?.outcome as { value?: unknown } | undefined;
		return outcome && "value" in outcome ? outcome.value : undefined;
	};
	return { call, create, flagOf, changeRule, served, answer, flags, clock };
}

/** A flag's experiment rule's variants, as `{key, weight, value}`. */
const variantsOf = (flag: { filters: { rules: Json[] } }) =>
	flag.filters.rules.find((rule) => rule.rule_type === "experiment")?.variants;

describe("TestWebExperiment", () => {
	it("test_can_create_basic_web_experiment: a draft, its flag an experiment rule of its variants, off", async () => {
		const { create, flagOf } = project();
		const made = await create();
		expect(made.id).toBe(1);
		expect(made.feature_flag_key).toMatch(
			/^zero-to-web-experiment-web-experiment-feature-[0-9a-f]{10}$/,
		);
		const flag = await flagOf(made.feature_flag_key);
		expect(variantsOf(flag)).toEqual([
			{ key: "control", weight: 70, value: "control" },
			{ key: "test", weight: 30, value: "test" },
		]);
		const rule = flag.filters.rules[0] as Json;
		expect([rule.experiment_id, rule.rollout_percentage, rule.targeting]).toEqual([
			made.id,
			100,
			{ properties: [] },
		]);
		expect([flag.name, flag.active]).toEqual([
			"Feature Flag for Experiment Zero to Web Experiment",
			false,
		]);
		expect(made).toEqual({
			id: 1,
			name: "Zero to Web Experiment",
			created_at: "2026-01-01T00:00:00Z",
			feature_flag_key: made.feature_flag_key,
			variants: SUPERMAN,
			status: "draft",
			start_date: null,
			end_date: null,
			created_by: "admin",
		});
	});

	it("test_can_list_active_web_experiments: drafts and running ones, not ended ones", async () => {
		const { create, call, served, clock } = project();
		await create("active_web_experiment");
		clock.now += 1000;
		const completed = await create("completed_web_experiment");
		expect((await call("POST", `/v0/web_experiments/${completed.id}/launch`)).status).toBe(200);
		expect((await served()).map((one) => one.name)).toEqual([
			"completed_web_experiment",
			"active_web_experiment",
		]);
		const ended = await call("POST", `/v0/web_experiments/${completed.id}/end`);
		expect([ended.status, ended.body.status]).toEqual([200, "stopped"]);
		expect((await served()).map((one) => one.name)).toEqual(["active_web_experiment"]);
	});

	it("test_can_delete_web_experiment: gone, its flag kept", async () => {
		const { create, call, flagOf, served } = project();
		const made = await create();
		expect((await call("DELETE", `/v0/web_experiments/${made.id}`)).status).toBe(204);
		expect((await call("GET", `/v0/web_experiments/${made.id}`)).status).toBe(404);
		expect((await call("DELETE", `/v0/web_experiments/${made.id}`)).status).toBe(404);
		expect((await flagOf(made.feature_flag_key)).active).toBe(false);
		expect(await served()).toEqual([]);
	});

	it("test_web_experiments_endpoint_handles_missing_feature_flag_data: a flag without its rule gives the experiment's own split", async () => {
		const { create, call, flagOf, served } = project();
		const made = await create("edge_case_experiment");
		const flag = await flagOf(made.feature_flag_key);
		const changed = await call("PATCH", `/v0/flags/${made.feature_flag_key}`, {
			filters: { ...flag.filters, rules: [] },
		});
		expect(changed.status, JSON.stringify(changed.body)).toBe(200);
		const [experiment] = await served();
		expect(experiment?.variants).toEqual(SUPERMAN);
	});

	it("test_list_pages_experiments_with_equal_created_at: made at once, the newest id first", async () => {
		const { create, call } = project();
		const ids = [];
		for (const index of [0, 1, 2]) ids.push((await create(`Experiment ${index}`)).id);
		const listed = await call("GET", "/v0/web_experiments");
		expect(
			(listed.body.web_experiments as Experiment[]).map((experiment) => experiment.id),
		).toEqual([...ids].sort((a, b) => b - a));
	});

	it("test_web_experiments_endpoint_returns_correct_exposure_values: the flag's split, the experiment's changes", async () => {
		const { create, changeRule, served } = project();
		const made = await create("exposure_test_experiment");
		const changed = await changeRule(made.feature_flag_key, (rule) => ({
			...rule,
			variants: [
				{ key: "control", weight: 40, value: "control" },
				{ key: "test", weight: 60, value: "test" },
			],
		}));
		expect(changed.status, JSON.stringify(changed.body)).toBe(200);
		expect(await served()).toEqual([
			{
				id: made.id,
				name: "exposure_test_experiment",
				created_at: "2026-01-01T00:00:00Z",
				feature_flag_key: made.feature_flag_key,
				variants: {
					control: { rollout_percentage: 40, transforms: SUPERMAN.control.transforms },
					test: { rollout_percentage: 60, transforms: SUPERMAN.test.transforms },
				},
			},
		]);
	});

	it("test_web_experiments_endpoint_includes_new_feature_flag_variants: one only the flag has has only its share", async () => {
		const { create, changeRule, served } = project();
		const made = await create("new_variant_test");
		await changeRule(made.feature_flag_key, (rule) => ({
			...rule,
			variants: [
				{ key: "control", weight: 30, value: "control" },
				{ key: "test", weight: 30, value: "test" },
				{ key: "new_variant", weight: 40, value: "new_variant" },
			],
		}));
		const [experiment] = await served();
		expect(experiment?.variants).toEqual({
			control: { rollout_percentage: 30, transforms: SUPERMAN.control.transforms },
			test: { rollout_percentage: 30, transforms: SUPERMAN.test.transforms },
			new_variant: { rollout_percentage: 40 },
		});
	});

	describe("test_variant_update_round_trips_existing_flag_filters", () => {
		const cases: Array<[string, ((rules: Json[]) => Json[]) | null]> = [
			["as_created", null],
			[
				"release_conditions_and_payloads: a rule before it, and its own targeting",
				(rules) => [
					{
						rule_type: "targeted_release",
						targeting: {
							properties: [
								{ key: "email", type: "person", value: "@posthog.com", operator: "icontains" },
							],
						},
						value: "test",
					},
					...rules.map((rule) => ({
						...rule,
						targeting: {
							properties: [{ key: "plan", type: "person", value: ["pro"], operator: "exact" }],
						},
					})),
				],
			],
			[
				"empty_release_conditions: nobody in it",
				(rules) => rules.map((rule) => ({ ...rule, rollout_percentage: 0 })),
			],
		];
		for (const [name, override] of cases) {
			it(name, async () => {
				const { create, call, flagOf } = project();
				const made = await create("Round trip");
				if (override) {
					const flag = await flagOf(made.feature_flag_key);
					const changed = await call("PATCH", `/v0/flags/${made.feature_flag_key}`, {
						filters: { ...flag.filters, rules: override(flag.filters.rules) },
					});
					expect(changed.status, JSON.stringify(changed.body)).toBe(200);
				}
				const before = (await flagOf(made.feature_flag_key)).filters;
				const updated = await call("PATCH", `/v0/web_experiments/${made.id}`, {
					variants: { control: { rollout_percentage: 40 }, test: { rollout_percentage: 60 } },
				});
				expect(updated.status, JSON.stringify(updated.body)).toBe(200);
				expect((await flagOf(made.feature_flag_key)).filters).toEqual({
					...before,
					rules: before.rules.map((rule) =>
						rule.rule_type === "experiment"
							? {
									...rule,
									variants: [
										{ key: "control", weight: 40, value: "control" },
										{ key: "test", weight: 60, value: "test" },
									],
								}
							: rule,
					),
				});
				expect((updated.body as Experiment).variants).toEqual({
					control: { rollout_percentage: 40 },
					test: { rollout_percentage: 60 },
				});
			});
		}
	});

	it("test_accepts_safe_html_with_formatting: kept as sent", async () => {
		const { create, call } = project();
		const html = `<div class="flex h-4 items-center justify-center lg:h-12">
  <div class="hidden lg:block" data-testid="nav-container">
    <div class="flex h-full w-full">
      <a href="https://example.com" class="nav-link">Link</a>
      <span>Text content</span>
    </div>
  </div>
</div>`;
		const made = await create("Safe HTML Test", {
			control: {
				transforms: [{ html: "", text: "Safe", selector: "#test" }],
				rollout_percentage: 50,
			},
			test: {
				transforms: [{ html, text: "Safe <b>formatted</b> text", selector: "#test" }],
				rollout_percentage: 50,
			},
		});
		const found = (await call("GET", `/v0/web_experiments/${made.id}`)).body as Experiment;
		const transform = (found.variants.test?.transforms as Json[] | undefined)?.[0];
		expect([transform?.html, transform?.text]).toEqual([html, "Safe <b>formatted</b> text"]);
	});
});

describe("TestWebExperimentValidationNoDB", () => {
	const refused = async (variants: unknown, expected: string) => {
		const { call } = project();
		const answer = await call("POST", "/v0/web_experiments", { name: "x", variants });
		expect(answer.status).toBe(400);
		expect(answer.body.detail?.toLowerCase()).toContain(expected);
		return answer.body;
	};
	const withTransform = (transform: Json) => ({
		control: { rollout_percentage: 50 },
		test: { rollout_percentage: 50, transforms: [transform] },
	});

	const XSS: Array<[string, Json, string, string]> = [
		[
			"script tag in text",
			{ selector: "#t", text: '<script>alert("x")</script>' },
			"script",
			"Transform text in variant 'test' contains disallowed <script> tags",
		],
		[
			"event handler in html",
			{ selector: "#t", html: '<img src=x onerror="alert(1)">' },
			"event handler",
			"Transform html in variant 'test' contains disallowed event handlers (onclick, onerror, etc.)",
		],
		[
			"javascript protocol in html",
			{ selector: "#t", html: '<a href="javascript:alert(1)">x</a>' },
			"javascript:",
			"Transform html in variant 'test' contains disallowed javascript: protocol",
		],
		[
			"iframe in html",
			{ selector: "#t", html: '<iframe src="https://evil.com"></iframe>' },
			"iframe",
			"Transform html in variant 'test' contains disallowed <iframe> tags",
		],
		[
			"object tag in html",
			{ selector: "#t", html: "<object data=x></object>" },
			"object",
			"Transform html in variant 'test' contains disallowed <object> or <embed> tags",
		],
		[
			"data:text/html in html",
			{ selector: "#t", html: "data:text/html,<b>x</b>" },
			"data:text/html",
			"Transform html in variant 'test' contains disallowed data:text/html",
		],
	];
	for (const [name, transform, expected, detail] of XSS) {
		it(`test_rejects_xss_in_transform: ${name}`, async () => {
			const body = await refused(withTransform(transform), expected);
			expect([body.detail, body.attr]).toEqual([detail, "variants"]);
		});
	}

	it("test_rejects_missing_control_variant", async () => {
		const body = await refused({ test: { rollout_percentage: 50 } }, "control variant");
		expect(body.detail).toBe("Experiment should contain a control variant");
	});

	it("test_rejects_variant_without_rollout_percentage", async () => {
		const body = await refused({ control: {} }, "rollout percentage");
		expect(body.detail).toBe("Experiment variant 'control' does not have any rollout percentage");
	});

	it("test_rejects_non_control_transform_without_selector", async () => {
		const body = await refused(
			{
				control: { rollout_percentage: 50 },
				test: { rollout_percentage: 50, transforms: [{ text: "hi" }] },
			},
			"selector",
		);
		expect(body.detail).toBe(
			"Experiment transform [$0] variant 'test' does not have a valid selector",
		);
	});

	it("the rest of `validate`: none, not a dictionary, or an empty one", async () => {
		expect((await refused(undefined, "any variants")).detail).toBe(
			"Experiment does not have any variants",
		);
		expect((await refused(null, "any variants")).detail).toBe(
			"Experiment does not have any variants",
		);
		expect((await refused("abc", "dictionary")).detail).toBe(
			"Experiment variants should be a dictionary of keys -> transforms",
		);
		expect((await refused([], "control")).detail).toBe(
			"Experiment should contain a control variant",
		);
		expect((await refused({}, "control")).detail).toBe(
			"Experiment should contain a control variant",
		);
	});

	it("a control's changes are not checked; changes that are not a list are refused", async () => {
		const { create } = project();
		await create("Control unchecked", {
			control: { rollout_percentage: 50, transforms: [{ html: "<script>x</script>" }] },
			test: { rollout_percentage: 50 },
		});
		expect(
			(
				await refused(
					{ control: { rollout_percentage: 50 }, test: { rollout_percentage: 50, transforms: {} } },
					"list",
				)
			).detail,
		).toBe("Experiment variant 'test' transforms should be a list");
	});
});

describe("its flag", () => {
	it("shares that do not add up to 100, or a key a flag cannot have, are refused as its variants", async () => {
		const { call } = project();
		const uneven = await call("POST", "/v0/web_experiments", {
			name: "Uneven",
			variants: { control: { rollout_percentage: 50 }, test: { rollout_percentage: 30 } },
		});
		expect([uneven.status, uneven.body.attr, uneven.body.detail]).toEqual([
			400,
			"variants",
			"The weights must add up to exactly 100.",
		]);
		const text = await call("POST", "/v0/web_experiments", {
			name: "Text",
			variants: { control: { rollout_percentage: "50" }, test: { rollout_percentage: 50 } },
		});
		expect([text.status, text.body.attr]).toEqual([400, "variants.control.rollout_percentage"]);
		const spaced = await call("POST", "/v0/web_experiments", {
			name: "Spaced",
			variants: { control: { rollout_percentage: 50 }, "my test": { rollout_percentage: 50 } },
		});
		expect([spaced.status, spaced.body.attr]).toEqual([400, "variants.my test"]);
		const lone = await call("POST", "/v0/web_experiments", {
			name: "Lone",
			variants: { control: { rollout_percentage: 100 } },
		});
		expect([lone.status, lone.body.attr]).toEqual([400, "variants"]);
		expect((await call("GET", "/v0/web_experiments")).body.web_experiments).toEqual([]);
		expect((await call("GET", "/v0/flags")).body.flags).toEqual([]);
	});

	it("a name too long for its flag's key is refused", async () => {
		const { call } = project();
		const answer = await call("POST", "/v0/web_experiments", {
			name: "a".repeat(400),
			variants: SUPERMAN,
		});
		expect([answer.status, answer.body.attr]).toEqual([400, "name"]);
	});

	it("every change sends its variants, as PostHog asks", async () => {
		const { create, call } = project();
		const made = await create();
		const renamed = await call("PATCH", `/v0/web_experiments/${made.id}`, { name: "Renamed" });
		expect([renamed.status, renamed.body.detail]).toEqual([
			400,
			"Experiment does not have any variants",
		]);
		const both = await call("PATCH", `/v0/web_experiments/${made.id}`, {
			name: "Renamed",
			variants: SUPERMAN,
		});
		expect([both.status, both.body.name]).toEqual([200, "Renamed"]);
	});

	it("launched, its flag gives each person a variant; a draft's gives nobody one", async () => {
		const { create, call, answer, flagOf } = project();
		const made = await create();
		expect(await answer(made.feature_flag_key)).toBeUndefined();
		const launched = await call("POST", `/v0/web_experiments/${made.id}/launch`);
		expect([launched.status, launched.body.status, launched.body.start_date]).toEqual([
			200,
			"running",
			"2026-01-01T00:00:00Z",
		]);
		expect((await flagOf(made.feature_flag_key)).active).toBe(true);
		const seen = new Set<unknown>();
		for (let index = 0; index < 50; index++)
			seen.add(await answer(made.feature_flag_key, `person-${index}`));
		expect([...seen].sort()).toEqual(["control", "test"]);
	});

	it("launched and ended once each, in order, as PostHog's experiments API allows", async () => {
		const { create, call, flagOf, clock } = project();
		const made = await create();
		const early = await call("POST", `/v0/web_experiments/${made.id}/end`);
		expect([early.status, early.body.detail]).toEqual([
			400,
			"Experiment has not been launched yet.",
		]);
		await call("POST", `/v0/web_experiments/${made.id}/launch`);
		const again = await call("POST", `/v0/web_experiments/${made.id}/launch`);
		expect([again.status, again.body.detail]).toEqual([
			400,
			"Experiment has already been launched.",
		]);
		clock.now += 60_000;
		const ended = await call("POST", `/v0/web_experiments/${made.id}/end`);
		expect([ended.body.status, ended.body.end_date]).toEqual(["stopped", "2026-01-01T00:01:00Z"]);
		// Ended, its flag is left on: people keep their variant.
		expect((await flagOf(made.feature_flag_key)).active).toBe(true);
		const twice = await call("POST", `/v0/web_experiments/${made.id}/end`);
		expect([twice.status, twice.body.detail]).toEqual([400, "Experiment has already ended."]);
		expect((await call("POST", "/v0/web_experiments/99/launch")).status).toBe(404);
	});

	it("running, none of its variants goes: through it, or through the flags API; nor its flag", async () => {
		const { create, call, changeRule } = project();
		const made = await create("Running one");
		await call("POST", `/v0/web_experiments/${made.id}/launch`);
		const message = `Cannot remove variant(s) 'test' from a feature flag that is linked to running experiment(s): "Running one" (ID: ${made.id}). Please stop the experiment(s) before removing variants.`;
		const narrowed = await call("PATCH", `/v0/web_experiments/${made.id}`, {
			variants: { control: { rollout_percentage: 100 }, other: { rollout_percentage: 0 } },
		});
		expect([narrowed.status, narrowed.body.attr, narrowed.body.detail]).toEqual([
			400,
			"variants",
			message,
		]);
		const direct = await changeRule(made.feature_flag_key, (rule) => ({
			...rule,
			variants: [
				{ key: "control", weight: 50, value: "control" },
				{ key: "other", weight: 50, value: "other" },
			],
		}));
		expect([direct.status, direct.body.detail]).toEqual([400, message]);
		// Shares may move, and variants may come.
		const reshared = await call("PATCH", `/v0/web_experiments/${made.id}`, {
			variants: {
				...SUPERMAN,
				control: { ...SUPERMAN.control, rollout_percentage: 60 },
				more: { rollout_percentage: 10 },
			},
		});
		expect(reshared.status, JSON.stringify(reshared.body)).toBe(200);
		const deleted = await call("DELETE", `/v0/flags/${made.feature_flag_key}`);
		expect([deleted.status, deleted.body.detail]).toEqual([
			400,
			`Cannot delete a feature flag that is linked to running experiment(s): "Running one" (ID: ${made.id}). Please stop the experiment(s) before deleting the flag.`,
		]);
		await call("POST", `/v0/web_experiments/${made.id}/end`);
		expect((await call("DELETE", `/v0/flags/${made.feature_flag_key}`)).status).toBe(204);
	});

	it("a draft's flag deleted: served tombstoned, its own split, and it cannot launch", async () => {
		const { create, call, served } = project();
		const made = await create();
		expect((await call("DELETE", `/v0/flags/${made.feature_flag_key}`)).status).toBe(204);
		const [experiment] = await served();
		expect(experiment?.feature_flag_key).toBe(`${made.feature_flag_key}:deleted:1`);
		expect(experiment?.variants).toEqual(SUPERMAN);
		const launched = await call("POST", `/v0/web_experiments/${made.id}/launch`);
		expect([launched.status, launched.body.detail]).toEqual([
			400,
			"Experiment cannot be launched because its feature flag has been deleted.",
		]);
		// Changed, it keeps its variants; there is no flag to change.
		const changed = await call("PATCH", `/v0/web_experiments/${made.id}`, {
			variants: { control: { rollout_percentage: 50 }, test: { rollout_percentage: 50 } },
		});
		expect(changed.status).toBe(200);
	});

	it("a flag that lost its experiment rule cannot take a change, nor launch", async () => {
		const { create, call, flagOf } = project();
		const made = await create();
		const flag = await flagOf(made.feature_flag_key);
		await call("PATCH", `/v0/flags/${made.feature_flag_key}`, {
			filters: { ...flag.filters, rules: [] },
		});
		const changed = await call("PATCH", `/v0/web_experiments/${made.id}`, { variants: SUPERMAN });
		expect(changed.status).toBe(409);
		const launched = await call("POST", `/v0/web_experiments/${made.id}/launch`);
		expect([launched.status, launched.body.detail]).toEqual([
			400,
			"Feature flag must have at least 2 variants (a baseline and at least one test variant)",
		]);
	});

	it("a flag without a control cannot launch: PostHog's `_assert_web_experiment_has_control`", async () => {
		const { create, call, changeRule } = project();
		const made = await create();
		await changeRule(made.feature_flag_key, (rule) => ({
			...rule,
			variants: [
				{ key: "baseline", weight: 50, value: "baseline" },
				{ key: "test", weight: 50, value: "test" },
			],
		}));
		const launched = await call("POST", `/v0/web_experiments/${made.id}/launch`);
		expect([launched.status, launched.body.detail]).toEqual([
			400,
			"Web experiments require a variant with key 'control'",
		]);
	});

	it("its flag is an experiment's: no early access feature or survey takes it", async () => {
		const { create, call, flagOf } = project();
		const made = await create();
		const flag = await flagOf(made.feature_flag_key);
		const feature = await call("POST", "/v0/early_access_features", {
			name: "Taken",
			stage: "beta",
			feature_flag_id: flag.id,
		});
		expect(feature.status).toBe(400);
		const survey = await call("POST", "/v0/surveys", {
			name: "Taken",
			type: "popover",
			questions: [{ type: "open", question: "Why?" }],
			targeting_flag_id: flag.id,
		});
		expect([survey.status, survey.body.detail]).toEqual([
			400,
			`The feature flag ${made.feature_flag_key} already belongs to an experiment. Pick a different flag, or edit this one where it is already used.`,
		]);
	});

	it("ids are the project's, never used twice; an id that is not one finds none", async () => {
		const { create, call } = project();
		expect((await create("One")).id).toBe(1);
		const two = await create("Two");
		await call("DELETE", `/v0/web_experiments/${two.id}`);
		expect((await create("Three")).id).toBe(3);
		expect((await call("GET", "/v0/web_experiments/abc")).status).toBe(404);
		expect((await call("GET", "/v0/web_experiments/0")).status).toBe(404);
	});
});
