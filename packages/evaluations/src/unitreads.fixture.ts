/**
 * What the trace and session runs' tests stand in for the deployment, as
 * PostHog's tests patch it: reads answered from memory, every call kept,
 * where PostHog patches `fetch_trace_for_evaluation`, `_count_trace_events`,
 * `TraceQueryRunner`, `_count_session_events`, `_sum_session_payload_bytes`,
 * `SessionQueryRunner` and the samplers; and the judge, `callLlmJudge` over
 * an OpenAI key whose `fetch` answers from a list, where PostHog patches the
 * judge's `Client`.
 */

import { secretBox } from "@plovent/secrets";
import { callLlmJudge, type JudgeContext } from "./judge.ts";
import { type SentRequest, stubTransport } from "./models/fetch.fixture.ts";
import type { RunnerKit } from "./runners.ts";
import type { UnitJudge } from "./trace.ts";
import { keyBinding, type StoredEvaluation, type StoredProviderKey } from "./types.ts";
import type {
	SessionEventCount,
	SessionTraces,
	TraceRead,
	TraceSample,
	UnitReads,
	UnitWindow,
} from "./unitreads.ts";

/** Every read asked of `memoryReads`, in turn. */
export interface UnitReadCalls {
	counts: Array<{ traceId: string; window: UnitWindow; events: readonly string[] }>;
	traces: Array<{ traceId: string; window: UnitWindow }>;
	samples: Array<{ window: UnitWindow; limit: number; filter: unknown }>;
	sessionCounts: Array<{ sessionId: string; window: UnitWindow }>;
	payloads: Array<{ sessionId: string; window: UnitWindow }>;
	sessionReads: Array<{ sessionId: string; window: UnitWindow; limit: number }>;
	quiet: Array<{ window: UnitWindow; quiet_cutoff: number; limit: number; filter: unknown }>;
}

/** What `memoryReads` answers: a trace's counts in turn, then the rest. A read not given fails. */
export interface UnitReadAnswers {
	counts?: number[];
	trace?: TraceRead;
	samples?: TraceSample[];
	sessionCount?: SessionEventCount;
	payloadBytes?: number;
	sessionTraces?: SessionTraces;
	quietSessions?: string[];
}

/** Reads answered from memory, each call kept: a read the test gave no answer for fails the run. */
export function memoryReads(answers: UnitReadAnswers = {}): {
	reads: UnitReads;
	calls: UnitReadCalls;
} {
	const calls: UnitReadCalls = {
		counts: [],
		traces: [],
		samples: [],
		sessionCounts: [],
		payloads: [],
		sessionReads: [],
		quiet: [],
	};
	const counts = [...(answers.counts ?? [])];
	const given = <T>(answer: T | undefined, read: string): T => {
		if (answer === undefined)
			throw new Error(`The run read ${read}, which this test does not answer`);
		return answer;
	};
	return {
		calls,
		reads: {
			traceEventCount: async (traceId, window, events) => {
				calls.counts.push({ traceId, window, events });
				return given(counts.shift(), "a trace's count");
			},
			trace: async (traceId, window) => {
				calls.traces.push({ traceId, window });
				return given(answers.trace, "a trace");
			},
			recentTraces: async ({ window, limit, filter }) => {
				calls.samples.push({ window, limit, filter });
				return given(answers.samples, "recent traces");
			},
			sessionEventCount: async (sessionId, window) => {
				calls.sessionCounts.push({ sessionId, window });
				return given(answers.sessionCount, "a session's count");
			},
			sessionPayloadBytes: async (sessionId, window) => {
				calls.payloads.push({ sessionId, window });
				return given(answers.payloadBytes, "a session's payload");
			},
			sessionTraces: async (sessionId, window, limit) => {
				calls.sessionReads.push({ sessionId, window, limit });
				return given(answers.sessionTraces, "a session's traces");
			},
			quietSessions: async ({ window, quiet_cutoff, limit, filter }) => {
				calls.quiet.push({ window, quiet_cutoff, limit, filter });
				return given(answers.quietSessions, "quiet sessions");
			},
		},
	};
}

/** A judge a test says is never asked (PostHog's `assert_not_called`): it fails the run if it is. */
export const neverJudged: UnitJudge = () => {
	throw new Error("The judge was asked");
};

const ENCRYPTION_KEY = btoa(String.fromCharCode(...Array.from({ length: 32 }, (_, i) => i)));

/**
 * The real judge, `callLlmJudge`, over PostHog's `active_key_config`: a
 * healthy OpenAI key, the project's active one, whose `fetch` answers
 * `replies` in turn; `sent` holds what it was asked. `context` and `kit`
 * are what a generation's judge is called with.
 */
export async function openAiJudge(replies: Response[]): Promise<{
	judge: UnitJudge;
	sent: SentRequest[];
	context: JudgeContext;
	kit: RunnerKit;
}> {
	const box = await secretBox(ENCRYPTION_KEY);
	const key: StoredProviderKey = {
		id: "key-openai",
		provider: "openai",
		name: "openai key",
		state: "ok",
		error_message: null,
		encrypted_config: await box.seal({ api_key: "sk-test" }, keyBinding("key-openai")),
		api_key_masked: "sk-t...test",
		azure_endpoint: null,
		api_version: null,
		base_url: null,
		created_at: 0,
		created_by: null,
		last_used_at: null,
		updated_at: 0,
	};
	const { transport, sent } = stubTransport(replies);
	const context: JudgeContext = { keys: [key], activeKeyId: key.id, keyUsed: () => undefined };
	const kit: RunnerKit = { transport, box };
	return { judge: (call) => callLlmJudge(call, context, kit), sent, context, kit };
}

/** One message a request sent, by its role: the system prompt is `developer` to some models. */
export function sentMessage(request: SentRequest | undefined, roles: readonly string[]): string {
	const body = request?.body as
		| { messages?: Array<{ role: string; content: unknown }> }
		| undefined;
	const message = body?.messages?.find((candidate) => roles.includes(candidate.role));
	if (!message) throw new Error(`No ${roles.join(" or ")} message was sent`);
	return typeof message.content === "string" ? message.content : JSON.stringify(message.content);
}

/**
 * An evaluation as PostHog's tests write their dicts: a judge of `target`.
 * A judge names its model here, as plovent has no default model: OpenAI's,
 * with no key pinned, which the project's active key runs, as PostHog's
 * null configuration resolves to its active key.
 */
export function unitEvaluation(fields: Partial<StoredEvaluation> = {}): StoredEvaluation {
	return {
		id: "0198f6d2-0000-7000-8000-00000000e001",
		name: "Trace Evaluation",
		description: "",
		directory_id: null,
		enabled: true,
		status: "active",
		status_reason: null,
		status_reason_detail: null,
		evaluation_type: "llm_judge",
		evaluation_config: { prompt: "Did the agent resolve the user's request?" },
		output_type: "boolean",
		output_config: {},
		conditions: [],
		target: "trace",
		target_config: {},
		model_configuration: { provider: "openai", model: "gpt-5-mini", provider_key_id: null },
		created_at: 0,
		updated_at: 0,
		created_by: null,
		deleted: false,
		...fields,
	};
}
