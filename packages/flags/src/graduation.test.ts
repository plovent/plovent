// Graduating a flag (API.md §5.54), pure: the answers a flag can give, a
// build's manifest read strictly, where a flag is read and when it went,
// whether a flag may graduate, whether the deploy without it is seen, and
// which flags are stale.

import { describe, expect, it } from "vitest";
import type { StoredExperiment } from "./experiments.ts";
import {
	answersOf,
	type CodeReference,
	experimentOfFlag,
	graduationChecks,
	MAX_REFERENCES,
	observedDeploy,
	oneAnswerOf,
	readManifest,
	referencesOf,
	staleFlags,
	type StoredGraduation,
	type StoredManifest,
} from "./graduation.ts";
import type { StoredFlag } from "./store.ts";
import type { Rule } from "./types.ts";

const DAY = 86_400_000;
const NOW = Date.parse("2026-11-14T12:00:00Z");

const base = {
	targeting: { properties: [] },
	on_rollout_miss: "return_default" as const,
	assignment_algorithm: "sha1_60_v1" as const,
	seed: "s",
};

function flag(key: string, rules: Rule[], more: Partial<StoredFlag> = {}): StoredFlag {
	return {
		id: key.length * 7 + key.charCodeAt(0),
		key,
		name: key,
		active: true,
		deleted: false,
		version: 3,
		evaluation_runtime: "all",
		evaluation_contexts: [],
		created_at: NOW - 90 * DAY,
		updated_at: NOW - 40 * DAY,
		created_by: "admin",
		filters: { version: 2, return_type: "string", default_value: null, rules },
		...more,
	};
}

const rollout = (pct: number, value: unknown = true, more: object = {}): Rule =>
	({
		...base,
		id: `r${pct}`,
		rule_type: "percentage_rollout",
		rollout_percentage: pct,
		value,
		...more,
	}) as Rule;

const experimentRule = (weights: [number, number], more: object = {}): Rule =>
	({
		...base,
		id: "exp-rule",
		rule_type: "experiment",
		experiment_id: 1,
		paused: false,
		rollout_percentage: 100,
		variants: [
			{ key: "control", weight: weights[0], value: "control" },
			{ key: "test", weight: weights[1], value: "test" },
		],
		...more,
	}) as Rule;

function experiment(on: StoredFlag, more: Partial<StoredExperiment> = {}): StoredExperiment {
	return {
		id: 1,
		type: "product",
		name: "Checkout",
		description: null,
		feature_flag_id: on.id,
		feature_flag_key: on.key,
		flag_rule_id: "exp-rule",
		external: false,
		external_variants: null,
		aggregation_group_type_index: null,
		web_variants: null,
		holdout_id: null,
		start_date: NOW - 30 * DAY,
		end_date: NOW - 10 * DAY,
		archived: false,
		deleted: false,
		conclusion: "won",
		conclusion_comment: null,
		metrics: [],
		metrics_secondary: [],
		saved_metrics: [],
		primary_metrics_ordered_uuids: null,
		secondary_metrics_ordered_uuids: null,
		excluded_variants: null,
		exposure: null,
		activation: null,
		multiple_variants: "exclude",
		filter_test_accounts: true,
		stats: {},
		baseline: null,
		only_matured: false,
		exposure_cohort: null,
		tags: [],
		soak: { variant: "test", started_at: NOW - 10 * DAY, ends_at: NOW - 3 * DAY },
		snapshot: null,
		version: 4,
		created_at: NOW - 31 * DAY,
		created_by: "admin",
		updated_at: NOW - 10 * DAY,
		...more,
	};
}

const ref = (key: string, line = 1, kind: CodeReference["kind"] = "useVariant"): CodeReference => ({
	key,
	kind,
	file: "src/page.tsx",
	line,
});

