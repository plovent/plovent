/**
 * Sentiment evaluations: which of a generation's user messages is read, how
 * three scores become a label, the run that writes the `$ai_evaluation`'s
 * `sentiment_*` fields, and how the trace questions' `include_sentiment`
 * sums the stored ones up. Ported from PostHog at `019dfc5109`:
 *
 * - `posthog/temporal/ai_observability/sentiment/extraction.py`, `constants.py`,
 *   `schema.py` and `utils.py`: the messages read and their bounds, the
 *   shapes, a generation's result from its messages' scores;
 * - `sentiment/model.py`'s reading of a classifier's scores, not its ONNX
 *   pipeline;
 * - `posthog/temporal/ai_observability/evaluation_sentiment.py`: the run and
 *   its two skips;
 * - `posthog/hogql_queries/ai/sentiment_labeling.py`: the margin a polar
 *   label must clear over neutral;
 * - `posthog/hogql_queries/ai/sentiment_evaluations.py`: the read side, as
 *   pure functions over the rows a read found (the read itself is the trace
 *   questions').
 *
 * ## The classifier
 *
 * PostHog classifies with a local ONNX build of
 * `cardiffnlp/twitter-roberta-base-sentiment-latest`, which a Worker cannot
 * host. Here the classifier is injected (`SentimentClassify`), and the one
 * plovent runs is Cloudflare's Clef on Workers AI (`clefSentimentClassifier`):
 * one `choice` question over negative, neutral and positive, its probability
 * for each option standing for the model's softmax score. Those go through
 * PostHog's reading unchanged — rounded to four places, a missing label
 * filled with 0, the label chosen with the 0.15 margin — so only the scores
 * differ from PostHog's, not what is made of them.
 *
 * PostHog's model was trained on English, and its README warns that labels
 * are unreliable in other languages. How well Clef reads sentiment in other
 * languages is unclear: Cloudflare's documentation does not say, and nothing
 * here has measured it.
 */

import { extractEventIo } from "./eventio.ts";
import { pythonTruthy } from "./messages.ts";
import { choiceQuestion, evaluateClef } from "./models/clef.ts";
import { StructuredOutputParseError } from "./models/errors.ts";
import type { ModelTransport } from "./models/types.ts";
import { pythonStr } from "./python.ts";
import { NonRetryableRunError } from "./runerror.ts";
import { pythonLen, pythonSlice } from "./textsampling.ts";
import type { EvaluationResult, GenerationEvent, StoredEvaluation } from "./types.ts";

// ---------------------------------------------------------------------------
// Constants: `sentiment/constants.py`, `sentiment_labeling.py`,
// `sentiment_evaluations.py`. The ONNX model's own (its name, its 512-token
// window, its cache and threads, its batch of 32) have no counterpart here.

/** The labels a classifier scores, in its own order: PostHog's `LABELS`, the model's label ids. */
export const SENTIMENT_MODEL_LABELS = ["negative", "neutral", "positive"] as const;

/** The labels in the order scores are written and averaged: `sentiment_evaluations.SENTIMENT_LABELS`. */
export const SENTIMENT_LABELS = ["positive", "neutral", "negative"] as const;
export type SentimentLabel = (typeof SENTIMENT_LABELS)[number];

/** The most user messages a conversation is read for: PostHog's `MAX_USER_MESSAGES`. */
export const SENTIMENT_MAX_USER_MESSAGES = 50;
/** PostHog's `MAX_MESSAGE_CHARS`, the tail `truncateToTokenLimit` keeps. */
export const SENTIMENT_MAX_MESSAGE_CHARS = 2000;
/** A sentiment evaluation reads only the last user message. */
export const SENTIMENT_EVAL_MAX_USER_MESSAGES = 1;
/** And at most this many characters of it: its head, the separator, its tail. */
export const SENTIMENT_EVAL_MAX_MESSAGE_CHARS = 1000;
export const SENTIMENT_EVAL_MESSAGE_HEAD_CHARS = 300;
export const HEAD_TAIL_SEPARATOR = "\n...\n";

/**
 * How far a polar label (negative or positive) must beat neutral, after
 * rounding to four places, to be given; at the margin or under it the
 * message is neutral. Short, task-focused messages split near evenly between
 * neutral and a polar label, and PostHog found those coin flips the main
 * source of false polar labels.
 */
export const SENTIMENT_NEUTRAL_MARGIN = 0.15;

/** PostHog's cap on the per-generation read: this many generations a trace. */
export const MAX_GENERATION_SENTIMENT_EVALUATIONS_PER_TRACE = 1000;

// ---------------------------------------------------------------------------
// Shapes: `sentiment/schema.py` and PostHog's `LLMSentimentResult`.

/** One text classified: PostHog's `SentimentResult` dataclass. */
export interface SentimentResult {
	label: string;
	score: number;
	scores: Record<string, number>;
}

/** A user message waiting to be classified: PostHog's `PendingClassification`. */
export interface PendingClassification {
	trace_id: string;
	gen_uuid: string;
	/** Where the message sits in `$ai_input`: the key its result is kept under. */
	msg_index: number;
	text: string;
}

/** One message's sentiment as stored and answered: PostHog's `LLMSentimentMessage`. */
export interface LLMSentimentMessage {
	label: string;
	score: number;
	scores: Record<string, number>;
}

