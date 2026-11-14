// Guardrails on widenings, end to end (API.md §5.45; `@plovent/flags`'
// `guardrails.ts`): an agent widens a flag or an experiment through the API;
// the flags object's watch starts; a check runs as the `EXPERIMENT_POINTS`
// Workflow runs it, its steps in memory and its questions answered here; and
// a breach puts the change back through the store, recorded as `system`,
// marked on the charts and told to the destinations. Unclear evidence puts
// nothing back, nor does a check after a person's change, nor a check tried
// again. An agent's next rung waits for the last one's check.

import {
	GUARDRAIL_ROLLBACK_EVENT,
	type GuardrailRun,
	type PointsKit,
	type PointSteps,
	runGuardrailCheck,
} from "@plovent/flags";
import { describe, expect, it } from "vitest";
import { nodeSql } from "../../destinations/src/sql.fixture.ts";
import { type Json, libraryProject } from "./library.fixture.ts";

const MINUTE = 60_000;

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

/** An `experiment` question's answer: a baseline and one test variant. */
function answer(
	keys: [string, string],
	n: number,
	test: { delta: number | null; significant: boolean | null; n?: number },
) {
	return {
		kind: "experiment",
		results: {
			baseline: { key: keys[0], number_of_samples: n, validation_failures: [] },
			variant_results: [
				{
					key: keys[1],
					number_of_samples: test.n ?? n,
					significant: test.significant,
					delta: test.delta,
					p_value: test.significant ? 0.001 : 0.4,
					confidence_interval: test.delta === null ? null : [test.delta - 0.05, test.delta + 0.05],
					validation_failures: [],
				},
			],
		},
		meta: {},
	};
}

const FLAG_KEYS: [string, string] = ["not_served", "true"];
const EXPERIMENT_KEYS: [string, string] = ["control", "test"];

/** A Workflow's `step.do`, in memory: each step tried as its config says. */
function stepsOf(log: string[] = []): PointSteps {
	return {
		async do<T>(name: string, config: { retries?: { limit: number } }, run: () => Promise<T>) {
			const tries = (config.retries?.limit ?? 0) + 1;
			let last: unknown;
			for (let i = 0; i < tries; i++) {
				log.push(name);
				try {
					return await run();
				} catch (error) {
					last = error;
				}
			}
			throw last;
		},
	};
}

interface Kit extends PointsKit {
	asked: Json[];
	emitted: Array<{ event: string; properties: Json; uuid: string }>;
	annotations: string[];
}

function setup(checked = true) {
	// The points' Workflow bound: guardrails are checked. Without it, none are.
	const p = libraryProject(
		nodeSql(),
		checked ? { experimentPoints: { start: async () => {} } } : {},
	);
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
	const kitOf = (
		answers: (question: Json) => unknown,
		alerts: Record<string, { name?: string; state: string; firing_started_at: number | null }> = {},
	): Kit => {
		const asked: Json[] = [];
		const emitted: Kit["emitted"] = [];
		const annotations: string[] = [];
		return {
			asked,
			emitted,
			annotations,
			ask: async (question) => {
				asked.push(question);
				return answers(question);
			},
			price: async () => 1_000_000,
			emit: async (event) => {
				emitted.push(event);
			},
			dailyBytes: 100_000_000_000,
			zone: "UTC",
			annotate: async (content, at) => {
				const made = await p.library.createAnnotation({
					content,
					date_marker: at,
					scope: "project",
					insight_id: null,
					dashboard_id: null,
					emoji: null,
					creation_type: "USR",
					hidden_in_user_interface: null,
					by: "system",
					now: p.now(),
				});
				if (!("annotation" in made)) return null;
				annotations.push(content);
				return String(made.annotation.id);
			},
			alerts: async (ids) => Object.fromEntries(ids.map((id) => [id, alerts[id] ?? null])),
		};
	};
	/** The checks due now, each run as the Workflow runs it. */
	const check = async (kit: Kit, log: string[] = []) => {
		const due = await p.flags.guardrails({ op: "due", now: p.now() });
		for (const run of due) {
			await runGuardrailCheck(
				stepsOf(log),
				p.flags as never,
				kit,
				run as GuardrailRun,
				run.instance,
				p.now,
			);
		}
		return due;
	};
	return { ...p, token, kitOf, check };
}

const AGENT = [
	"feature_flag:read",
	"feature_flag:write",
	"experiment:read",
	"experiment:write",
	"activity_log:read",
];

/** The newest change to something, as the record keeps it. */
async function newest(p: ReturnType<typeof setup>, query: string) {
	const listed = await p.call("GET", `/v0/activity?${query}&limit=1`);
	return (listed.body.entries as Json[])[0] as Json;
}

