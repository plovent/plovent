// Agent writes for flags and experiments, and the activity record (API.md
// §5.45; research/agent-writes-design-2026-10-08.md).
//
// The narrow writes' cases marked "PostHog" are ported from PostHog's
// `products/feature_flags/backend/api/test/test_feature_flag_rollout_actions.py`
// at 78e684445b (MIT), where they apply: Plovent names a rule by its id, not
// its index, keeps Rules v2 only, and has no approval policies.

import { MemoryFlagStore } from "@plovent/flags";
import { describe, expect, it } from "vitest";
import { nodeSql } from "../../destinations/src/sql.fixture.ts";
import { type Json, libraryProject } from "./library.fixture.ts";

const MINUTE = 60_000;

/** A person's boolean flag with two rollout rules, and a release that reaches everyone it targets. */
const TWO_RULES = {
	version: 2,
	return_type: "boolean",
	default_value: false,
	rules: [
		{
			rule_type: "percentage_rollout",
			targeting: {
				properties: [
					{ type: "person", key: "email", operator: "icontains", value: "@example.com" },
				],
			},
			rollout_percentage: 10,
			on_rollout_miss: "continue",
			value: true,
			description: "internal users",
		},
		{
			rule_type: "percentage_rollout",
			targeting: { properties: [] },
			rollout_percentage: 5,
			on_rollout_miss: "return_default",
			value: true,
		},
	],
};

/** What `create_flag` sends: one rule for everyone, at `rollout`. */
const oneRule = (rollout: number) => ({
	version: 2,
	return_type: "boolean",
	default_value: false,
	rules: [
		{
			rule_type: "percentage_rollout",
			targeting: { properties: [] },
			rollout_percentage: rollout,
			on_rollout_miss: "return_default",
			value: true,
		},
	],
});

const rulesOf = (flag: Json) => (flag.filters as { rules: Json[] }).rules;

function setup(env: Record<string, string> = {}) {
	// The policy's refusals as they stand: what a person may approve instead is
	// `approvals.node.test.ts`'s. The memory store takes the setting at once.
	const flags = new MemoryFlagStore();
	void flags.changeProjectSettings({ agent_writes: { approvals: false } }, 0);
	const p = libraryProject(nodeSql(), { env, flags });
	const token = async (scopes: string[], agent = false) => {
		const made = await p.call("POST", "/v0/tokens", {
			label: agent ? "an agent" : "a person",
			scopes,
			// A person's token has full access; an agent's is limited, as every token is unless it says.
			...(agent ? {} : { full_access: true }),
		});
		expect(made.status, JSON.stringify(made.body)).toBe(201);
		return made.body.token as string;
	};
	const flag = async (key: string, filters: Json = TWO_RULES, by?: string) => {
		const made = await p.call("POST", "/v0/flags", { key, filters }, by);
		expect(made.status, JSON.stringify(made.body)).toBe(201);
		return made.body;
	};
	return { ...p, token, flag };
}

const AGENT_SCOPES = ["feature_flag:write", "experiment:write", "activity_log:read"];

