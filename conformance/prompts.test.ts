/**
 * PostHog's SDKs fetching prompts from Plovent (API.md §5.42), replayed:
 * posthog-python's and @posthog/ai's own `Prompts`, recorded by
 * `record-prompts.ts` sending through their own transports to Plovent's
 * router. The SDKs' own tests (posthog-python's `test_prompts.py`,
 * @posthog/ai's `prompts.test.ts`) stub the server, so they are not ported:
 * the SDKs themselves ran, and this holds Plovent to what they were answered.
 *
 * For each recording, a deployment with the same prompts, written the same
 * way, answers every request the SDK sent, in order, at the URL it sent it
 * to: the same status and the same body, ids aside, which are made afresh.
 * And each step's outcome is held to what the SDK should have made of
 * Plovent's answers: the text, version, label and config asked for; its
 * cache, fallback and errors; its paged `get_all` and its labeled one.
 *
 *   RECORD_PROMPTS=1 pnpm exec vitest run --project core conformance/prompts.test.ts
 *
 * records them again instead; `RECORD_PROMPTS=posthog-python` or
 * `posthog-ai` records one.
 */

import { existsSync, readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import {
	AGENT,
	BULK,
	CHAT_MESSAGES,
	GUARDRAILS,
	promptsDeployment,
	SUPPORT_CONFIG,
	SUPPORT_V1,
	SUPPORT_V2,
} from "./prompts.fixture.ts";
import {
	PROMPTS_CORPUS,
	type PromptsCorpus,
	type RecordedStep,
	recordPrompts,
} from "./record-prompts.ts";

const RECORDING = process.env.RECORD_PROMPTS;

const corpora: PromptsCorpus[] = existsSync(PROMPTS_CORPUS)
	? readdirSync(PROMPTS_CORPUS)
			.filter((file) => file.endsWith(".json"))
			.sort()
			.map((file) => JSON.parse(readFileSync(join(PROMPTS_CORPUS, file), "utf8")) as PromptsCorpus)
	: [];

const UUID = /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/g;

/** A body with its ids as placeholders: a replay makes its own. */
const withoutIds = (body: unknown): unknown =>
	JSON.parse(JSON.stringify(body).replace(UUID, "<id>")) as unknown;

/** Python's `json.dumps`: the text a JSON prompt is served as. */
const CHAT_TEXT =
	'[{"role": "system", "content": "Answer in one sentence."}, {"role": "user", "content": "{{question}}"}]';

const support = (version: 1 | 2, extra: Record<string, unknown> = {}) => ({
	source: "api",
	prompt: version === 1 ? SUPPORT_V1 : SUPPORT_V2,
	name: "support-system-prompt",
	version,
	label: null,
	config: version === 1 ? null : SUPPORT_CONFIG,
	...extra,
});

type Result = Record<string, unknown>;

/** What each step should have made of Plovent's answers, whichever SDK took it. */
const EXPECTED: Record<string, (outcome: RecordedStep["outcome"], sdk: string) => void> = {
	get_latest: (outcome) => expect(outcome).toEqual({ ok: true, result: support(2) }),
	get_cached: (outcome) =>
		expect(outcome).toEqual({ ok: true, result: support(2, { source: "cache" }) }),
	get_version: (outcome) => expect(outcome).toEqual({ ok: true, result: support(1) }),
	get_label: (outcome) =>
		expect(outcome).toEqual({ ok: true, result: support(1, { label: "production" }) }),
	get_json_prompt: (outcome) =>
		expect(outcome).toEqual({
			ok: true,
			result: {
				source: "api",
				prompt: CHAT_TEXT,
				name: "chat-messages",
				version: 1,
				label: null,
				config: null,
			},
		}),
	get_with_references: (outcome) =>
		expect(outcome).toMatchObject({
			ok: true,
			result: { prompt: AGENT.replace(/@@@.*@@@/, GUARDRAILS), name: "agent", version: 1 },
		}),
	get_missing: (outcome) =>
		expect(outcome).toEqual({
			ok: false,
			error: '[PostHog Prompts] Prompt "missing-prompt" not found',
		}),
	get_missing_with_fallback: (outcome) =>
		expect(outcome).toMatchObject({
			ok: true,
			result: { source: "code_fallback", prompt: "You are a helpful assistant.", version: null },
		}),
	get_missing_version: (outcome) =>
		expect(outcome).toEqual({
			ok: false,
			error: '[PostHog Prompts] Prompt "support-system-prompt" version 9 not found',
		}),
	get_missing_label: (outcome) =>
		expect(outcome).toEqual({
			ok: false,
			error: '[PostHog Prompts] Prompt "support-system-prompt" label "canary" not found',
		}),
	get_all: (outcome) => {
		expect(outcome.ok).toBe(true);
		const all = (outcome as { result: Record<string, Result> }).result;
		expect(Object.keys(all).length).toBe(BULK + 4);
		expect(all["support-system-prompt"]).toEqual(support(2));
		expect(all["chat-messages"]?.prompt).toBe(CHAT_TEXT);
		expect(all["bulk-100"]).toMatchObject({ prompt: "Bulk prompt 100.", version: 1 });
	},
	get_all_label: (outcome) => {
		expect(outcome.ok).toBe(true);
		const all = (outcome as { result: Record<string, Result> }).result;
		expect(Object.keys(all)).toEqual(["agent", "guardrails", "support-system-prompt"]);
		expect(all["support-system-prompt"]).toEqual(support(1, { label: "production" }));
		expect(all.agent?.prompt).toBe(AGENT.replace(/@@@.*@@@/, GUARDRAILS));
		expect(all.guardrails).toMatchObject({ prompt: GUARDRAILS, label: "production" });
	},
	access_denied: (outcome) =>
		expect((outcome as { error: string }).error).toContain("Access denied for prompt"),
	authentication_failed: (outcome, sdk) =>
		expect((outcome as { error: string }).error).toContain(
			// posthog-python names a 401 for what it is; @posthog/ai reports its status.
			sdk === "posthog-python" ? "Authentication failed" : "HTTP 401",
		),
	wrong_project: (outcome) =>
		expect((outcome as { error: string }).error).toContain("Access denied for prompt"),
};

/** How many requests a step should have sent: the SDK's cache answers one, its list pages another. */
const REQUESTS: Record<string, number> = { get_cached: 0, get_all: 2 };

describe.runIf(RECORDING)("recording PostHog's SDKs fetching prompts from Plovent", () => {
	it("records each SDK's steps", async () => {
		const files = await recordPrompts(RECORDING === "1" ? [] : (RECORDING ?? "").split(","));
		expect(files.length).toBeGreaterThan(0);
	}, 900_000);
});

describe.skipIf(RECORDING)("PostHog's SDKs fetching prompts, replayed through Plovent", () => {
	it("are recorded: posthog-python and @posthog/ai, each from the release the adapters pin", () => {
		expect(corpora.map((corpus) => `${corpus.sdk.name} ${corpus.sdk.version}`)).toEqual([
			"@posthog/ai 8.13.3",
			"posthog-python 7.62.0",
		]);
	});

	for (const corpus of corpora)
		describe(`${corpus.sdk.name} ${corpus.sdk.version}`, () => {
			it("took every step, each as Plovent means its answers to be read", () => {
				expect(corpus.steps.map((step) => step.name)).toEqual(Object.keys(EXPECTED));
				for (const step of corpus.steps) {
					EXPECTED[step.name]?.(step.outcome, corpus.sdk.name);
					expect(step.requests.length, step.name).toBe(REQUESTS[step.name] ?? 1);
					for (const request of step.requests)
						expect(request.path, step.name).toMatch(
							/^\/posthog\/api\/environments\/@current\/llm_prompts\//,
						);
				}
			});

			it("is answered as it was recorded, request by request, at the URL the SDK asked", async () => {
				const answer = await promptsDeployment();
				for (const step of corpus.steps)
					for (const request of step.requests) {
						const response = await answer(
							new Request(`${corpus.origin}${request.path}`, {
								method: request.method,
								headers: request.headers,
							}),
						);
						const text = await response.text();
						expect(response.status, `${step.name}: ${request.path}`).toBe(request.status);
						expect(
							withoutIds(text ? JSON.parse(text) : null),
							`${step.name}: ${request.path}`,
						).toEqual(withoutIds(request.body));
					}
			});
		});

	it("serves the JSON prompt's text as PostHog's Python writes it out", () => {
		expect(JSON.stringify(CHAT_MESSAGES)).not.toBe(CHAT_TEXT);
		expect(CHAT_TEXT).toBe(
			CHAT_MESSAGES.map((one) => `{"role": "${one.role}", "content": "${one.content}"}`)
				.join(", ")
				.replace(/^/, "[")
				.concat("]"),
		);
	});
});
