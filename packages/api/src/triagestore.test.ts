// Slot variants' rankings and predictions kept (API.md §5.57), held to one
// set of cases twice: the project's FlagsDO, on Durable Object SQLite in
// workerd, and the in-memory store the API's own tests stand on.

import { env } from "cloudflare:workers";
import {
	type FlagStore,
	MemoryFlagStore,
	objectFlagStore,
	plannedTrials,
	TRIAGE_PREDICTIONS_KEPT_MOST,
	TRIAGE_RANKINGS_KEPT_MS,
	type TriagePrediction,
	type TriageRanking,
} from "@plovent/flags";
import { describe, expect, it } from "vitest";

let projects = 0;

const stores: [string, () => FlagStore][] = [
	["FlagsDO", () => objectFlagStore(env.FLAGS, `triage${++projects}x${Math.random()}`)],
	["MemoryFlagStore", () => new MemoryFlagStore()],
];

const ranking = (id: string, at: number, experiment = 1): TriageRanking => ({
	id,
	slot: "hero",
	experiment_id: experiment,
	flag: "slot-hero",
	votes_per_pair: 8,
	pairs: [{ variant: "a", spec: "s", checks: "chk_1", images: [] }],
	trials: plannedTrials(["a"], 8),
	skipped: [],
	at,
	by: "agent",
	completed_at: null,
});

const prediction = (rankingId: string, at: number, experiment = 1): TriagePrediction => ({
	ranking: rankingId,
	slot: "hero",
	experiment_id: experiment,
	variant: "a",
	spec: "s",
	verdict: "likely_better",
	reason: "decided",
	preference: 0.75,
	p_value: 0.07,
	enabled: true,
	prior: { lift: 0.05, n: 1.4 },
	at,
	outcome: null,
	scored_at: null,
});

describe.each(stores)("%s", (_name, open) => {
	it("keeps a ranking, takes its votes once a trial, and completes it once", async () => {
		const store = open();
		await store.variantTriage?.({ op: "put", ranking: ranking("rk_1", 1000) });
		const kept = (await store.variantTriage?.({ op: "get", id: "rk_1" })) as TriageRanking;
		expect(kept.trials).toHaveLength(8);
		const [first, second] = kept.trials;
		const voted = (await store.variantTriage?.({
			op: "vote",
			id: "rk_1",
			votes: [
				{ trial: first?.trial, choice: "first" },
				{ trial: first?.trial, choice: "second" },
				{ trial: second?.trial, choice: "cant_tell" },
			],
			at: 2000,
		})) as { ranking: TriageRanking; refused: { index: number }[] };
		expect(voted.refused.map((one) => one.index)).toEqual([1]);
		const read = (await store.variantTriage?.({ op: "get", id: "rk_1" })) as TriageRanking;
		expect(read.trials.filter((one) => one.choice !== null).map((one) => one.choice)).toEqual(
			kept.trials.slice(0, 2).map((_, i) => (i === 0 ? "first" : "cant_tell")),
		);
		expect(await store.variantTriage?.({ op: "vote", id: "rk_9", votes: [], at: 1 })).toBeNull();
		// Completed once: a second completion keeps the first's predictions.
		await store.variantTriage?.({
			op: "complete",
			id: "rk_1",
			at: 3000,
			predictions: [prediction("rk_1", 3000)],
		});
		const again = (await store.variantTriage?.({
			op: "complete",
			id: "rk_1",
			at: 4000,
			predictions: [{ ...prediction("rk_1", 4000), verdict: "likely_worse" }],
		})) as TriageRanking;
		expect(again.completed_at).toBe(3000);
		expect(await store.variantTriage?.({ op: "predictions" })).toEqual([prediction("rk_1", 3000)]);
	});

	it("reads predictions newest first, an experiment's or those unscored, and scores each once", async () => {
		const store = open();
		for (const [id, at, experiment] of [
			["rk_a", 1000, 1],
			["rk_b", 2000, 2],
			["rk_c", 3000, 1],
		] as const) {
			await store.variantTriage?.({ op: "put", ranking: ranking(id, at, experiment) });
			await store.variantTriage?.({
				op: "complete",
				id,
				at,
				predictions: [prediction(id, at, experiment)],
			});
		}
		const ids = async (op: Record<string, unknown>) => {
			const rows = (await store.variantTriage?.({ op: "predictions", ...op } as never)) as
				| TriagePrediction[]
				| undefined;
			return (rows ?? []).map((one) => one.ranking);
		};
		expect(await ids({})).toEqual(["rk_c", "rk_b", "rk_a"]);
		expect(await ids({ experiment_id: 1 })).toEqual(["rk_c", "rk_a"]);
		expect(await ids({ limit: 1 })).toEqual(["rk_c"]);
		await store.variantTriage?.({
			op: "score",
			scores: [{ ranking: "rk_b", variant: "a", outcome: "worse", scored_at: 5000 }],
		});
		await store.variantTriage?.({
			op: "score",
			scores: [{ ranking: "rk_b", variant: "a", outcome: "better", scored_at: 6000 }],
		});
		expect(await ids({ unscored: true })).toEqual(["rk_c", "rk_a"]);
		const scored = (await store.variantTriage?.({
			op: "predictions",
			experiment_id: 2,
		})) as TriagePrediction[];
		expect(scored[0]).toMatchObject({ outcome: "worse", scored_at: 5000 });
	});

	it("keeps its scored predictions past the cap, letting the oldest waiting ones go first", async () => {
		const store = open();
		await store.variantTriage?.({ op: "put", ranking: ranking("rk_old", 1000) });
		await store.variantTriage?.({
			op: "complete",
			id: "rk_old",
			at: 1000,
			predictions: [prediction("rk_old", 1000), { ...prediction("rk_old", 1000), variant: "b" }],
		});
		await store.variantTriage?.({
			op: "score",
			scores: [{ ranking: "rk_old", variant: "a", outcome: "worse", scored_at: 2000 }],
		});
		// A cap's worth of newer predictions waiting on experiments that may never decide.
		await store.variantTriage?.({ op: "put", ranking: ranking("rk_many", 3000) });
		await store.variantTriage?.({
			op: "complete",
			id: "rk_many",
			at: 3000,
			predictions: Array.from({ length: TRIAGE_PREDICTIONS_KEPT_MOST }, (_, i) => ({
				...prediction("rk_many", 3000),
				variant: `v${i}`,
			})),
		});
		const all = (await store.variantTriage?.({ op: "predictions" })) as TriagePrediction[];
		// The scored one stays, the calibration's evidence; the old waiting one goes.
		expect(all.filter((one) => one.ranking === "rk_old").map((one) => one.variant)).toEqual(["a"]);
		expect(all.filter((one) => one.outcome === null)).toHaveLength(TRIAGE_PREDICTIONS_KEPT_MOST);
	});

	it("lets a ranking go 180 days after it was made", async () => {
		const store = open();
		await store.variantTriage?.({ op: "put", ranking: ranking("rk_old", 1000) });
		await store.variantTriage?.({ op: "put", ranking: ranking("rk_mid", 5000) });
		await store.variantTriage?.({
			op: "put",
			ranking: ranking("rk_new", 1000 + TRIAGE_RANKINGS_KEPT_MS + 1),
		});
		expect(await store.variantTriage?.({ op: "get", id: "rk_old" })).toBeNull();
		expect(await store.variantTriage?.({ op: "get", id: "rk_mid" })).not.toBeNull();
	});
});
