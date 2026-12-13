/**
 * One day's AI visibility run (API.md §5.72), in steps a Workflow keeps
 * (`../ads/workflow.ts`, the ad reads' `AD_READS`):
 *
 * 1. **start**: the run's prompts, least recently checked first, and the
 *    engines on;
 * 2. **a step a call**, each prompt of each engine in turn, one call at a
 *    time: the object asked first (the run still running, the engine still
 *    on, the day's spending under the cap), then the engine asked, then
 *    the check recorded. A call's step returns what it did and never
 *    throws, so a call is never made twice by a step tried again: a timed
 *    out call may have been billed;
 * 3. **write**: the checks recorded, written to `ai_visibility_checks`
 *    once (a write tried again after its commit writes nothing again), any
 *    an earlier run left with them;
 * 4. **finish**: every call made, or stopped and why.
 *
 * The cap reached stops the run; an engine turned off or a provider
 * refused for good (a key refused, DataForSEO's daily limit) is asked no
 * more; with none left, the run stops.
 */

import type { AdSteps } from "../ads/read.ts";
import type { SetupProblem } from "../ads/types.ts";
import { dayOf } from "../ads/types.ts";
import { type AdTarget, replaceRowsByKey } from "../ads/write.ts";
import type { CallDeps, Fetch } from "./call.ts";
import { askDataForSeo } from "./dataforseo.ts";
import { askProviderEngine, type EngineAnswer, type EngineCall } from "./engines.ts";
import type { AiGate, AiRecorded, AiRunContext } from "./object.ts";
import { AI_CHECKS_TABLE, aiChecksTableName, checkRowOf } from "./tables.ts";
import {
	AI_ENGINES,
	type AiCheck,
	type AiCredential,
	type AiEngineId,
	type AiProvider,
	type AiStop,
	type AiVisibilityReadParams,
} from "./types.ts";
import { brandNames, citationFieldsOf, namesBrand, snippetOf } from "./urls.ts";

export interface AiReadObject {
	startRun(run: string): Promise<AiRunContext | null>;
	gate(run: string, engine: AiEngineId): Promise<AiGate>;
	record(run: string, check: AiCheck, halt: SetupProblem | null): Promise<AiRecorded>;
	pending(limit?: number): Promise<AiCheck[]>;
	written(run: string, ids: string[]): Promise<unknown>;
	finishRun(
		run: string,
		outcome: { stopped: AiStop | null; error?: SetupProblem | null },
	): Promise<unknown>;
}

export interface AiReadDeps {
	object: AiReadObject;
	/** A provider's key, opened from its sealed form. */
	credential(provider: AiProvider, sealed: string): Promise<AiCredential>;
	fetch: Fetch;
	now: () => number;
	/** Waits within a step, before a throttled call is sent again. */
	wait: (ms: number) => Promise<void>;
	target(): AdTarget;
	/** How long a call may take, ms; 150 seconds unless given. */
	timeoutMs?: number;
}

/** What one call's step did: never the key, never the answer past what its check keeps. */
type CallStep =
	| { kind: "checked"; recorded: boolean; check: AiCheck; halt: SetupProblem | null }
	| { kind: "skipped"; reason: "engine_off" | "halted" }
	| { kind: "stop"; reason: "stopped" | "budget" };

/** Rows written a commit. */
const WRITE_BATCH = 2_000;

/** A check's row from an engine's answer, judged by the project's hosts and brand. */
export function checkOf(
	context: Pick<AiRunContext, "run" | "hosts" | "brand" | "market">,
	prompt: { id: string; text: string },
	engine: AiEngineId,
	answer: EngineAnswer,
	at: number,
): AiCheck {
	const spec = AI_ENGINES[engine];
	const fields = citationFieldsOf(answer.error ? [] : answer.cited_urls, context.hosts);
	return {
		check_id: `${context.run.id}:${prompt.id}:${engine}`,
		run: context.run.id,
		date: dayOf(at),
		checked_at: at,
		prompt_id: prompt.id,
		prompt: prompt.text,
		engine,
		provider: spec.provider,
		model: answer.model,
		country: context.market.country,
		language: context.market.language,
		...fields,
		brand_named:
			answer.error === null && namesBrand(answer.answer, brandNames(context.hosts, context.brand)),
		answer_snippet: snippetOf(answer.answer),
		// What the day's cap counts where nothing was reported or worked out: PostHog's measured cost.
		cost_usd:
			answer.cost_usd ??
			(answer.error && answer.error.startsWith("timeout") ? spec.measured_usd : 0),
		cost_source: answer.cost_usd === null ? "estimated" : answer.cost_source,
		searches: answer.searches,
		error: answer.error,
	};
}