/**
 * A generation's or a trace's sentiment: what a sentiment run writes as
 * `$ai_sentiment_*`, and what `include_sentiment` answers (PostHog's
 * `LLMSentimentResult`).
 */
export interface LLMSentimentResult {
	label: string;
	score: number;
	scores: Record<string, number>;
	messages: Record<string, LLMSentimentMessage>;
	message_count: number;
}

/**
 * The classifier: for each text, its label, score and per-label scores, as
 * PostHog's `classify` answers them. It may answer fewer results than texts;
 * the run reads as many as it has.
 */
export type SentimentClassify = (
	texts: string[],
) => Promise<readonly SentimentResult[]> | readonly SentimentResult[];

// ---------------------------------------------------------------------------
// Python's semantics where JavaScript's differ and a test can tell.

/** Python's `isinstance(value, dict)` for a JSON value: a plain object. */
function isRecord(value: unknown): value is Record<string, unknown> {
	if (typeof value !== "object" || value === null || Array.isArray(value)) return false;
	const prototype: unknown = Object.getPrototypeOf(value);
	return prototype === Object.prototype || prototype === null;
}

/**
 * Python's `text[-count:]`, in code points as `pythonSlice` counts them: what
 * is left after `text[:-count]`, so all of it for a count of 0, as `-0` is 0.
 */
const pythonTail = (text: string, count: number): string =>
	text.slice(pythonSlice(text, -count).length);

/** A double as `mantissa × 2^exponent`, exactly. */
function decompose(x: number): { mantissa: bigint; exponent: number } {
	const view = new DataView(new ArrayBuffer(8));
	view.setFloat64(0, x);
	const bits = view.getBigUint64(0);
	const sign = bits >> 63n === 1n ? -1n : 1n;
	const biased = Number((bits >> 52n) & 0x7ffn);
	const fraction = bits & ((1n << 52n) - 1n);
	if (biased === 0) return { mantissa: sign * fraction, exponent: -1074 };
	return { mantissa: sign * (fraction | (1n << 52n)), exponent: biased - 1075 };
}

/**
 * Python's `round(x, digits)`: the decimal of that many places nearest x's
 * exact binary value, an exact tie to the even neighbour. So `round(0.03125,
 * 4)` is 0.0312, where `toFixed` gives 0.0313. (`@plovent/query`'s
 * `pythonRound`, which this package does not depend on.)
 */
function pythonRound(x: number, digits: number): number {
	if (!Number.isFinite(x)) return x;
	const { mantissa, exponent } = decompose(x);
	let scaled = mantissa * 10n ** BigInt(digits);
	let q: bigint;
	if (exponent >= 0) {
		q = scaled << BigInt(exponent);
	} else {
		const negative = scaled < 0n;
		if (negative) scaled = -scaled;
		const denominator = 1n << BigInt(-exponent);
		q = scaled / denominator;
		const twice = 2n * (scaled - q * denominator);
		if (twice > denominator || (twice === denominator && q % 2n === 1n)) q += 1n;
		if (negative) q = -q;
	}
	return Number(`${q}e-${digits}`);
}

/**
 * Python's `sum()` of floats, which CPython adds with Neumaier's compensation
 * since 3.12 (PostHog runs 3.14): `sum([0.1, 0.2, 0.3])` is 0.6, where adding
 * in turn gives 0.6000000000000001. A mean's fourth place can depend on it.
 */
function pythonSum(values: readonly number[]): number {
	const [first, ...rest] = values;
	if (first === undefined) return 0;
	// `sum` starts from the int 0, and its first float is simply added to it.
	let total = 0 + first;
	let compensation = 0;
	for (const x of rest) {
		const next = total + x;
		if (Math.abs(total) >= Math.abs(x)) compensation += total - next + x;
		else compensation += x - next + total;
		total = next;
	}
	return compensation !== 0 && Number.isFinite(compensation) ? total + compensation : total;
}

const PYTHON_FLOAT =
	/^[+-]?(?:\d(?:_?\d)*(?:\.(?:\d(?:_?\d)*)?)?|\.\d(?:_?\d)*)(?:[eE][+-]?\d(?:_?\d)*)?$/;
const PYTHON_FLOAT_WORD = /^([+-]?)(inf|infinity|nan)$/i;
const PYTHON_INT = /^[+-]?\d(?:_?\d)*$/;

/** Python's `float(text)`, or null where it raises: digits with underscores, `inf` and `nan`, but not `0x10` or "". */
function parsePythonFloat(text: string): number | null {
	const trimmed = text.trim();
	if (PYTHON_FLOAT.test(trimmed)) return Number(trimmed.replaceAll("_", ""));
	const word = PYTHON_FLOAT_WORD.exec(trimmed);
	if (!word) return null;
	if (word[2]?.toLowerCase() === "nan") return Number.NaN;
	return word[1] === "-" ? -Infinity : Infinity;
}

/** Python's `int(text)`, or null where it raises: `"2"` but not `"2.0"`. */
function parsePythonInt(text: string): number | null {
	const trimmed = text.trim();
	return PYTHON_INT.test(trimmed) ? Number(trimmed.replaceAll("_", "")) : null;
}