function manifest(
	id: number,
	references: CodeReference[],
	at = NOW - (10 - id) * DAY,
	more: Partial<StoredManifest> = {},
): StoredManifest {
	return {
		id,
		format: 1,
		build_id: `b${id}`,
		release: { name: "site", version: `v${id}` },
		site: "site",
		environment: "production",
		complete: true,
		unresolved: 0,
		references,
		uploaded_at: at,
		uploaded_by: "build",
		...more,
	};
}

describe("the answers a flag gives", () => {
	it("is one where everyone reached gets the same value, and why", () => {
		expect(oneAnswerOf(flag("off", [rollout(100)], { active: false }))).toEqual({
			value: false,
			why: "off",
		});
		expect(oneAnswerOf(flag("all", [rollout(100, "on")]))).toEqual({
			value: "on",
			why: "rolled_out",
		});
		expect(oneAnswerOf(flag("shipped", [experimentRule([0, 100])]))).toEqual({
			value: "test",
			why: "rolled_out",
		});
		expect(oneAnswerOf(flag("none", []))).toEqual({ value: null, why: "default" });
	});

	it("is several where a rollout misses, a rule targets some, a variant splits, or a holdout holds", () => {
		expect(answersOf(flag("half", [rollout(50, "on")]))).toEqual(["on", null]);
		expect(
			answersOf(
				flag("targeted", [
					rollout(100, "on", {
						targeting: { properties: [{ type: "person", key: "plan", value: "pro" }] },
					}),
				]),
			),
		).toEqual(["on", null]);
		expect(answersOf(flag("split", [experimentRule([50, 50])]))).toEqual(["control", "test"]);
		expect(
			answersOf(
				flag("held", [
					experimentRule([0, 100], { holdout: { id: 1, seed: "h", exclusion_percentage: 10 } }),
				]),
			),
		).toEqual([null, "test"]);
		// A miss that continues reaches the next rule, and past it the default.
		expect(
			answersOf(
				flag("onward", [rollout(50, "a", { on_rollout_miss: "continue" }), rollout(100, "b")]),
			),
		).toEqual(["a", "b"]);
		// A paused experiment gives everyone its default; a rule after an everyone-rule is never reached.
		expect(
			answersOf(flag("paused", [experimentRule([0, 100], { paused: true }), rollout(100, "x")])),
		).toEqual([null]);
	});
});

describe("a build's manifest", () => {
	it("is read strictly, each problem at its field", () => {
		const read = readManifest({
			format: 2,
			build_id: "",
			release: { name: "s" },
			references: [{ key: "a", kind: "useFlag", file: "f", line: 0 }],
			extra: true,
		});
		expect("problems" in read && read.problems.map((one) => one.attr)).toEqual([
			"extra",
			"format",
			"build_id",
			"release",
			"references[0].kind",
			"references[0].line",
		]);
		const many = readManifest({
			format: 1,
			build_id: "b",
			release: null,
			references: Array.from({ length: MAX_REFERENCES + 1 }, () => ref("a")),
		});
		expect("problems" in many && many.problems[0]?.attr).toBe("references");
	});

	it("keeps what it reads, and nothing else of a reference", () => {
		const read = readManifest({
			format: 1,
			build_id: "b",
			release: { name: "s", version: "1", commit: "abc" },
			references: [{ ...ref("a"), column: 3 }],
		});
		// A plugin that does not say where the build came from, or whether it named every read:
		// no site, no environment, not complete.
		expect(read).toEqual({
			manifest: {
				format: 1,
				build_id: "b",
				release: { name: "s", version: "1", commit: "abc" },
				site: null,
				environment: null,
				complete: false,
				unresolved: 0,
				references: [ref("a")],
			},
		});
		const said = readManifest({
			format: 1,
			build_id: "b",
			release: null,
			site: "web",
			environment: "production",
			complete: true,
			unresolved: 0,
			references: [],
		});
		expect(said).toMatchObject({
			manifest: { site: "web", environment: "production", complete: true, unresolved: 0 },
		});
		const wrong = readManifest({
			format: 1,
			build_id: "b",
			release: null,
			site: "",
			environment: 3,
			complete: "yes",
			unresolved: -1,
			references: [],
		});
		expect("problems" in wrong && wrong.problems.map((one) => one.attr)).toEqual([
			"site",
			"environment",
			"complete",
			"unresolved",
		]);
	});
});

