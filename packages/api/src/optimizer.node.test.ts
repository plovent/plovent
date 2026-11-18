// An optimizer through the API (API.md §5.59's optimizer; internal-plan
// E2): a slot experiment's bandit set to keep testing; its state (its arms,
// their protection and strikes, its room and what to do next); a variant
// proposed into it while it runs kept as a candidate at no one's share; an
// arm added only once its checks passed, by a limited credential through a
// person's approval where `generated_variants_need_approval` holds and
// within its limits where the project turns that off; a resume judging its
// live arms alone; and its results read over DuckDB, a late arm against the
// control over its own lifetime, a graduated arm's confirmation from its
// version on, and total value against the fixed control.

import { createHash } from "node:crypto";
import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { idPrefixOf, LOCAL_CATALOG, MemoryQueryCache } from "@plovent/query";
import { type Made, madeEngine } from "@plovent/query/made";
import { useParser } from "@plovent/sql";
import { afterAll, describe, expect, it } from "vitest";
import { nodeSql } from "../../destinations/src/sql.fixture.ts";
import { type Json, libraryProject } from "./library.fixture.ts";
import { project } from "./savedexperiments.fixture.ts";

useParser(
	readFileSync(
		createRequire(import.meta.url).resolve(
			"@guanmingchiu/sqlparser-ts/wasm/sqlparser_rs_wasm_bg.wasm",
		),
	),
);

const DAY = 86_400_000;
const HOUR = 3_600_000;

/** An instant as the API writes it: to the second where it has no milliseconds. */
const isoOf = (ms: number) => new Date(ms).toISOString().replace(/\.000Z$/u, "Z");

const canonical = (value: unknown): string => {
	if (Array.isArray(value)) return `[${value.map(canonical).join(",")}]`;
	if (typeof value === "object" && value !== null) {
		const object = value as Json;
		return `{${Object.keys(object)
			.filter((key) => object[key] !== undefined)
			.sort()
			.map((key) => `${JSON.stringify(key)}:${canonical(object[key])}`)
			.join(",")}}`;
	}
	return JSON.stringify(value ?? null);
};

const HERO_SCHEMA = {
	$schema: "https://json-schema.org/draft/2020-12/schema",
	type: "object",
	properties: { headline: { type: "string", maxLength: 80 } },
	required: ["headline"],
};

const CATALOGUE = {
	format: 1,
	build_id: "build-1",
	release: { name: "shop", version: "abc123" },
	slots: [
		{
			key: "hero",
			version: 1,
			schema: HERO_SCHEMA,
			schema_hash: createHash("sha256").update(canonical(HERO_SCHEMA)).digest("hex"),
			locked: [],
			migrate: false,
			file: "src/hero.tsx",
			line: 4,
			routes: ["/"],
		},
	],
	routes: { "/": ["hero"] },
};

async function setup() {
	const p = libraryProject(nodeSql(), { env: { PROJECT_TOKEN: "phc_shop" } });
	expect((await p.call("POST", "/v0/slots/catalogue", CATALOGUE)).status).toBe(200);
	const propose = (headline: string, token?: string, variant?: string) =>
		p.call(
			"POST",
			"/v0/slots/hero/proposals",
			{ rationale: "test", props: { headline }, ...(variant ? { variant } : {}) },
			token,
		);
	const agent = async () => {
		const made = await p.call("POST", "/v0/tokens", {
			label: "copy-agent",
			scopes: ["feature_flag:write", "experiment:write", "activity_log:read"],
		});
		expect(made.status, JSON.stringify(made.body)).toBe(201);
		return made.body.token as string;
	};
	const experiment = async (id: number) => (await p.call("GET", `/v0/experiments/${id}`)).body;
	/** A variant's checks passed, as a render that showed it would leave them. */
	const pass = async (id: number, variant: string) => {
		const read = await p.flags.experiments({ op: "get", id });
		const rule = read?.flag?.filters.rules[0];
		const value =
			rule?.rule_type === "experiment"
				? (rule.variants.find((one) => one.key === variant)?.value as Json)
				: null;
		const record = (await p.flags.slotChecks?.({
			op: "get",
			id: String(value?.checks),
		})) as unknown as Json;
		await p.flags.slotChecks?.({
			op: "put",
			record: {
				...record,
				status: "pass",
				checks: [{ id: "render", name: "Rendered", status: "pass", detail: "Rendered." }],
			} as never,
		});
	};
	return { ...p, propose, agent, experiment, pass };
}

