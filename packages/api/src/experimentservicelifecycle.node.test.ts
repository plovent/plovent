/**
 * Saved experiments' lifecycle and list (API.md §5.39), held to PostHog's
 * tests of its experiment service at `019dfc5109`
 * (`products/experiments/backend/test/test_experiment_service.py`): launch,
 * archive, end, pause, resume, reset, ship, the exposure cohort, and the
 * list's filters and orders. Each `ExperimentService` call is the HTTP call
 * that runs it, through `handleApi` over the in-memory flag store; PostHog's
 * `filter_experiments_queryset` is `GET /v0/experiments`, and its users are
 * tokens.
 *
 * Left out, as this API has none of them: the activity log, analytics
 * events, cleanup PRs (`flag_cleanup_task_id`) and a flag's archive
 * (`archived`, `feature_flag_auto_archived`): archive's opt-in turns the flag
 * off, and nothing else touches it. PostHog's flag is Rules v1, groups and a
 * multivariate split; here it is one Rules v2 experiment rule, so each test
 * reads that rule: pause and resume set its `paused`, where PostHog turns the
 * whole flag off, and ship rewrites its weights, `release_to_everyone` moving
 * the rule itself first, for everyone, rather than adding a catch-all.
 */

import { describe, expect, it } from "vitest";
import {
	type Answer,
	type ExperimentJson,
	experimentFilters,
	type Json,
	meanOf,
	project,
} from "./savedexperiments.fixture.ts";

const MINUTE = 60_000;
const DAY = 24 * 60 * MINUTE;

/** PostHog's `_DEFAULT_METRIC`: a mean of `$pageview`, its uuid `m1`. */
const DEFAULT_METRIC = { ...meanOf("$pageview"), uuid: "m1" };

/** PostHog's `_create_flag` split: `control` and `test`, 50 each. */
const CONTROL_TEST = [
	{ key: "control", weight: 50 },
	{ key: "test", weight: 50 },
];

/** The variants PostHog's tests rename a flag's to, out of band: no `control`. */
const CONTROL_LESS = [
	{ key: "variant_a", weight: 50, value: "variant_a" },
	{ key: "variant_b", weight: 50, value: "variant_b" },
];

const iso = (at: number) => new Date(at).toISOString();

/** A 400 saying PostHog's words, as its `ValidationError` does. */
function refusedWith(answer: Answer, words: string): void {
	expect(answer.status, JSON.stringify(answer.body)).toBe(400);
	expect(answer.body.detail).toContain(words);
}

/** A 200, its body the experiment. */
function ok(answer: Answer): ExperimentJson {
	expect(answer.status, JSON.stringify(answer.body)).toBe(200);
	return answer.body as ExperimentJson;
}

/** A flag's rules but for their variants: PostHog's `groups`, its release conditions. */
const conditions = (rules: Json[]) => rules.map(({ variants: _variants, ...rest }) => rest);

/** PostHog's `TestExperimentService` helpers, over a project of the fixture's. */
function service() {
	const p = project();
	/** PostHog's `_create_flag`: control and test for everyone, on. */
	const createFlag = (key: string) => p.makeFlag(key, experimentFilters(CONTROL_TEST));
	/** PostHog's `_create_launchable_experiment`: its metric, primary. */
	const launchable = (name: string, key: string, extra: Json = {}) =>
		p.create({
			name,
			feature_flag_key: key,
			metrics: [DEFAULT_METRIC],
			primary_metrics_ordered_uuids: ["m1"],
			...extra,
		});
	/** PostHog's `_create_running_experiment`: launched. */
	const running = async (name: string, key: string, extra: Json = {}) => {
		const made = await launchable(name, key, extra);
		return ok(await p.action(made.id, "launch"));
	};
	/** PostHog's `_create_ended_experiment`: launched, then its end date set, a minute on. */
	const ended = async (name: string, key: string, extra: Json = {}) => {
		const made = await running(name, key, extra);
		p.clock.now += MINUTE;
		return ok(await p.patch(made.id, { end_date: iso(p.clock.now) }));
	};
	/** A flag's rules changed through the flags API, as PostHog's tests save a flag. */
	const changeRules = async (key: string, change: (rules: Json[]) => Json[]) => {
		const flag = await p.flagOf(key);
		return p.call("PATCH", `/v0/flags/${key}`, {
			filters: { ...flag.filters, rules: change(flag.filters.rules) },
		});
	};
	/** Its experiment rule changed so. */
	const changeRule = (key: string, change: (rule: Json) => Json) =>
		changeRules(key, (rules) =>
			rules.map((rule) => (rule.rule_type === "experiment" ? change(rule) : rule)),
		);
	/** The names the list answers, in its order. */
	const listed = async (query = "") => {
		const found = await p.call("GET", `/v0/experiments${query === "" ? "" : `?${query}`}`);
		expect(found.status, JSON.stringify(found.body)).toBe(200);
		return (found.body.experiments as ExperimentJson[]).map((experiment) => experiment.name);
	};
	/** The names the list answers, as a set: sorted. */
	const named = async (query = "") => (await listed(query)).sort();
	/** Another token: PostHog's other user, who makes experiments as themselves. */
	const someone = async () => {
		const made = await p.call("POST", "/v0/tokens", {
			label: "someone",
			scopes: ["experiment:write"],
		});
		expect(made.status, JSON.stringify(made.body)).toBe(201);
		const token = made.body.token as string;
		return {
			id: made.body.id as string,
			create: async (body: Json) => {
				const answer = await p.call("POST", "/v0/experiments", body, token);
				expect(answer.status, JSON.stringify(answer.body)).toBe(201);
				return answer.body as ExperimentJson;
			},
		};
	};
	return {
		...p,
		createFlag,
		launchable,
		running,
		ended,
		changeRules,
		changeRule,
		listed,
		named,
		someone,
	};
}

