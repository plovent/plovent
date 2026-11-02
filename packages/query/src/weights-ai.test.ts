/**
 * AI observability's questions over a weighted project (`weights.fixture.ts`):
 * each answers what it would over the visitors the kept ones stand for.
 *
 * Copies of a person share their events' properties, and so their AI ids:
 * `$ai_trace_id` and `$ai_session_id` are what the SDK sent, not keys ingest
 * makes. In `cloned`, a person's copies' traces are one trace of every copy's
 * events, which no population has: each of the people a kept one stands for
 * had traces and sessions of their own. So beside `weightedAndCloned`, these
 * questions are asked of `ownIds`, the copies each with AI ids of their own,
 * the project the weighted one really stands for:
 *
 * - the trace list, the AI sessions and the users are lists of one person's
 *   traces, sessions and distinct ids, each with its own figures, so a kept
 *   one's row is a row of each of the copies it stands for, as it is;
 * - the evaluations' summary counts results across people: as many as the
 *   copies' results, on both harnesses; of one trace or session, one
 *   person's, as they are. Its tokens and cost are what the kept runs spent,
 *   never weighted: the copies' runs were never made.
 */

import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { aiEvaluationSummaryQuery, type AiEvaluationsScope } from "./aievaluations.ts";
import { aiSessionsQuery, aiTracesPageQuery, aiUsersQuery } from "./aitraces.ts";
import { LOCAL_CATALOG } from "./catalog.ts";
import { DuckDbEngine } from "./duckdb.ts";
import { hasDuckDb } from "./engines.fixture.ts";
import {
	type Fixture,
	FIXTURE_FROM,
	FIXTURE_TO,
	type FixtureEvent,
	makeFixture,
	writeFixture,
} from "./questions.fixture.ts";
import type { QueryPlan } from "./types.ts";
import { cloned, finalKey, weightedAndCloned, WEIGHTS } from "./weights.fixture.ts";

const given = { project: "test", catalog: LOCAL_CATALOG, dialect: "duckdb" } as const;
const WINDOW = { from: new Date(FIXTURE_FROM), to: new Date(FIXTURE_TO) };

/**
 * The fixture with AI events beside its own: a generation after one event in
 * three, in a trace of its person's — a few traces each — and in one AI
 * session of theirs; now and then an error, a cost, a latency; and an
 * evaluation of every other one, boolean or numeric, with its judge's tokens
 * and cost.
 */
function withAi(fixture: Fixture): Fixture {
	const added: FixtureEvent[] = [];
	fixture.events.forEach((event, i) => {
		if (i % 3 !== 0) return;
		const person = finalKey(fixture, event.person_key);
		const trace = `t-${person}-${i % 4}`;
		const base = {
			timestamp: event.timestamp + 1,
			person_key: event.person_key,
			session_id: event.session_id,
			url: null,
			browser: null,
			person_properties: {},
		};
		added.push({
			...base,
			event_id: `gen-${i}`,
			event: "$ai_generation",
			properties: {
				$ai_trace_id: trace,
				$ai_session_id: `s-${person}`,
				$ai_model: i % 2 ? "gpt" : "claude",
				$ai_latency: (i % 7) + 0.25,
				...(i % 5 === 0 ? {} : { $ai_total_cost_usd: (i % 11) / 8 }),
				...(i % 9 === 0 ? { $ai_is_error: true } : {}),
			},
		});
		if (i % 6 !== 0) return;
		const numeric = i % 4 === 0;
		added.push({
			...base,
			timestamp: base.timestamp + 1000,
			event_id: `eval-${i}`,
			event: "$ai_evaluation",
			properties: {
				$ai_evaluation_id: numeric ? "num" : "bool",
				$ai_evaluation_name: numeric ? "Score" : "Check",
				$ai_trace_id: trace,
				$ai_session_id: `s-${person}`,
				...(numeric
					? { $ai_evaluation_result_type: "numeric", $ai_evaluation_numeric_result: i % 10 }
					: { $ai_evaluation_result_type: "boolean", $ai_evaluation_result: i % 4 === 2 }),
				...(i % 7 === 0 ? { $ai_evaluation_skipped: true } : {}),
				$ai_input_tokens: 100 + (i % 13),
				$ai_output_tokens: 10 + (i % 3),
				$ai_total_cost_usd: (i % 5) / 4,
			},
		});
	});
	return {
		...fixture,
		events: [...fixture.events, ...added].sort((a, b) => a.timestamp - b.timestamp),
	};
}