describe("where a flag is read", () => {
	it("is the latest build's reads, and gone where an earlier build read it and none since does", () => {
		const kept = [
			manifest(3, [ref("b")]),
			manifest(2, [ref("b")]),
			manifest(1, [ref("a"), ref("b")]),
		];
		const a = referencesOf(kept, "a");
		expect(a.references).toEqual([]);
		expect(a.extinct).toMatchObject({ last_seen: { id: 1 }, gone: { id: 2 } });
		expect(referencesOf(kept, "b").extinct).toBeNull();
		expect(referencesOf(kept, "never").extinct).toBeNull();
		expect(referencesOf([], "a")).toEqual({
			references: [],
			manifest: null,
			extinct: null,
			incomplete: [],
		});
	});

	it("counts production builds alone, each site against its own, and none while a site's latest is incomplete", () => {
		const read = manifest(1, [ref("a")]);
		// A preview build of the graduation's own branch, a local build and a build from before
		// manifests said where they came from read nothing: none of them makes it extinct.
		for (const environment of ["preview", "development", null]) {
			const refs = referencesOf([manifest(2, [], undefined, { environment }), read], "a");
			expect(refs.extinct).toBeNull();
			expect(refs.references).toEqual([{ ...ref("a"), site: "site" }]);
		}
		// Another site's production build that never read it: the site still reads it.
		const docs = manifest(2, [], undefined, {
			site: "docs",
			release: { name: "docs", version: "1" },
		});
		expect(referencesOf([docs, read], "a")).toMatchObject({
			extinct: null,
			references: [{ key: "a", site: "site" }],
		});
		expect(observedDeploy(referencesOf([docs, read], "a"), NOW - 3 * DAY)).toMatchObject({
			unseen: expect.stringMatching(/still reads it/u),
		});
		// The site's own next production build without it: extinct, whatever the other site's.
		const gone = manifest(3, []);
		expect(referencesOf([gone, docs, read], "a").extinct).toMatchObject({
			last_seen: { id: 1, site: "site" },
			gone: { id: 3, site: "site" },
		});
		// Unless a site's latest could not name every read: not judged, and said.
		const unnamed = manifest(4, [], undefined, { complete: false, unresolved: 2 });
		const held = referencesOf([unnamed, gone, docs, read], "a");
		expect(held.extinct).toBeNull();
		expect(held.incomplete).toMatchObject([{ site: "site", unresolved: 2 }]);
		expect(observedDeploy(held, NOW - 30 * DAY)).toMatchObject({
			unseen: expect.stringMatching(/could not name every read/u),
		});
		const otherUnnamed = manifest(4, [], undefined, {
			site: "docs",
			release: { name: "docs", version: "2" },
			complete: false,
			unresolved: 0,
		});
		expect(referencesOf([otherUnnamed, gone, docs, read], "a").extinct).toBeNull();
	});

	it("names a slot flag's slot declaration, which is no read of the flag", () => {
		const kept = [manifest(2, [ref("hero", 4, "defineSlot")]), manifest(1, [ref("hero-test", 9)])];
		const refs = referencesOf(kept, "hero-test", "hero");
		expect(refs.references).toEqual([{ ...ref("hero", 4, "defineSlot"), site: "site" }]);
		expect(refs.extinct).toMatchObject({ last_seen: { id: 1 } });
		// A slot's own key in a `defineSlot` is never a read of a flag of that key.
		expect(referencesOf([manifest(1, [ref("hero", 4, "defineSlot")])], "hero").references).toEqual(
			[],
		);
	});
});

