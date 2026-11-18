/**
 * The weekly findings digest as a Workflow's steps (API.md §5.58): what
 * `FindingsDigestWorkflow` in the deployment runs for each project every
 * Monday, and for one asked. Each step is retried on its own, and each is
 * safe to run again: a digest is kept under its window's id, and its
 * notice under the digest's.
 *
 * 1. `settings`: the project's findings settings; a weekly run of a
 *    project that turned it off ends here.
 * 2. `read`: the digest computed and kept (`computeDigest`), its prose
 *    Plovent's templates.
 * 3. `phrase` and `keep`: where the project lets a model write its prose
 *    and there is a finding to phrase, the model rephrases the templates,
 *    never writing a number (`findingsprose.ts`), and the digest is kept
 *    again with it.
 * 4. `notify`: `$findings_digest`, to the project's internal destinations,
 *    which email it where one is an email destination hearing it.
 */

import type { ChatRequest, ChatResponse } from "@plovent/evaluations";
import {
	computeDigest,
	digestJson,
	FINDINGS_SETTING,
	type FindingsAsked,
	findingsSettingsOf,
	type Finding,
} from "./findings.ts";
import { phraseFindings, type Prose } from "./findingsprose.ts";

type Json = Record<string, unknown>;

export interface FindingsParams {
	project: string;
	/** The instant the digest is computed as of, epoch ms: its window ends at that day's start. */
	at: number;
	by: "weekly" | "asked";
}

export interface FindingsKit {
	/** What the digest is read with, as of `at`, holding every scope. */
	asked: FindingsAsked;
	/** A model's call, where the deployment has Workers AI. */
	complete?: (request: ChatRequest) => Promise<ChatResponse>;
	/** Hands an internal event to the project's destinations. */
	emit?: (event: { event: string; uuid: string; properties: Json }) => Promise<unknown>;
}

export interface StepConfig {
	retries?: {
		limit: number;
		delay: string | number;
		backoff?: "constant" | "linear" | "exponential";
	};
	timeout?: string | number;
}

export interface FindingsSteps {
	do<T>(name: string, config: StepConfig, run: () => Promise<T>): Promise<T>;
}

const READ_STEP: StepConfig = {
	retries: { limit: 2, delay: "30 seconds", backoff: "exponential" },
	timeout: "5 minutes",
};
const MODEL_STEP: StepConfig = {
	retries: { limit: 2, delay: "10 seconds", backoff: "exponential" },
	timeout: "2 minutes",
};
const KEEP_STEP: StepConfig = { retries: { limit: 3, delay: "5 seconds" }, timeout: "1 minute" };

/** The internal event a digest is told by. */
export const FINDINGS_DIGEST_EVENT = "$findings_digest";

/** The Workflow instance's id for a project's week: one a project and window end, so a second start finds the first. */
export function digestInstance(project: string, at: number, by: FindingsParams["by"]): string {
	const day = new Date(Math.floor(at / 86_400_000) * 86_400_000).toISOString().slice(0, 10);
	return `findings-${by}-${project}-${day}`.slice(0, 100);
}

/** Runs one digest: null where the project turned the weekly digest off. */
export async function runFindingsDigest(
	steps: FindingsSteps,
	kit: FindingsKit,
	params: FindingsParams,
): Promise<Json | null> {
	const settings = await steps.do("settings", READ_STEP, async () =>
		findingsSettingsOf((await kit.asked.store.projectSettings())[FINDINGS_SETTING]),
	);
	if (params.by === "weekly" && !settings.weekly) return null;
	let doc = await steps.do("read", READ_STEP, () => computeDigest(kit.asked, { by: params.by }));
	const shown = digestJson(doc, settings.muted, () => true);
	const findings = ((doc.notable as Finding[] | undefined) ?? []).filter((one) =>
		(shown.findings as Json[]).some((f) => f.id === one.id),
	);
	if (settings.prose === "model" && kit.complete && findings.length > 0) {
		const complete = kit.complete;
		const prose: Prose = await steps.do("phrase", MODEL_STEP, () =>
			phraseFindings(complete, findings, String((shown.prose as Json).text)),
		);
		doc = { ...doc, prose };
		const kept = doc;
		await steps.do("keep", KEEP_STEP, async () => {
			await kit.asked.store.digests?.({
				op: "put",
				record: { id: String(kept.id), at: params.at, doc: kept },
			});
			return true;
		});
	}
	if (kit.emit) {
		const emit = kit.emit;
		const told = digestJson(doc, settings.muted, () => true);
		await steps.do("notify", KEEP_STEP, async () => {
			await emit({
				event: FINDINGS_DIGEST_EVENT,
				uuid: await uuidOf(`${params.project}:${String(doc.id)}`),
				properties: noticeOf(told),
			});
			return true;
		});
	}
	return doc;
}

/** What `$findings_digest` carries: the digest's state, prose and findings' sentences, never its context's data. */
export function noticeOf(told: Json): Json {
	const findings = (told.findings as Array<Json> | undefined) ?? [];
	const window = told.window as { from: string; to: string };
	return {
		digest_id: told.id,
		status: told.status,
		prose: (told.prose as Json | undefined)?.text ?? "",
		prose_by: (told.prose as Json | undefined)?.by ?? "template",
		findings_count: findings.length,
		tested: (told.tests as Json | null)?.tested ?? 0,
		baseline_weeks: (told.baseline as Json).weeks,
		window_from: window.from,
		window_to: window.to,
		findings: findings.map((one) => ({
			id: one.id,
			type: one.type,
			sentence: one.sentence,
			next: one.next,
		})),
	};
}

/** A UUID from a name: the same digest is told under one id however often its step runs. */
async function uuidOf(name: string): Promise<string> {
	const bytes = new Uint8Array(
		await crypto.subtle.digest("SHA-256", new TextEncoder().encode(name)),
	).slice(0, 16);
	bytes[6] = ((bytes[6] ?? 0) & 0x0f) | 0x50;
	bytes[8] = ((bytes[8] ?? 0) & 0x3f) | 0x80;
	const hex = [...bytes].map((b) => b.toString(16).padStart(2, "0")).join("");
	return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
}