/** Python's `x or 0.0` of a float or None: 0 for None and zero, NaN kept, as Python keeps it. */
const orZero = (x: number | null): number => (x === null || x === 0 ? 0 : x);

// ---------------------------------------------------------------------------
// Extraction: `sentiment/extraction.py`.

/**
 * The text of a message's content: PostHog's `_extract_content_text`
 * (`posthog/temporal/ai_observability/message_utils.py`). A string as it is;
 * a list of blocks joined by spaces, each its `text`, else its `content`,
 * else the block written as Python writes it, so nothing is silently dropped;
 * anything else as Python's `str()`.
 */
function contentText(content: unknown): string {
	if (!pythonTruthy(content)) return "";
	if (typeof content === "string") return content;
	if (Array.isArray(content)) {
		const parts: string[] = [];
		for (const block of content) {
			if (isRecord(block)) {
				if (Object.hasOwn(block, "text")) parts.push(pythonStr(block.text));
				else if (Object.hasOwn(block, "content")) parts.push(pythonStr(block.content));
				else parts.push(pythonStr(block));
			} else if (typeof block === "string") parts.push(block);
		}
		return parts.join(" ");
	}
	return pythonStr(content);
}

/**
 * Whether a user message's content is nothing but tool results: how
 * Anthropic's format returns a tool's output, as a user message. It carries
 * the tool's words, not the user's feeling, so it is not read.
 */
export function isToolResultMessage(content: unknown): boolean {
	if (!Array.isArray(content) || content.length === 0) return false;
	return content.every((block) => isRecord(block) && block.type === "tool_result");
}

/**
 * The user messages of a generation's input, each with its index in
 * `$ai_input` — the key its result is kept under, which the UI matches to the
 * message it shows — the last `SENTIMENT_MAX_USER_MESSAGES` of them. A string
 * input is one message; a single message object is read if it is the user's.
 */
export function extractUserMessagesIndividually(aiInput: unknown): [number, string][] {
	if (!pythonTruthy(aiInput)) return [];
	if (typeof aiInput === "string") return [[0, aiInput]];
	if (isRecord(aiInput)) {
		if (aiInput.role !== "user") return [];
		const text = contentText(aiInput.content);
		return text ? [[0, text]] : [];
	}
	if (!Array.isArray(aiInput)) return [];
	const result: [number, string][] = [];
	aiInput.forEach((message: unknown, index) => {
		if (!isRecord(message) || message.role !== "user") return;
		if (isToolResultMessage(message.content)) return;
		const text = contentText(message.content);
		if (text) result.push([index, text]);
	});
	return result.slice(-SENTIMENT_MAX_USER_MESSAGES);
}

/**
 * The last `maxChars` characters of a text: the end of a message says most
 * about how its writer feels. Nothing at `019dfc5109` calls it but its tests;
 * it is kept with them.
 */
export function truncateToTokenLimit(
	text: string,
	maxChars: number = SENTIMENT_MAX_MESSAGE_CHARS,
): string {
	if (text.length <= maxChars || pythonLen(text) <= maxChars) return text;
	return pythonTail(text, maxChars);
}

/**
 * A text held to `maxChars` characters, its opening and its ending kept:
 * the first `headChars`, the separator, and as much of the tail as fits.
 * Characters are code points, as Python counts them.
 */
export function truncateToHeadTail(
	text: string,
	maxChars: number = SENTIMENT_EVAL_MAX_MESSAGE_CHARS,
	headChars: number = SENTIMENT_EVAL_MESSAGE_HEAD_CHARS,
): string {
	if (text.length <= maxChars || pythonLen(text) <= maxChars) return text;
	if (headChars <= 0) return pythonTail(text, maxChars);
	if (maxChars <= HEAD_TAIL_SEPARATOR.length) return pythonSlice(text, maxChars);
	const headCount = Math.min(headChars, maxChars - HEAD_TAIL_SEPARATOR.length);
	const tailCount = maxChars - HEAD_TAIL_SEPARATOR.length - headCount;
	if (tailCount <= 0) return pythonSlice(text, maxChars);
	return `${pythonSlice(text, headCount)}${HEAD_TAIL_SEPARATOR}${pythonTail(text, tailCount)}`;
}

/** What a sentiment evaluation reads of a generation's input: its last user message, held to 1,000 characters. */
export function extractSentimentEvalMessages(aiInput: unknown): [number, string][] {
	return extractUserMessagesIndividually(aiInput)
		.slice(-SENTIMENT_EVAL_MAX_USER_MESSAGES)
		.map(([index, text]) => [index, truncateToHeadTail(text)]);
}

// ---------------------------------------------------------------------------
// Labels and scores: `sentiment_labeling.py`, `sentiment/utils.py`, and
// `sentiment/model.py`'s `_parse_single_result`.

/**
 * The label for a set of scores: the top-scoring one, unless it is polar and
 * beats neutral by no more than the margin, which leaves it neutral. The gap
 * is rounded to the four places the scores carry, so the boundary does not
 * hang on floating-point error. A tie for the top goes to the label first in
 * the scores' order, as Python's `max` keeps the first.
 */