describe("the activity record", () => {
	it("keeps every change to a flag, whoever makes it, with the flag before and after", async () => {
		const p = setup();
		const made = await p.flag("checkout", oneRule(0));
		p.later();
		const changed = await p.call("PATCH", "/v0/flags/checkout", { name: "Checkout v2" });
		expect(changed.status).toBe(200);
		p.later();
		expect((await p.call("DELETE", "/v0/flags/checkout")).status).toBe(204);

		const listed = await p.call("GET", "/v0/activity");
		expect(listed.status).toBe(200);
		const entries = listed.body.entries as Json[];
		expect(entries.map((entry) => entry.activity)).toEqual(["deleted", "updated", "created"]);
		expect(entries[2]).toMatchObject({
			scope: "FeatureFlag",
			item_id: String(made.id),
			item_key: "checkout",
			principal: { id: "admin", label: "ADMIN_TOKEN" },
			limited: false,
			via: "api",
			exposure: "none",
			before_version: null,
			after_version: 1,
		});
		const update = await p.call("GET", `/v0/activity/${entries[1]?.id}`);
		expect(update.body).toMatchObject({
			changes: [{ field: "name", before: "", after: "Checkout v2" }],
			revertible: { now: false },
		});
		expect((update.body.before as Json).version).toBe(1);
		expect((update.body.after as Json).version).toBe(2);
		// Deleted, its history stays: by id, though its key is free again.
		expect(
			((await p.call("GET", `/v0/activity?item_id=${made.id}`)).body.entries as Json[]).length,
		).toBe(3);
	});

	it("needs `activity_log:read`, which `feature_flag:read` is not", async () => {
		const p = setup();
		const reader = await p.token(["feature_flag:read"]);
		expect((await p.call("GET", "/v0/activity", undefined, reader)).status).toBe(403);
		const auditor = await p.token(["activity_log:read"]);
		expect((await p.call("GET", "/v0/activity", undefined, auditor)).status).toBe(200);
	});

	it("filters by who, how and when, a page at a time, and `me` is the caller", async () => {
		const p = setup();
		const agent = await p.token(AGENT_SCOPES, true);
		await p.flag("a", oneRule(0));
		await p.flag("b", oneRule(0), agent);
		await p.flag("c", oneRule(0), agent);
		const mine = await p.call("GET", "/v0/activity?principal=me&limit=1", undefined, agent);
		expect((mine.body.entries as Json[]).map((e) => e.item_key)).toEqual(["c"]);
		const next = await p.call(
			"GET",
			`/v0/activity?principal=me&limit=1&cursor=${mine.body.next}`,
			undefined,
			agent,
		);
		expect((next.body.entries as Json[]).map((e) => e.item_key)).toEqual(["b"]);
		expect(
			((await p.call("GET", "/v0/activity?limited=false")).body.entries as Json[]).length,
		).toBe(1);
		expect((await p.call("GET", "/v0/activity?scope=Nope")).status).toBe(400);
		expect((await p.call("GET", "/v0/activity?since=yesterday")).status).toBe(400);
	});
});