/** Asks one engine: at DataForSEO for its surfaces, else at the engine's own provider. */
export function askEngine(call: EngineCall, deps: CallDeps): Promise<EngineAnswer> {
	return AI_ENGINES[call.engine].provider === "dataforseo"
		? askDataForSeo(call, deps)
		: askProviderEngine(call, deps);
}

/** One day's run, in steps. */
export async function runAiVisibility(
	steps: AdSteps,
	deps: AiReadDeps,
	params: AiVisibilityReadParams,
): Promise<void> {
	const context = await steps.do("start", () => deps.object.startRun(params.run));
	if (!context) return;
	const runId = context.run.id;
	const left = new Set<AiEngineId>(context.engines);
	let stopped: AiStop | null = null;

	const call = (prompt: { id: string; text: string }, engine: AiEngineId) =>
		steps.do<CallStep>(`check ${prompt.id} ${engine}`, async () => {
			const gate = await deps.object.gate(runId, engine);
			if (!gate.go)
				return gate.reason === "stopped" || gate.reason === "budget"
					? { kind: "stop", reason: gate.reason }
					: { kind: "skipped", reason: gate.reason };
			let answer: EngineAnswer;
			try {
				const credential = await deps.credential(gate.provider, gate.sealed);
				answer = await askEngine(
					{ engine, prompt: prompt.text, market: context.market, model: gate.model, credential },
					{
						fetch: deps.fetch,
						wait: deps.wait,
						stillOn: async () => (await deps.object.gate(runId, engine)).go,
						...(deps.timeoutMs !== undefined ? { timeoutMs: deps.timeoutMs } : {}),
					},
				);
			} catch (error) {
				answer = {
					answer: null,
					cited_urls: [],
					model: gate.model,
					cost_usd: null,
					cost_source: "estimated",
					searches: null,
					error: `failed: ${error instanceof Error ? error.name : "error"}`,
				};
			}
			const check = checkOf(context, prompt, engine, answer, deps.now());
			const halt = answer.halt ?? null;
			try {
				await deps.object.record(runId, check, halt);
				return { kind: "checked", recorded: true, check, halt };
			} catch {
				// Recorded by a step of its own, which may be tried again: the call is not made again.
				return { kind: "checked", recorded: false, check, halt };
			}
		});

	outer: for (const prompt of context.prompts) {
		for (const engine of context.engines) {
			if (!left.has(engine)) continue;
			const step = await call(prompt, engine);
			if (step.kind === "stop") {
				if (step.reason === "budget") stopped = "budget";
				break outer;
			}
			if (step.kind === "skipped") {
				// Off or refused for good: none of the provider's engines is asked again by this run.
				left.delete(engine);
				if (step.reason === "halted") {
					const provider = AI_ENGINES[engine].provider;
					for (const other of left) if (AI_ENGINES[other].provider === provider) left.delete(other);
				}
			} else {
				if (!step.recorded) {
					await steps.do(`record ${step.check.check_id}`, () =>
						deps.object.record(runId, step.check, step.halt),
					);
				}
				if (step.halt) {
					const provider = step.check.provider;
					for (const other of left) if (AI_ENGINES[other].provider === provider) left.delete(other);
				}
			}
			if (left.size === 0) {
				stopped = "no_engines";
				break outer;
			}
		}
	}

	await steps.do("write", async () => {
		let written = 0;
		for (let batch = 0; ; batch++) {
			const rows = await deps.object.pending(WRITE_BATCH);
			if (rows.length === 0) break;
			await replaceRowsByKey(deps.target(), AI_CHECKS_TABLE, aiChecksTableName(params.project), {
				column: "check_id",
				replaced: [],
				rows: rows.map(checkRowOf),
				batch: `aiv:${runId}:${batch}:${rows[0]?.check_id ?? ""}`,
				summary: { "plovent.ai-visibility-run": runId },
			});
			await deps.object.written(
				runId,
				rows.map((row) => row.check_id),
			);
			written += rows.length;
			if (rows.length < WRITE_BATCH) break;
		}
		return written;
	});

	await steps.do("finish", async () => {
		await deps.object.finishRun(runId, { stopped });
		return true;
	});
}