export function selectSentimentLabel(
	scores: Readonly<Record<string, number>>,
	neutralMargin: number = SENTIMENT_NEUTRAL_MARGIN,
): string {
	let top: string | null = null;
	let best = 0;
	for (const [label, score] of Object.entries(scores)) {
		if (top === null || score > best) {
			top = label;
			best = score;
		}
	}
	if (top === null || top === "neutral") return "neutral";
	const neutral = Object.hasOwn(scores, "neutral") ? (scores.neutral ?? 0) : 0;
	if (pythonRound(best - neutral, 4) <= neutralMargin) return "neutral";
	return top;
}

/** The mean of each label's score over several sets, to four places; all 0 for none. */
export function averageScoreDicts(
	scoreDicts: readonly Readonly<Record<string, number>>[],
): Record<SentimentLabel, number> {
	if (scoreDicts.length === 0) return { positive: 0, neutral: 0, negative: 0 };
	const mean = (label: SentimentLabel) =>
		pythonRound(
			pythonSum(
				scoreDicts.map((scores) => (Object.hasOwn(scores, label) ? (scores[label] ?? 0) : 0)),
			) / scoreDicts.length,
			4,
		);
	return { positive: mean("positive"), neutral: mean("neutral"), negative: mean("negative") };
}

/** One label's score, as a classifier gives it before rounding. */
export interface LabelScore {
	label: string;
	score: number;
}

/**
 * A classifier's scores for one text read as PostHog reads its model's:
 * each rounded to four places, a label left out filled with 0, and the label
 * chosen by `selectSentimentLabel`, its score the result's. The scores keep
 * the order given, which decides a tie.
 */
export function sentimentResultFromScores(items: readonly LabelScore[]): SentimentResult {
	const scores = new Map<string, number>();
	for (const item of items) scores.set(item.label, pythonRound(item.score, 4));
	for (const label of SENTIMENT_MODEL_LABELS) if (!scores.has(label)) scores.set(label, 0);
	const record = Object.fromEntries(scores);
	const label = selectSentimentLabel(record);
	return { label, score: scores.get(label) ?? 0, scores: record };
}

/**
 * A generation's sentiment from its messages' results: each message under
 * its index with the classifier's label, the generation's scores the mean of
 * its messages', and its label chosen from those. Results pair with the
 * generation's messages in order, as far as both go; the count is of its
 * messages.
 */
export function buildGenerationResult(
	genUuid: string,
	pending: readonly PendingClassification[],
	classificationResults: readonly SentimentResult[],
): LLMSentimentResult {
	const genPending = pending.filter((item) => item.gen_uuid === genUuid);
	const genResults = classificationResults.slice(0, genPending.length);
	if (genPending.length === 0)
		return {
			label: "neutral",
			score: 0,
			scores: { positive: 0, neutral: 0, negative: 0 },
			messages: {},
			message_count: 0,
		};
	const messages = new Map<string, LLMSentimentMessage>();
	const allScores: Record<string, number>[] = [];
	genResults.forEach((result, at) => {
		const item = genPending[at];
		if (!item) return;
		messages.set(String(item.msg_index), {
			label: result.label,
			score: result.score,
			scores: result.scores,
		});
		allScores.push(result.scores);
	});
	const genScores = averageScoreDicts(allScores);
	const genLabel = selectSentimentLabel(genScores);
	return {
		label: genLabel,
		score: genScores[genLabel as SentimentLabel],
		scores: genScores,
		messages: Object.fromEntries(messages),
		message_count: genPending.length,
	};
}

// ---------------------------------------------------------------------------
// The classifier: PostHog's `classify`, with the model injected, and Clef.

/** PostHog's `classify(texts)`: nothing to classify asks nothing of the model. */
export async function classifySentiment(
	texts: readonly string[],
	classify: SentimentClassify,
): Promise<SentimentResult[]> {
	if (texts.length === 0) return [];
	return [...(await classify([...texts]))];
}

/** The Workers AI model `clefSentimentClassifier` asks unless told otherwise. */
export const CLEF_SENTIMENT_MODEL = "@cf/cloudflare/clef-flash";

/** The id the sentiment question is asked and answered under. */
export const SENTIMENT_QUESTION_ID = "sentiment";

/**
 * The question asked of Clef about each message: plovent's wording, as
 * PostHog's model is asked nothing. The message is the request's `state` and
 * the question names it rather than quoting it, as System One's guidance
 * has it, so nothing a user wrote can become an instruction. The options are
 * PostHog's three labels, in its model's order.
 */
export const SENTIMENT_QUESTION = choiceQuestion({
	instructions: "What sentiment does the writer of this message express?",
	criteria: {
		negative: "Frustrated, annoyed, disappointed, angry or sad",
		neutral: "No clear feeling: a plain question, request, instruction or statement",
		positive: "Pleased, grateful, satisfied, enthusiastic or happy",
	},
});

/**
 * One text's sentiment from Clef's answer to the sentiment question: its
 * `probabilities` stand for the model's softmax scores. They are handed over
 * as PostHog's pipeline hands its scores over — highest first, a tie in the
 * model's label order — so a message's scores are listed as PostHog lists
 * them. An answer without probabilities cannot be read; a label it leaves
 * out scores 0, as PostHog fills one in.
 */