describe("an optimizer, through the API", () => {
	it("keeps a proposal into its run as a candidate, adds it once checked, a limited credential's by approval or within its limits", async () => {
		const p = await setup();
		// The agent's draft: its proposals make it, so it is the agent's to add to.
		const agent = await p.agent();
		const first = await p.propose("Ship today", agent);
		expect(first.status, JSON.stringify(first.body)).toBe(201);
		expect((await p.propose("Ship now", agent)).status).toBe(201);
		const id = Number((first.body.experiment as Json).id);
		const draft = await p.experiment(id);
		const set = await p.call("PATCH", `/v0/experiments/${id}`, {
			version: draft.version,
			metrics: [{ type: "funnel", steps: [{ event: "purchase" }] }],
			bandit: { control_share: 10, optimizer: { max_arms: 5 } },
		});
		expect(set.status, JSON.stringify(set.body)).toBe(200);
		const launched = await p.call("POST", `/v0/experiments/${id}/launch`, {
			acknowledge_unrendered: true,
		});
		expect(launched.status, JSON.stringify(launched.body)).toBe(200);
		let state = (await p.experiment(id)).bandit as Json;
		expect(state.optimizer).toMatchObject({
			max_arms: 5,
			arms: [
				{ key: "variant_1", state: "live", entered_version: 1, strikes: 0, drop_in: null },
				{ key: "variant_2", state: "live", entered_version: 1 },
			],
			room: { arms: 2, next_add_at: null, full: null },
			next: expect.stringMatching(/Room for 2 new arms: propose a variant of the slot `hero`/u),
		});
		expect(((state.optimizer as Json).arms as Json[])[0]?.protected_until).toBe(
			isoOf(p.now() + 5 * DAY),
		);
		// The agent proposes while it runs: a candidate, shown no one; a live arm's key refused.
		const reused = await p.propose("Again", agent, "variant_1");
		expect(reused.status, JSON.stringify(reused.body)).toBe(400);
		const proposed = await p.propose("Ship it", agent);
		expect(proposed.status, JSON.stringify(proposed.body)).toBe(201);
		expect(proposed.body).toMatchObject({
			variant: "variant_3",
			next: expect.stringMatching(/A candidate of the running optimizer/u),
		});
		const read = await p.experiment(id);
		expect(
			(read.parameters as Json)?.feature_flag_variants ?? read.variants ?? null,
		).not.toBeNull();
		state = read.bandit as Json;
		expect(state.weights).toEqual({ control: 10, variant_1: 45, variant_2: 45, variant_3: 0 });
		expect((state.optimizer as Json).next).toMatch(/Candidates wait \(variant_3\)/u);
		// Its page never rendered: the agent's add is refused, as its launch would be.
		const unrendered = await p.call(
			"POST",
			`/v0/experiments/${id}/add_arm`,
			{ variant_key: "variant_3" },
			agent,
		);
		expect(unrendered.status, JSON.stringify(unrendered.body)).toBe(409);
		expect(unrendered.body.code).toBe("slot_checks_failed");
		// A resume judges its live arms alone: the candidate's checks hold nothing up.
		for (const variant of ["variant_1", "variant_2"]) await p.pass(id, variant);
		expect((await p.call("POST", `/v0/experiments/${id}/pause`, {})).status).toBe(200);
		p.later(HOUR);
		const resumed = await p.call("POST", `/v0/experiments/${id}/resume`, {}, agent);
		expect(resumed.status, JSON.stringify(resumed.body)).toBe(200);
		// Checked, its add is asked of a person: a generated variant entering the split.
		await p.pass(id, "variant_3");
		const asked = await p.call(
			"POST",
			`/v0/experiments/${id}/add_arm`,
			{ variant_key: "variant_3" },
			agent,
		);
		expect(asked.status, JSON.stringify(asked.body)).toBe(202);
		const request = asked.body.request as Json;
		expect(request.refused).toMatchObject({ code: "agent_generated_review" });
		expect((request.evidence as Json).generated).toBe(true);
		const approved = await p.call("POST", `/v0/approvals/${request.id}/approve`, {});
		expect(approved.status, JSON.stringify(approved.body)).toBe(200);
		state = (await p.experiment(id)).bandit as Json;
		expect(state.weights).toEqual({ control: 10, variant_1: 30, variant_2: 30, variant_3: 30 });
		expect((state.versions as Json[]).at(-1)).toMatchObject({ version: 2, reason: "added" });
		expect((state.optimizer as Json).room).toMatchObject({
			arms: 1,
			next_add_at: isoOf(p.now() + 7 * DAY),
		});
		// Where the project lets generated variants go live unasked, a checked arm is the agent's to add.
		expect(
			(
				await p.call("PATCH", "/v0/project/settings", {
					agent_writes: { generated_variants_need_approval: false },
				})
			).status,
		).toBe(200);
		const fourth = await p.propose("Free shipping", agent);
		expect(fourth.status, JSON.stringify(fourth.body)).toBe(201);
		await p.pass(id, "variant_4");
		const early = await p.call(
			"POST",
			`/v0/experiments/${id}/add_arm`,
			{ variant_key: "variant_4" },
			agent,
		);
		expect(early.status, JSON.stringify(early.body)).toBe(400);
		expect(JSON.stringify(early.body)).toMatch(/One arm enters a week/u);
		p.later(7 * DAY);
		const dry = await p.call(
			"POST",
			`/v0/experiments/${id}/add_arm`,
			{ variant_key: "variant_4", dry_run: true },
			agent,
		);
		expect(dry.status, JSON.stringify(dry.body)).toBe(200);
		expect(dry.body.dry_run).toBe(true);
		const added = await p.call(
			"POST",
			`/v0/experiments/${id}/add_arm`,
			{ variant_key: "variant_4" },
			agent,
		);
		expect(added.status, JSON.stringify(added.body)).toBe(200);
		state = (added.body.bandit ?? {}) as Json;
		expect(state.weights).toEqual({
			control: 10,
			variant_1: 22.5,
			variant_2: 22.5,
			variant_3: 22.5,
			variant_4: 22.5,
		});
		expect((state.optimizer as Json).room).toMatchObject({
			arms: 0,
			full: expect.stringMatching(/5 of 5/u),
		});
		// Full: a proposal finds no room.
		const crowded = await p.propose("One more", agent);
		expect(crowded.status, JSON.stringify(crowded.body)).toBe(400);
		expect(JSON.stringify(crowded.body)).toMatch(/No room for a new arm/u);
	});
});