describe("TestExperimentService", () => {
	// ------------------------------------------------------------------
	// Launch

	it("test_launch_experiment_success: a draft on a new flag launches, its flag turned on", async () => {
		const s = service();
		const made = await s.launchable("Launch Test", "launch-new-flag");
		expect(made.status).toBe("draft");
		expect((await s.flagOf("launch-new-flag")).active).toBe(false);

		const launched = ok(await s.action(made.id, "launch"));

		expect(launched.start_date).not.toBeNull();
		expect(launched.status).toBe("running");
		expect((await s.flagOf("launch-new-flag")).active).toBe(true);
	});

	it("test_launch_experiment_sets_fingerprints: launching fingerprints its metrics anew", async () => {
		const s = service();
		await s.createFlag("fp-launch");
		const made = await s.launchable("Fingerprint Launch", "fp-launch");
		// A draft's metrics have none here (null), where PostHog's are of no start date.
		const draft = made.metrics[0]?.fingerprint;

		const launched = ok(await s.action(made.id, "launch"));

		const fingerprint = launched.metrics[0]?.fingerprint;
		expect(fingerprint).toEqual(expect.any(String));
		expect(fingerprint).not.toBe(draft);
	});

	it("test_launch_experiment_already_running_raises: a second launch is refused", async () => {
		const s = service();
		const made = await s.running("Already Running", "already-running-flag");
		refusedWith(await s.action(made.id, "launch"), "already been launched");
	});

	it("test_launch_experiment_already_stopped_raises: an ended one is not launched again", async () => {
		const s = service();
		const made = await s.ended("Already Stopped", "already-stopped-flag");
		refusedWith(await s.action(made.id, "launch"), "already been launched");
	});

	it("test_launch_experiment_without_metrics: one with no metrics launches", async () => {
		const s = service();
		const made = await s.launchable("No Metrics", "no-metrics-flag", {
			metrics: [],
			primary_metrics_ordered_uuids: null,
		});

		const launched = ok(await s.action(made.id, "launch"));

		expect(launched.start_date).not.toBeNull();
		expect(launched.status).toBe("running");
	});

	it("test_launch_experiment_with_only_secondary_metrics: one with only secondary metrics launches", async () => {
		const s = service();
		await s.createFlag("secondary-only");
		const made = await s.create({
			name: "Secondary Only",
			feature_flag_key: "secondary-only",
			metrics_secondary: [DEFAULT_METRIC],
			secondary_metrics_ordered_uuids: ["m1"],
		});

		const launched = ok(await s.action(made.id, "launch"));

		expect(launched.start_date).not.toBeNull();
		expect(launched.status).toBe("running");
	});

	it("test_launch_experiment_with_linked_active_flag: a flag already on stays on", async () => {
		const s = service();
		const flag = await s.createFlag("already-active");
		expect(flag.active).toBe(true);
		const made = await s.launchable("Linked Active Flag", "already-active");

		const launched = ok(await s.action(made.id, "launch"));

		expect(launched.start_date).not.toBeNull();
		expect(launched.status).toBe("running");
		expect((await s.flagOf("already-active")).active).toBe(true);
	});

	it("test_launch_experiment_with_linked_inactive_flag: a flag that is off is turned on", async () => {
		const s = service();
		await s.makeFlag("inactive-flag", experimentFilters(CONTROL_TEST), false);
		const made = await s.launchable("Linked Inactive Flag", "inactive-flag");

		const launched = ok(await s.action(made.id, "launch"));

		expect(launched.start_date).not.toBeNull();
		expect((await s.flagOf("inactive-flag")).active).toBe(true);
	});

	it("test_launch_experiment_with_linked_flag_preserves_conditions: the flag's release conditions are kept", async () => {
		const s = service();
		// PostHog's two groups, as Rules v2 has them: its experiment rule for people in the US at
		// 50%, then a rule for everyone.
		const us = { key: "country", value: "US", type: "person" };
		const filters = experimentFilters(CONTROL_TEST, { rollout_percentage: 50 });
		const [rule] = filters.rules as Json[];
		await s.makeFlag("custom-conditions", {
			...filters,
			rules: [
				{ ...rule, targeting: { properties: [us] } },
				{ rule_type: "targeted_release", targeting: { properties: [] }, value: "control" },
			],
		});
		const made = await s.launchable("Custom Conditions", "custom-conditions");

		ok(await s.action(made.id, "launch"));

		const rules = (await s.flagOf("custom-conditions")).filters.rules;
		expect(rules).toHaveLength(2);
		expect((rules[0]?.targeting as Json | undefined)?.properties).toEqual([us]);
		expect(rules[0]?.rollout_percentage).toBe(50);
	});

	it("test_launch_experiment_flag_modified_to_control_less_launches: launches, its baseline pinned to the first variant", async () => {
		const s = service();
		await s.createFlag("renamed-variants");
		const made = await s.launchable("Renamed Variants", "renamed-variants");
		const renamed = await s.changeRule("renamed-variants", (rule) => ({
			...rule,
			variants: CONTROL_LESS,
		}));
		expect(renamed.status, JSON.stringify(renamed.body)).toBe(200);

		const launched = ok(await s.action(made.id, "launch"));

		expect(launched.start_date).not.toBeNull();
		// PostHog's `stats_config["baseline_variant_key"]` is the top-level `baseline` here.
		expect((await s.get(made.id)).baseline).toBe("variant_a");
	});

	it("test_launch_via_start_date_patch_pins_baseline_for_control_less_flag: a start date sent pins it too", async () => {
		const s = service();
		await s.createFlag("patch-launch-flag");
		const made = await s.launchable("Patch Launch", "patch-launch-flag");
		const renamed = await s.changeRule("patch-launch-flag", (rule) => ({
			...rule,
			variants: CONTROL_LESS,
		}));
		expect(renamed.status, JSON.stringify(renamed.body)).toBe(200);

		const updated = ok(await s.patch(made.id, { start_date: iso(s.clock.now) }));

		expect(updated.status).not.toBe("draft");
		expect(updated.baseline).toBe("variant_a");
	});

	it("test_launch_web_experiment_flag_modified_to_control_less_raises: a web one whose flag lost `control` is not launched", async () => {
		const s = service();
		await s.createFlag("web-launch-flag");
		const made = await s.launchable("Web Launch", "web-launch-flag", { type: "web" });
		const renamed = await s.changeRule("web-launch-flag", (rule) => ({
			...rule,
			variants: CONTROL_LESS,
		}));
		expect(renamed.status, JSON.stringify(renamed.body)).toBe(200);

		refusedWith(await s.action(made.id, "launch"), "control");
	});

	it("test_launch_experiment_flag_reduced_to_single_variant_raises: a flag of one value is not launched", async () => {
		const s = service();
		await s.createFlag("single-variant");
		const made = await s.launchable("Single Variant", "single-variant");
		// A Rules v2 experiment rule cannot have one variant: the flags API refuses it.
		const one = await s.changeRule("single-variant", (rule) => ({
			...rule,
			variants: [{ key: "control", weight: 100, value: "control" }],
		}));
		expect(one.status, JSON.stringify(one.body)).toBe(400);
		// So the flag is cut to one value as it can be: `control` for everyone, in its rule's place.
		const cut = await s.changeRules("single-variant", () => [
			{ rule_type: "targeted_release", targeting: { properties: [] }, value: "control" },
		]);
		expect(cut.status, JSON.stringify(cut.body)).toBe(200);

		refusedWith(await s.action(made.id, "launch"), "at least 2 variants");
	});

	// ------------------------------------------------------------------
	// Archive

	it("test_archive_experiment_success: an ended one is archived, still stopped", async () => {
		const s = service();
		const made = await s.ended("Archive Test", "archive-flag");

		const archived = ok(await s.action(made.id, "archive"));

		expect(archived.archived).toBe(true);
		expect(archived.status).toBe("stopped");
	});

	it("test_archive_experiment_archives_disabled_flag: its flag, off, is left as it is", async () => {
		const s = service();
		const made = await s.ended("Archive Flag", "archive-linked-flag");
		const off = await s.call("PATCH", "/v0/flags/archive-linked-flag", { active: false });
		expect(off.status, JSON.stringify(off.body)).toBe(200);
		const before = await s.flagOf("archive-linked-flag");

		ok(await s.action(made.id, "archive"));

		// No flag archive here: an already-disabled flag is left alone.
		expect(await s.flagOf("archive-linked-flag")).toEqual(before);
	});

	it("test_archive_experiment_keeps_enabled_flag_unarchived: its flag, on, is left on", async () => {
		const s = service();
		const made = await s.ended("Archive Active Flag", "still-active-flag");
		const before = await s.flagOf("still-active-flag");
		expect(before.active).toBe(true);

		ok(await s.action(made.id, "archive"));

		// No flag archive here: the flag is left as it is, still serving.
		expect(await s.flagOf("still-active-flag")).toEqual(before);
	});

	it("test_archive_experiment_disables_and_archives_enabled_flag_when_opted_in: asked, its flag is turned off", async () => {
		const s = service();
		const made = await s.ended("Disable On Archive", "disable-on-archive");
		expect((await s.flagOf("disable-on-archive")).active).toBe(true);

		ok(await s.action(made.id, "archive", { disable_feature_flag: true }));

		// Turned off is all: no flag archive, nor `feature_flag_auto_archived`, here.
		expect((await s.flagOf("disable-on-archive")).active).toBe(false);
	});

	it("test_archive_experiment_keeps_flag_shared_with_live_experiment: a flag another experiment reads is left alone", async () => {
		const s = service();
		const made = await s.ended("Shared Flag", "shared-flag");
		const off = await s.call("PATCH", "/v0/flags/shared-flag", { active: false });
		expect(off.status, JSON.stringify(off.body)).toBe(200);
		await s.create({ name: "Other experiment on same flag", feature_flag_key: "shared-flag" });
		const before = await s.flagOf("shared-flag");

		ok(await s.action(made.id, "archive"));

		// No flag archive here: the flag is left as it is.
		expect(await s.flagOf("shared-flag")).toEqual(before);
	});

	it("test_archive_experiment_keeps_shared_flag_even_when_opted_in: asked, a flag another experiment reads stays on", async () => {
		const s = service();
		const made = await s.ended("Shared Opt In", "shared-opt-in-flag");
		await s.create({
			name: "Other experiment on same flag",
			feature_flag_key: "shared-opt-in-flag",
		});

		ok(await s.action(made.id, "archive", { disable_feature_flag: true }));

		expect((await s.flagOf("shared-opt-in-flag")).active).toBe(true);
	});

	it("test_unarchive_experiment_keeps_opted_in_flag_disabled: the flag the archive turned off stays off", async () => {
		const s = service();
		const made = await s.ended("Unarchive Opt In", "unarchive-opt-in-flag");
		ok(await s.action(made.id, "archive", { disable_feature_flag: true }));
		// PostHog's flag is archived; here it is turned off.
		expect((await s.flagOf("unarchive-opt-in-flag")).active).toBe(false);

		ok(await s.action(made.id, "unarchive"));

		// Re-enabling it is the user's decision; there is no flag archive to undo.
		expect((await s.flagOf("unarchive-opt-in-flag")).active).toBe(false);
	});

	it("test_unarchive_experiment_unarchives_flag: its flag, off, stays off", async () => {
		const s = service();
		const made = await s.ended("Unarchive Flag", "unarchive-linked-flag");
		const off = await s.call("PATCH", "/v0/flags/unarchive-linked-flag", { active: false });
		expect(off.status, JSON.stringify(off.body)).toBe(200);
		ok(await s.action(made.id, "archive"));

		ok(await s.action(made.id, "unarchive"));

		// No flag archive here, so none undone: the flag stays disabled, re-enabling it the user's decision.
		expect((await s.flagOf("unarchive-linked-flag")).active).toBe(false);
	});

	it("test_unarchive_experiment_keeps_manually_archived_flag: what the user did to the flag stays done", async () => {
		const s = service();
		const made = await s.ended("Manual Archive", "manually-archived-flag");
		// No flag archive here: the user's own change to the flag is turning it off.
		const off = await s.call("PATCH", "/v0/flags/manually-archived-flag", { active: false });
		expect(off.status, JSON.stringify(off.body)).toBe(200);
		const before = await s.flagOf("manually-archived-flag");
		ok(await s.action(made.id, "archive"));

		ok(await s.action(made.id, "unarchive"));

		expect(await s.flagOf("manually-archived-flag")).toEqual(before);
	});

	it("test_archive_experiment_already_archived_raises: a second archive is refused", async () => {
		const s = service();
		const made = await s.ended("Already Archived", "already-archived-flag");
		ok(await s.action(made.id, "archive"));

		refusedWith(await s.action(made.id, "archive"), "already archived");
	});

	describe("test_archive_experiment_not_ended_raises", () => {
		for (const [row, draft] of [
			["draft", true],
			["running", false],
		] as const) {
			it(row, async () => {
				const s = service();
				const made = await s.launchable(`Archive ${row}`, `archive-${row}-flag`);
				if (!draft) ok(await s.action(made.id, "launch"));

				refusedWith(await s.action(made.id, "archive"), "must be ended");
			});
		}
	});

	it("test_unarchive_experiment_success: unarchived, still stopped", async () => {
		const s = service();
		const made = await s.ended("Unarchive Test", "unarchive-flag");
		ok(await s.action(made.id, "archive"));

		const unarchived = ok(await s.action(made.id, "unarchive"));

		expect(unarchived.archived).toBe(false);
		expect(unarchived.status).toBe("stopped");
	});

	it("test_unarchive_experiment_not_archived_raises: one not archived is refused", async () => {
		const s = service();
		const made = await s.ended("Not Archived", "not-archived-flag");

		refusedWith(await s.action(made.id, "unarchive"), "not archived");
	});

	// ------------------------------------------------------------------
	// End

	it("test_end_experiment_success: a running one ends", async () => {
		const s = service();
		const made = await s.running("End Test", "end-flag");
		expect(made.status).toBe("running");
		expect(made.end_date).toBeNull();

		ok(await s.action(made.id, "end"));

		const ended = await s.get(made.id);
		expect(ended.status).toBe("stopped");
		expect(ended.end_date).not.toBeNull();
	});

	describe("test_end_experiment_leaves_feature_flag_unchanged", () => {
		for (const [row, flagActive] of [
			["active_flag", true],
			["paused_flag", false],
		] as const) {
			it(row, async () => {
				const s = service();
				const key = `end-flag-${row}`;
				const made = await s.running(`End Flag ${row}`, key);
				if (!flagActive) ok(await s.action(made.id, "pause"));
				// Pausing pauses its rule here, where PostHog turns the whole flag off: the flag stays on.
				const before = await s.flagOf(key);
				expect(before.active).toBe(true);
				expect((await s.ruleOf(key, made.flag_rule_id)).paused).toBe(!flagActive);

				ok(await s.action(made.id, "end"));

				const after = await s.flagOf(key);
				expect(after.active).toBe(before.active);
				expect(after.filters).toEqual(before.filters);
			});
		}
	});

	it("test_end_experiment_with_conclusion: ended with its conclusion and comment", async () => {
		const s = service();
		const made = await s.running("End Conclusion", "end-conclusion-flag");

		ok(
			await s.action(made.id, "end", {
				conclusion: "won",
				conclusion_comment: "Test variant clearly won",
			}),
		);

		const ended = await s.get(made.id);
		expect(ended.status).toBe("stopped");
		expect(ended.conclusion).toBe("won");
		expect(ended.conclusion_comment).toBe("Test variant clearly won");
	});

	it("test_end_experiment_draft_raises: a draft is not ended", async () => {
		const s = service();
		const made = await s.launchable("End Draft", "end-draft-flag");
		expect(made.status).toBe("draft");

		refusedWith(await s.action(made.id, "end"), "not been launched");
	});

	it("test_end_experiment_already_ended_raises: an ended one is not ended again", async () => {
		const s = service();
		const made = await s.ended("End Already", "end-already-flag");
		expect(made.status).toBe("stopped");

		refusedWith(await s.action(made.id, "end"), "already ended");
	});

	// ------------------------------------------------------------------
	// Pause and resume

	it("test_pause_experiment_success: its rule paused, started and not ended", async () => {
		const s = service();
		const made = await s.running("Pause Test", "pause-flag");
		expect((await s.flagOf("pause-flag")).active).toBe(true);
		expect(made.status).toBe("running");

		const paused = ok(await s.action(made.id, "pause"));

		// Its rule paused, where PostHog turns the whole flag off: the flag stays on.
		expect((await s.ruleOf("pause-flag", made.flag_rule_id)).paused).toBe(true);
		expect((await s.flagOf("pause-flag")).active).toBe(true);
		expect(paused.start_date).not.toBeNull();
		expect(paused.end_date).toBeNull();
		// PostHog's `is_paused`; its `is_running`, still true, is the dates above.
		expect(paused.status).toBe("paused");
		// No activity log here.
	});

	it("test_resume_experiment_success: its rule unpaused, its flag on", async () => {
		const s = service();
		const made = await s.running("Resume Test", "resume-flag");
		ok(await s.action(made.id, "pause"));
		expect((await s.ruleOf("resume-flag", made.flag_rule_id)).paused).toBe(true);

		const resumed = ok(await s.action(made.id, "resume"));

		expect((await s.ruleOf("resume-flag", made.flag_rule_id)).paused).toBe(false);
		expect((await s.flagOf("resume-flag")).active).toBe(true);
		expect(resumed.start_date).not.toBeNull();
		expect(resumed.end_date).toBeNull();
		// No activity log here.
	});

	it("test_pause_experiment_already_paused_raises: a second pause is refused", async () => {
		const s = service();
		const made = await s.running("Already Paused", "already-paused-flag");
		ok(await s.action(made.id, "pause"));

		refusedWith(await s.action(made.id, "pause"), "already paused");
	});

	it("test_resume_experiment_not_paused_raises: one not paused is not resumed", async () => {
		const s = service();
		const made = await s.running("Not Paused", "not-paused-flag");

		refusedWith(await s.action(made.id, "resume"), "not paused");
	});

	describe("test_pause_experiment_wrong_state_raises", () => {
		for (const state of ["draft", "ended"]) {
			it(state, async () => {
				const s = service();
				const made =
					state === "draft"
						? await s.launchable("Pause Draft", `pause-${state}-flag`)
						: await s.ended("Pause Ended", `pause-${state}-flag`);

				expect((await s.action(made.id, "pause")).status).toBe(400);
			});
		}
	});

	describe("test_resume_experiment_wrong_state_raises", () => {
		for (const state of ["draft", "ended"]) {
			it(state, async () => {
				const s = service();
				const made =
					state === "draft"
						? await s.launchable("Resume Draft", `resume-${state}-flag`)
						: await s.ended("Resume Ended", `resume-${state}-flag`);

				expect((await s.action(made.id, "resume")).status).toBe(400);
			});
		}
	});

	// ------------------------------------------------------------------
	// Reset

	describe("test_reset_experiment_success", () => {
		for (const state of ["running", "ended"]) {
			it(state, async () => {
				const s = service();
				const made =
					state === "running"
						? await s.running("Reset Running", `reset-${state}-flag`)
						: await s.ended("Reset Ended", `reset-${state}-flag`);
				expect(made.status).toBe(state === "running" ? "running" : "stopped");
				// No cleanup PRs here, so no `flag_cleanup_task_id` to set or clear.

				ok(await s.action(made.id, "reset"));

				const reset = await s.get(made.id);
				expect(reset.status).toBe("draft");
				expect(reset.start_date).toBeNull();
				expect(reset.end_date).toBeNull();
				expect(reset.archived).toBe(false);
				expect(reset.conclusion).toBeNull();
				expect(reset.conclusion_comment).toBeNull();
				// No activity log here.
			});
		}
	});

	it("test_reset_experiment_leaves_feature_flag_unchanged: its flag stays on", async () => {
		const s = service();
		const made = await s.running("Reset Flag", "reset-flag-unchanged");
		expect((await s.flagOf("reset-flag-unchanged")).active).toBe(true);

		ok(await s.action(made.id, "reset"));

		expect((await s.flagOf("reset-flag-unchanged")).active).toBe(true);
	});

	it("test_reset_draft_experiment_raises: a draft is not reset", async () => {
		const s = service();
		const made = await s.launchable("Reset Draft", "reset-draft-flag");
		expect(made.status).toBe("draft");

		refusedWith(await s.action(made.id, "reset"), "already in draft state");
	});

	// ------------------------------------------------------------------
	// Ship a variant

	it("test_ship_variant_running_experiment_default_preserves_groups: ended, the split flipped, the rules kept", async () => {
		const s = service();
		const made = await s.running("Ship Running", "ship-running-flag");
		expect(made.status).toBe("running");
		const before = (await s.flagOf("ship-running-flag")).filters.rules;

		ok(
			await s.action(made.id, "ship_variant", {
				variant_key: "test",
				conclusion: "won",
			}),
		);

		const shipped = await s.get(made.id);
		expect(shipped.status).toBe("stopped");
		expect(shipped.end_date).not.toBeNull();
		expect(shipped.conclusion).toBe("won");
		const rule = await s.ruleOf("ship-running-flag", made.flag_rule_id);
		expect(rule.variants).toContainEqual(expect.objectContaining({ key: "test", weight: 100 }));
		expect(rule.variants).toContainEqual(expect.objectContaining({ key: "control", weight: 0 }));
		// By default its rules are kept as they were, but for the weights: nothing put before them.
		expect(conditions((await s.flagOf("ship-running-flag")).filters.rules)).toEqual(
			conditions(before),
		);
	});

	it("test_ship_variant_running_experiment_release_to_everyone_prepends_catch_all: its rule first, for everyone", async () => {
		const s = service();
		const made = await s.running("Ship Running Everyone", "ship-running-everyone-flag");
		expect(made.status).toBe("running");
		const before = (await s.flagOf("ship-running-everyone-flag")).filters.rules;

		ok(
			await s.action(made.id, "ship_variant", {
				variant_key: "test",
				release_to_everyone: true,
				conclusion: "won",
			}),
		);

		const shipped = await s.get(made.id);
		expect(shipped.status).toBe("stopped");
		expect(shipped.conclusion).toBe("won");
		const [first, ...rest] = (await s.flagOf("ship-running-everyone-flag")).filters.rules;
		expect(first?.variants).toContainEqual(expect.objectContaining({ key: "test", weight: 100 }));
		expect(first?.variants).toContainEqual(expect.objectContaining({ key: "control", weight: 0 }));
		// No catch-all made, nor its "Added automatically": the rule itself is first, for everyone at 100%.
		expect(first?.id).toBe(made.flag_rule_id);
		expect(first?.targeting).toEqual({ properties: [] });
		expect(first?.rollout_percentage).toBe(100);
		expect(first?.description).toBeUndefined();
		// The flag's other rules after it, as they were.
		expect(rest).toEqual(before.filter((rule) => rule.id !== made.flag_rule_id));
	});

	it("test_ship_variant_default_preserves_scoped_release_condition: a rule scoped to EU people stays scoped", async () => {
		const s = service();
		const made = await s.running("Ship Scoped", "ship-scoped-flag");
		// PostHog's one group for EU people: here, its experiment rule's targeting.
		const scoped = await s.changeRule("ship-scoped-flag", (rule) => ({
			...rule,
			targeting: {
				properties: [{ key: "country", value: "EU", operator: "exact", type: "person" }],
			},
			rollout_percentage: 100,
		}));
		expect(scoped.status, JSON.stringify(scoped.body)).toBe(200);
		const before = (await s.flagOf("ship-scoped-flag")).filters.rules;

		ok(await s.action(made.id, "ship_variant", { variant_key: "test" }));

		expect(conditions((await s.flagOf("ship-scoped-flag")).filters.rules)).toEqual(
			conditions(before),
		);
	});

	it("test_ship_variant_default_preserves_variant_override: a rule giving QA `control` stays first", async () => {
		const s = service();
		const made = await s.running("Ship Override", "ship-override-flag");
		// PostHog's group with a variant override: a rule giving QA `control`, before the experiment's.
		const override = await s.changeRules("ship-override-flag", (rules) => [
			{
				rule_type: "targeted_release",
				targeting: {
					properties: [
						{ key: "email", value: "qa@example.com", operator: "exact", type: "person" },
					],
				},
				value: "control",
			},
			...rules,
		]);
		expect(override.status, JSON.stringify(override.body)).toBe(200);
		const before = (await s.flagOf("ship-override-flag")).filters.rules;

		ok(await s.action(made.id, "ship_variant", { variant_key: "test" }));

		const rules = (await s.flagOf("ship-override-flag")).filters.rules;
		expect(conditions(rules)).toEqual(conditions(before));
		expect(rules[0]?.value).toBe("control");
	});

	it("test_ship_variant_already_stopped_experiment: its end date kept, its conclusion set, the split flipped", async () => {
		const s = service();
		const made = await s.ended("Ship Stopped", "ship-stopped-flag");
		expect(made.status).toBe("stopped");
		// Time passes, as between PostHog's calls.
		s.clock.now += MINUTE;

		ok(
			await s.action(made.id, "ship_variant", {
				variant_key: "test",
				conclusion: "won",
				conclusion_comment: "Shipping after end",
			}),
		);

		const shipped = await s.get(made.id);
		expect(shipped.status).toBe("stopped");
		expect(shipped.end_date).toBe(made.end_date);
		expect(shipped.conclusion).toBe("won");
		expect(shipped.conclusion_comment).toBe("Shipping after end");
		const rule = await s.ruleOf("ship-stopped-flag", made.flag_rule_id);
		expect(rule.variants).toContainEqual(expect.objectContaining({ key: "test", weight: 100 }));
	});

	it("test_ship_variant_preserves_existing_conclusion_when_not_provided: none sent, the one kept stays", async () => {
		const s = service();
		const made = await s.ended("Ship No Conclusion", "ship-no-conclusion-flag");
		ok(
			await s.patch(made.id, {
				conclusion: "won",
				conclusion_comment: "Test variant is the clear winner",
			}),
		);

		ok(await s.action(made.id, "ship_variant", { variant_key: "test" }));

		const shipped = await s.get(made.id);
		expect(shipped.conclusion).toBe("won");
		expect(shipped.conclusion_comment).toBe("Test variant is the clear winner");
	});

	it("test_ship_variant_draft_raises: a draft ships nothing", async () => {
		const s = service();
		const made = await s.launchable("Ship Draft", "ship-draft-flag");
		expect(made.status).toBe("draft");

		refusedWith(
			await s.action(made.id, "ship_variant", { variant_key: "test" }),
			"not been launched",
		);
	});

	it("test_ship_variant_invalid_variant_key_raises: a variant the flag does not have is refused", async () => {
		const s = service();
		const made = await s.running("Ship Invalid Variant", "ship-invalid-variant-flag");

		refusedWith(
			await s.action(made.id, "ship_variant", { variant_key: "nonexistent" }),
			"not found",
		);
	});

	// ------------------------------------------------------------------
	// The exposure cohort

	it("test_create_exposure_cohort: a dynamic cohort, named for it, kept as its own", async () => {
		const s = service();
		await s.createFlag("cohort-flag");
		const made = await s.create({
			name: "Cohort Test",
			feature_flag_key: "cohort-flag",
			start_date: iso(s.clock.now),
		});

		const answer = await s.action(made.id, "exposure_cohort");

		expect(answer.status, JSON.stringify(answer.body)).toBe(201);
		const cohort = answer.body.cohort as Json;
		expect(cohort.name).toBe('Users exposed to experiment "Cohort Test"');
		expect(cohort.is_static).toBe(false);
		expect((await s.get(made.id)).exposure_cohort).toBe(cohort.id);
	});

	it("test_create_exposure_cohort_without_start_date_raises: a draft has none", async () => {
		const s = service();
		await s.createFlag("cohort-no-start");
		const made = await s.create({ name: "No Start", feature_flag_key: "cohort-no-start" });

		refusedWith(await s.action(made.id, "exposure_cohort"), "does not have a start date");
	});

	it("test_create_exposure_cohort_duplicate_raises: one that has one gets no other", async () => {
		const s = service();
		await s.createFlag("cohort-dup");
		const made = await s.create({
			name: "Dup Cohort",
			feature_flag_key: "cohort-dup",
			start_date: iso(s.clock.now),
		});
		// PostHog links a cohort made by hand; here only making its exposure cohort links one.
		const first = await s.action(made.id, "exposure_cohort");
		expect(first.status, JSON.stringify(first.body)).toBe(201);

		refusedWith(await s.action(made.id, "exposure_cohort"), "already has an exposure cohort");
	});

	// ------------------------------------------------------------------
	// The list: PostHog's `filter_experiments_queryset`

	it("test_filter_experiments_queryset_defaults_to_non_archived_non_deleted_for_list: neither archived nor deleted ones", async () => {
		const s = service();
		await s.create({ name: "Visible", feature_flag_key: "list-visible" });
		await s.create({ name: "Archived", feature_flag_key: "list-archived", archived: true });
		await s.create({ name: "Deleted", feature_flag_key: "list-deleted", deleted: true });

		expect(await s.named()).toEqual(["Visible"]);
	});

	it("test_filter_experiments_queryset_includes_deleted_on_restore_update: a deleted one is found only to be restored", async () => {
		const s = service();
		const made = await s.create({
			name: "Restore Me",
			feature_flag_key: "restore-me",
			deleted: true,
		});

		// PostHog's update queryset, asked with nothing and with `deleted` false (JSON's, not a string).
		expect((await s.patch(made.id, {})).status).toBe(404);
		expect(ok(await s.patch(made.id, { deleted: false })).id).toBe(made.id);
	});

	describe("test_filter_experiments_queryset_filters_by_status", () => {
		const all = ["Draft", "Paused", "Running", "Stopped"];
		for (const [row, status, expected] of [
			["draft", "draft", ["Draft"]],
			["running", "running", ["Running"]],
			["paused", "paused", ["Paused"]],
			["stopped", "stopped", ["Stopped"]],
			["complete", "complete", ["Stopped"]],
			["all", "all", all],
			["invalid", "bogus", all],
		] as const) {
			it(row, async () => {
				const s = service();
				const now = s.clock.now;
				await s.create({ name: "Draft", feature_flag_key: "status-draft" });
				await s.create({
					name: "Running",
					feature_flag_key: "status-running",
					start_date: iso(now - 2 * DAY),
				});
				const paused = await s.create({
					name: "Paused",
					feature_flag_key: "status-paused",
					start_date: iso(now - 2 * DAY),
				});
				// Paused as pausing pauses here: its rule, where PostHog's flag is turned off.
				ok(await s.action(paused.id, "pause"));
				await s.create({
					name: "Stopped",
					feature_flag_key: "status-stopped",
					start_date: iso(now - 4 * DAY),
					end_date: iso(now - DAY),
				});

				expect(await s.named(`status=${status}`)).toEqual(expected);
			});
		}
	});

	describe("test_filter_experiments_queryset_filters_by_common_query_params", () => {
		for (const [row, query, expected] of [
			// The admin token's id: PostHog's `self.user.id`.
			["created_by_id", "created_by_id=admin", ["Creator self", "Search match"]],
			["archived_true", "archived=true", ["Archived search"]],
			["archived_false", "archived=false", ["Creator other", "Creator self", "Search match"]],
			["search", "search=Search", ["Search match"]],
		] as const) {
			it(row, async () => {
				const s = service();
				const other = await s.someone();
				await s.create({ name: "Creator self", feature_flag_key: "created-by-self" });
				await other.create({ name: "Creator other", feature_flag_key: "created-by-other" });
				await s.create({ name: "Search match", feature_flag_key: "search-match" });
				await s.create({
					name: "Archived search",
					feature_flag_key: "archived-search",
					archived: true,
				});

				expect(await s.named(query)).toEqual(expected);
			});
		}
	});

	describe("test_filter_experiments_queryset_filters_by_multiple_created_by_ids", () => {
		for (const [row, filter, expected] of [
			[
				"json_list",
				(ids: string[]) => JSON.stringify([ids[0], ids[1]]),
				["Creator other", "Creator self"],
			],
			[
				"comma_separated",
				(ids: string[]) => `${ids[0]},${ids[2]}`,
				["Creator self", "Creator third"],
			],
			["single_id", (ids: string[]) => String(ids[1]), ["Creator other"]],
			["no_match", (ids: string[]) => JSON.stringify([ids[3]]), []],
		] as const) {
			it(row, async () => {
				const s = service();
				const other = await s.someone();
				const third = await s.someone();
				const unrelated = await s.someone();
				await s.create({ name: "Creator self", feature_flag_key: "created-by-self" });
				await other.create({ name: "Creator other", feature_flag_key: "created-by-other" });
				await third.create({ name: "Creator third", feature_flag_key: "created-by-third" });

				// Token ids, the admin's `admin`: PostHog's user ids.
				const ids = ["admin", other.id, third.id, unrelated.id];
				expect(await s.named(`created_by_id=${encodeURIComponent(filter(ids))}`)).toEqual(expected);
			});
		}
	});

	describe("test_filter_experiments_queryset_orders_by_duration", () => {
		for (const [row, order, expected] of [
			["ascending", "duration", ["Short", "Long"]],
			["descending", "-duration", ["Long", "Short"]],
		] as const) {
			it(row, async () => {
				const s = service();
				const now = s.clock.now;
				await s.create({
					name: "Short",
					feature_flag_key: "short-duration",
					start_date: iso(now - 2 * DAY),
					end_date: iso(now - DAY),
				});
				await s.create({
					name: "Long",
					feature_flag_key: "long-duration",
					start_date: iso(now - 4 * DAY),
					end_date: iso(now - DAY),
				});

				expect((await s.listed(`order=${order}`)).slice(0, 2)).toEqual(expected);
			});
		}
	});

	describe("test_filter_experiments_queryset_orders_by_status", () => {
		for (const [row, order, expected] of [
			["ascending", "status", ["Draft", "Running", "Stopped"]],
			["descending", "-status", ["Stopped", "Running", "Draft"]],
		] as const) {
			it(row, async () => {
				const s = service();
				const now = s.clock.now;
				await s.create({ name: "Draft", feature_flag_key: "order-status-draft" });
				await s.create({
					name: "Running",
					feature_flag_key: "order-status-running",
					start_date: iso(now - 2 * DAY),
				});
				await s.create({
					name: "Stopped",
					feature_flag_key: "order-status-stopped",
					start_date: iso(now - 4 * DAY),
					end_date: iso(now - DAY),
				});

				expect((await s.listed(`order=${order}`)).slice(0, 3)).toEqual(expected);
			});
		}
	});

	describe("test_filter_experiments_queryset_orders_by_conclusion", () => {
		for (const [row, order, expected] of [
			["ascending", "conclusion", ["Won", "Lost", "No conclusion"]],
			["descending", "-conclusion", ["No conclusion", "Lost", "Won"]],
		] as const) {
			it(row, async () => {
				const s = service();
				const won = await s.create({ name: "Won", feature_flag_key: "order-conclusion-won" });
				const lost = await s.create({ name: "Lost", feature_flag_key: "order-conclusion-lost" });
				await s.create({ name: "No conclusion", feature_flag_key: "order-conclusion-none" });
				ok(await s.patch(won.id, { conclusion: "won" }));
				ok(await s.patch(lost.id, { conclusion: "lost" }));

				expect((await s.listed(`order=${order}`)).slice(0, 3)).toEqual(expected);
			});
		}
	});

	it("test_filter_experiments_queryset_validates_feature_flag_id: a flag id that is not a number is refused", async () => {
		const s = service();
		refusedWith(
			await s.call("GET", "/v0/experiments?feature_flag_id=not-an-int"),
			"feature_flag_id must be an integer",
		);
	});
});