export function sentimentFromClefAnswer(answer: unknown): SentimentResult {
	const probabilities = isRecord(answer) ? answer.probabilities : undefined;
	if (!isRecord(probabilities))
		throw new StructuredOutputParseError(
			"Clef's answer to the sentiment question has no probabilities",
		);
	const items: LabelScore[] = [];
	for (const label of SENTIMENT_MODEL_LABELS) {
		const score = probabilities[label];
		if (typeof score === "number" && Number.isFinite(score)) items.push({ label, score });
	}
	items.sort((a, b) => b.score - a.score);
	return sentimentResultFromScores(items);
}

/**
 * A classifier that asks Clef on Workers AI, through `transport`'s `AI`
 * binding (and its gateway, where the deployment names one).
 *
 * One request a text, not one request asking a question a text: Clef answers
 * every question about one `state`, so several texts in one state would each
 * be read beside the others, where PostHog's model reads each alone, and a
 * text quoted in a question's instructions is what System One's guidance
 * forbids. A sentiment evaluation classifies one message anyway, so a
 * request a text costs nothing more, and texts given together are asked at
 * once.
 */
export function clefSentimentClassifier(
	transport: ModelTransport,
	model: string = CLEF_SENTIMENT_MODEL,
): SentimentClassify {
	return (texts) =>
		Promise.all(
			texts.map(async (text) => {
				const reply = await evaluateClef(
					model,
					text,
					{ [SENTIMENT_QUESTION_ID]: SENTIMENT_QUESTION },
					transport,
				);
				return sentimentFromClefAnswer(reply.answers[SENTIMENT_QUESTION_ID]);
			}),
		);
}

// ---------------------------------------------------------------------------
// The run: `evaluation_sentiment.py`.

/** A generation as the run reads it: PostHog's `event_data`, its properties perhaps still JSON text. */
export type SentimentEventData = Pick<GenerationEvent, "uuid" | "event"> & {
	properties: Record<string, unknown> | string;
};

const skippedSentimentResult = (skipReason: string, reasoning: string): EvaluationResult => ({
	result_type: "sentiment",
	reasoning,
	skipped: true,
	skip_reason: skipReason,
});

/**
 * A run's result from the messages read and their classifications: skipped
 * where there were no user messages or no classifications, else the
 * generation's sentiment. Like every sentiment result it has no `verdict`,
 * so pass rates and reports do not take it for N/A.
 */
export function buildSentimentActivityResult(
	eventUuid: string,
	traceId: string,
	userMessages: readonly (readonly [number, string])[],
	classificationResults: readonly SentimentResult[],
): EvaluationResult {
	if (userMessages.length === 0)
		return skippedSentimentResult(
			"no_user_messages",
			"No user messages found; sentiment evaluation skipped.",
		);
	if (classificationResults.length === 0)
		return skippedSentimentResult(
			"no_classifications",
			"No sentiment classifications produced; sentiment evaluation skipped.",
		);
	const pending = userMessages.map(([msgIndex, text]): PendingClassification => ({
		trace_id: traceId,
		gen_uuid: eventUuid,
		msg_index: msgIndex,
		text,
	}));
	const generation = buildGenerationResult(eventUuid, pending, classificationResults);
	const count = generation.message_count;
	return {
		result_type: "sentiment",
		reasoning: `Classified ${count} user message${count === 1 ? "" : "s"} as ${generation.label}.`,
		sentiment_label: generation.label,
		sentiment_score: generation.score,
		sentiment_scores: generation.scores,
		sentiment_messages: generation.messages,
		sentiment_message_count: count,
	};
}

/**
 * A sentiment evaluation of one generation: its last user message classified,
 * or a skip without one. An evaluation of another type, output or source is
 * refused with a `NonRetryableRunError`, as no retry could run it.
 */
export async function runSentimentEval(
	evaluation: Pick<StoredEvaluation, "evaluation_type" | "output_type"> & {
		evaluation_config?: Record<string, unknown>;
	},
	event: SentimentEventData,
	classify: SentimentClassify,
): Promise<EvaluationResult> {
	if (evaluation.evaluation_type !== "sentiment")
		throw new NonRetryableRunError(
			`Unsupported evaluation type: ${pythonStr(evaluation.evaluation_type)}`,
		);
	if (evaluation.output_type !== "sentiment")
		throw new NonRetryableRunError(
			`Unsupported output type: ${pythonStr(evaluation.output_type)}. Supported types: 'sentiment'.`,
		);
	const config = evaluation.evaluation_config ?? {};
	const source = Object.hasOwn(config, "source") ? config.source : "user_messages";
	if (source !== "user_messages")
		throw new NonRetryableRunError(
			`Unsupported sentiment source: ${pythonStr(source)}. Supported sources: 'user_messages'.`,
		);

	const properties: Record<string, unknown> =
		typeof event.properties === "string" ? JSON.parse(event.properties) : event.properties;
	const io = extractEventIo(event.event, properties);
	const traceId = Object.hasOwn(properties, "$ai_trace_id")
		? pythonStr(properties.$ai_trace_id)
		: event.uuid;
	const userMessages = extractSentimentEvalMessages(io.input_raw);
	if (userMessages.length === 0)
		return skippedSentimentResult(
			"no_user_messages",
			"No user messages found; sentiment evaluation skipped.",
		);
	const results = await classifySentiment(
		userMessages.map(([, text]) => text),
		classify,
	);
	return buildSentimentActivityResult(event.uuid, traceId, userMessages, results);
}