/** A copy's number, from the key `cloned` gives it: 0 for the person themselves. */
const copyOf = (key: string) => Number(/~(\d+)$/.exec(key)?.[1] ?? 0);

/** An id of a copy's own: `<id>~<n>`, the person's own as it was. */
const own = (id: unknown, copy: number) =>
	copy === 0 || typeof id !== "string" ? id : `${id}~${copy}`;

/** The people a weighted fixture stands for, copied, each copy's AI ids its own. */
function ownIds(fixture: Fixture): DuckDbEngine {
	const copies = cloned(fixture);
	const events = copies.events.map((event) => {
		const copy = copyOf(event.person_key);
		const properties = { ...event.properties };
		for (const key of ["$ai_trace_id", "$ai_session_id"]) {
			if (key in properties) properties[key] = own(properties[key], copy);
		}
		return { ...event, properties };
	});
	const dir = mkdtempSync(join(tmpdir(), "weights-ai-"));
	return new DuckDbEngine({ tables: writeFixture({ ...copies, events }, dir) });
}

type Row = Record<string, unknown>;

const rowsOf = async (engine: DuckDbEngine, plan: QueryPlan): Promise<Row[]> =>
	(await engine.run(plan)).rows;

/** A value to compare across the engines: numbers to 12 digits, as each sums in its own order. */
const value = (v: unknown) =>
	typeof v === "number" || typeof v === "bigint" ? Number(Number(v).toPrecision(12)) : v;

/** Rows less their ids, sorted, each as many times as `times` says. */
function figures(rows: readonly Row[], drop: readonly string[], times: (row: Row) => number) {
	return rows
		.flatMap((row) => {
			const kept = JSON.stringify(
				Object.entries(row)
					.filter(([key]) => !drop.includes(key))
					.map(([key, v]) => [key, value(v)]),
			);
			return Array.from({ length: times(row) }, () => kept);
		})
		.sort();
}

