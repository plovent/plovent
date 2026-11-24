/**
 * How flags treat cookieless visitors in a running experiment, and a visitor
 * carried from a cookieless visit when they said yes (API.md §5.46).
 */

import { describe, expect, it } from "vitest";
import { evaluateFlags } from "./evaluate.ts";
import {
	carriesLinks,
	cookielessOf,
	cookielessTreatments,
	type StoredExperiment,
} from "./experiments.ts";
import type { StoredFlag } from "./store.ts";
import type {
	CookielessTreatmentOf,
	Experiment,
	FlagDefinition,
	Outcome,
	Subject,
} from "./types.ts";

const RULE = "00000000-0000-4000-8000-000000000001";

const experimentRule = (fields: Partial<Experiment> = {}): Experiment => ({
	id: RULE,
	rule_type: "experiment",
	targeting: { properties: [] },
	experiment_id: 7,
	paused: false,
	rollout_percentage: 100,
	on_rollout_miss: "return_default",
	assignment_algorithm: "sha1_60_v1",
	seed: "checkout-seed",
	variants: [
		{ key: "control", weight: 50, value: "standard" },
		{ key: "test", weight: 50, value: "compact" },
	],
	...fields,
});

const flag = (rule: Experiment, fields: Partial<FlagDefinition> = {}): FlagDefinition => ({
	id: 1,
	key: "checkout",
	active: true,
	filters: { version: 2, return_type: "string", default_value: null, rules: [rule] },
	...fields,
});

async function outcomeOf(
	subject: Partial<Subject> & { distinctId: string },
	treatments: Record<string, CookielessTreatmentOf> | undefined,
	definition: FlagDefinition = flag(experimentRule()),
): Promise<Outcome | undefined> {
	const { flags } = await evaluateFlags(
		[definition],
		{ personProperties: {}, complete: true, ...subject },
		{
			timezone: "UTC",
			now: 0,
			explicitExactMatching: true,
			...(treatments ? { cookielessExperiments: treatments } : {}),
		},
	);
	return flags.get(definition.key)?.outcome;
}

/** A visitor of each variant, found by evaluating ids until both turn up. */
async function visitorsOf(): Promise<Record<string, string>> {
	const found: Record<string, string> = {};
	for (let i = 0; i < 200 && Object.keys(found).length < 2; i++) {
		const outcome = await outcomeOf({ distinctId: `visitor-${i}` }, undefined);
		if (outcome?.reason === "experiment_split") found[outcome.variant_key] ??= `visitor-${i}`;
	}
	return found;
}

const control: Record<string, CookielessTreatmentOf> = {
	"7": { mode: "control", control: "control" },
};
const visitDays: Record<string, CookielessTreatmentOf> = {
	"7": { mode: "visit_days", control: "control" },
};

describe("a cookieless visitor", () => {
	it("gets a running experiment's control, unsplit, where it holds them out", async () => {
		const { test } = await visitorsOf();
		const outcome = await outcomeOf({ distinctId: test as string, cookieless: true }, control);
		expect(outcome).toMatchObject({
			reason: "cookieless_control",
			value: "standard",
			variant_key: "control",
			experiment_id: 7,
		});
	});

	it("gives its own control where the experiment's baseline is another variant", async () => {
		const outcome = await outcomeOf(
			{ distinctId: "anyone", cookieless: true },
			{ "7": { mode: "control", control: "test" } },
		);
		expect(outcome).toMatchObject({ reason: "cookieless_control", variant_key: "test" });
	});

	it("is split by their daily hash where the experiment counts their visit days", async () => {
		const { test } = await visitorsOf();
		const outcome = await outcomeOf({ distinctId: test as string, cookieless: true }, visitDays);
		expect(outcome).toMatchObject({ reason: "experiment_split", variant_key: "test" });
	});

	it("is split as anyone by an experiment not running, which is not among the treatments", async () => {
		const { test } = await visitorsOf();
		const outcome = await outcomeOf({ distinctId: test as string, cookieless: true }, {});
		expect(outcome).toMatchObject({ reason: "experiment_split", variant_key: "test" });
	});

	it("is not held out by targeting it does not match, nor a paused experiment", async () => {
		const targeted = flag(
			experimentRule({
				targeting: {
					properties: [{ type: "person", key: "plan", operator: "exact", value: ["pro"] } as never],
				},
				on_rollout_miss: "continue",
			}),
		);
		expect(
			await outcomeOf(
				{ distinctId: "x", cookieless: true, personProperties: {} },
				control,
				targeted,
			),
		).toMatchObject({ reason: "no_rule_match" });
		const paused = flag(experimentRule({ paused: true }));
		expect(await outcomeOf({ distinctId: "x", cookieless: true }, control, paused)).toMatchObject({
			reason: "experiment_paused",
		});
	});

	it("holds out no group: a group experiment splits groups as they come", async () => {
		const group = flag(experimentRule(), {
			filters: {
				version: 2,
				return_type: "string",
				default_value: null,
				rules: [experimentRule()],
				aggregation_group_type_index: 0,
			},
		});
		const { flags } = await evaluateFlags(
			[group],
			{
				distinctId: "x",
				personProperties: {},
				complete: true,
				cookieless: true,
				groups: { company: "acme" },
			},
			{
				timezone: "UTC",
				now: 0,
				explicitExactMatching: true,
				groupTypes: { "0": "company" },
				cookielessExperiments: control,
			},
		);
		expect(flags.get("checkout")?.outcome.reason).toBe("experiment_split");
	});
});