describe("a flag's narrow writes", () => {
	it.each([
		["the first rule", 0, 25],
		["the second rule", 1, 25],
		["a fractional canary", 0, 0.5],
	])("set one rule's rollout and nothing else: %s (PostHog)", async (_name, index, rollout) => {
		const p = setup();
		const made = await p.flag("rollout-flag");
		const rule = rulesOf(made)[index] as Json;
		const answer = await p.call("POST", "/v0/flags/rollout-flag/rollout", {
			rule_id: rule.id,
			rollout_percentage: rollout,
			expected_version: made.version,
		});
		expect(answer.status, JSON.stringify(answer.body)).toBe(200);
		expect(answer.body).toMatchObject({
			changed: true,
			exposure: rollout > (rule.rollout_percentage as number) ? "increase" : "decrease",
		});
		const after = (await p.call("GET", "/v0/flags/rollout-flag")).body;
		expect(rulesOf(after)).toEqual(
			rulesOf(made).map((one, i) => (i === index ? { ...one, rollout_percentage: rollout } : one)),
		);
		expect(after.version).toBe(2);
	});

	it.each([
		["a rule it does not have", { rule_id: "nope", rollout_percentage: 25 }, "has no rule nope"],
		["a share over 100", { rollout_percentage: 101 }, "rollout_percentage"],
		["a negative share", { rollout_percentage: -1 }, "rollout_percentage"],
		["two rules and none named", { rollout_percentage: 25 }, "name one as `rule_id`"],
	])("refuses what it cannot apply, writing nothing: %s (PostHog)", async (_name, body, said) => {
		const p = setup();
		await p.flag("rollout-flag");
		const answer = await p.call("POST", "/v0/flags/rollout-flag/rollout", body);
		expect(answer.status).toBe(400);
		expect(JSON.stringify(answer.body)).toContain(said);
		expect((await p.call("GET", "/v0/flags/rollout-flag")).body.version).toBe(1);
	});

	it("says so of a flag with no rule that has a rollout (PostHog)", async () => {
		const p = setup();
		await p.flag("released", {
			version: 2,
			return_type: "boolean",
			default_value: false,
			rules: [{ rule_type: "targeted_release", targeting: { properties: [] }, value: true }],
		});
		const answer = await p.call("POST", "/v0/flags/released/rollout", { rollout_percentage: 25 });
		expect(answer.status).toBe(400);
		expect(answer.body.detail).toContain("no rule with a rollout");
	});

	it("refuses a version no longer current, writing nothing, then takes a fresh read's (PostHog)", async () => {
		const p = setup();
		const made = await p.flag("rollout-flag");
		const rule = rulesOf(made)[0] as Json;
		await p.call("PATCH", "/v0/flags/rollout-flag", { name: "renamed" });
		const stale = await p.call("POST", "/v0/flags/rollout-flag/rollout", {
			rule_id: rule.id,
			rollout_percentage: 25,
			expected_version: made.version,
		});
		expect(stale.status).toBe(409);
		expect(stale.body.detail).toContain("is at version 2, not 1");
		expect(stale.body.extra).toEqual({ current_version: 2 });
		const fresh = await p.call("POST", "/v0/flags/rollout-flag/rollout", {
			rule_id: rule.id,
			rollout_percentage: 25,
			expected_version: 2,
		});
		expect(fresh.status).toBe(200);
		const after = (await p.call("GET", "/v0/flags/rollout-flag")).body;
		expect(after.name).toBe("renamed");
		expect((rulesOf(after)[0] as Json).rollout_percentage).toBe(25);
	});

	it("writes nothing for what is already so, and records nothing (PostHog)", async () => {
		const p = setup();
		const made = await p.flag("rollout-flag");
		const rule = rulesOf(made)[0] as Json;
		const body = { rule_id: rule.id, rollout_percentage: 25 };
		const first = await p.call("POST", "/v0/flags/rollout-flag/rollout", body);
		const second = await p.call("POST", "/v0/flags/rollout-flag/rollout", body);
		expect(second.body).toMatchObject({ changed: false, activity_id: null, exposure: "none" });
		expect((second.body.flag as Json).version).toBe((first.body.flag as Json).version);
		const rollouts = (
			(await p.call("GET", "/v0/flags/rollout-flag/activity")).body.entries as Json[]
		).filter((entry) => entry.activity === "rolled_out");
		expect(rollouts).toHaveLength(1);
	});

	it("refuses a no-op from a reader whose version is stale (PostHog)", async () => {
		const p = setup();
		const made = await p.flag("rollout-flag");
		const rule = rulesOf(made)[0] as Json;
		await p.call("PATCH", "/v0/flags/rollout-flag", { name: "moved on" });
		const answer = await p.call("POST", "/v0/flags/rollout-flag/rollout", {
			rule_id: rule.id,
			rollout_percentage: rule.rollout_percentage,
			expected_version: made.version,
		});
		expect(answer.status).toBe(409);
	});

	it("answers 404 for a deleted flag, and needs `feature_flag:write` (PostHog)", async () => {
		const p = setup();
		await p.flag("gone", oneRule(5));
		await p.call("DELETE", "/v0/flags/gone");
		expect(
			(await p.call("POST", "/v0/flags/gone/rollout", { rollout_percentage: 25 })).status,
		).toBe(404);
		await p.flag("kept", oneRule(5));
		const reader = await p.token(["feature_flag:read"]);
		const refused = await p.call(
			"POST",
			"/v0/flags/kept/rollout",
			{ rollout_percentage: 25 },
			reader,
		);
		expect(refused.status).toBe(403);
		expect(
			(rulesOf((await p.call("GET", "/v0/flags/kept")).body)[0] as Json).rollout_percentage,
		).toBe(5);
	});

	it("turns a flag on and off, and nothing else; doing so again changes nothing", async () => {
		const p = setup();
		await p.flag("toggle", oneRule(20));
		const off = await p.call("POST", "/v0/flags/toggle/disable");
		expect(off.body).toMatchObject({ changed: true, exposure: "decrease" });
		expect((off.body.flag as Json).active).toBe(false);
		expect((await p.call("POST", "/v0/flags/toggle/disable")).body.changed).toBe(false);
		const on = await p.call("POST", "/v0/flags/toggle/enable", { reason: "fixed" });
		expect(on.body).toMatchObject({ changed: true, exposure: "increase" });
		const entry = (await p.call("GET", `/v0/activity/${on.body.activity_id}`)).body;
		expect(entry).toMatchObject({ activity: "enabled", reason: "fixed" });
	});

	it("shows what a write would do, and writes nothing, on a dry run", async () => {
		const p = setup();
		await p.flag("dry", oneRule(5));
		const shown = await p.call("POST", "/v0/flags/dry/rollout", {
			rollout_percentage: 10,
			dry_run: true,
		});
		expect(shown.body).toMatchObject({
			changed: true,
			dry_run: true,
			activity_id: null,
			exposure: "increase",
		});
		expect((rulesOf(shown.body.flag as Json)[0] as Json).rollout_percentage).toBe(10);
		expect(
			(rulesOf((await p.call("GET", "/v0/flags/dry")).body)[0] as Json).rollout_percentage,
		).toBe(5);
		expect(((await p.call("GET", "/v0/flags/dry/activity")).body.entries as Json[]).length).toBe(1);
	});
});