const cleanups: Array<() => void> = [];
afterAll(() => {
	for (const done of cleanups) done();
});

function hasDuckDb(): boolean {
	try {
		execFileSync("duckdb", ["--version"], { stdio: "ignore" });
		return true;
	} catch {
		return false;
	}
}

const START = Date.parse("2020-01-06T00:00:00Z");
const V2 = START + 2 * DAY;
const V3 = START + 4 * DAY;
const FLAG = "slot-hero";

const idAt = (ms: number, n: number) =>
	`${idPrefixOf(ms)}-7000-8000-${n.toString(16).padStart(12, "0")}`;

/**
 * The opening version splits control and a 20/80 at a 20% base rate; at
 * version 2, `late` enters (control 20, a 40, late 40) as the base rate
 * falls to 5%, `late` converting at 7%; at version 3 `late` graduates, 9%
 * against the control's 5%, 8,000 people in it.
 */
function events(): Made[] {
	const made: Made[] = [];
	let n = 0;
	const people = (variant: string, count: number, born: number, rate: number) => {
		for (let i = 0; i < count; i++) {
			const id = idAt(born + i * 1000, ++n);
			const person = `p${n}`;
			made.push({
				person,
				distinct_id: id,
				event: "$feature_flag_called",
				at: new Date(born + i * 1000 + 60_000).toISOString(),
				// A slot's values are its props: its variant told by the key Plovent's clients report.
				properties: {
					$feature_flag: FLAG,
					$feature_flag_response: variant,
					$feature_flag_variant: variant,
				},
			});
			if (i < count * rate) {
				made.push({
					person,
					distinct_id: id,
					event: "purchase",
					at: new Date(born + i * 1000 + 120_000).toISOString(),
				});
			}
		}
	};
	people("control", 100, START + HOUR, 0.2);
	people("a", 400, START + HOUR, 0.2);
	people("control", 100, V2 + HOUR, 0.05);
	people("a", 200, V2 + HOUR, 0.05);
	people("late", 200, V2 + HOUR, 0.07);
	people("control", 2_000, V3 + HOUR, 0.05);
	people("a", 1_000, V3 + HOUR, 0.05);
	people("late", 6_000, V3 + HOUR, 0.09);
	return made;
}