describe("a visitor carried from a cookieless visit", () => {
	it("is bucketed by the visit's daily hash, whatever their own id", async () => {
		const { test, control: inControl } = await visitorsOf();
		// Their own new id would land in control; the visit they came from was in test.
		const carried = await outcomeOf(
			{ distinctId: inControl as string, hashKey: test as string },
			visitDays,
		);
		expect(carried).toMatchObject({ reason: "experiment_split", variant_key: "test" });
		const asCookieless = await outcomeOf(
			{ distinctId: test as string, cookieless: true },
			visitDays,
		);
		expect(asCookieless).toMatchObject({ variant_key: "test" });
	});

	it("keeps the control of an experiment that held them out when they were carried", async () => {
		const { test } = await visitorsOf();
		const outcome = await outcomeOf({ distinctId: test as string, held: [7] }, control);
		expect(outcome).toMatchObject({ reason: "cookieless_control", variant_key: "control" });
	});

	it("is split again once that experiment no longer runs", async () => {
		const { test } = await visitorsOf();
		const outcome = await outcomeOf({ distinctId: test as string, held: [7] }, {});
		expect(outcome).toMatchObject({ reason: "experiment_split", variant_key: "test" });
	});

	it("is not held by an experiment carried while it split them", async () => {
		const { test } = await visitorsOf();
		const outcome = await outcomeOf({ distinctId: test as string, held: [8] }, control);
		expect(outcome).toMatchObject({ reason: "experiment_split", variant_key: "test" });
	});
});

describe("the running experiments' treatments", () => {
	const storedFlag = (fields: Partial<StoredFlag> = {}): StoredFlag =>
		({
			...flag(experimentRule()),
			name: "",
			created_at: 0,
			updated_at: 0,
			created_by: "admin",
			...fields,
		}) as unknown as StoredFlag;
	const experiment = (fields: Partial<StoredExperiment> = {}): StoredExperiment =>
		({
			id: 7,
			type: "product",
			feature_flag_id: 1,
			feature_flag_key: "checkout",
			flag_rule_id: RULE,
			external: false,
			start_date: 1,
			end_date: null,
			deleted: false,
			baseline: null,
			...fields,
		}) as StoredExperiment;

	it("lists a running one by its rule's experiment id, `control` where it says nothing", () => {
		expect(cookielessTreatments([experiment()], [storedFlag()])).toEqual({
			"7": { mode: "control", control: "control" },
		});
		expect(
			cookielessTreatments(
				[experiment({ cookieless: "visits", baseline: "test" })],
				[storedFlag()],
			),
		).toEqual({ "7": { mode: "visits", control: "test" } });
	});

	it("runs one saved with the retired `visit_days` as `visits`, never by the daily hash", () => {
		expect(
			cookielessTreatments(
				[experiment({ cookieless: "visit_days", baseline: "test" })],
				[storedFlag()],
			),
		).toEqual({ "7": { mode: "visits", control: "test" } });
		expect(cookielessOf({ cookieless: "visit_days" })).toBe("visits");
		expect(cookielessOf({ cookieless: "visit_days", type: "router" })).toBe("control");
		expect(cookielessOf({ cookieless: "visits", type: "router" })).toBe("control");
		expect(cookielessOf({})).toBe("control");
	});

	it("runs a router saved with `links` as `links`, and `links` on anything else as `control`", () => {
		expect(
			cookielessTreatments([experiment({ type: "router", cookieless: "links" })], [storedFlag()]),
		).toEqual({ "7": { mode: "links", control: "control" } });
		expect(carriesLinks({ type: "router", cookieless: "links" })).toBe(true);
		expect(carriesLinks({ type: "product", cookieless: "links" })).toBe(false);
		expect(cookielessOf({ type: "product", cookieless: "links" })).toBe("control");
	});

	it("leaves out a draft, an ended one, a deleted one, another service's and a group's", () => {
		const flags = [storedFlag()];
		for (const one of [
			experiment({ start_date: null }),
			experiment({ end_date: 2 }),
			experiment({ deleted: true }),
			experiment({ external: true }),
		]) {
			expect(cookielessTreatments([one], flags)).toEqual({});
		}
		const group = storedFlag({
			filters: {
				version: 2,
				return_type: "string",
				default_value: null,
				rules: [experimentRule()],
				aggregation_group_type_index: 0,
			},
		});
		expect(cookielessTreatments([experiment()], [group])).toEqual({});
	});
});

