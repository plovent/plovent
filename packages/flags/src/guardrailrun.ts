/**
 * A guardrail check as a step of the `EXPERIMENT_POINTS` Workflow
 * (`guardrails.ts`; API.md §5.45): the flags object's alarm starts one for
 * each watch due, and each runs:
 * - **plan**: what the watch's guardrails ask now, from the flags object;
 * - **admit** and **ask**: each metric's question priced and held to the
 *   project's `EXPERIMENT_DAILY_BYTES`, as points are, then asked as
 *   `/v0/query` asks it, as the project, with the points' retries;
 * - **alerts**: the alerts it names, read from the library;
 * - **record**: the verdicts kept, and on a breach the change put back by
 *   the flags object itself, recorded as `system`;
 * - **annotate** and **notify**: the charts marked, and the project's
 *   internal destinations told, once, whatever the try.
 */

import type { WorkflowStepConfig } from "cloudflare:workers";
import type { GuardrailVerdict } from "./guardrails.ts";
import { judgeAlert, judgeAnswer, judgeSplit, unwatchedWords } from "./guardrails.ts";
import { admitPoint, askPoint, pointError, settlePoint } from "./asking.ts";
import type { PointSteps, PointsKit } from "./points.ts";
import { sha256Hex } from "./sha256.ts";
import type { FlagStore } from "./store.ts";

/** What a check reads and writes of the flags object. */
export type GuardrailRunStore = Pick<FlagStore, "experiments" | "activity"> & {
	guardrails: NonNullable<FlagStore["guardrails"]>;
};

const QUICK: WorkflowStepConfig = {
	retries: { limit: 2, delay: "1 second", backoff: "exponential" },
	timeout: "30 seconds",
};
const ASK: WorkflowStepConfig = {
	retries: { limit: 2, delay: "10 seconds", backoff: "exponential" },
	timeout: "5 minutes",
};
const NOTIFY: WorkflowStepConfig = {
	retries: { limit: 4, delay: "5 seconds", backoff: "exponential" },
	timeout: "45 seconds",
};

/** A uuid of a name: the same event whatever the try. */
function uuidOf(name: string): string {
	const hex = sha256Hex(name);
	return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-4${hex.slice(13, 16)}-8${hex.slice(17, 20)}-${hex.slice(20, 32)}`;
}

export interface GuardrailRun {
	scope: "FeatureFlag" | "Experiment";
	item_id: string;
	check: number;
}

/** One guardrail check, its steps over the flags object and the deployment given. */
export async function runGuardrailCheck(
	steps: PointSteps,
	store: GuardrailRunStore,
	kit: PointsKit,
	run: GuardrailRun,
	instance: string,
	now: () => number = Date.now,
): Promise<void> {
	const plan = await steps.do("plan", QUICK, () =>
		store.guardrails({ op: "plan", ...run, now: now() }),
	);
	// Ended since it was due, or another check is its own: nothing to ask.
	if (!plan) return;
	const results: GuardrailVerdict[] = [];
	// What each exposed arm counts, from the exceptions' answer, every exposed one in it: the split's check.
	let exposed: unknown;
	for (const [index, ask] of plan.asks.entries()) {
		const named = { name: ask.name, kind: ask.kind, id: ask.id };
		// Held to the day as a point is, and charged what Basin reports it read (`points.ts`).
		const admitted = await steps.do(`admit ${index}`, QUICK, () =>
			admitPoint(store, kit, ask.question, false, now),
		);
		if (!admitted.admitted) {
			results.push({ ...named, verdict: "failed", detail: admitted.detail });
			continue;
		}
		try {
			const outcome = await steps.do(`ask ${index}`, ASK, () => askPoint(kit, ask.question));
			await settlePoint(steps, store, `settle ${index}`, admitted, outcome.read);
			if (!("refused" in outcome) && (ask.kind === "exceptions" || exposed === undefined)) {
				exposed = outcome.answer;
			}
			results.push(
				"refused" in outcome
					? { ...named, verdict: "failed", detail: outcome.refused.detail }
					: judgeAnswer(
							ask,
							outcome.answer,
							plan.min_exposures,
							// The two-sided test it was asked at: twice its one-sided share.
							{ alpha: ask.alpha === undefined ? (plan.alpha ?? 0.05) : 2 * ask.alpha },
							plan.cut ?? [],
						),
			);
		} catch (thrown) {
			// Never answered: unclear, which puts nothing back.
			results.push({ ...named, verdict: "failed", detail: pointError(thrown).detail });
		}
	}
	// A variant ever cut: its split from its exposures' stretches between cuts and restores.
	const split = plan.split;
	if (plan.srm && split !== undefined) {
		const named = { name: "Sample ratio", kind: "srm" as const, id: null };
		exposed = undefined;
		const index = plan.asks.length;
		const admitted = await steps.do(`admit ${index}`, QUICK, () =>
			admitPoint(store, kit, split, false, now),
		);
		if (!admitted.admitted) {
			results.push({ ...named, verdict: "failed", detail: admitted.detail });
		} else {
			try {
				const outcome = await steps.do(`ask ${index}`, ASK, () => askPoint(kit, split));
				await settlePoint(steps, store, `settle ${index}`, admitted, outcome.read);
				if ("refused" in outcome) {
					results.push({ ...named, verdict: "failed", detail: outcome.refused.detail });
				} else {
					exposed = outcome.answer;
				}
			} catch (thrown) {
				results.push({ ...named, verdict: "failed", detail: pointError(thrown).detail });
			}
		}
	}
	// Its split, from what its exposures give: a mismatch pauses it, never cuts.
	if (plan.srm && exposed !== undefined) {
		results.push(judgeSplit(exposed, plan.srm, plan.min_exposures));
	}
	// Its exceptions have no arms to compare: said at each check, which answers nothing of them.
	if (plan.blind !== undefined) {
		results.push({
			name: "Exceptions per exposed one",
			kind: "exceptions",
			id: null,
			verdict: "failed",
			unwatched: true,
			detail: unwatchedWords(plan.blind),
		});
	}
	if (plan.alerts.length > 0) {
		const states = kit.alerts
			? await steps.do("alerts", QUICK, async () => (await kit.alerts?.(plan.alerts)) ?? {})
			: {};
		for (const id of plan.alerts) results.push(judgeAlert(id, states[id] ?? null, plan.since));
	}
	const recorded = await steps.do("record", QUICK, () =>
		store.guardrails({ op: "record", ...run, results, now: now() }),
	);
	const marking = recorded.annotation;
	if (marking && kit.annotate) {
		await steps.do("annotate", QUICK, async () => {
			// Marked already, by a try before this one.
			const entry = await store.activity({ op: "get", id: marking.entry });
			if (entry?.links.annotation) return entry.links.annotation;
			const id = (await kit.annotate?.(marking.content, marking.at)) ?? null;
			if (!id) return null;
			await store.activity({ op: "link", id: marking.entry, links: { annotation: id } });
			await store.guardrails({
				op: "annotated",
				scope: run.scope,
				item_id: run.item_id,
				annotation: id,
			});
			return id;
		});
	}
	if (recorded.events.length === 0) return;
	await steps.do("notify", NOTIFY, async () => {
		for (const [index, event] of recorded.events.entries()) {
			await kit.emit({
				event: event.event,
				properties: event.properties,
				uuid: uuidOf(`${instance}/guardrail/${index}`),
			});
		}
		return recorded.events.length;
	});
}
