// Graduating a flag (API.md §5.54, the internal plan's B8), end to
// end: a ship starts a week's soak kept on the experiment, the plan waits on
// it, a build that still reads the flag holds the mark, the build without it
// lets it, the flag answers its winner until it is archived, turned off and
// kept, once its grace is over and no client asks; a breached soak holds it;
// a limited credential never overrides; and the stale flags, held back as
// PostHog's cleanup skill holds them.

import { execFileSync } from "node:child_process";
import { runGuardrailCheck, type GuardrailRun } from "@plovent/flags";
import { LOCAL_CATALOG } from "@plovent/query";
import { type Made, madeEngine } from "@plovent/query/made";
import { afterAll, describe, expect, it } from "vitest";
import { nodeSql } from "../../destinations/src/sql.fixture.ts";
import { type Json, libraryProject, type ProjectOptions } from "./library.fixture.ts";

const DAY = 86_400_000;
const MINUTE = 60_000;
const FLAG = "checkout";

function hasDuckDb(): boolean {
	try {
		execFileSync("duckdb", ["--version"], { stdio: "ignore" });
		return true;
	} catch {
		return false;
	}
}

function setup(options: ProjectOptions = {}) {
	const p = libraryProject(nodeSql(), { experimentPoints: { start: async () => {} }, ...options });
	const token = async (scopes: string[], agent = false) => {
		const made = await p.call("POST", "/v0/tokens", {
			label: agent ? "an agent" : "a person",
			scopes,
			...(agent ? {} : { full_access: true }),
		});
		expect(made.status, JSON.stringify(made.body)).toBe(201);
		return made.body.token as string;
	};
	/** A person's A/B test on `FLAG`, launched. */
	const launched = async (fields: Json = {}) => {
		const made = await p.call("POST", "/v0/experiments", {
			name: "Checkout",
			feature_flag_key: FLAG,
			variants: [
				{ key: "control", rollout_percentage: 50 },
				{ key: "test", rollout_percentage: 50 },
			],
			metrics: [{ type: "mean", source: { event: "purchase" }, name: "Purchases" }],
			...fields,
		});
		expect(made.status, JSON.stringify(made.body)).toBe(201);
		const id = made.body.id as number;
		expect((await p.call("POST", `/v0/experiments/${id}/launch`, {})).status).toBe(200);
		return id;
	};
	const ship = async (id: number) => {
		const shipped = await p.call("POST", `/v0/experiments/${id}/ship_variant`, {
			variant_key: "test",
			release_to_everyone: true,
		});
		expect(shipped.status, JSON.stringify(shipped.body)).toBe(200);
		return shipped.body;
	};
	/** A production build of the site, every read named, unless `more` says otherwise. */
	const build = (keys: string[], version: string, token?: string, more: Json = {}) =>
		p.call(
			"POST",
			"/v0/code_references",
			{
				format: 1,
				build_id: `build-${version}`,
				release: { name: "site", version },
				site: "site",
				environment: "production",
				complete: true,
				unresolved: 0,
				...more,
				references: keys.map((key, i) => ({
					key,
					kind: "useVariant",
					file: "src/routes/checkout.tsx",
					line: 10 + i,
				})),
			},
			token,
		);
	const plan = async (token?: string) => {
		const answered = await p.call("GET", `/v0/flags/${FLAG}/graduation`, undefined, token);
		expect(answered.status, JSON.stringify(answered.body)).toBe(200);
		return answered.body;
	};
	const graduate = (body: Json, token?: string) =>
		p.call("POST", `/v0/flags/${FLAG}/graduation`, body, token);
	const statuses = (body: Json) =>
		Object.fromEntries((body.checks as Json[]).map((one) => [one.id, one.status]));
	return { ...p, token, launched, ship, build, plan, graduate, statuses };
}