describe.skipIf(!hasDuckDb())("AI observability over a weighted project", () => {
	const fixture = withAi(makeFixture());
	const { weighted, cloned: copies } = weightedAndCloned(fixture);
	const owned = ownIds(fixture);
	/** The same results, none weighted: what the kept runs spent. */
	const unweighted = new DuckDbEngine({
		tables: writeFixture(fixture, mkdtempSync(join(tmpdir(), "weights-ai-plain-"))),
	});
	/** The weight of a person, by a key their events carry, merged or not. */
	const weightOf = (key: string) => WEIGHTS(finalKey(fixture, key));

	it("has AI events of people of every weight", () => {
		const generations = fixture.events.filter((event) => event.event === "$ai_generation");
		const evaluations = fixture.events.filter((event) => event.event === "$ai_evaluation");
		expect(generations.length).toBeGreaterThan(100);
		expect(evaluations.length).toBeGreaterThan(30);
		expect(new Set(evaluations.map((event) => weightOf(event.person_key)))).toEqual(
			new Set([1, 2, 3]),
		);
	});

	it("lists a kept trace as each of the copies' traces", async () => {
		const plan = aiTracesPageQuery({ window: WINDOW, limit: 10_000 }, given);
		const kept = await rowsOf(weighted, plan);
		const all = await rowsOf(owned, plan);
		const times = (row: Row) => weightOf(String(row.trace_id).split("-")[1] as string);
		expect(kept.length).toBeGreaterThan(50);
		expect(figures(all, ["trace_id"], () => 1)).toEqual(figures(kept, ["trace_id"], times));
	});

	it("lists a kept AI session, its figures its own, as each of the copies' sessions", async () => {
		const plan = aiSessionsQuery(
			{ window: WINDOW, order_by: "traces", direction: "desc", limit: 10_000 },
			given,
		);
		const kept = await rowsOf(weighted, plan);
		const all = await rowsOf(owned, plan);
		const times = (row: Row) => weightOf(String(row.ai_session_id).slice(2));
		const ids = ["ai_session_id", "distinct_id"];
		expect(kept.length).toBeGreaterThan(30);
		expect(figures(all, ids, () => 1)).toEqual(figures(kept, ids, times));
	});

	it("lists a kept user, their figures their own, as each of the copies", async () => {
		const plan = aiUsersQuery(
			{ window: WINDOW, order_by: "generations", direction: "desc", limit: 10_000 },
			given,
		);
		const kept = await rowsOf(weighted, plan);
		const ids = ["distinct_id", "person_id"];
		const times = (row: Row) => weightOf(String(row.distinct_id).slice(2));
		expect(kept.length).toBeGreaterThan(30);
		// Users are by distinct id, which copies have their own of on both harnesses.
		for (const engine of [owned, copies]) {
			expect(figures(await rowsOf(engine, plan), ids, () => 1)).toEqual(figures(kept, ids, times));
		}
	});

	const SCOPE: AiEvaluationsScope = {
		window: WINDOW,
		rules: [{ id: "bool" }, { id: "num", numeric: { operator: "gte", threshold: 5 } }],
	};
	const summary = async (
		engine: DuckDbEngine,
		scope: AiEvaluationsScope,
		drop: readonly string[] = [],
	) => figures(await rowsOf(engine, aiEvaluationSummaryQuery(scope, given)), drop, () => 1);
	/** What the runs spent, which the copies' runs, never made, would not have. */
	const SPENT = ["input_tokens", "output_tokens", "cost_usd"];
	const spent = async (engine: DuckDbEngine, scope: AiEvaluationsScope) =>
		(await rowsOf(engine, aiEvaluationSummaryQuery(scope, given)))
			.map((row) => JSON.stringify(SPENT.map((key) => [key, value(row[key])])))
			.sort();

	it("counts the evaluations' results as many as the copies' results", async () => {
		for (const scope of [
			SCOPE,
			{ ...SCOPE, evaluation_ids: ["num"] },
			{
				...SCOPE,
				interval: { unit: "day" as const, zone: "Europe/Paris", week_start: "monday" as const },
			},
		]) {
			const answer = await summary(weighted, scope, SPENT);
			expect(answer.length).toBeGreaterThan(0);
			expect(await summary(copies, scope, SPENT)).toEqual(answer);
			expect(await summary(owned, scope, SPENT)).toEqual(answer);
			// What was spent is what the kept runs spent: the same, weighted or not.
			expect(await spent(weighted, scope)).toEqual(await spent(unweighted, scope));
		}
	});

	it("counts one trace's and one session's results as they are: one person's", async () => {
		const heavy = fixture.events.find(
			(event) => event.event === "$ai_evaluation" && weightOf(event.person_key) > 1,
		) as FixtureEvent;
		const trace = String(heavy.properties.$ai_trace_id);
		const session = String(heavy.properties.$ai_session_id);
		for (const scope of [
			{ ...SCOPE, trace_id: trace },
			{ ...SCOPE, ai_session_id: session },
		]) {
			const answer = await summary(weighted, scope);
			expect(answer.length).toBeGreaterThan(0);
			// The copy that is the person themselves keeps the ids: the rest are traces of their own.
			expect(await summary(owned, scope)).toEqual(answer);
		}
	});
});