describe("whether a flag may graduate", () => {
	const shipped = flag("checkout", [experimentRule([0, 100])], { updated_at: NOW - 10 * DAY });
	const input = (more: Partial<Parameters<typeof graduationChecks>[0]> = {}) => ({
		flag: shipped,
		flags: [shipped],
		experiment: experiment(shipped),
		watch: { phase: "soak" as const, status: "cleared", reason: null },
		pending: 0,
		now: NOW,
		...more,
	});
	const status = (checked: ReturnType<typeof graduationChecks>) =>
		Object.fromEntries(checked.checks.map((one) => [one.id, one.status]));

	it("may once it gives one answer and its soak is over with nothing breached", () => {
		const checked = graduationChecks(input());
		expect(checked).toMatchObject({ value: "test", variant: "test", eligible: true });
		expect(status(checked)).toEqual({
			one_answer: "pass",
			soak: "pass",
			guardrails: "pass",
			dependents: "pass",
			pending_changes: "pass",
			holdout: "pass",
		});
		expect(checked.checks.find((one) => one.id === "holdout")?.detail).toMatch(
			/^No round of a global holdout holds it/u,
		);
	});

	it("waits while it soaks, where its soak breached, for its dependents and for a person", () => {
		const soaking = experiment(shipped, {
			soak: { variant: "test", started_at: NOW - DAY, ends_at: NOW + 6 * DAY },
		});
		expect(status(graduationChecks(input({ experiment: soaking }))).soak).toBe("fail");
		const breached = graduationChecks(
			input({
				watch: {
					phase: "soak",
					status: "watching",
					reason: null,
					soak_breached: { at: NOW - 2 * DAY, guardrails: ["Checkout errors"] },
				},
			}),
		);
		expect(breached.eligible).toBe(false);
		expect(breached.checks.find((one) => one.id === "guardrails")?.detail).toMatch(
			/Checkout errors breached/u,
		);
		const reader = flag("reader", [
			rollout(100, true, {
				targeting: {
					properties: [
						{ type: "flag", key: "checkout", operator: "flag_evaluates_to", value: "test" },
					],
				},
			}),
		]);
		const dependent = graduationChecks(input({ flags: [shipped, reader] }));
		expect(status(dependent).dependents).toBe("fail");
		expect(status(graduationChecks(input({ pending: 1 }))).pending_changes).toBe("fail");
		const split = flag("checkout", [experimentRule([50, 50])], { id: shipped.id });
		expect(status(graduationChecks(input({ flag: split, flags: [split] }))).one_answer).toBe(
			"fail",
		);
	});

	it("holds a ship the flag no longer serves as shipped, and soaks again from a change after it", () => {
		// Turned off after its ship: one answer, false, never what was soaked.
		const off = graduationChecks(input({ flag: { ...shipped, active: false } }));
		expect(off).toMatchObject({ eligible: false, variant: null });
		expect(off.checks.find((one) => one.id === "one_answer")).toMatchObject({
			status: "fail",
			detail: expect.stringMatching(/It is off/u),
		});
		// Shipped `test`, then given everyone the control by hand: one answer, not the soaked one.
		const swapped = flag("checkout", [experimentRule([100, 0])], {
			id: shipped.id,
			updated_at: NOW - 10 * DAY,
		});
		const back = graduationChecks(input({ flag: swapped, flags: [swapped] }));
		expect(back).toMatchObject({ eligible: false, variant: null, value: "control" });
		expect(status(back).one_answer).toBe("fail");
		// Edited two days ago, after its ship, though it still serves `test`: a week from the edit.
		const edited = { ...shipped, updated_at: NOW - 2 * DAY };
		const again = graduationChecks(input({ flag: edited, flags: [edited] }));
		expect(again.soak_ends_at).toBe(NOW + 5 * DAY);
		expect(status(again)).toMatchObject({ one_answer: "pass", soak: "fail" });
		expect(again.checks.find((one) => one.id === "soak")?.detail).toMatch(/after its ship/u);
	});

	it("is decided by the launched experiment, never a draft made since that no guardrail watched", () => {
		const shippedOne = experiment(shipped);
		const draft = experiment(shipped, {
			id: 2,
			start_date: null,
			end_date: null,
			created_at: NOW - DAY,
			soak: undefined,
		});
		delete draft.soak;
		expect(experimentOfFlag(shipped, [shippedOne, draft])?.id).toBe(1);
		expect(experimentOfFlag(shipped, [draft])?.id).toBe(2);
		const later = experiment(shipped, { id: 3, start_date: NOW - DAY, end_date: null });
		delete later.soak;
		expect(experimentOfFlag(shipped, [shippedOne, draft, later])?.id).toBe(3);
	});

	it("says a soak nothing watched, and an experiment's holdout, without holding it", () => {
		const unwatched = graduationChecks(
			input({
				watch: { phase: "soak", status: "stopped", reason: "Shipped: nothing watches it." },
			}),
		);
		expect(unwatched.eligible).toBe(true);
		expect(status(unwatched).guardrails).toBe("warn");
		const held = flag("checkout", [
			experimentRule([0, 100], { holdout: { id: 3, seed: "h", exclusion_percentage: 10 } }),
		]);
		const holdout = graduationChecks(input({ flag: held, flags: [held] }));
		expect(status(holdout).holdout).toBe("warn");
		expect(status(holdout).one_answer).toBe("fail");
	});

	it("reads an old ship's soak from its end, and a plain flag's from its last change", () => {
		const old = experiment(shipped, { end_date: NOW - 5 * DAY });
		delete old.soak;
		const checked = graduationChecks(input({ experiment: old, watch: null }));
		expect(checked.soak_ends_at).toBe(NOW + 2 * DAY);
		expect(status(checked)).toMatchObject({ soak: "fail", guardrails: "warn" });
		const plain = flag("plain", [rollout(100)], { updated_at: NOW - 8 * DAY });
		const alone = graduationChecks(
			input({ flag: plain, flags: [plain], experiment: null, watch: null }),
		);
		expect(alone.eligible).toBe(true);
		expect(alone.soak_ends_at).toBe(NOW - DAY);
	});
});