describe("a flag's guardrails", () => {
	it("say so where the project's browsers capture no uncaught errors, rather than judge nothing against nothing", async () => {
		const p = setup();
		const agent = await p.token(AGENT, true);
		await p.call("PATCH", "/v0/project/settings", { autocapture_exceptions_opt_in: false });
		const made = await p.call("POST", "/v0/flags", { key: "blind", filters: oneRule(1) }, agent);
		expect(made.status, JSON.stringify(made.body)).toBe(201);
		const watching = await p.call("GET", "/v0/flags/blind/guardrails", undefined, agent);
		expect(watching.body).toMatchObject({
			effective: { exceptions: true, exceptions_captured: false },
			warnings: [expect.stringContaining("uncaught browser errors are not counted")],
		});

		p.later(15 * MINUTE);
		// Nothing captured on either side: clear, and the check says what it could not see.
		const kit = p.kitOf(() => ({
			kind: "experiment",
			results: {
				baseline: {
					key: "not_served",
					number_of_samples: 400,
					sum: 0,
					sum_squares: 0,
					validation_failures: [],
				},
				variant_results: [
					{
						key: "true",
						number_of_samples: 400,
						sum: 0,
						sum_squares: 0,
						significant: null,
						delta: null,
						p_value: null,
						confidence_interval: null,
						validation_failures: [],
					},
				],
			},
			meta: {},
		}));
		expect(await p.check(kit)).toHaveLength(1);
		const after = await p.call("GET", "/v0/flags/blind/guardrails", undefined, agent);
		const watch = after.body.watch as { last_check: { guardrails: Json[] } };
		const verdict = watch.last_check.guardrails[0] as Json;
		expect(verdict).toMatchObject({
			kind: "exceptions",
			verdict: "clear",
			difference: "absolute",
			warning: expect.stringContaining("autocapture_exceptions_opt_in: false"),
		});
		expect(verdict.detail).toContain("none on any side");
		expect(verdict.detail).toContain("uncaught browser errors are not counted");
		expect((await p.call("GET", "/v0/flags/blind")).body.active).toBe(true);
	});

	it("say a widening is unwatched where the deployment runs no checks, with no check due", async () => {
		const p = setup(false);
		const agent = await p.token(AGENT, true);
		const made = await p.call("POST", "/v0/flags", { key: "checkout", filters: oneRule(1) }, agent);
		expect(made.status, JSON.stringify(made.body)).toBe(201);
		p.later(3 * 24 * 60 * MINUTE);
		const read = await p.call("GET", "/v0/flags/checkout/guardrails", undefined, agent);
		expect(read.body).toMatchObject({
			checks_run: false,
			watch: {
				status: "unwatched",
				next_check_at: null,
				checks: 0,
				last_check: null,
				reason: expect.stringContaining("runs no guardrail checks"),
			},
		});
	});

	it("roll an agent's flag back on its own when its exceptions breach, once, recorded as `system`", async () => {
		const p = setup();
		const agent = await p.token(AGENT, true);
		const made = await p.call("POST", "/v0/flags", { key: "checkout", filters: oneRule(1) }, agent);
		expect(made.status, JSON.stringify(made.body)).toBe(201);

		const watching = await p.call("GET", "/v0/flags/checkout/guardrails", undefined, agent);
		expect(watching.status, JSON.stringify(watching.body)).toBe(200);
		expect(watching.body).toMatchObject({
			scope: "FeatureFlag",
			item_key: "checkout",
			checks_run: true,
			effective: {
				// Every credential's widening is watched unless the project says (2026-11-14).
				watches: { limited: true, full_access: true },
				exceptions: true,
				exceptions_captured: true,
				alerts: [],
			},
			warnings: [],
			watch: { status: "watching", limited: true, checks: 0 },
		});

		p.later(15 * MINUTE);
		// Served people fail half again as often as those the rollout missed, significantly.
		const kit = p.kitOf(() => answer(FLAG_KEYS, 800, { delta: 0.5, significant: true }));
		const due = await p.check(kit);
		expect(due).toHaveLength(1);
		// Its rollout against its misses, by a sequential test.
		expect(kit.asked[0]).toMatchObject({
			kind: "experiment",
			flag: "checkout",
			variants: ["not_served", "true"],
			baseline: "not_served",
			rollout_misses_as: "not_served",
			metric: {
				type: "mean",
				// The client's exceptions and the server's: its Workers' errors Cloudflare's Issues read.
				source: {
					event: null,
					filters: [
						{
							type: "event_metadata",
							key: "event",
							operator: "exact",
							value: ["$exception", "$cloudflare_issue_occurrence"],
						},
					],
				},
			},
			// Absolute, per exposed one: a control with no errors is judged too.
			stats: { method: "frequentist", sequential: true, alpha: 0.05, difference: "absolute" },
		});
		// Up to the instant it runs, as PostHog's experiment queries read up to now: no rounding
		// down to a five-minute slot, as a count's question has.
		expect((kit.asked[0] as Json).window).toMatchObject({ to: new Date(p.now()).toISOString() });

		const flag = await p.call("GET", "/v0/flags/checkout");
		expect(flag.body.active).toBe(false);
		const entry = await newest(p, `item_id=${made.body.id}`);
		expect(entry).toMatchObject({
			activity: "disabled",
			principal: { id: "system", label: "Plovent guardrails" },
			limited: false,
			exposure: "decrease",
		});
		expect(entry.reason).toMatch(
			/^guardrail: Exceptions per exposed one went up by 0\.5 per exposed one for true against not_served, significantly/,
		);
		expect((entry.links as Json).annotation).toBeTypeOf("string");
		expect(kit.annotations).toHaveLength(1);
		expect(kit.annotations[0]).toContain(
			"Guardrails rolled back the flag checkout and turned it off",
		);
		expect(kit.emitted).toEqual([
			expect.objectContaining({
				event: GUARDRAIL_ROLLBACK_EVENT,
				properties: expect.objectContaining({
					scope: "FeatureFlag",
					item_key: "checkout",
					action: "turned_off",
					activity_id: entry.id,
					guardrail_kind: "exceptions",
					variant: "true",
					delta: 0.5,
					widened_by_limited: true,
				}),
			}),
		]);
		const after = await p.call("GET", "/v0/flags/checkout/guardrails", undefined, agent);
		expect(after.body.watch).toMatchObject({
			status: "rolled_back",
			checked: 1,
			last_check: { check: 1, verdict: "breach" },
			rollback: {
				action: "turned_off",
				entry: entry.id,
				annotation: (entry.links as Json).annotation,
			},
		});

		// The same check tried again does nothing again.
		await runGuardrailCheck(
			stepsOf(),
			p.flags as never,
			kit,
			{ scope: "FeatureFlag", item_id: String(made.body.id), check: 1 },
			due[0]?.instance as string,
			p.now,
		);
		const listed = await p.call("GET", `/v0/activity?item_id=${made.body.id}`);
		expect((listed.body.entries as Json[]).map((one) => one.activity)).toEqual([
			"disabled",
			"created",
		]);
		expect(kit.emitted).toHaveLength(1);
		expect(kit.annotations).toHaveLength(1);

		// No agent puts it back out: a person decides, asked by a change request where the
		// project has approvals, as it has unless set; a person's change lifts the hold.
		const again = await p.call("POST", "/v0/flags/checkout/enable", {}, agent);
		expect(again.status, JSON.stringify(again.body)).toBe(202);
		expect(again.body).toMatchObject({
			approval_required: true,
			request: { refused: { code: "agent_guardrail_breached" } },
		});
		expect(again.body.detail).toContain("Full access decides whether it goes out again");
		expect((await p.call("POST", "/v0/flags/checkout/enable", {})).status).toBe(200);
		// Theirs now, the hold lifted; and their widening watched in its turn, as every credential's is.
		const lifted = await p.call("GET", "/v0/flags/checkout/guardrails", undefined, agent);
		expect(lifted.body.watch).toMatchObject({ status: "watching", limited: false, rollback: null });
	});

	it("hold an agent's putting the rollback itself back, as its turning the flag on again is held", async () => {
		const p = setup();
		// Without approvals, the refusal stands.
		expect(
			(await p.call("PATCH", "/v0/project/settings", { agent_writes: { approvals: false } }))
				.status,
		).toBe(200);
		const agent = await p.token(AGENT, true);
		const made = await p.call("POST", "/v0/flags", { key: "checkout", filters: oneRule(1) }, agent);
		expect(made.status, JSON.stringify(made.body)).toBe(201);
		p.later(15 * MINUTE);
		await p.check(p.kitOf(() => answer(FLAG_KEYS, 800, { delta: 0.5, significant: true })));
		expect((await p.call("GET", "/v0/flags/checkout")).body.active).toBe(false);
		const rollback = await newest(p, `item_id=${made.body.id}`);
		expect(rollback).toMatchObject({
			activity: "disabled",
			principal: { id: "system" },
			reversible: true,
		});
		// Past the dwell since its one widening: only the guardrails' hold stands.
		p.later(30 * MINUTE);
		for (const body of [{ dry_run: true }, {}]) {
			const refused = await p.call("POST", `/v0/activity/${rollback.id}/revert`, body, agent);
			expect([refused.status, refused.body.code], JSON.stringify(body)).toEqual([
				403,
				"agent_guardrail_breached",
			]);
		}
		expect((await p.call("GET", "/v0/flags/checkout")).body.active).toBe(false);
		// A person puts it back, which lifts the hold as their turning it on does.
		const person = await p.call("POST", `/v0/activity/${rollback.id}/revert`, {});
		expect(person.status, JSON.stringify(person.body)).toBe(200);
		expect((await p.call("GET", "/v0/flags/checkout")).body.active).toBe(true);
		const lifted = await p.call("GET", "/v0/flags/checkout/guardrails", undefined, agent);
		expect(lifted.body.watch).toMatchObject({ status: "watching", limited: false, rollback: null });
	});

	it("hold an agent's next rung until the last one is checked, and let it through once clear", async () => {
		const p = setup();
		// Without approvals, the refusal stands for the agent to wait on.
		expect(
			(await p.call("PATCH", "/v0/project/settings", { agent_writes: { approvals: false } }))
				.status,
		).toBe(200);
		const agent = await p.token(AGENT, true);
		const made = await p.call("POST", "/v0/flags", { key: "search", filters: oneRule(1) }, agent);
		expect(made.status).toBe(201);
		p.later(31 * MINUTE);
		const early = await p.call(
			"POST",
			"/v0/flags/search/rollout",
			{ rollout_percentage: 5 },
			agent,
		);
		expect(early.status, JSON.stringify(early.body)).toBe(429);
		expect(early.body).toMatchObject({ code: "agent_guardrail_pending" });
		expect(early.headers.get("retry-after")).not.toBeNull();

		const kit = p.kitOf(() => answer(FLAG_KEYS, 800, { delta: 0.01, significant: false }));
		await p.check(kit);
		const rung = await p.call("POST", "/v0/flags/search/rollout", { rollout_percentage: 5 }, agent);
		expect(rung.status, JSON.stringify(rung.body)).toBe(200);
		const watch = (await p.call("GET", "/v0/flags/search/guardrails", undefined, agent)).body
			.watch as Json;
		expect(watch).toMatchObject({
			status: "watching",
			checked: 1,
			last_check: { verdict: "clear" },
		});
		// Rechecked one interval after the new rung.
		expect(watch.next_check_at).toBe(new Date(p.now() + 15 * MINUTE).toISOString());
	});

	it("hold an agent's next rung while no check has answered: one whose every question failed checked nothing", async () => {
		const p = setup();
		expect(
			(await p.call("PATCH", "/v0/project/settings", { agent_writes: { approvals: false } }))
				.status,
		).toBe(200);
		const agent = await p.token(AGENT, true);
		const made = await p.call("POST", "/v0/flags", { key: "search", filters: oneRule(1) }, agent);
		expect(made.status).toBe(201);
		p.later(31 * MINUTE);
		// Its question failing, as a query's error or the day's budget refuses it: recorded, and still unchecked.
		const failing = p.kitOf(() => {
			throw new Error("the query failed");
		});
		await p.check(failing);
		const rung = () => p.call("POST", "/v0/flags/search/rollout", { rollout_percentage: 5 }, agent);
		const held = await rung();
		expect([held.status, held.body.code], JSON.stringify(held.body)).toEqual([
			429,
			"agent_guardrail_pending",
		]);
		const watch = (await p.call("GET", "/v0/flags/search/guardrails", undefined, agent)).body
			.watch as Json;
		expect(watch).toMatchObject({
			status: "watching",
			checked: 1,
			last_check: { verdict: "insufficient", guardrails: [{ verdict: "failed" }] },
		});
		expect(watch).not.toHaveProperty("answered_at");
		// Once one answers, the rung is let through as before.
		p.later(15 * MINUTE);
		await p.check(p.kitOf(() => answer(FLAG_KEYS, 800, { delta: 0.01, significant: false })));
		expect((await rung()).status).toBe(200);
	});

	it("watch on through an agent's narrowing: its hold stands, and a rollback returns to where the widening began", async () => {
		const p = setup();
		// Agents' widenings alone, so the person's 5% is where the agent's widening began.
		expect(
			(
				await p.call("PATCH", "/v0/project/settings", {
					agent_writes: { approvals: false },
					guardrails: { full_access: false },
				})
			).status,
		).toBe(200);
		const agent = await p.token(AGENT, true);
		// A person's flag at 5%, opened to agents for its rollout.
		expect(
			(
				await p.call("POST", "/v0/flags", {
					key: "cart",
					filters: oneRule(5),
					agent_access: "rollout",
				})
			).status,
		).toBe(201);
		p.later(31 * MINUTE);
		const roll = (to: number) =>
			p.call("POST", "/v0/flags/cart/rollout", { rollout_percentage: to }, agent);
		const share = async () =>
			(((await p.call("GET", "/v0/flags/cart")).body.filters as { rules: Json[] }).rules[0] as Json)
				.rollout_percentage;
		expect((await roll(10)).status).toBe(200);
		// Narrowed by a hair, at once, as narrowing never waits: watched still, and unchecked still.
		expect((await roll(9.99)).status).toBe(200);
		p.later(31 * MINUTE);
		const again = await roll(10);
		expect([again.status, again.body.code], JSON.stringify(again.body)).toEqual([
			429,
			"agent_guardrail_pending",
		]);
		const watch = (await p.call("GET", "/v0/flags/cart/guardrails", undefined, agent)).body
			.watch as Json;
		expect(watch).toMatchObject({ status: "watching", checked: 0 });
		// A breach puts it back to where the widening began, not to where the agent left it.
		await p.check(p.kitOf(() => answer(FLAG_KEYS, 800, { delta: 0.5, significant: true })));
		expect(await share()).toBe(5);
		expect((await roll(10)).body.code).toBe("agent_guardrail_breached");
	});

	it("roll back a rule that passes its misses on, and one giving a string: each by the arms its own rule has", async () => {
		const p = setup();
		const agent = await p.token(AGENT, true);
		const [rule] = oneRule(1).rules;
		// Its last rule taking everyone and passing its misses on: those no rule matched are its control.
		const passing = { ...oneRule(1), rules: [{ ...rule, on_rollout_miss: "continue" }] };
		// A string's rule: those it serves report the string.
		const worded = {
			...oneRule(1),
			return_type: "string",
			default_value: null,
			rules: [{ ...rule, value: "blue" }],
		};
		for (const [key, filters] of [
			["passing", passing],
			["worded", worded],
		] as const) {
			const made = await p.call("POST", "/v0/flags", { key, filters }, agent);
			expect(made.status, JSON.stringify(made.body)).toBe(201);
		}
		p.later(15 * MINUTE);
		const kit = p.kitOf((question) =>
			answer(question.variants as [string, string], 800, { delta: 0.5, significant: true }),
		);
		await p.check(kit);
		const asked = Object.fromEntries(kit.asked.map((question) => [question.flag, question]));
		expect(asked.passing).toMatchObject({
			variants: ["not_served", "true"],
			rollout_misses_as: "not_served",
			rollout_misses_unmatched: true,
		});
		expect(asked.worded).toMatchObject({ variants: ["not_served", "blue"] });
		expect(asked.worded).not.toHaveProperty("rollout_misses_unmatched");
		for (const key of ["passing", "worded"]) {
			expect((await p.call("GET", `/v0/flags/${key}`)).body.active, key).toBe(false);
		}
	});

	it("refuse an agent a widening no guardrail could watch, and say a watch that cannot see is unwatched", async () => {
		const p = setup();
		expect(
			(await p.call("PATCH", "/v0/project/settings", { agent_writes: { approvals: false } }))
				.status,
		).toBe(200);
		const agent = await p.token(AGENT, true);
		const [rule] = oneRule(1).rules;
		// A rule of an experiment no experiment reads: nothing it serves is an arm of a plain flag's.
		const split = {
			...oneRule(1),
			return_type: "string",
			default_value: null,
			rules: [
				{
					rule_type: "experiment",
					experiment_id: 99,
					paused: false,
					targeting: { properties: [] },
					rollout_percentage: 1,
					on_rollout_miss: "continue",
					variants: [
						{ key: "control", weight: 50, value: "control" },
						{ key: "test", weight: 50, value: "test" },
					],
				},
			],
		};
		// Its misses caught by a rule that takes everyone: no call of it reads as not served.
		const blind = {
			...oneRule(1),
			rules: [
				{ ...rule, on_rollout_miss: "continue" },
				{ rule_type: "targeted_release", targeting: { properties: [] }, value: false },
			],
		};
		const unmade = await p.call("POST", "/v0/flags", { key: "unseen", filters: split }, agent);
		expect([unmade.status, unmade.body.code], JSON.stringify(unmade.body)).toEqual([
			403,
			"agent_guardrail_unwatched",
		]);
		expect(unmade.body.detail).toContain("could not watch");
		expect((await p.call("GET", "/v0/flags/unseen")).status).toBe(404);
		// A person's, opened to agents: its rung is refused the same, not held on a check that never answers.
		expect(
			(
				await p.call("POST", "/v0/flags", {
					key: "unseen",
					filters: blind,
					agent_access: "rollout",
				})
			).status,
		).toBe(201);
		p.later(31 * MINUTE);
		const rung = (by?: string) =>
			p.call("POST", "/v0/flags/unseen/rollout", { rollout_percentage: 5 }, by);
		const refused = await rung(agent);
		expect([refused.status, refused.body.code], JSON.stringify(refused.body)).toEqual([
			403,
			"agent_guardrail_unwatched",
		]);
		// A person's own widening, watched because they asked: its watch says it cannot see.
		expect((await p.call("POST", "/v0/flags/unseen/guardrails", { enabled: true })).status).toBe(
			200,
		);
		expect((await rung()).status).toBe(200);
		p.later(15 * MINUTE);
		const kit = p.kitOf(() => answer(FLAG_KEYS, 800, { delta: 0, significant: false }));
		await p.check(kit);
		expect(kit.asked).toEqual([]);
		const watch = (await p.call("GET", "/v0/flags/unseen/guardrails")).body.watch as Json;
		expect(watch).toMatchObject({
			status: "unwatched",
			last_check: { guardrails: [{ kind: "exceptions", verdict: "failed", unwatched: true }] },
		});
		expect(watch.reason).toContain("Not watched");
		// An alert named for it can answer: with one, and a check that did, the agent's rung is let through.
		expect(
			(await p.call("POST", "/v0/flags/unseen/guardrails", { enabled: null, alerts: ["a1"] }))
				.status,
		).toBe(200);
		p.later(31 * MINUTE);
		await p.check(
			p.kitOf(() => answer(FLAG_KEYS, 800, { delta: 0, significant: false }), {
				a1: { name: "Errors", state: "Not firing", firing_started_at: null },
			}),
		);
		const through = await p.call(
			"POST",
			"/v0/flags/unseen/rollout",
			{ rollout_percentage: 10 },
			agent,
		);
		expect(through.status, JSON.stringify(through.body)).toBe(200);
	});

	it("put nothing back on unclear evidence, and end the watch a day after the last widening", async () => {
		const p = setup();
		const agent = await p.token(AGENT, true);
		const made = await p.call("POST", "/v0/flags", { key: "banner", filters: oneRule(1) }, agent);
		expect(made.status).toBe(201);
		p.later(15 * MINUTE);
		// A large lift against the goal, on too few exposed to judge.
		const kit = p.kitOf(() => answer(FLAG_KEYS, 40, { delta: 2, significant: true }));
		await p.check(kit);
		expect((await p.call("GET", "/v0/flags/banner")).body.active).toBe(true);
		let watch = (await p.call("GET", "/v0/flags/banner/guardrails")).body.watch as Json;
		expect(watch).toMatchObject({ status: "watching", last_check: { verdict: "insufficient" } });
		expect(((watch.last_check as Json).guardrails as Json[])[0]?.detail).toContain(
			"40 exposed on the smaller side, of the 100 needed",
		);
		p.later(24 * 60 * MINUTE);
		await p.check(kit);
		watch = (await p.call("GET", "/v0/flags/banner/guardrails")).body.watch as Json;
		expect(watch).toMatchObject({ status: "cleared" });
		expect(kit.emitted).toEqual([]);
	});

	it("put nothing back over a person's change since, even from a check already started", async () => {
		const p = setup();
		const agent = await p.token(AGENT, true);
		const made = await p.call("POST", "/v0/flags", { key: "pricing", filters: oneRule(1) }, agent);
		expect(made.status).toBe(201);
		p.later(15 * MINUTE);
		const due = await p.flags.guardrails({ op: "due", now: p.now() });
		expect(due).toHaveLength(1);
		// A person changes it while the check runs.
		expect((await p.call("PATCH", "/v0/flags/pricing", { name: "Pricing page" })).status).toBe(200);
		const kit = p.kitOf(() => answer(FLAG_KEYS, 800, { delta: 0.9, significant: true }));
		await runGuardrailCheck(
			stepsOf(),
			p.flags as never,
			kit,
			due[0] as GuardrailRun,
			due[0]?.instance as string,
			p.now,
		);
		expect((await p.call("GET", "/v0/flags/pricing")).body.active).toBe(true);
		const watch = (await p.call("GET", "/v0/flags/pricing/guardrails")).body.watch as Json;
		expect(watch.status).toBe("stopped");
		expect(watch.reason).toContain("ADMIN_TOKEN changed it");
		expect(kit.asked).toEqual([]);
		expect(kit.emitted).toEqual([]);
	});

	it("roll back on an alert named for it, firing since the widening began", async () => {
		const p = setup();
		const agent = await p.token(AGENT, true);
		const made = await p.call("POST", "/v0/flags", { key: "cart", filters: oneRule(1) }, agent);
		expect(made.status).toBe(201);
		const set = await p.call("POST", "/v0/flags/cart/guardrails", { alerts: ["a1"] }, agent);
		expect(set.status, JSON.stringify(set.body)).toBe(200);
		expect(set.body).toMatchObject({ config: { alerts: ["a1"] }, effective: { alerts: ["a1"] } });
		p.later(15 * MINUTE);
		const kit = p.kitOf(() => answer(FLAG_KEYS, 800, { delta: 0, significant: false }), {
			a1: { name: "Checkout errors", state: "Firing", firing_started_at: p.now() - MINUTE },
		});
		await p.check(kit);
		expect((await p.call("GET", "/v0/flags/cart")).body.active).toBe(false);
		expect(kit.emitted[0]?.properties).toMatchObject({
			guardrail_kind: "alert",
			guardrail_id: "a1",
			guardrail: "the alert Checkout errors",
		});
	});

	it("put nothing back for an alert already firing before the widening, however often it notifies since", async () => {
		const p = setup();
		const agent = await p.token(AGENT, true);
		const before = p.now() - MINUTE;
		expect(
			(await p.call("POST", "/v0/flags", { key: "cart", filters: oneRule(1) }, agent)).status,
		).toBe(201);
		await p.call("POST", "/v0/flags/cart/guardrails", { alerts: ["a1"] }, agent);
		p.later(15 * MINUTE);
		// Its firing began before the flag was made: what it announced since is the same firing.
		const kit = p.kitOf(() => answer(FLAG_KEYS, 800, { delta: 0, significant: false }), {
			a1: { name: "Checkout errors", state: "Firing", firing_started_at: before },
		});
		await p.check(kit);
		expect((await p.call("GET", "/v0/flags/cart")).body.active).toBe(true);
		expect(kit.emitted).toEqual([]);
		const watch = (await p.call("GET", "/v0/flags/cart/guardrails", undefined, agent)).body
			.watch as Json;
		expect(watch).toMatchObject({ status: "watching", last_check: { verdict: "clear" } });
	});

	it("are an agent's to add to its own, never to take away; a person's flag is not an agent's to guard", async () => {
		const p = setup();
		const agent = await p.token(AGENT, true);
		expect(
			(await p.call("POST", "/v0/flags", { key: "own", filters: oneRule(1) }, agent)).status,
		).toBe(201);
		const off = await p.call("POST", "/v0/flags/own/guardrails", { exceptions: false }, agent);
		expect(off.status).toBe(403);
		expect(off.body).toMatchObject({ code: "agent_no_limits" });
		expect(
			(await p.call("POST", "/v0/flags/own/guardrails", { alerts: ["a1", "a2"] }, agent)).status,
		).toBe(200);
		const fewer = await p.call("POST", "/v0/flags/own/guardrails", { alerts: ["a2"] }, agent);
		expect(fewer.status).toBe(403);
		// A person may.
		expect((await p.call("POST", "/v0/flags/own/guardrails", { alerts: [] })).status).toBe(200);

		expect((await p.call("POST", "/v0/flags", { key: "theirs", filters: oneRule(5) })).status).toBe(
			201,
		);
		const theirs = await p.call("POST", "/v0/flags/theirs/guardrails", { enabled: true }, agent);
		expect(theirs.status).toBe(403);
		expect(theirs.body).toMatchObject({ code: "agent_not_yours" });
		const metrics = await p.call("POST", "/v0/flags/own/guardrails", { metrics: ["m1"] });
		expect(metrics.status).toBe(400);
	});

	it("never let an agent take one away by sending null where the project's default would be off", async () => {
		const p = setup();
		const agent = await p.token(AGENT, true);
		const settings = await p.call("PATCH", "/v0/project/settings", {
			guardrails: { exceptions: false, limited: false },
		});
		expect(settings.status, JSON.stringify(settings.body)).toBe(200);
		expect(
			(await p.call("POST", "/v0/flags", { key: "own", filters: oneRule(1) }, agent)).status,
		).toBe(201);
		const added = await p.call(
			"POST",
			"/v0/flags/own/guardrails",
			{ enabled: true, exceptions: true },
			agent,
		);
		expect(added.status, JSON.stringify(added.body)).toBe(200);
		for (const sent of [{ exceptions: null }, { enabled: null }]) {
			const dropped = await p.call("POST", "/v0/flags/own/guardrails", sent, agent);
			expect(dropped.status, JSON.stringify(sent)).toBe(403);
			expect(dropped.body).toMatchObject({ code: "agent_no_limits" });
		}
		// Where the project's default is on, null takes nothing away.
		await p.call("PATCH", "/v0/project/settings", { guardrails: { exceptions: true } });
		expect(
			(await p.call("POST", "/v0/flags/own/guardrails", { exceptions: null }, agent)).status,
		).toBe(200);
	});

	it("watch a person's widening unless the project says not to, and take guardrail settings from a person only", async () => {
		const p = setup();
		const agent = await p.token([...AGENT, "project:read", "project:write"], true);
		// Every credential's widening is watched unless the project says (2026-11-14).
		expect((await p.call("POST", "/v0/flags", { key: "mine", filters: oneRule(5) })).status).toBe(
			201,
		);
		expect((await p.call("GET", "/v0/flags/mine/guardrails")).body.watch).toMatchObject({
			status: "watching",
			limited: false,
		});
		const refused = await p.call(
			"PATCH",
			"/v0/project/settings",
			{ guardrails: { full_access: false } },
			agent,
		);
		expect(refused.status).toBe(403);
		expect(refused.body).toMatchObject({ code: "agent_no_limits", attr: "guardrails" });
		const changed = await p.call("PATCH", "/v0/project/settings", {
			guardrails: { full_access: false, alpha: 0.01 },
		});
		expect(changed.status, JSON.stringify(changed.body)).toBe(200);
		expect(changed.body.guardrails).toMatchObject({
			full_access: false,
			alpha: 0.01,
			limited: true,
			whole_run: true,
		});
		expect((await p.call("POST", "/v0/flags", { key: "theirs", filters: oneRule(5) })).status).toBe(
			201,
		);
		p.later();
		expect(
			(await p.call("POST", "/v0/flags/theirs/rollout", { rollout_percentage: 20 })).status,
		).toBe(200);
		const watch = (await p.call("GET", "/v0/flags/theirs/guardrails")).body;
		expect(watch).toMatchObject({
			effective: { watches: { full_access: false, limited: true }, alpha: 0.01 },
			watch: null,
		});
	});
});