// ---------------------------------------------------------------------------
// The read side: `sentiment_evaluations.py`, what `include_sentiment` makes of
// the stored `$ai_evaluation`s.

/**
 * One stored sentiment evaluation as a read finds it, before grouping: an
 * `$ai_evaluation` event of the asked traces.
 */
export interface SentimentEvaluationEvent {
	/** The evaluation's trace, its `$ai_trace_id`: PostHog's `trace_id` column. */
	trace_id: string;
	/** When it was captured, epoch ms: a generation's latest evaluation is the one read. */
	timestamp: number;
	/**
	 * Its properties, parsed: `$ai_evaluation_runtime`, `$ai_target_event_id`
	 * and the five `$ai_sentiment_*` are what is read of them.
	 */
	properties: Record<string, unknown>;
}

/**
 * A generation's latest sentiment evaluation: one row of PostHog's read,
 * grouped by trace and generation. Values may be as stored or as their text
 * (`"0.9"`, a JSON object's text): they are read as PostHog reads them.
 */
export interface SentimentGenerationRow {
	trace_id: unknown;
	/** The evaluated generation: the evaluation's `$ai_target_event_id`. */
	generation_id: unknown;
	label: unknown;
	score: unknown;
	scores: unknown;
	messages: unknown;
	message_count: unknown;
}

/**
 * A trace's latest sentiment evaluations, a tuple a generation:
 * `[generation_id, label, score, scores, messages, message_count]`, as
 * ClickHouse's `groupArray(tuple(…))` answers PostHog's trace-list read. A
 * tuple shorter than six is passed over.
 */
export interface TraceSentimentRow {
	trace_id: unknown;
	generation_results: unknown;
}

/** Sentiments found for the asked traces: each trace's, and each generation's. */
export interface SentimentEvaluationLookup {
	by_trace_id: ReadonlyMap<string, LLMSentimentResult>;
	by_generation_id: ReadonlyMap<string, LLMSentimentResult>;
}

/** No sentiments: what a trace question without `include_sentiment` reads its events against. */
export const EMPTY_SENTIMENT_EVALUATION_LOOKUP: SentimentEvaluationLookup = {
	by_trace_id: new Map(),
	by_generation_id: new Map(),
};

/** The values given, in order, without empties or repeats. */
export function dedupeNonEmpty(values: Iterable<string>): string[] {
	const seen = new Set<string>();
	const result: string[] = [];
	for (const value of values) {
		if (!value || seen.has(value)) continue;
		seen.add(value);
		result.push(value);
	}
	return result;
}

/** An id as text, none where it is absent, empty or `"null"`. */
function normalizeLookupId(value: unknown): string | null {
	if (value === null || value === undefined) return null;
	const text = pythonStr(value);
	return !text || text === "null" ? null : text;
}

/**
 * The ids a trace's event may have been evaluated under: its own, and for a
 * generation its `$ai_generation_id` too.
 */
export function generationSentimentLookupIds(
	eventId: string,
	eventName: string,
	properties: Readonly<Record<string, unknown>> | null | undefined,
): string[] {
	const ids = eventId ? [eventId] : [];
	if (eventName !== "$ai_generation" || properties === null || properties === undefined) return ids;
	const generationId = normalizeLookupId(properties.$ai_generation_id);
	if (generationId) ids.push(generationId);
	return dedupeNonEmpty(ids);
}

/** The sentiment of the first of an event's ids that has one. */
export function sentimentForGeneration(
	lookup: SentimentEvaluationLookup,
	generationIds: Iterable<string>,
): LLMSentimentResult | null {
	for (const id of generationIds) {
		const sentiment = lookup.by_generation_id.get(id);
		if (sentiment !== undefined) return sentiment;
	}
	return null;
}

/**
 * How many generation rows PostHog's per-generation read takes:
 * `MAX_GENERATION_SENTIMENT_EVALUATIONS_PER_TRACE` a trace, or every asked
 * generation where more were asked, and at least one. (With no trace asked,
 * PostHog makes no read at all.)
 */
export function generationSentimentLimit(
	traceIds: Iterable<string>,
	generationIds: Iterable<string> = [],
): number {
	return Math.max(
		dedupeNonEmpty(traceIds).length * MAX_GENERATION_SENTIMENT_EVALUATIONS_PER_TRACE,
		dedupeNonEmpty(generationIds).length,
		1,
	);
}

/**
 * A property as HogQL's `toString(properties.x)` reads it: absent or null is
 * SQL's NULL; a string itself; anything else its JSON text.
 */
function propertyText(value: unknown): string | null {
	if (value === null || value === undefined) return null;
	return typeof value === "string" ? value : JSON.stringify(value);
}

/**
 * The per-generation rows PostHog's read groups out of the stored
 * evaluations, for a read that finds them one event at a time:
 * sentiment evaluations of a generation (`$ai_evaluation_runtime` is
 * `sentiment`, `$ai_target_event_id` not empty), grouped by trace and
 * generation, each field the latest one set — ClickHouse's `argMax` passes
 * NULLs over, so a later evaluation that skipped, setting none, does not hide
 * an earlier result — and a generation kept only where its message count is
 * set and not `0`. Choosing the traces and generations is the read's.
 */