describe("whether the deploy without it is seen", () => {
	const soakEnds = NOW - 3 * DAY;

	it("is not while the latest build reads it, whatever came before", () => {
		const seen = observedDeploy(referencesOf([manifest(9, [ref("a", 12)])], "a"), soakEnds);
		expect(seen).toEqual({
			unseen: expect.stringMatching(/still reads it: src\/page\.tsx:12/u) as unknown as string,
		});
	});

	it("is, by extinction, or by a build after its soak where none ever read it", () => {
		const extinct = observedDeploy(
			referencesOf([manifest(9, []), manifest(8, [ref("a")])], "a"),
			soakEnds,
		);
		expect(extinct).toMatchObject({ observed: { how: "extinct", at: NOW - DAY } });
		const after = observedDeploy(referencesOf([manifest(9, [])], "a"), soakEnds);
		expect(after).toMatchObject({ observed: { how: "deployed", at: NOW - DAY } });
		// A preview build after its soak is no deploy of it.
		const preview = observedDeploy(
			referencesOf([manifest(9, [], NOW, { environment: "preview" })], "a"),
			soakEnds,
		);
		expect(preview).toMatchObject({ unseen: expect.stringMatching(/No production build/u) });
	});

	it("is not by a build from before its soak ended, nor with no build at all", () => {
		expect(
			observedDeploy(referencesOf([manifest(1, [], NOW - 5 * DAY)], "a"), soakEnds),
		).toMatchObject({
			unseen: expect.stringMatching(/No production build has been uploaded since its soak ended/u),
		});
		expect(observedDeploy(referencesOf([], "a"), soakEnds)).toMatchObject({
			unseen: expect.stringMatching(/override/u),
		});
	});
});