describe("the agent policy", () => {
	it("lets an agent make a flag at nothing or the first rung, and no wider", async () => {
		const p = setup();
		const agent = await p.token(AGENT_SCOPES, true);
		expect(
			(await p.call("POST", "/v0/flags", { key: "zero", filters: oneRule(0) }, agent)).status,
		).toBe(201);
		expect(
			(await p.call("POST", "/v0/flags", { key: "one", filters: oneRule(1) }, agent)).status,
		).toBe(201);
		const wide = await p.call("POST", "/v0/flags", { key: "wide", filters: oneRule(25) }, agent);
		expect(wide.status).toBe(403);
		expect(wide.body).toMatchObject({ code: "agent_ladder", extra: { next_rung: 1 } });
		const entry = ((await p.call("GET", "/v0/activity?limited=true")).body.entries as Json[])[0];
		expect(entry).toMatchObject({
			item_key: "one",
			limited: true,
			principal: { label: "an agent" },
		});
	});

	it("widens a rung at a time, its dwell apart, up to the ceiling; narrowing never waits", async () => {
		const p = setup();
		const agent = await p.token(AGENT_SCOPES, true);
		await p.flag("climb", oneRule(0), agent);
		const to = (rollout: number) =>
			p.call("POST", "/v0/flags/climb/rollout", { rollout_percentage: rollout }, agent);
		expect((await to(1)).status).toBe(200);
		const early = await to(5);
		expect(early.status).toBe(429);
		expect(early.body.code).toBe("agent_dwell");
		expect(early.headers.get("retry-after")).toBe(String(30 * 60));
		p.later(30 * MINUTE);
		expect((await to(5)).status).toBe(200);
		p.later(30 * MINUTE);
		const skipping = await to(25);
		expect(skipping.status).toBe(403);
		expect(skipping.body).toMatchObject({ code: "agent_ladder", extra: { next_rung: 10 } });
		for (const rung of [10, 25, 50]) {
			expect((await to(rung)).status, `to ${rung}`).toBe(200);
			p.later(30 * MINUTE);
		}
		const past = await to(100);
		expect(past.status).toBe(403);
		expect(past.body).toMatchObject({ code: "agent_ceiling", extra: { ceiling: 50 } });
		expect(past.body.detail).toContain("one with full access must");
		// Narrowing, at once.
		expect((await to(5)).status).toBe(200);
		expect((await p.call("POST", "/v0/flags/climb/disable", {}, agent)).status).toBe(200);
		// A person widens as far as they like.
		expect(
			(await p.call("POST", "/v0/flags/climb/rollout", { rollout_percentage: 100 })).status,
		).toBe(200);
	});

	it("turns a flag back on to what it reached before it was turned off, not further", async () => {
		const p = setup();
		const agent = await p.token(AGENT_SCOPES, true);
		await p.flag("lamp", oneRule(0), agent);
		await p.call("POST", "/v0/flags/lamp/rollout", { rollout_percentage: 1 }, agent);
		p.later(30 * MINUTE);
		await p.call("POST", "/v0/flags/lamp/rollout", { rollout_percentage: 5 }, agent);
		await p.call("POST", "/v0/flags/lamp/disable", {}, agent);
		p.later(30 * MINUTE);
		// Off, its rollout climbs the ladder all the same.
		expect(
			(await p.call("POST", "/v0/flags/lamp/rollout", { rollout_percentage: 25 }, agent)).status,
		).toBe(403);
		expect(
			(await p.call("POST", "/v0/flags/lamp/rollout", { rollout_percentage: 10 }, agent)).status,
		).toBe(200);
		// Back on at 10% is past the 5% it reached: a widening from nothing, refused past the first rung.
		const on = await p.call("POST", "/v0/flags/lamp/enable", {}, agent);
		expect(on.status).toBe(403);
		expect(on.body.code).toBe("agent_ladder");
		await p.call("POST", "/v0/flags/lamp/rollout", { rollout_percentage: 5 }, agent);
		expect((await p.call("POST", "/v0/flags/lamp/enable", {}, agent)).status).toBe(200);
	});

	it("touches only what agents made, or what a person opened to them, and only its rollout", async () => {
		const p = setup();
		const agent = await p.token(AGENT_SCOPES, true);
		await p.flag("persons", oneRule(5));
		const refused = await p.call("POST", "/v0/flags/persons/disable", {}, agent);
		expect(refused.status).toBe(403);
		expect(refused.body.code).toBe("agent_not_yours");
		expect((await p.call("PATCH", "/v0/flags/persons", { agent_access: "rollout" })).status).toBe(
			200,
		);
		expect((await p.call("POST", "/v0/flags/persons/disable", {}, agent)).status).toBe(200);
		expect(
			(await p.call("PATCH", "/v0/flags/persons", { name: "mine now" }, agent)).body.code,
		).toBe("agent_narrow_only");
		expect((await p.call("DELETE", "/v0/flags/persons", undefined, agent)).body.code).toBe(
			"agent_no_delete",
		);
		const opening = await p.call(
			"POST",
			"/v0/flags",
			{ key: "self", filters: oneRule(0), agent_access: "rollout" },
			agent,
		);
		expect(opening.body.code).toBe("agent_no_limits");
		// What it is opened for shows in the record, the flag before and after.
		const opened = (
			(await p.call("GET", "/v0/flags/persons/activity")).body.entries as Json[]
		).find((entry) => entry.activity === "updated") as Json;
		const whole = (await p.call("GET", `/v0/activity/${opened.id}`)).body;
		expect(whole.changes).toEqual([{ field: "agent_access", before: "none", after: "rollout" }]);
	});

	it("is off where the deployment says, or the project; and only a person sets the project's", async () => {
		const killed = setup({ AGENT_WRITES: "off" });
		const agent = await killed.token(AGENT_SCOPES, true);
		const refused = await killed.call(
			"POST",
			"/v0/flags",
			{ key: "x", filters: oneRule(0) },
			agent,
		);
		expect(refused.status).toBe(403);
		expect(refused.body.code).toBe("agent_writes_off");
		expect((await killed.call("GET", "/v0")).body.features).toMatchObject({ agent_writes: false });
		expect((await killed.call("POST", "/v0/flags", { key: "y", filters: oneRule(0) })).status).toBe(
			201,
		);

		const p = setup();
		const own = await p.token([...AGENT_SCOPES, "project:write"], true);
		const settings = await p.call(
			"PATCH",
			"/v0/project/settings",
			{ agent_writes: { enabled: false } },
			own,
		);
		expect(settings.body.code).toBe("agent_no_limits");
		const changed = await p.call("PATCH", "/v0/project/settings", {
			agent_writes: { enabled: false },
		});
		expect(changed.body.agent_writes).toMatchObject({ enabled: false, ceiling: 50 });
		expect(
			(await p.call("POST", "/v0/flags", { key: "x", filters: oneRule(0) }, own)).body.code,
		).toBe("agent_writes_off");
	});

	it("takes the project's own limits: its ladder, ceiling, increases an hour and makes a day", async () => {
		const p = setup();
		const agent = await p.token(AGENT_SCOPES, true);
		await p.call("PATCH", "/v0/project/settings", {
			agent_writes: {
				ladder: [20, 100],
				ceiling: 100,
				dwell_minutes: 0,
				increases_per_hour: 1,
				creates_per_day: 2,
			},
		});
		await p.flag("fast", oneRule(0), agent);
		expect(
			(await p.call("POST", "/v0/flags/fast/rollout", { rollout_percentage: 20 }, agent)).status,
		).toBe(200);
		const rate = await p.call("POST", "/v0/flags/fast/rollout", { rollout_percentage: 100 }, agent);
		expect(rate.status).toBe(429);
		expect(rate.body.code).toBe("agent_rate");
		await p.flag("second", oneRule(0), agent);
		const third = await p.call("POST", "/v0/flags", { key: "third", filters: oneRule(0) }, agent);
		expect(third.status).toBe(429);
		expect(third.body.code).toBe("agent_creates");
		expect(
			(await p.call("PATCH", "/v0/project/settings", { agent_writes: { ladder: [50, 20] } }))
				.status,
		).toBe(400);
	});

	it("marks the charts where an agent widens something, linked both ways with its entry", async () => {
		const p = setup();
		const agent = await p.token(AGENT_SCOPES, true);
		await p.flag("noted", oneRule(0), agent);
		const widened = await p.call(
			"POST",
			"/v0/flags/noted/rollout",
			{
				rollout_percentage: 1,
				reason: "the fix for issue 12 is out",
				links: { change: "https://x/pull/1" },
			},
			agent,
		);
		expect(widened.body.annotation_id).toBeTruthy();
		const annotation = (await p.call("GET", `/v0/annotations/${widened.body.annotation_id}`)).body;
		expect(annotation.content).toContain("rolled the flag noted out to 1%");
		expect(annotation.content).toContain(`activity ${widened.body.activity_id}`);
		const entry = (await p.call("GET", `/v0/activity/${widened.body.activity_id}`)).body;
		expect(entry.links).toEqual({
			change: "https://x/pull/1",
			annotation: widened.body.annotation_id,
		});
		// A person's widening, and a narrowing, mark nothing.
		const person = await p.call("POST", "/v0/flags/noted/rollout", { rollout_percentage: 50 });
		expect(person.body.annotation_id).toBeUndefined();
	});
});