describe.skipIf(!hasDuckDb())("an optimizer's results, through the API", () => {
	it("reads a late arm over its own lifetime, a graduated arm from its version on, and total value against the fixed control", async () => {
		const { engine, done } = madeEngine(events());
		cleanups.push(done);
		const p = project({
			now: new Date(START).toISOString(),
			options: {
				engine,
				cache: new MemoryQueryCache(),
				build: { catalog: LOCAL_CATALOG, dialect: "duckdb" },
			},
		});
		const value = (headline: string) => ({ slot: "hero", v: 1, schema: "s", props: { headline } });
		const made = await p.flags.experiments({
			op: "create",
			fields: {
				name: "Hero",
				type: "slot",
				slot: "hero",
				feature_flag_key: FLAG,
				variants: [
					{ key: "control", rollout_percentage: 50, value: { slot: "hero" } },
					{ key: "a", rollout_percentage: 25, value: value("Ship today") },
					{ key: "b", rollout_percentage: 25, value: value("Ship now") },
				],
				metrics: [{ type: "funnel", steps: [{ event: "purchase" }], name: "Purchases" }],
				stats: { method: "frequentist", difference: "absolute" },
				bandit: { control_share: 20, optimizer: {} },
			},
			by: "tok_a",
			now: START,
		});
		if (!("read" in made)) throw new Error(JSON.stringify(made));
		const id = made.read.experiment.id;
		const lifecycle = async (change: Json, now: number) => {
			const done = await p.flags.experiments({ op: "lifecycle", id, change: change as never, now });
			if (!done || !("read" in done)) throw new Error(JSON.stringify(done));
		};
		await lifecycle({ action: "launch" }, START - DAY);
		// b dropped before anyone came, as an optimizer drops one: its share to a.
		await lifecycle(
			{
				action: "bandit_version",
				weights: [20, 80, 0],
				reason: "dropped",
				drops: [{ key: "b", reason: "Dropped by its optimizer." }],
				step: { at: START, outcome: "written", detail: "b dropped." },
				next_at: null,
			},
			START - 15 * 60_000,
		);
		await lifecycle(
			{ action: "optimizer_candidate", variant_key: "late", value: value("Ship it") },
			V2 - DAY,
		);
		await lifecycle({ action: "add_arm", variant_key: "late" }, V2 - 15 * 60_000);
		await lifecycle(
			{
				action: "bandit_version",
				weights: [20, 20, 0, 60],
				reason: "graduated",
				graduate: "late",
				step: { at: V3 - 15 * 60_000, outcome: "written", detail: "late graduated." },
				next_at: null,
			},
			V3 - 15 * 60_000,
		);
		const kept = await p.flags.experiments({ op: "get", id });
		expect(
			kept?.experiment.bandit?.versions.map((one) => [one.version, one.reason, one.from]),
		).toEqual([
			[1, "opening", null],
			[2, "dropped", START],
			[3, "added", V2],
			[4, "graduated", V3],
		]);
		p.clock.now = START + 6 * DAY;
		const got = await p.call("GET", `/v0/experiments/${id}/results`);
		expect(got.status, JSON.stringify(got.body)).toBe(200);
		const [first] = got.body.results as Json[];
		const bandit = (((first as Json).answer as Json).results as Json).bandit as Json;
		const arms = Object.fromEntries((bandit.arms as Json[]).map((arm) => [arm.key, arm]));
		// `late` read over versions 3 and 4 alone, against the control's 5% there, never the control's
		// whole run, which its first version's 20% lifts.
		const late = arms.late as Json;
		expect(late.vs_control).toMatchObject({ strata: 2, control: expect.closeTo(0.05, 12) });
		expect((late.vs_control as Json).arm as number).toBeGreaterThan(0.08);
		expect((arms.control as Json).stratified as number).toBeGreaterThan(0.05);
		expect(arms.b?.vs_control).toBeNull();
		// Its confirmation: version 4's people alone, 9% against 5%, always valid.
		expect(late.confirmation).toMatchObject({
			from_epoch: 3,
			strata: 1,
			n: 8_000,
			status: "above",
		});
		expect(arms.a?.confirmation).toBeUndefined();
		// Total value: every arm together against the fixed control, there being no global holdout.
		const total = bandit.total as Json;
		expect(total.source).toBe("fixed_control");
		expect(total.mean as number).toBeGreaterThan(total.control_mean as number);
		// The same versions asked as `/v0/query` asks them, the graduation said.
		const asked = await p.call("POST", "/v0/query", {
			kind: "experiment",
			flag: FLAG,
			variants: ["control", "a", "b", "late"],
			window: { from: new Date(START).toISOString() },
			metric: { type: "funnel", steps: [{ event: "purchase" }] },
			bandit_epochs: [
				{ from: null, weights: [20, 40, 40, 0] },
				{ from: new Date(START).toISOString(), weights: [20, 80, 0, 0] },
				{ from: new Date(V2).toISOString(), weights: [20, 40, 0, 40] },
				{ from: new Date(V3).toISOString(), weights: [20, 20, 0, 60], graduated: ["late"] },
			],
		});
		expect(asked.status, JSON.stringify(asked.body)).toBe(200);
		const answered = ((asked.body.results as Json).bandit as Json).arms as Json[];
		expect(answered.find((arm) => arm.key === "late")?.confirmation).toMatchObject({ n: 8_000 });
	});
});