describe("an experiment's guardrails", () => {
	it("hold an agent's dry run with every blocker at once, its name quoted, as the write itself is held", async () => {
		const p = setup();
		// Rungs of 1, 50 and 100: one widening reaches the ceiling.
		expect(
			(await p.call("PATCH", "/v0/project/settings", { agent_writes: { ladder: [1, 50, 100] } }))
				.status,
		).toBe(200);
		const agent = await p.token(AGENT, true);
		const made = await p.call(
			"POST",
			"/v0/experiments",
			{
				name: "Subscribe at the end of essays",
				feature_flag_key: "post-end-subscribe",
				metrics: [{ type: "mean", source: { event: "newsletter_subscribed" }, name: "Signups" }],
			},
			agent,
		);
		expect(made.status, JSON.stringify(made.body)).toBe(201);
		const id = made.body.id as number;
		expect((await p.call("POST", `/v0/experiments/${id}/launch`, {}, agent)).status).toBe(200);
		p.later(31 * MINUTE);
		await p.check(p.kitOf(() => answer(EXPERIMENT_KEYS, 600, { delta: 0, significant: false })));
		p.later(MINUTE);
		const fifty = await p.call(
			"POST",
			`/v0/experiments/${id}/rollout`,
			{ rollout_percentage: 50 },
			agent,
		);
		expect(fifty.status, JSON.stringify(fifty.body)).toBe(200);
		// The experiment's own version, which a rollout leaves; its flag's, which it moves.
		expect(fifty.body.experiment_version).toEqual(expect.any(Number));
		expect((fifty.body.flag as Json).version).toEqual(expect.any(Number));

		// Just widened to 50%: a dry run to 100% says all that holds it, not the first alone.
		const dry = await p.call(
			"POST",
			`/v0/experiments/${id}/rollout`,
			{ rollout_percentage: 100, dry_run: true },
			agent,
		);
		expect(dry.status, JSON.stringify(dry.body)).toBe(403);
		const blockers = dry.body.blockers as Json[];
		expect(blockers.map((one) => one.code)).toEqual([
			"agent_ceiling",
			"agent_guardrail_pending",
			"agent_dwell",
		]);
		expect(dry.body).toMatchObject({ code: "agent_ceiling", asks_person: true });
		expect(blockers[1]).toMatchObject({
			status: 429,
			approvable: true,
			retry_at: expect.any(String),
		});
		expect(blockers[2]).toMatchObject({ status: 429, approvable: false, retry_after: 1800 });
		// Its name quoted, never run into the words around it: no "essays's".
		for (const one of blockers) expect(String(one.detail)).not.toContain("essays's");
		expect(String(blockers[1]?.detail)).toContain(
			'The guardrails of the experiment "Subscribe at the end of essays" have not been checked',
		);

		// The write itself: asked of a person, with the same blockers.
		const real = await p.call(
			"POST",
			`/v0/experiments/${id}/rollout`,
			{ rollout_percentage: 100 },
			agent,
		);
		expect(real.status, JSON.stringify(real.body)).toBe(202);
		expect(((real.body.refused as Json).blockers as Json[]).map((one) => one.code)).toEqual(
			blockers.map((one) => one.code),
		);

		// The flag's version, sent where the experiment's goes, is said to be the flag's.
		const stale = await p.call(
			"POST",
			`/v0/experiments/${id}/rollout`,
			{ rollout_percentage: 25, expected_version: (fifty.body.flag as Json).version },
			agent,
		);
		expect(stale.status, JSON.stringify(stale.body)).toBe(409);
		expect(stale.body).toMatchObject({ attr: "expected_version" });
		expect(String(stale.body.detail)).toContain("`expected_flag_version`");
		const flagStale = await p.call(
			"POST",
			`/v0/experiments/${id}/rollout`,
			{ rollout_percentage: 25, expected_flag_version: 1 },
			agent,
		);
		expect(flagStale.status, JSON.stringify(flagStale.body)).toBe(409);
		expect(flagStale.body).toMatchObject({ attr: "expected_flag_version" });
		const narrowed = await p.call(
			"POST",
			`/v0/experiments/${id}/rollout`,
			{
				rollout_percentage: 25,
				expected_version: fifty.body.experiment_version,
				expected_flag_version: (fifty.body.flag as Json).version,
			},
			agent,
		);
		expect(narrowed.status, JSON.stringify(narrowed.body)).toBe(200);
	});

	it("hold its rule widened by its flag's route as its own rollout is held: its gate, its launch's dwell, its watch", async () => {
		const p = setup();
		expect(
			(await p.call("PATCH", "/v0/project/settings", { agent_writes: { approvals: false } }))
				.status,
		).toBe(200);
		const agent = await p.token(AGENT, true);
		const made = await p.call(
			"POST",
			"/v0/experiments",
			{ name: "Subscribe", feature_flag_key: "post-end-subscribe" },
			agent,
		);
		expect(made.status, JSON.stringify(made.body)).toBe(201);
		const id = made.body.id as number;
		expect((await p.call("POST", `/v0/experiments/${id}/launch`, {}, agent)).status).toBe(200);
		const rung = () =>
			p.call("POST", "/v0/flags/post-end-subscribe/rollout", { rollout_percentage: 5 }, agent);
		// At once after its launch: the experiment's check is not made, nor its dwell over.
		const early = await rung();
		expect(early.status, JSON.stringify(early.body)).toBe(429);
		expect((early.body.blockers as Json[]).map((one) => one.code)).toEqual([
			"agent_guardrail_pending",
			"agent_dwell",
		]);
		expect(early.body.detail).toContain("the experiment");
		p.later(31 * MINUTE);
		await p.check(p.kitOf(() => answer(EXPERIMENT_KEYS, 600, { delta: 0, significant: false })));
		const widened = await rung();
		expect(widened.status, JSON.stringify(widened.body)).toBe(200);
		// The experiment's change, and its watch's: no flag's watch that could see nothing of it.
		const entry = (await p.call("GET", `/v0/activity/${widened.body.activity_id}`)).body;
		expect(entry).toMatchObject({ scope: "FeatureFlag", experiment_id: id, exposure: "increase" });
		const own = (await p.call("GET", `/v0/experiments/${id}/guardrails`, undefined, agent)).body
			.watch as Json;
		expect(own).toMatchObject({ status: "watching", last_entry: widened.body.activity_id });
		expect(
			(await p.call("GET", "/v0/flags/post-end-subscribe/guardrails", undefined, agent)).body.watch,
		).toBeNull();
	});

	it("are its exceptions, its primary metric against its margin and the metrics it names, against its control; an A/B test's breach pauses it", async () => {
		const p = setup();
		const agent = await p.token(AGENT, true);
		const made = await p.call(
			"POST",
			"/v0/experiments",
			{
				name: "New checkout",
				feature_flag_key: "new-checkout",
				metrics: [{ type: "mean", source: { event: "purchase" }, name: "Purchases" }],
				metrics_secondary: [
					{ type: "mean", source: { event: "$pageview" }, name: "Engagement", goal: "increase" },
				],
			},
			agent,
		);
		expect(made.status, JSON.stringify(made.body)).toBe(201);
		const id = made.body.id as number;
		// Its secondary metric named as a guardrail: only those named are, beside its defaults.
		const engagement = ((made.body.metrics_secondary as Json[])[0] as Json).uuid as string;
		expect(
			(await p.call("POST", `/v0/experiments/${id}/guardrails`, { metrics: [engagement] }, agent))
				.status,
		).toBe(200);
		const launched = await p.call("POST", `/v0/experiments/${id}/launch`, {}, agent);
		expect(launched.status, JSON.stringify(launched.body)).toBe(200);

		const guarded = await p.call("GET", `/v0/experiments/${id}/guardrails`, undefined, agent);
		expect(guarded.status, JSON.stringify(guarded.body)).toBe(200);
		expect(guarded.body).toMatchObject({
			scope: "Experiment",
			item_key: "New checkout",
			effective: {
				metrics: [{ name: "Engagement", goal: "increase", role: "secondary" }],
				exceptions: true,
				whole_run: true,
				primary: { name: "Purchases", margin: 0.1 },
				page_speed: false,
				srm: true,
				ab_action: "pause",
			},
			watch: { status: "watching", whole_run: true, phase: "run" },
		});
		// 5% split across three guardrails and its one test variant, one-sided.
		expect((guarded.body.effective as Json).alpha_each).toBeCloseTo(0.05 / 3);

		p.later(15 * MINUTE);
		const kit = p.kitOf((question) =>
			((question.metric as Json).source as Json | undefined)?.event === "$pageview"
				? answer(EXPERIMENT_KEYS, 600, { delta: -0.2, significant: true })
				: answer(EXPERIMENT_KEYS, 600, { delta: 0, significant: false }),
		);
		await p.check(kit);
		// The metric it names, its primary metric against its margin, then exceptions.
		expect(kit.asked).toHaveLength(3);
		expect(kit.asked[0]).toMatchObject({
			kind: "experiment",
			flag: "new-checkout",
			metric: { source: { event: "$pageview" } },
			stats: { method: "frequentist", sequential: true },
		});
		// Each asked of the two-sided sequential test at twice its one-sided share.
		for (const asked of kit.asked) {
			expect((asked.stats as Json).alpha).toBeCloseTo((2 * 0.05) / 3);
		}
		expect(kit.asked[1]).toMatchObject({ metric: { source: { event: "purchase" } } });
		expect(kit.asked[0]).not.toHaveProperty("breakdowns");
		expect(kit.asked[2]).toMatchObject({
			metric: {
				source: {
					event: null,
					filters: [{ value: ["$exception", "$cloudflare_issue_occurrence"] }],
				},
			},
		});

		const read = await p.call("GET", `/v0/experiments/${id}`);
		expect(read.body.status).toBe("paused");
		const entry = await newest(p, `scope=Experiment&item_id=${id}`);
		expect(entry).toMatchObject({
			activity: "paused",
			principal: { id: "system" },
			exposure: "decrease",
		});
		expect(entry.reason).toContain("Engagement went down -20.0% for test against control");
		expect(kit.emitted[0]).toMatchObject({
			event: GUARDRAIL_ROLLBACK_EVENT,
			properties: {
				scope: "Experiment",
				experiment_id: id,
				action: "paused",
				guardrail: "Engagement",
			},
		});
		// No agent resumes it: a person decides, here by its change request.
		const resumed = await p.call("POST", `/v0/experiments/${id}/resume`, {}, agent);
		expect(resumed.status, JSON.stringify(resumed.body)).toBe(202);
		expect(resumed.body).toMatchObject({
			request: { refused: { code: "agent_guardrail_breached" } },
		});
		// Without approvals, the refusal stands.
		expect(
			(await p.call("PATCH", "/v0/project/settings", { agent_writes: { approvals: false } }))
				.status,
		).toBe(200);
		const refused = await p.call("POST", `/v0/experiments/${id}/resume`, {}, agent);
		expect(refused.status, JSON.stringify(refused.body)).toBe(403);
		expect(refused.body).toMatchObject({ code: "agent_guardrail_breached" });
	});

	it("take a metric's lift as the experiment takes it, absolute where it says so", async () => {
		const p = setup();
		const agent = await p.token(AGENT, true);
		const made = await p.call(
			"POST",
			"/v0/experiments",
			{
				name: "Absolute checkout",
				feature_flag_key: "absolute-checkout",
				stats: { method: "frequentist", difference: "absolute" },
				metrics: [{ type: "mean", source: { event: "purchase" }, name: "Purchases" }],
				metrics_secondary: [
					{ type: "mean", source: { event: "$pageview" }, name: "Engagement", goal: "increase" },
				],
			},
			agent,
		);
		expect(made.status, JSON.stringify(made.body)).toBe(201);
		const id = made.body.id as number;
		const engagement = ((made.body.metrics_secondary as Json[])[0] as Json).uuid as string;
		await p.call("POST", `/v0/experiments/${id}/guardrails`, { metrics: [engagement] }, agent);
		expect((await p.call("POST", `/v0/experiments/${id}/launch`, {}, agent)).status).toBe(200);
		p.later(15 * MINUTE);
		const kit = p.kitOf(() => answer(EXPERIMENT_KEYS, 600, { delta: 0, significant: false }));
		await p.check(kit);
		expect(kit.asked[0]).toMatchObject({
			metric: { source: { event: "$pageview" } },
			stats: { method: "frequentist", sequential: true, difference: "absolute" },
		});
		// Its primary metric's margin is relative, whatever lift the experiment reads.
		expect(kit.asked[1]).toMatchObject({ metric: { source: { event: "purchase" } } });
		expect(kit.asked[1]?.stats).not.toHaveProperty("difference");
		const guarded = await p.call("GET", `/v0/experiments/${id}/guardrails`, undefined, agent);
		const verdicts = (guarded.body.watch as { last_check: { guardrails: Json[] } }).last_check
			.guardrails;
		expect(verdicts.map((one) => [one.kind, one.difference ?? null])).toEqual([
			["metric", "absolute"],
			["primary", null],
			["exceptions", "absolute"],
			["srm", null],
		]);
	});

	it("can name its guardrail metrics, by uuid, and refuses one it does not have", async () => {
		const p = setup();
		const made = await p.call("POST", "/v0/experiments", {
			name: "Pricing",
			feature_flag_key: "pricing-exp",
			metrics: [{ type: "mean", source: { event: "purchase" }, name: "Purchases" }],
		});
		expect(made.status, JSON.stringify(made.body)).toBe(201);
		const id = made.body.id as number;
		const uuid = ((made.body.metrics as Json[])[0] as Json).uuid as string;
		const named = await p.call("POST", `/v0/experiments/${id}/guardrails`, { metrics: [uuid] });
		expect(named.status, JSON.stringify(named.body)).toBe(200);
		// Its primary metric guards it against its margin already: named, it is not judged twice.
		expect(named.body).toMatchObject({
			config: { metrics: [uuid] },
			effective: { metrics: [], primary: { uuid, name: "Purchases", margin: 0.1 } },
		});
		const off = await p.call("POST", `/v0/experiments/${id}/guardrails`, { primary: false });
		expect(off.body).toMatchObject({
			effective: { metrics: [{ uuid, name: "Purchases", role: "primary" }], primary: null },
		});
		const unknown = await p.call("POST", `/v0/experiments/${id}/guardrails`, {
			metrics: ["no-such"],
		});
		expect(unknown.status).toBe(400);
		expect(unknown.body).toMatchObject({ attr: "metrics[0]" });
	});
});
