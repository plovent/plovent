/**
 * Another system's text, as the imports object keeps it, over the stand-in
 * that holds `node:sqlite` to a Durable Object's limits: a string past 2 MB
 * there is refused as Cloudflare refuses it. Basin SQL's and Stripe's
 * errors of 3 MB, an import's, a view's and the exchange rates', each kept
 * cut to 10,000 characters where the object keeps it, and the failure
 * recorded rather than lost.
 */

import { describe, expect, it } from "vitest";
import { nodeSql } from "../../destinations/src/sql.fixture.ts";
import { KEPT_TEXT_SUFFIX, keptText, MAX_KEPT_TEXT } from "./kept-text.ts";
import { jobError } from "./model-run.ts";
import { Models, type RunStarter } from "./models.ts";
import { type SyncStarter, Warehouse } from "./object.ts";
import { RatesState, refreshRates } from "./rates.ts";
import { schema, source } from "./records.fixture.ts";
import { WarehouseState } from "./store.ts";

const NOW = Date.parse("2026-10-07T12:00:00Z");

/** An error as long as no row holds: 3 MB, Basin SQL's or Stripe's own words. */
const HUGE = `R2 SQL answered 400: ${"near 'SELECT': syntax error ".repeat(110_000)}`;

/** Kept as the object keeps another system's text: its start, cut, and the suffix. */
const cut = (text: string) =>
	`${text.slice(0, MAX_KEPT_TEXT - KEPT_TEXT_SUFFIX.length)}${KEPT_TEXT_SUFFIX}`;

describe("keptText", () => {
	it("keeps text to 10,000 characters whole, and cuts past it to 10,000, the suffix counted", () => {
		const edge = "e".repeat(MAX_KEPT_TEXT);
		expect(keptText(edge)).toBe(edge);
		expect(keptText(`${edge}e`)).toBe(cut(`${edge}e`));
		expect(keptText(`${edge}e`)).toHaveLength(MAX_KEPT_TEXT);
		expect(keptText(HUGE)).toBe(cut(HUGE));
	});

	it("cuts what it cut no further, and never between a surrogate pair's halves", () => {
		expect(keptText(keptText(HUGE))).toBe(keptText(HUGE));
		// A pair straddling the cut: the high half would be the last kept.
		const before = MAX_KEPT_TEXT - KEPT_TEXT_SUFFIX.length - 1;
		const kept = keptText(`${"a".repeat(before)}🙂${"b".repeat(100)}`);
		expect(kept).toBe(`${"a".repeat(before)}${KEPT_TEXT_SUFFIX}`);
		// Well formed: a lone surrogate would throw here.
		expect(() => encodeURIComponent(kept)).not.toThrow();
		expect(keptText(kept)).toBe(kept);
	});
});

describe("an import's failure", () => {
	function running() {
		let n = 0;
		const starter: SyncStarter = { start: async () => {}, stop: async () => {} };
		const work = new Warehouse(
			nodeSql(),
			"p",
			starter,
			() => NOW,
			() => `id-${++n}`,
		);
		work.state.putSource(source());
		work.state.putSchema(schema());
		return work;
	}

	it("is kept on its job, its schema and its log, cut, however long Stripe's words", async () => {
		const work = running();
		const job = await work.startSync("sch-1", { by: null });
		const ended = await work.finishJob(job?.id as string, {
			status: "Failed",
			error: HUGE,
			nonRetryable: false,
		});
		expect(ended?.latest_error).toBe(cut(HUGE));
		expect(work.state.job(job?.id as string)?.latest_error).toBe(cut(HUGE));
		expect(work.state.schema("sch-1")).toMatchObject({ status: "Failed", latest_error: cut(HUGE) });
		const lines = work.state.logs("sch-1", { limit: 10, after: 0 });
		expect(lines.map((line) => line.message)).toContain(cut(HUGE));
		// And a line a sync's Workflow sends, as long.
		work.log(job as NonNullable<typeof job>, "warn", HUGE);
		expect(work.state.logs("sch-1", { limit: 10, after: 0, levels: ["warn"] })).toMatchObject([
			{ message: cut(HUGE) },
		]);
	});

	it("is kept cut where the object's own store keeps a log line", () => {
		const state = new WarehouseState(nodeSql());
		state.log("sch-1", "run-1", "error", HUGE, NOW);
		expect(state.logs("sch-1", { limit: 1, after: 0 })[0]?.message).toBe(cut(HUGE));
	});
});