describe("putting a change back", () => {
	it("restores the flag as it was, and the revert is a change that can be put back too", async () => {
		const p = setup();
		await p.flag("undo", oneRule(5));
		const widened = await p.call("POST", "/v0/flags/undo/rollout", { rollout_percentage: 50 });
		const reverted = await p.call("POST", `/v0/activity/${widened.body.activity_id}/revert`);
		expect(reverted.status, JSON.stringify(reverted.body)).toBe(200);
		expect(reverted.body).toMatchObject({
			changed: true,
			reverted: widened.body.activity_id,
			exposure: "decrease",
		});
		expect(reverted.body.lands).toContain("30 seconds");
		expect(
			(rulesOf((await p.call("GET", "/v0/flags/undo")).body)[0] as Json).rollout_percentage,
		).toBe(5);
		const again = await p.call("POST", `/v0/activity/${widened.body.activity_id}/revert`);
		expect(again.status).toBe(409);
		expect(again.body.detail).toContain("put back already");
		const redo = await p.call("POST", `/v0/activity/${reverted.body.activity_id}/revert`);
		expect(redo.status).toBe(200);
		expect(
			(rulesOf((await p.call("GET", "/v0/flags/undo")).body)[0] as Json).rollout_percentage,
		).toBe(50);
	});

	it("refuses where the flag changed since, naming the newer changes; a person may force it, an agent not", async () => {
		const p = setup();
		const agent = await p.token(AGENT_SCOPES, true);
		await p.flag("busy", oneRule(0), agent);
		const first = await p.call("POST", "/v0/flags/busy/rollout", { rollout_percentage: 1 }, agent);
		const later = await p.call("POST", "/v0/flags/busy/rollout", { rollout_percentage: 0 }, agent);
		const refused = await p.call(
			"POST",
			`/v0/activity/${first.body.activity_id}/revert`,
			{},
			agent,
		);
		expect(refused.status).toBe(409);
		expect(refused.body.code).toBe("changed_since");
		expect(((refused.body.extra as Json).newer as Json[]).map((e) => e.id)).toEqual([
			later.body.activity_id,
		]);
		const forced = await p.call(
			"POST",
			`/v0/activity/${first.body.activity_id}/revert`,
			{ force: true },
			agent,
		);
		expect(forced.status).toBe(403);
		const person = await p.call("POST", `/v0/activity/${first.body.activity_id}/revert`, {
			force: true,
		});
		expect(person.status).toBe(200);
	});

	it("turns a made flag off, shows a revert on a dry run, and refuses what cannot be put back", async () => {
		const p = setup();
		await p.flag("made", oneRule(20));
		const created = (
			(await p.call("GET", "/v0/flags/made/activity")).body.entries as Json[]
		)[0] as Json;
		const shown = await p.call("POST", `/v0/activity/${created.id}/revert`, { dry_run: true });
		expect(shown.body).toMatchObject({ dry_run: true, activity_id: null, exposure: "decrease" });
		expect((await p.call("GET", "/v0/flags/made")).body.active).toBe(true);
		expect((await p.call("POST", `/v0/activity/${created.id}/revert`)).status).toBe(200);
		expect((await p.call("GET", "/v0/flags/made")).body.active).toBe(false);
		await p.call("DELETE", "/v0/flags/made");
		const deleted = (
			(await p.call(`GET`, `/v0/activity?scope=FeatureFlag`)).body.entries as Json[]
		)[0] as Json;
		expect(deleted.activity).toBe("deleted");
		expect((await p.call("POST", `/v0/activity/${deleted.id}/revert`)).status).toBe(409);
	});
});