const visits: Record<string, CookielessTreatmentOf> = {
	"7": { mode: "visits", control: "control" },
};

async function visitOf(
	subject: Partial<Subject> & { distinctId: string },
	treatments: Record<string, CookielessTreatmentOf>,
	definition: FlagDefinition = flag(experimentRule()),
) {
	const evaluation = await evaluateFlags(
		[definition],
		{ personProperties: {}, complete: true, ...subject },
		{ timezone: "UTC", now: 0, explicitExactMatching: true, cookielessExperiments: treatments },
	);
	return { outcome: evaluation.flags.get(definition.key)?.outcome, visit: evaluation.visit };
}

describe("an experiment that keeps visits", () => {
	it("holds a cookieless visitor whose visit may not be kept in its control, keeping nothing", async () => {
		const { outcome, visit } = await visitOf({ distinctId: "day-hash", cookieless: true }, visits);
		expect(outcome).toMatchObject({ reason: "cookieless_control", variant_key: "control" });
		expect(visit).toBeUndefined();
	});

	it("draws a kept visit at random, never by its daily id, and says what to keep", async () => {
		const seen = new Set<string>();
		for (let i = 0; i < 60 && seen.size < 2; i++) {
			const { outcome, visit } = await visitOf(
				{ distinctId: "one-day-hash", cookieless: true, visit: { kept: {}, draw: true } },
				visits,
			);
			expect(outcome?.reason).toBe("experiment_split");
			const key = outcome?.reason === "experiment_split" ? outcome.variant_key : "";
			expect(visit).toEqual({ "7": key });
			seen.add(key);
		}
		// One daily id, both variants: the draw is the visit's, not the hash's.
		expect([...seen].sort()).toEqual(["control", "test"]);
	});

	it("shows a visit what it kept, and keeps it", async () => {
		for (const kept of ["control", "test"]) {
			const { outcome, visit } = await visitOf(
				{ distinctId: "day-hash", cookieless: true, visit: { kept: { "7": kept }, draw: true } },
				visits,
			);
			expect(outcome).toMatchObject({ reason: "experiment_split", variant_key: kept });
			expect(visit).toEqual({ "7": kept });
		}
	});

	it("keeps a rollout missed and a holdout, and shows them again", async () => {
		const missed = await visitOf(
			{ distinctId: "d", cookieless: true, visit: { kept: {}, draw: true } },
			visits,
			flag(experimentRule({ rollout_percentage: 0 })),
		);
		expect(missed.outcome).toMatchObject({ reason: "rollout_miss", experiment_id: 7 });
		expect(missed.visit).toEqual({ "7": "~m" });
		const held = await visitOf(
			{ distinctId: "d", cookieless: true, visit: { kept: { "7": "~h" }, draw: true } },
			visits,
			flag(experimentRule({ holdout: { id: 3, seed: "holdout-seed", exclusion_percentage: 10 } })),
		);
		expect(held.outcome).toMatchObject({ reason: "holdout", holdout_id: 3 });
		expect(held.visit).toEqual({ "7": "~h" });
	});

	it("draws again what the rule no longer has, and shows a variant cut since as the control", async () => {
		const gone = await visitOf(
			{ distinctId: "d", cookieless: true, visit: { kept: { "7": "removed" }, draw: true } },
			visits,
		);
		expect(gone.outcome?.reason).toBe("experiment_split");
		expect(["control", "test"]).toContain(gone.visit?.["7"]);
		const cut = await visitOf(
			{ distinctId: "d", cookieless: true, visit: { kept: { "7": "test" }, draw: true } },
			{ "7": { mode: "visits", control: "control", cut: ["test"] } },
		);
		expect(cut.outcome).toMatchObject({ reason: "arm_cut", variant_key: "control", cut: "test" });
		expect(cut.visit).toEqual({ "7": "test" });
	});

	it("leaves an experiment of another treatment as it was", async () => {
		const held = await visitOf(
			{ distinctId: "d", cookieless: true, visit: { kept: { "7": "test" }, draw: true } },
			control,
		);
		expect(held.outcome).toMatchObject({ reason: "cookieless_control" });
		expect(held.visit).toEqual({});
	});

	it("shows a person carried from a kept visit what it kept, and splits the rest as carried", async () => {
		const carried = await visitOf(
			{ distinctId: "person", hashKey: "day-hash", visit: { kept: { "7": "test" }, draw: false } },
			visits,
		);
		expect(carried.outcome).toMatchObject({ reason: "experiment_split", variant_key: "test" });
		expect(carried.visit).toBeUndefined();
		const unkept = await visitOf(
			{ distinctId: "person", hashKey: "day-hash", visit: { kept: {}, draw: false } },
			visits,
		);
		const byHash = await visitOf({ distinctId: "person", hashKey: "day-hash" }, visits);
		expect(unkept.outcome).toEqual(byHash.outcome);
	});
});