describe("stale flags", () => {
	it("are those giving one answer unchanged for 30 days; the rest held back, each with why", () => {
		const old = flag("old-launch", [rollout(100, "on")], { updated_at: NOW - 45 * DAY });
		const dead = flag("dead", [rollout(100)], { active: false, updated_at: NOW - 31 * DAY });
		const recent = flag("recent", [rollout(100)], { updated_at: NOW - 10 * DAY });
		const split = flag("split", [rollout(50)], { updated_at: NOW - 90 * DAY });
		const parent = flag("parent", [rollout(100)], { updated_at: NOW - 60 * DAY });
		const child = flag(
			"child",
			[
				rollout(50, true, {
					targeting: {
						properties: [
							{ type: "flag", key: "parent", operator: "flag_evaluates_to", value: true },
						],
					},
				}),
			],
			{ updated_at: NOW - 60 * DAY },
		);
		const asked = flag("asked", [rollout(100)], { updated_at: NOW - 60 * DAY });
		const soaking = flag("soaking", [experimentRule([0, 100])], { updated_at: NOW - 60 * DAY });
		const running = flag("running", [experimentRule([0, 100])], { updated_at: NOW - 60 * DAY });
		const archived = flag("archived", [rollout(100)], {
			active: false,
			updated_at: NOW - 60 * DAY,
		});
		const graduated = flag("graduated", [rollout(100)], { updated_at: NOW - 60 * DAY });
		const record = (on: StoredFlag, archivedAt: number | null): StoredGraduation => ({
			key: on.key,
			flag_id: on.id,
			value: true,
			variant: null,
			experiment_id: null,
			graduated_at: NOW - 40 * DAY,
			graduated_by: "admin",
			observed: { how: "extinct", at: NOW - 40 * DAY, detail: "" },
			archive_after: NOW - 10 * DAY,
			archived_at: archivedAt,
			archived_by: archivedAt === null ? null : "admin",
		});
		const { stale, held } = staleFlags({
			flags: [
				old,
				dead,
				recent,
				split,
				parent,
				child,
				asked,
				soaking,
				running,
				archived,
				graduated,
			],
			experiments: [
				experiment(soaking, {
					id: 2,
					soak: { variant: "test", started_at: NOW - DAY, ends_at: NOW + 6 * DAY },
				}),
				experiment(running, { id: 3, end_date: null }),
			],
			pending: new Map([["asked", 1]]),
			manifests: [
				manifest(1, [ref("old-launch"), ref("old-launch", 9), ref("hero", 2, "defineSlot")]),
			],
			graduations: [record(archived, NOW - DAY), record(graduated, null)],
			now: NOW,
		});
		expect(stale.map((one) => [one.key, one.why, one.code_references, one.graduated])).toEqual([
			["graduated", "rolled_out", 0, true],
			["old-launch", "rolled_out", 2, false],
			["dead", "off", 0, false],
		]);
		expect(stale.find((one) => one.key === "old-launch")).toMatchObject({
			value: "on",
			unchanged_days: 45,
		});
		expect(held.map((one) => [one.key, one.why])).toEqual([
			["asked", "pending_changes"],
			["parent", "dependents"],
			["recent", "changed_recently"],
			["running", "experiment"],
			["soaking", "experiment"],
		]);
	});

	it("holds back a flag another reads, and counts no reference before any build sent them", () => {
		const parent = flag("parent", [rollout(100)], { updated_at: NOW - 60 * DAY });
		const child = flag(
			"child",
			[
				rollout(100, true, {
					targeting: {
						properties: [
							{ type: "flag", key: "parent", operator: "flag_evaluates_to", value: true },
						],
					},
				}),
			],
			{ updated_at: NOW - 60 * DAY },
		);
		const { stale, held } = staleFlags({
			flags: [parent, child],
			experiments: [],
			pending: new Map(),
			manifests: [],
			graduations: [],
			now: NOW,
		});
		expect(held).toEqual([{ key: "parent", why: "dependents", detail: "Read by child." }]);
		expect(stale).toEqual([]);
	});
});