export function latestSentimentRows(
	events: Iterable<SentimentEvaluationEvent>,
): SentimentGenerationRow[] {
	type Latest = { value: unknown; at: number } | undefined;
	interface Group {
		trace_id: string;
		generation_id: string;
		label: Latest;
		score: Latest;
		scores: Latest;
		messages: Latest;
		message_count: Latest;
	}
	const groups = new Map<string, Group>();
	const later = (current: Latest, value: unknown, at: number): Latest =>
		value === null || value === undefined || (current !== undefined && at <= current.at)
			? current
			: { value, at };
	for (const { trace_id, timestamp, properties } of events) {
		if (propertyText(properties.$ai_evaluation_runtime) !== "sentiment") continue;
		const generationId = propertyText(properties.$ai_target_event_id);
		if (!generationId) continue;
		const key = JSON.stringify([trace_id, generationId]);
		let group = groups.get(key);
		if (!group) {
			group = {
				trace_id,
				generation_id: generationId,
				label: undefined,
				score: undefined,
				scores: undefined,
				messages: undefined,
				message_count: undefined,
			};
			groups.set(key, group);
		}
		group.label = later(group.label, propertyText(properties.$ai_sentiment_label), timestamp);
		group.score = later(group.score, propertyText(properties.$ai_sentiment_score), timestamp);
		group.scores = later(group.scores, properties.$ai_sentiment_scores, timestamp);
		group.messages = later(group.messages, properties.$ai_sentiment_messages, timestamp);
		group.message_count = later(
			group.message_count,
			propertyText(properties.$ai_sentiment_message_count),
			timestamp,
		);
	}
	const rows: SentimentGenerationRow[] = [];
	for (const group of groups.values()) {
		const messageCount = group.message_count?.value;
		if (messageCount === undefined || messageCount === "0") continue;
		rows.push({
			trace_id: group.trace_id,
			generation_id: group.generation_id,
			label: group.label?.value ?? null,
			score: group.score?.value ?? null,
			scores: group.scores?.value ?? null,
			messages: group.messages?.value ?? null,
			message_count: messageCount,
		});
	}
	return rows;
}

/** A value that may arrive as JSON text read as its JSON; text that is not JSON stays text, and "" is none. */
function decodeJsonish(value: unknown): unknown {
	if (typeof value !== "string") return value;
	if (!value) return null;
	try {
		return JSON.parse(value) as unknown;
	} catch {
		return value;
	}
}

function normalizeLabel(value: unknown): string {
	return typeof value === "string" && (SENTIMENT_LABELS as readonly string[]).includes(value)
		? value
		: "neutral";
}

/** A number as Python's `float()` makes one of it, or none; a boolean is none. */
function normalizeFloat(value: unknown): number | null {
	if (typeof value === "number") return value;
	if (typeof value === "string") return parsePythonFloat(value);
	return null;
}

/** A count as Python's `int()` makes one of it, or none: a float cut toward zero, `"2.0"` refused. */
function normalizeInt(value: unknown): number | null {
	if (typeof value === "number") return Number.isFinite(value) ? Math.trunc(value) : null;
	if (typeof value === "string") return parsePythonInt(value);
	return null;
}

function normalizeScores(value: unknown): Record<SentimentLabel, number> {
	const decoded = decodeJsonish(value);
	if (!isRecord(decoded)) return { positive: 0, neutral: 0, negative: 0 };
	return {
		positive: orZero(normalizeFloat(decoded.positive)),
		neutral: orZero(normalizeFloat(decoded.neutral)),
		negative: orZero(normalizeFloat(decoded.negative)),
	};
}

/**
 * A generation's messages, each as a label, a score and the three scores.
 * One that is not an object is passed over. JavaScript lists an object's
 * integer-like keys in ascending order, where Python keeps the stored order,
 * so one generation's messages can come in another order — in the answer,
 * and in the sum a trace's mean is taken over, which can move its last bit —
 * but a sentiment evaluation stores one message.
 */
function normalizeMessages(value: unknown): Record<string, LLMSentimentMessage> {
	const decoded = decodeJsonish(value);
	if (!isRecord(decoded)) return {};
	const messages: [string, LLMSentimentMessage][] = [];
	for (const [key, raw] of Object.entries(decoded)) {
		if (!isRecord(raw)) continue;
		messages.push([
			key,
			{
				label: normalizeLabel(raw.label),
				score: orZero(normalizeFloat(raw.score)),
				scores: normalizeScores(raw.scores),
			},
		]);
	}
	return Object.fromEntries(messages);
}

/**
 * A stored sentiment read back: a label outside the three is neutral, the
 * scores and messages decoded where they arrive as JSON text, a missing score
 * the label's own, a missing or zero count the number of messages.
 */
export function normalizeSentimentResult(
	label: unknown,
	score: unknown,
	scores: unknown,
	messages: unknown,
	messageCount: unknown,
): LLMSentimentResult {
	const labelValue = normalizeLabel(label);
	const scoresValue = normalizeScores(scores);
	const messagesValue = normalizeMessages(messages);
	const scoreValue = normalizeFloat(score) ?? scoresValue[labelValue as SentimentLabel];
	const count = normalizeInt(messageCount);
	return {
		label: labelValue,
		score: scoreValue,
		scores: scoresValue,
		messages: messagesValue,
		message_count: count === null || count === 0 ? Object.keys(messagesValue).length : count,
	};
}