describe("a flag's graduation", () => {
	it("waits on its ship's week-long soak, kept on the experiment", async () => {
		const p = setup();
		const id = await p.launched();
		const shipped = await p.ship(id);
		const at = p.now();
		expect(shipped.soak).toEqual({
			variant: "test",
			started_at: new Date(at).toISOString().replace(".000", ""),
			ends_at: new Date(at + 7 * DAY).toISOString().replace(".000", ""),
		});
		const plan = await p.plan();
		expect(plan).toMatchObject({ key: FLAG, value: "test", variant: "test", eligible: false });
		expect(p.statuses(plan)).toMatchObject({ one_answer: "pass", soak: "fail" });
		expect((plan.brief as string[])[0]).toMatch(/^Not yet: It soaks until/u);
		const refused = await p.graduate({ action: "mark" });
		expect(refused.status).toBe(409);
		expect(refused.body).toMatchObject({ code: "graduation_held" });
		// A draft again has no soak.
		const reset = await p.call("POST", `/v0/experiments/${id}/reset`, {});
		expect(reset.body.soak).toBeNull();
	});

	it("is marked once a build without it is seen, keeps answering its winner, and is archived only after its grace", async () => {
		const p = setup();
		expect((await p.build([FLAG, FLAG, "other"], "1")).body).toMatchObject({
			manifest: { references: 3, flags: 2 },
			extinct: [],
		});
		const id = await p.launched();
		await p.ship(id);
		p.later(8 * DAY);

		// Soaked, but the deployed build still reads it: no mark.
		let plan = await p.plan();
		expect(plan.eligible).toBe(true);
		expect(plan.observed).toBeNull();
		expect(plan.unseen).toMatch(
			/still reads it: src\/routes\/checkout\.tsx:10, src\/routes\/checkout\.tsx:11/u,
		);
		expect(plan.code_references).toMatchObject({
			manifest: { release: { name: "site", version: "1" } },
			references: [
				{ key: FLAG, line: 10 },
				{ key: FLAG, line: 11 },
			],
			extinct: null,
		});
		expect((plan.brief as string[]).join("\n")).toMatch(
			/src\/routes\/checkout\.tsx:10 \(useVariant\)/u,
		);
		expect(plan.pull_request).toMatchObject({
			title: `Graduate ${FLAG}: keep \`test\`, remove the flag's branches`,
		});
		expect((plan.pull_request as Json).body).toMatch(/Guardrails:.*Its soak of `test` ran/u);
		expect((plan.pull_request as Json).body).toMatch(/Calls, last 7 days:\*\* not read/u);
		expect((plan.pull_request as Json).body).toMatch(
			/Holdout:\*\* No round of a global holdout holds it/u,
		);
		expect(plan.holdout).toEqual({ status: "none" });
		const early = await p.graduate({ action: "mark" });
		expect(early.status).toBe(409);
		expect(early.body.detail).toMatch(/No deploy without it is seen/u);

		// The pull request deployed: the build no longer reads it.
		p.later(DAY);
		expect((await p.build(["other"], "2")).body).toMatchObject({ extinct: [FLAG] });
		plan = await p.plan();
		expect(plan.observed).toMatchObject({ how: "extinct" });
		expect(plan.code_references).toMatchObject({
			references: [],
			extinct: { last_seen: { release: { version: "1" } }, gone: { release: { version: "2" } } },
		});
		const marked = await p.graduate({ action: "mark", reason: "PR #12 merged" });
		expect(marked.status, JSON.stringify(marked.body)).toBe(200);
		expect(marked.body).toMatchObject({
			key: FLAG,
			value: "test",
			variant: "test",
			experiment_id: id,
			graduated_by: "admin",
			observed: { how: "extinct" },
			archived_at: null,
		});
		const entry = await p.call("GET", `/v0/activity/${String(marked.body.activity_id)}`);
		expect(entry.body).toMatchObject({ activity: "graduated", reason: "PR #12 merged" });
		// Still served, to stale clients: its winner, to everyone.
		const flag = await p.call("GET", `/v0/flags/${FLAG}`);
		expect(flag.body).toMatchObject({ active: true });
		expect((await p.plan()).graduation).toMatchObject({ observed: { how: "extinct" } });
		expect((await p.graduate({ action: "mark" })).status).toBe(409);

		// Archived only after its grace, where whether clients still ask can be read.
		const soon = await p.graduate({ action: "archive" });
		expect(soon.status).toBe(409);
		expect(soon.body.detail).toMatch(/answers stale clients until/u);
		p.later(31 * DAY);
		const unread = await p.graduate({ action: "archive" });
		expect(unread.status).toBe(409);
		expect(unread.body.detail).toMatch(/cannot be read/u);
		const archived = await p.graduate({ action: "archive", override: true });
		expect(archived.status, JSON.stringify(archived.body)).toBe(200);
		expect(archived.body).toMatchObject({ archived_by: "admin" });
		// Turned off, never deleted.
		expect((await p.call("GET", `/v0/flags/${FLAG}`)).body).toMatchObject({
			key: FLAG,
			active: false,
		});
		expect((await p.graduate({ action: "archive", override: true })).status).toBe(409);
	});

	it("is held where a guardrail breached in its soak", async () => {
		const p = setup();
		const id = await p.launched();
		await p.call("POST", `/v0/experiments/${id}/guardrails`, { alerts: ["a1"] });
		const at = p.now();
		await p.ship(id);
		p.later(15 * MINUTE);
		const kit = {
			ask: async () => ({ kind: "experiment", results: null, meta: {} }),
			price: async () => 1_000_000,
			emit: async () => {},
			dailyBytes: 100_000_000_000,
			zone: "UTC",
			annotate: async () => "1",
			alerts: async (ids: string[]) =>
				Object.fromEntries(
					ids.map((one) => [
						one,
						{ name: "Checkout errors", state: "Firing", firing_started_at: at + MINUTE },
					]),
				),
		};
		const check = async () => {
			for (const run of await p.flags.guardrails({ op: "due", now: p.now() })) {
				await runGuardrailCheck(
					{ do: <T>(_name: string, _config: unknown, step: () => Promise<T>) => step() },
					p.flags as never,
					kit as never,
					run as GuardrailRun,
					run.instance,
					p.now,
				);
			}
			return (await p.call("GET", `/v0/experiments/${id}/guardrails`)).body.watch as Json;
		};
		expect(await check()).toMatchObject({
			phase: "soak",
			status: "watching",
			soak_breached: { guardrails: ["the alert Checkout errors"] },
		});
		// Watched the soak's whole week, not a widening's day.
		p.later(2 * DAY);
		expect(await check()).toMatchObject({ phase: "soak", status: "watching" });
		p.later(6 * DAY);
		expect(await check()).toMatchObject({
			status: "cleared",
			reason: expect.stringMatching(/a guardrail breached in it/u),
		});
		const plan = await p.plan();
		expect(plan.eligible).toBe(false);
		expect(p.statuses(plan)).toMatchObject({ soak: "pass", guardrails: "fail" });
		// A draft made on the flag since, with no run and no watch, decides nothing of it.
		const copy = await p.call("POST", `/v0/experiments/${id}/duplicate`, {});
		expect(copy.status, JSON.stringify(copy.body)).toBe(201);
		const again = await p.plan();
		expect((again.experiment as Json).id).toBe(id);
		expect(p.statuses(again)).toMatchObject({ guardrails: "fail" });
	});

	it("is refused a limited credential's override, and allowed it within the rules", async () => {
		const p = setup();
		const agent = await p.token(
			["feature_flag:read", "feature_flag:write", "experiment:read", "experiment:write"],
			true,
		);
		const id = await p.launched();
		await p.ship(id);
		p.later(8 * DAY);
		const override = await p.graduate({ action: "mark", override: true }, agent);
		expect(override.status).toBe(403);
		expect(override.body).toMatchObject({ code: "agent_graduation_held" });
		// No build ever sent its references: nothing seen, and only a person may say otherwise.
		expect((await p.plan(agent)).unseen).toMatch(
			/No production build has sent its code references/u,
		);
		expect((await p.graduate({ action: "mark" }, agent)).status).toBe(409);
		// A build after its soak that does not read it is a deploy without it.
		await p.build(["other"], "3");
		// Seen, but another flag reads it: held until that changes.
		const readsIt = await p.call("POST", "/v0/flags", {
			key: "reader",
			filters: {
				version: 2,
				return_type: "boolean",
				default_value: false,
				rules: [
					{
						rule_type: "targeted_release",
						targeting: {
							properties: [
								{ type: "flag", key: FLAG, operator: "flag_evaluates_to", value: "test" },
							],
						},
						value: true,
					},
				],
			},
		});
		expect(readsIt.status, JSON.stringify(readsIt.body)).toBe(201);
		const dependent = await p.graduate({ action: "mark" }, agent);
		expect(dependent.status).toBe(409);
		expect(dependent.body.detail).toMatch(/`reader` read it in their conditions/u);
		expect((await p.call("DELETE", "/v0/flags/reader")).status).toBe(204);
		const marked = await p.graduate({ action: "mark" }, agent);
		expect(marked.status, JSON.stringify(marked.body)).toBe(200);
		expect(marked.body).toMatchObject({ observed: { how: "deployed" } });
		p.later(31 * DAY);
		expect((await p.graduate({ action: "archive", override: true }, agent)).status).toBe(403);
		// A credential that only reads flags reads the plan, and writes nothing.
		const reader = await p.token(["feature_flag:read"], true);
		expect((await p.plan(reader)).evidence).toMatchObject({
			verdict: null,
			calls_7d: { error: { code: "permission_denied" } },
		});
		expect((await p.graduate({ action: "archive" }, reader)).status).toBe(403);
		expect((await p.build(["x"], "4", reader)).status).toBe(403);
	});

	it("sees a deploy without it only in a production build of a site that read it, every read named", async () => {
		const p = setup();
		await p.build([FLAG], "1");
		const id = await p.launched();
		await p.ship(id);
		p.later(8 * DAY);
		// The graduation's own branch built as a preview, a build on a laptop, Storybook, and the
		// site's docs app: none reads it, and none is a deploy of the site without it.
		const preview = await p.build([], "pr-12", undefined, { environment: "preview" });
		expect(preview.body).toMatchObject({
			kept: false,
			extinct: [FLAG],
			compared_with: { release: { version: "1" }, site: "site" },
		});
		expect(preview.body.detail).toMatch(/only a production build's references count/u);
		await p.build([], "local", undefined, { environment: "development" });
		await p.build([], "stories", undefined, { environment: "storybook" });
		await p.build([], "old", undefined, { site: undefined, environment: undefined });
		const docs = await p.build([], "d1", undefined, { site: "docs" });
		expect(docs.body).toMatchObject({ kept: true, extinct: [] });
		let plan = await p.plan();
		expect(plan.observed).toBeNull();
		expect(plan.unseen).toMatch(/still reads it/u);
		expect((await p.graduate({ action: "mark" })).status).toBe(409);
		// The site's own production build without it, but one read it could not name: not judged.
		await p.build([], "2", undefined, { complete: false, unresolved: 1 });
		plan = await p.plan();
		expect(plan.unseen).toMatch(/could not name every read/u);
		expect(plan.code_references).toMatchObject({ incomplete: [{ site: "site", unresolved: 1 }] });
		expect((await p.graduate({ action: "mark" })).status).toBe(409);
		// Named: seen.
		await p.build([], "3");
		plan = await p.plan();
		expect(plan.observed).toMatchObject({ how: "extinct" });
		const listed = await p.call("GET", "/v0/code_references");
		expect(listed.body).toMatchObject({
			manifest: { site: "site", environment: "production", release: { version: "3" } },
			incomplete: [],
		});
		expect((await p.graduate({ action: "mark" })).status).toBe(200);
	});

	it("is held where the flag no longer serves what was shipped, and soaks again from a change after the ship", async () => {
		const p = setup();
		const id = await p.launched();
		await p.ship(id);
		p.later(8 * DAY);
		await p.build([], "1");
		expect((await p.plan()).eligible).toBe(true);
		// Turned off: not the soaked winner, whatever its one answer.
		expect((await p.call("POST", `/v0/flags/${FLAG}/disable`, {})).status).toBe(200);
		let plan = await p.plan();
		expect(plan).toMatchObject({ eligible: false, variant: null });
		expect(p.statuses(plan).one_answer).toBe("fail");
		expect((await p.graduate({ action: "mark" })).status).toBe(409);
		// Back on as shipped: a week's soak from the change.
		p.later(DAY);
		expect((await p.call("POST", `/v0/flags/${FLAG}/enable`, {})).status).toBe(200);
		plan = await p.plan();
		expect(p.statuses(plan)).toMatchObject({ one_answer: "pass", soak: "fail" });
		expect(plan.soak_ends_at).toBe(new Date(p.now() + 7 * DAY).toISOString().replace(".000", ""));
	});

	it("is held by a change to its experiment waiting on a person, as by one to the flag", async () => {
		const p = setup();
		const agent = await p.token(
			["feature_flag:read", "feature_flag:write", "experiment:read", "experiment:write"],
			true,
		);
		const id = await p.launched();
		await p.ship(id);
		p.later(8 * DAY);
		await p.build([], "1");
		expect((await p.plan()).eligible).toBe(true);
		// An agent asks to ship the control instead: a person's to decide, and the graduation waits.
		const asked = await p.call(
			"POST",
			`/v0/experiments/${id}/ship_variant`,
			{ variant_key: "control" },
			agent,
		);
		expect(asked.status, JSON.stringify(asked.body)).toBe(202);
		const plan = await p.plan();
		expect(p.statuses(plan).pending_changes).toBe("fail");
		expect((await p.graduate({ action: "mark" })).status).toBe(409);
		const stale = await p.call("GET", "/v0/stale_flags");
		// The stale list holds it back for it too, before its recent change.
		expect(stale.body.held).toMatchObject([{ key: FLAG, why: "pending_changes" }]);
	});

	it("archives only as the agent policy and what reads the flag now allow", async () => {
		const p = setup();
		const agent = await p.token(
			["feature_flag:read", "feature_flag:write", "experiment:read", "experiment:write"],
			true,
		);
		const id = await p.launched();
		await p.ship(id);
		p.later(8 * DAY);
		await p.build([], "1");
		expect((await p.graduate({ action: "mark" })).status).toBe(200);
		p.later(31 * DAY);
		// A person's flag, never opened to limited credentials: turning it off is theirs, as a disable is.
		const theirs = await p.graduate({ action: "archive" }, agent);
		expect(theirs.status, JSON.stringify(theirs.body)).toBe(403);
		expect(theirs.body).toMatchObject({ code: "agent_not_yours" });
		// Another flag reads it now: off, it would change what that one gives.
		const reader = await p.call("POST", "/v0/flags", {
			key: "reader",
			filters: {
				version: 2,
				return_type: "boolean",
				default_value: false,
				rules: [
					{
						rule_type: "targeted_release",
						targeting: {
							properties: [
								{ type: "flag", key: FLAG, operator: "flag_evaluates_to", value: "test" },
							],
						},
						value: true,
					},
				],
			},
		});
		expect(reader.status, JSON.stringify(reader.body)).toBe(201);
		const dependent = await p.graduate({ action: "archive" });
		expect(dependent.status).toBe(409);
		expect(dependent.body.detail).toMatch(/`reader` read it in their conditions/u);
		expect((await p.call("DELETE", "/v0/flags/reader")).status).toBe(204);
		// A production build reads it again: off, that code would get false.
		await p.build([FLAG], "2");
		const readAgain = await p.graduate({ action: "archive" });
		expect(readAgain.status).toBe(409);
		expect(readAgain.body.detail).toMatch(/A production build reads it again/u);
		await p.build([], "3");
		// Changed since its graduation, it gives everyone something else: not what graduated.
		expect((await p.call("POST", `/v0/flags/${FLAG}/disable`, {})).status).toBe(200);
		const changed = await p.graduate({ action: "archive" });
		expect(changed.status).toBe(409);
		expect(changed.body.detail).toMatch(/no longer gives everyone "test"/u);
		expect((await p.call("POST", `/v0/flags/${FLAG}/enable`, {})).status).toBe(200);
		// Only then its calls, which say what they count.
		const unread = await p.graduate({ action: "archive" });
		expect(unread.body.detail).toMatch(/cannot be read/u);
		expect((await p.plan()).evidence).toMatchObject({
			calls_counted: expect.stringMatching(/not counted/u),
		});
	});

	it("refuses a manifest it cannot read, at its field, and reads the kept ones back by flag", async () => {
		const p = setup();
		const bad = await p.call("POST", "/v0/code_references", {
			format: 1,
			build_id: "b",
			release: null,
			references: [{ key: "a", kind: "useFlag", file: "f.ts", line: 1 }],
		});
		expect(bad.status).toBe(400);
		expect(bad.body).toMatchObject({ attr: "references[0].kind" });
		await p.build(["a", "b"], "1");
		await p.build(["b"], "2");
		const all = await p.call("GET", "/v0/code_references");
		expect(all.body).toMatchObject({
			manifest: { release: { version: "2" }, references: 1 },
			flags: [
				{ key: "a", references: [], extinct: { last_seen: { release: { version: "1" } } } },
				{ key: "b", references: [{ key: "b", line: 10 }], extinct: null },
			],
		});
		const one = await p.call("GET", "/v0/code_references?flag=b");
		expect((one.body.flags as Json[]).map((flag) => flag.key)).toEqual(["b"]);
		expect((await p.call("GET", "/v0/flags/nope/graduation")).status).toBe(404);
	});
});

describe("stale flags", () => {
	it("are those giving one answer unchanged for 30 days, with how often the build reads each; the rest held back", async () => {
		const p = setup();
		const rolled = (key: string, pct = 100) =>
			p.call("POST", "/v0/flags", {
				key,
				filters: {
					version: 2,
					return_type: "boolean",
					default_value: false,
					rules: [
						{
							rule_type: "percentage_rollout",
							targeting: { properties: [] },
							rollout_percentage: pct,
							on_rollout_miss: "return_default",
							assignment_algorithm: "sha1_60_v1",
							value: true,
						},
					],
				},
			});
		for (const made of [await rolled("launched"), await rolled("half", 50)])
			expect(made.status, JSON.stringify(made.body)).toBe(201);
		await p.build(["launched", "launched"], "1");
		p.later(31 * DAY);
		expect((await rolled("fresh")).status).toBe(201);
		const listed = await p.call("GET", "/v0/stale_flags");
		expect(listed.status, JSON.stringify(listed.body)).toBe(200);
		expect(listed.body).toMatchObject({
			stale_days: 30,
			stale: [
				{ key: "launched", value: true, why: "rolled_out", code_references: 2, graduated: false },
			],
			held: [{ key: "fresh", why: "changed_recently" }],
			manifest: { release: { version: "1" } },
		});
	});
});

describe.skipIf(!hasDuckDb())("a flag's calls, read from its events", () => {
	const cleanups: Array<() => void> = [];
	afterAll(() => {
		for (const done of cleanups) done();
	});

	it("are its plan's evidence, and hold its archive while clients still ask", async () => {
		const start = Date.parse("2026-10-02T12:00:00Z");
		const called = (at: number, i: number): Made => ({
			person: `p${i}`,
			event: "$feature_flag_called",
			at: new Date(at).toISOString().slice(0, 19).replace("T", " "),
			properties: { $feature_flag: FLAG, $feature_flag_response: "test" },
		});
		// Calls a week after the ship, and a few 40 days later: archive waits on them.
		const made = [
			...Array.from({ length: 5 }, (_, i) => called(start + 9 * DAY + i * MINUTE, i)),
			called(start + 45 * DAY, 9),
		];
		const { engine, done } = madeEngine(made);
		cleanups.push(done);
		const p = setup({ engine, build: { catalog: LOCAL_CATALOG, dialect: "duckdb" } });
		const id = await p.launched();
		await p.ship(id);
		p.later(10 * DAY);
		await p.build([], "2");
		const plan = await p.plan();
		expect(plan.evidence).toMatchObject({ calls_7d: { total: 5, by_value: { test: 5 } } });
		expect((plan.pull_request as Json).body).toMatch(/Calls, last 7 days:\*\* 5 \(test: 5\)/u);
		expect((await p.graduate({ action: "mark" })).status).toBe(200);
		p.later(36 * DAY);
		const asked = await p.graduate({ action: "archive" });
		expect(asked.status, JSON.stringify(asked.body)).toBe(409);
		expect(asked.body.detail).toMatch(/Clients asked for it 1 times/u);
		p.later(31 * DAY);
		const archived = await p.graduate({ action: "archive" });
		expect(archived.status, JSON.stringify(archived.body)).toBe(200);
		expect(archived.body.calls_counted).toMatch(/\$feature_flag_called/u);
	});
});