describe("experiments", () => {
	const make = async (p: ReturnType<typeof setup>, by?: string) => {
		const made = await p.call(
			"POST",
			"/v0/experiments",
			{ name: "Checkout copy", feature_flag_key: "checkout-copy" },
			by,
		);
		expect(made.status, JSON.stringify(made.body)).toBe(201);
		return made.body;
	};

	it("lets an agent make one at the ladder's first rung, launch it, and widen it a rung at a time", async () => {
		const p = setup();
		const agent = await p.token(AGENT_SCOPES, true);
		const made = await make(p, agent);
		const flag = (await p.call("GET", "/v0/flags/checkout-copy")).body;
		expect((rulesOf(flag)[0] as Json).rollout_percentage).toBe(1);
		const launched = await p.call("POST", `/v0/experiments/${made.id}/launch`, {}, agent);
		expect(launched.status, JSON.stringify(launched.body)).toBe(200);
		const early = await p.call(
			"POST",
			`/v0/experiments/${made.id}/rollout`,
			{ rollout_percentage: 5 },
			agent,
		);
		expect(early.body.code).toBe("agent_dwell");
		p.later(30 * MINUTE);
		const wider = await p.call(
			"POST",
			`/v0/experiments/${made.id}/rollout`,
			{ rollout_percentage: 5 },
			agent,
		);
		expect(wider.status, JSON.stringify(wider.body)).toBe(200);
		const history = (await p.call("GET", `/v0/experiments/${made.id}/activity`)).body
			.entries as Json[];
		expect(history.map((e) => [e.scope, e.activity])).toEqual([
			["FeatureFlag", "rolled_out"],
			["Experiment", "launched"],
			["Experiment", "created"],
		]);
		const launch = (await p.call("GET", `/v0/activity/${history[1]?.id}`)).body;
		expect(launch).toMatchObject({ limited: true, exposure: "increase", reversible: "partly" });
		expect(launch.flag_before).toBeTruthy();
		expect(launch.flag_after).toBeTruthy();
		expect((launch.links as Json).annotation).toBeTruthy();
	});

	it("never lets an agent ship below a 100% ceiling, or reset; a person can", async () => {
		const p = setup();
		const agent = await p.token(AGENT_SCOPES, true);
		const made = await make(p, agent);
		await p.call("POST", `/v0/experiments/${made.id}/launch`, {}, agent);
		const ship = await p.call(
			"POST",
			`/v0/experiments/${made.id}/ship_variant`,
			{ variant_key: "test" },
			agent,
		);
		expect(ship.body.code).toBe("agent_no_ship");
		expect((await p.call("POST", `/v0/experiments/${made.id}/reset`, {}, agent)).body.code).toBe(
			"agent_no_reset",
		);
		expect((await p.call("POST", `/v0/experiments/${made.id}/pause`, {}, agent)).status).toBe(200);
		p.later(30 * MINUTE);
		expect((await p.call("POST", `/v0/experiments/${made.id}/resume`, {}, agent)).status).toBe(200);
		const shipped = await p.call("POST", `/v0/experiments/${made.id}/ship_variant`, {
			variant_key: "test",
		});
		expect(shipped.status, JSON.stringify(shipped.body)).toBe(200);
	});

	it("leaves stopping a running one to a person where the project says, by every route an agent has", async () => {
		const p = setup();
		const agent = await p.token(AGENT_SCOPES, true);
		const made = await make(p, agent);
		await p.call("POST", `/v0/experiments/${made.id}/launch`, {}, agent);
		p.later(30 * MINUTE);
		// By default an agent stops its own: a pause, and a resume.
		expect((await p.call("POST", `/v0/experiments/${made.id}/pause`, {}, agent)).status).toBe(200);
		p.later(30 * MINUTE);
		expect((await p.call("POST", `/v0/experiments/${made.id}/resume`, {}, agent)).status).toBe(200);
		p.later(30 * MINUTE);
		const set = await p.call("PATCH", "/v0/project/settings", {
			agent_writes: { stop_experiments: false, approvals: false, ceiling: 100 },
		});
		expect(set.status, JSON.stringify(set.body)).toBe(200);
		expect((await p.call("GET", "/v0", undefined, agent)).body.writes).toMatchObject({
			stop_experiments: false,
		});
		// An agent's token may not turn it back on: it has no `project:write`.
		expect(
			(
				await p.call(
					"PATCH",
					"/v0/project/settings",
					{ agent_writes: { stop_experiments: true } },
					agent,
				)
			).status,
		).toBe(403);
		const ruleId = (rulesOf((await p.call("GET", "/v0/flags/checkout-copy")).body)[0] as Json).id;
		const resume = (
			(await p.call("GET", `/v0/experiments/${made.id}/activity`)).body.entries as Json[]
		).find((entry) => entry.activity === "resumed") as Json;
		const tries: Array<[string, string, Json]> = [
			["pause", `/v0/experiments/${made.id}/pause`, {}],
			["end", `/v0/experiments/${made.id}/end`, {}],
			["ship", `/v0/experiments/${made.id}/ship_variant`, { variant_key: "test" }],
			["archive", `/v0/experiments/${made.id}/archive`, {}],
			["its rollout lowered", `/v0/experiments/${made.id}/rollout`, { rollout_percentage: 0 }],
			["its flag off", "/v0/flags/checkout-copy/disable", {}],
			[
				"its flag's rule lowered",
				"/v0/flags/checkout-copy/rollout",
				{ rule_id: ruleId, rollout_percentage: 0 },
			],
			["its resume put back", `/v0/activity/${resume.id}/revert`, {}],
		];
		for (const [what, path, body] of tries) {
			const refused = await p.call("POST", path, body, agent);
			expect([what, refused.status, refused.body.code]).toEqual([what, 403, "agent_no_stop"]);
		}
		expect((await p.call("GET", `/v0/experiments/${made.id}`)).body.status).toBe("running");
		// Its widening is not a stop, and a person stops it.
		expect(
			(await p.call("POST", `/v0/experiments/${made.id}/rollout`, { rollout_percentage: 5 }, agent))
				.status,
		).toBe(200);
		// Putting that widening back lowers its rule: a stop too.
		const widened = (
			(await p.call("GET", `/v0/experiments/${made.id}/activity`)).body.entries as Json[]
		)[0] as Json;
		expect(widened).toMatchObject({ scope: "FeatureFlag", activity: "rolled_out" });
		expect((await p.call("POST", `/v0/activity/${widened.id}/revert`, {}, agent)).body.code).toBe(
			"agent_no_stop",
		);
		expect((await p.call("POST", `/v0/experiments/${made.id}/pause`)).status).toBe(200);
		// With approvals on, the agent's stop is a person's to approve.
		await p.call("PATCH", "/v0/project/settings", { agent_writes: { approvals: true } });
		p.later(30 * MINUTE);
		expect((await p.call("POST", `/v0/experiments/${made.id}/resume`)).status).toBe(200);
		const asked = await p.call("POST", `/v0/experiments/${made.id}/pause`, {}, agent);
		expect(asked.status, JSON.stringify(asked.body)).toBe(202);
		expect(asked.body.request).toMatchObject({ refused: { code: "agent_no_stop" } });
	});

	it("touches only an agent's own, takes a version read, and puts a launch back as a pause", async () => {
		const p = setup();
		const agent = await p.token(AGENT_SCOPES, true);
		const persons = await make(p);
		expect(
			(await p.call("POST", `/v0/experiments/${persons.id}/launch`, {}, agent)).body.code,
		).toBe("agent_not_yours");
		const stale = await p.call("POST", `/v0/experiments/${persons.id}/launch`, {
			expected_version: 99,
		});
		expect(stale.status).toBe(409);
		expect(stale.body.extra).toMatchObject({ current_version: persons.version });
		const launched = await p.call("POST", `/v0/experiments/${persons.id}/launch`, {
			expected_version: persons.version,
		});
		expect(
			launched.status,
			JSON.stringify({ launched: launched.body, version: persons.version }),
		).toBe(200);
		const entry = (
			(await p.call("GET", `/v0/experiments/${persons.id}/activity`)).body.entries as Json[]
		)[0] as Json;
		expect(entry.activity).toBe("launched");
		const reverted = await p.call("POST", `/v0/activity/${entry.id}/revert`);
		expect(reverted.status, JSON.stringify(reverted.body)).toBe(200);
		expect((await p.call("GET", `/v0/experiments/${persons.id}`)).body.status).toBe("paused");
	});
});