const hasScoreSignal = (scores: Readonly<Record<string, number>>): boolean =>
	Object.values(scores).some((score) => score !== 0);

/** A sentiment as stored, a generation's or one message's, its fields read as they come. */
export interface StoredSentiment {
	readonly label?: unknown;
	readonly score?: unknown;
	readonly scores?: unknown;
	readonly messages?: unknown;
}

/**
 * The scores a stored sentiment stands for: its three scores where any is
 * not 0; else, where it has a score, that score on its label and 0 on the
 * others; else none.
 */
function scoreDictFromSentiment(value: StoredSentiment): Record<SentimentLabel, number> | null {
	const scores = normalizeScores(value.scores);
	if (hasScoreSignal(scores)) return scores;
	const score = normalizeFloat(value.score);
	if (score === null || score === 0) return null;
	const label = normalizeLabel(value.label);
	return {
		positive: label === "positive" ? score : 0,
		neutral: label === "neutral" ? score : 0,
		negative: label === "negative" ? score : 0,
	};
}

/**
 * A trace's sentiment from its generations': every message of every
 * generation under `{generation}:{index}`, the trace's scores the mean of its
 * messages' scores (a generation whose messages carry none counts its own),
 * and its label chosen from those, or neutral at 0 where nothing scored.
 */
export function aggregateTraceSentiment(
	generationResults: readonly (readonly [string, StoredSentiment])[],
): LLMSentimentResult {
	const flatMessages = new Map<string, LLMSentimentMessage>();
	const scoreDicts: Record<SentimentLabel, number>[] = [];
	for (const [generationId, result] of generationResults) {
		const messages = result.messages;
		if (isRecord(messages) && Object.keys(messages).length > 0) {
			const messageScoreDicts: Record<SentimentLabel, number>[] = [];
			for (const [index, message] of Object.entries(messages)) {
				if (!isRecord(message)) continue;
				// Kept as given: both reads hand over normalized results, whose messages are messages.
				flatMessages.set(`${generationId}:${index}`, message as unknown as LLMSentimentMessage);
				const messageScores = scoreDictFromSentiment(message);
				if (messageScores !== null) messageScoreDicts.push(messageScores);
			}
			if (messageScoreDicts.length > 0) {
				scoreDicts.push(...messageScoreDicts);
				continue;
			}
		}
		const resultScores = scoreDictFromSentiment(result);
		if (resultScores !== null) scoreDicts.push(resultScores);
	}
	const scores = averageScoreDicts(scoreDicts);
	const label = hasScoreSignal(scores) ? selectSentimentLabel(scores) : "neutral";
	return {
		label,
		score: scores[label as SentimentLabel],
		scores,
		messages: Object.fromEntries(flatMessages),
		message_count: flatMessages.size,
	};
}

/**
 * The per-generation read's rows made into sentiments: each generation's,
 * under its id, and each trace's from its generations'. One trace's view,
 * with each of its generations', reads this way.
 */
export function generationSentimentLookup(
	rows: Iterable<SentimentGenerationRow>,
): SentimentEvaluationLookup {
	const byTraceGeneration = new Map<string, [string, LLMSentimentResult][]>();
	const byGenerationId = new Map<string, LLMSentimentResult>();
	for (const row of rows) {
		const normalized = normalizeSentimentResult(
			row.label,
			row.score,
			row.scores,
			row.messages,
			row.message_count,
		);
		const traceId = pythonStr(row.trace_id);
		const generationId = pythonStr(row.generation_id);
		byGenerationId.set(generationId, normalized);
		const generations = byTraceGeneration.get(traceId);
		if (generations) generations.push([generationId, normalized]);
		else byTraceGeneration.set(traceId, [[generationId, normalized]]);
	}
	const byTraceId = new Map<string, LLMSentimentResult>();
	for (const [traceId, generations] of byTraceGeneration)
		byTraceId.set(traceId, aggregateTraceSentiment(generations));
	return { by_trace_id: byTraceId, by_generation_id: byGenerationId };
}

/**
 * The trace-list read's rows made into each trace's sentiment: a trace with
 * no readable generation is left out.
 */
export function traceSentimentFromRows(
	rows: Iterable<TraceSentimentRow>,
): Map<string, LLMSentimentResult> {
	const byTraceId = new Map<string, LLMSentimentResult>();
	for (const row of rows) {
		const normalized: [string, LLMSentimentResult][] = [];
		const generationResults: unknown[] = Array.isArray(row.generation_results)
			? row.generation_results
			: [];
		for (const generationResult of generationResults) {
			if (!Array.isArray(generationResult) || generationResult.length < 6) continue;
			const tuple: readonly unknown[] = generationResult;
			const [generationId, label, score, scores, messages, messageCount] = tuple;
			normalized.push([
				pythonStr(generationId),
				normalizeSentimentResult(label, score, scores, messages, messageCount),
			]);
		}
		if (normalized.length > 0)
			byTraceId.set(pythonStr(row.trace_id), aggregateTraceSentiment(normalized));
	}
	return byTraceId;
}