describe("a view's failure", () => {
	function models() {
		const sql = nodeSql();
		const runs: RunStarter = { start: async () => {}, status: async () => "running" };
		let id = 0;
		let now = NOW;
		const kept = new Models(
			sql,
			new WarehouseState(sql),
			"p",
			runs,
			() => (now += 1000),
			() => `00000000-0000-7000-8000-${String(++id).padStart(12, "0")}`,
		);
		const made = kept.create({
			name: "huge_errors",
			query: { kind: "sql", query: "SELECT 1 AS a FROM persons" },
			description: null,
			columns: [{ name: "a", type: "integer" }],
			parents: ["posthog:persons"],
			sync_frequency: null,
			max_bytes: null,
			by: "author",
		});
		if ("refused" in made) throw new Error(made.refused.detail);
		const view = kept.state.putView({ ...made, is_materialized: true });
		const job = () =>
			kept.state.createJob({
				id: `job-${++id}`,
				view_id: view.id,
				status: "Running",
				run_mode: "full_refresh",
				full_refresh_reason: null,
				rows_materialized: 0,
				error: null,
				workflow_id: null,
				trigger: "schedule",
				manually_triggered_by: null,
				created_by: null,
				created_at: now,
				updated_at: now,
				last_run_at: now,
				generation: null,
				estimate: null,
				scanned_bytes: 0,
				billed_bytes: 0,
				cost_usd: 0,
			});
		return { kept, view, job };
	}

	it("is kept on its job, its view's last run and its log, cut, however long Basin SQL's words", () => {
		const { kept, view, job } = models();
		const failing = job();
		expect(kept.failJob(failing.id, { error: HUGE })?.error).toBe(cut(HUGE));
		expect(kept.state.view(view.id)?.last_run?.error).toBe(cut(HUGE));
		const line = kept.state.logs(view.id, { limit: 1, after: 0 })[0]?.message ?? "";
		expect(line).toHaveLength(MAX_KEPT_TEXT);
		expect(
			line.startsWith(`Failed materialization job: view=huge_errors job=${failing.id} error=`),
		).toBe(true);
	});

	it("suspends the view after five, its reason and its job's error cut", () => {
		const { kept, view, job } = models();
		for (let i = 0; i < 5; i++) kept.failJob(job().id, { error: HUGE });
		const suspended = kept.state.view(view.id)?.suspended;
		expect(suspended?.reason).toBe(cut(HUGE));
		const last = kept.state.job(suspended?.job_id as string)?.error ?? "";
		expect(last).toHaveLength(MAX_KEPT_TEXT);
		expect(last.startsWith("This model has been suspended after 5 consecutive failed")).toBe(true);
	});

	it("is cut where a run makes it of Basin SQL's refusal", () => {
		const refused = Object.assign(new Error(HUGE), { status: 400 });
		expect(jobError(refused)).toEqual({
			message: cut(`Basin SQL refused the query: ${HUGE}`),
			retryable: false,
		});
		expect(jobError(new Error(HUGE)).message).toBe(cut(HUGE));
	});
});

describe("the exchange rates' failure", () => {
	it("is kept as their last error, cut, however long the source's words", async () => {
		const state = new RatesState(nodeSql());
		const outcome = await refreshRates({
			state,
			target: {} as never,
			fetch: async () => new Response(""),
			now: NOW,
			seed: async () => {
				throw new Error(HUGE);
			},
		});
		expect(outcome).toMatchObject({ status: "failed", error: cut(HUGE) });
		expect(state.meta().last_error).toBe(cut(HUGE));
	});
});
