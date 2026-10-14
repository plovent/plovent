/**
 * Clef, Cloudflare's decision models on Workers AI (`@cf/cloudflare/clef`
 * and `@cf/cloudflare/clef-flash`), through the System One protocol: a port
 * of posthog/llm/system_one.py at 019dfc5109, the wire types every System
 * One server shares, and the checks PostHog makes of an answer before it
 * trusts one. A System One model answers typed questions about a `state`
 * rather than writing text: a `noul` question gets the probability that a
 * yes/no statement holds, a `choice` question one of the caller's options
 * with a probability for each, a `score` question a fractional index into 2
 * to 10 ordered rubric levels.
 *
 * Clef's published schemas are System One's (Cloudflare's model pages and
 * their raw input and output schemas, read 2026-10-04), so the judge's
 * mapping of PostHog's output types onto questions holds for it unchanged.
 * It is asked through the deployment's `AI` binding — `ai.run(model,
 * {model: "clef" | "clef-flash", state, questions})` — rather than PostHog's
 * HTTP client for a System One endpoint
 * (products/ai_observability/backend/llm/system_one.py), and as that client
 * does, it calls an answer that fails the checks a
 * `StructuredOutputParseError`. Clef takes 1 to 64 questions and a choice of
 * 2 to 255 options, which are checked before anything is sent, as PostHog's
 * gateway client checks its own server's limits.
 *
 * Keep user text in `state` and refer to it from the instructions by name;
 * never interpolate it into `instructions`, so user text cannot become an
 * instruction.
 */

import { StructuredOutputParseError, UnsupportedModelError } from "./errors.ts";
import { pythonRepr } from "../python.ts";
import type { ModelTransport } from "./types.ts";
import { runWorkersAi } from "./workers-ai.ts";

/** The most options a System One server takes in one choice question; a model can take fewer. */
export const MAX_CHOICE_OPTIONS = 255;
export const MAX_SCORE_LEVELS = 10;

/** Clef's own limits: its input schema's `questions` (1 to 64) and a choice's `criteria` (2 to 255). */
export const CLEF_MAX_QUESTIONS = 64;
export const CLEF_MIN_CHOICE_OPTIONS = 2;

/** A JSON value: what a state, an instruction or a criterion may be. */
export type JsonValue =
	| string
	| number
	| boolean
	| null
	| readonly JsonValue[]
	| { readonly [key: string]: JsonValue };

/** A yes/no question; `criteria_true` and `criteria_false` optionally say what each answer means. */
export interface NoulQuestion {
	readonly type: "noul";
	readonly instructions: JsonValue;
	readonly criteria_true?: JsonValue;
	readonly criteria_false?: JsonValue;
}

/** A pick of one option: `criteria` maps each option to its description, or null where its name says enough. */
export interface ChoiceQuestion {
	readonly type: "choice";
	readonly instructions: JsonValue;
	readonly criteria: Readonly<Record<string, JsonValue>>;
}

/** A rating on ordered rubric levels, lowest first. */
export interface ScoreQuestion {
	readonly type: "score";
	readonly instructions: JsonValue;
	readonly criteria: readonly JsonValue[];
}

export type Question = NoulQuestion | ChoiceQuestion | ScoreQuestion;

export interface NoulAnswer {
	type: "noul";
	probability: number;
}

export interface ChoiceAnswer {
	type: "choice";
	choice: string;
	confidence: number;
	probabilities: Record<string, number>;
}

export interface ScoreAnswer {
	type: "score";
	score: number;
	confidence: number;
	probabilities: Record<string, number>;
}

export type Answer = NoulAnswer | ChoiceAnswer | ScoreAnswer;

/**
 * The answers to one request, by the question ids the caller chose; `model`
 * is the versioned id that answered, also where the request named an alias.
 * A token count the server did not report, or reported as no count, is null.
 */
export interface SystemOneResult {
	model: string;
	answers: Record<string, Answer>;
	input_tokens: number | null;
	output_tokens: number | null;
}

/**
 * A System One server was reached but gave no usable answer: a body that
 * does not match the documented shape. `status_code` is set for an HTTP
 * error, so a caller can defer a 429 and drop the rest; the binding has
 * none to give.
 */
export class SystemOneRequestFailed extends Error {
	override name = "SystemOneRequestFailed";
	readonly status_code: number | null;
	constructor(message: string, statusCode: number | null = null) {
		super(message);
		this.status_code = statusCode;
	}
}

const choiceOptionCount = (question: ChoiceQuestion): number =>
	Object.keys(question.criteria).length;

/** PostHog's `__post_init__` checks: a choice of 1 to 255 options, a score of 2 to 10 levels. */
function checkQuestion(question: Question): void {
	if (question.type === "choice") {
		const options = choiceOptionCount(question);
		if (options < 1 || options > MAX_CHOICE_OPTIONS)
			throw new RangeError(`A choice question needs between 1 and ${MAX_CHOICE_OPTIONS} options`);
	} else if (question.type === "score") {
		const levels = question.criteria.length;
		if (levels < 2 || levels > MAX_SCORE_LEVELS)
			throw new RangeError(
				`A score question needs between 2 and ${MAX_SCORE_LEVELS} rubric levels`,
			);
	}
}

/** PostHog's `NoulQuestion(...)`. */
export const noulQuestion = (question: Omit<NoulQuestion, "type">): NoulQuestion => ({
	type: "noul",
	...question,
});

/** PostHog's `ChoiceQuestion(...)`: a `RangeError` (its `ValueError`) outside 1 to 255 options. */
export function choiceQuestion(question: Omit<ChoiceQuestion, "type">): ChoiceQuestion {
	const made: ChoiceQuestion = { type: "choice", ...question };
	checkQuestion(made);
	return made;
}

/** PostHog's `ScoreQuestion(...)`: a `RangeError` (its `ValueError`) outside 2 to 10 levels. */
export function scoreQuestion(question: Omit<ScoreQuestion, "type">): ScoreQuestion {
	const made: ScoreQuestion = { type: "score", ...question };
	checkQuestion(made);
	return made;
}

/** A question as the request carries it: PostHog's `to_json`. */
export function questionJson(question: Question): Record<string, JsonValue> {
	checkQuestion(question);
	if (question.type === "noul") {
		const body: Record<string, JsonValue> = { type: "noul", instructions: question.instructions };
		const criteria: Record<string, JsonValue> = {};
		if (question.criteria_true !== undefined && question.criteria_true !== null)
			criteria.true = question.criteria_true;
		if (question.criteria_false !== undefined && question.criteria_false !== null)
			criteria.false = question.criteria_false;
		if (Object.keys(criteria).length > 0) body.criteria = criteria;
		return body;
	}
	if (question.type === "choice")
		return {
			type: "choice",
			instructions: question.instructions,
			criteria: { ...question.criteria },
		};
	return { type: "score", instructions: question.instructions, criteria: [...question.criteria] };
}

/** The System One request body; `model` is left out where null, so the server picks its default. */
export function buildSystemOneBody({
	state,
	questions,
	model,
}: {
	state: JsonValue;
	questions: Readonly<Record<string, Question>>;
	model: string | null;
}): Record<string, JsonValue> {
	const body: Record<string, JsonValue> = model === null ? {} : { model };
	body.state = state;
	body.questions = Object.fromEntries(
		Object.entries(questions).map(([id, question]) => [id, questionJson(question)]),
	);
	return body;
}

/** `isinstance(value, Mapping)`, for a parsed JSON body. */
const asMapping = (value: unknown): Record<string, unknown> | null =>
	typeof value === "object" && value !== null && !Array.isArray(value)
		? (value as Record<string, unknown>)
		: null;

/** A key's value, as `dict.get` reads it: never one inherited from the prototype. */
const get = (mapping: Record<string, unknown>, key: string): unknown =>
	Object.hasOwn(mapping, key) ? mapping[key] : undefined;

/** `answer.get("type", default)`: a `type` that is present, even null, is what is compared. */
const typeOr = (answer: Record<string, unknown>, otherwise: string): unknown =>
	Object.hasOwn(answer, "type") ? answer.type : otherwise;

/** A probability: a finite number, not a boolean, from 0 to 1. */
function asProbability(value: unknown): number | null {
	if (typeof value !== "number" || !Number.isFinite(value)) return null;
	return value >= 0 && value <= 1 ? value : null;
}

/** A token count: an integer, not a boolean, not negative. */
const asCount = (value: unknown): number | null =>
	typeof value === "number" && Number.isInteger(value) && value >= 0 ? value : null;

function parseAnswer(questionId: string, question: Question, raw: unknown): Answer {
	const id = pythonRepr(questionId);
	const answer = asMapping(raw);
	if (answer === null)
		throw new SystemOneRequestFailed(`The System One server returned no answer for ${id}`);

	if (question.type === "noul") {
		const probability = asProbability(get(answer, "noul"));
		// A server can leave out `type`, because the question already says which answer it expects.
		if (typeOr(answer, "noul") !== "noul" || probability === null)
			throw new SystemOneRequestFailed(`The System One server returned a malformed noul for ${id}`);
		return { type: "noul", probability };
	}

	if (question.type === "score") {
		const score = get(answer, "score");
		const top = question.criteria.length - 1;
		if (
			typeOr(answer, "score") !== "score" ||
			typeof score !== "number" ||
			!(score >= 0 && score <= top)
		)
			throw new SystemOneRequestFailed(
				`The System One server returned a malformed score for ${id}`,
			);
		const confidence = asProbability(get(answer, "confidence"));
		const rawProbabilities = asMapping(get(answer, "probabilities")) ?? {};
		const probabilities: Record<string, number> = {};
		for (let level = 0; level < question.criteria.length; level++) {
			const probability = asProbability(get(rawProbabilities, String(level)));
			if (probability !== null) probabilities[String(level)] = probability;
		}
		if (confidence === null || Object.keys(probabilities).length !== question.criteria.length)
			throw new SystemOneRequestFailed(
				`The System One server returned malformed score probabilities for ${id}`,
			);
		return { type: "score", score, confidence, probabilities };
	}

	const choice = get(answer, "choice");
	const confidence = asProbability(get(answer, "confidence"));
	if (
		typeOr(answer, "choice") !== "choice" ||
		typeof choice !== "string" ||
		!Object.hasOwn(question.criteria, choice)
	)
		throw new SystemOneRequestFailed(`The System One server returned a malformed choice for ${id}`);
	if (confidence === null)
		throw new SystemOneRequestFailed(
			`The System One server returned a malformed confidence for ${id}`,
		);
	const rawProbabilities = asMapping(get(answer, "probabilities")) ?? {};
	const probabilities: Record<string, number> = {};
	for (const option of Object.keys(question.criteria)) {
		const probability = asProbability(get(rawProbabilities, option));
		if (probability !== null) probabilities[option] = probability;
	}
	if (Object.keys(probabilities).length !== choiceOptionCount(question))
		throw new SystemOneRequestFailed(
			`The System One server returned incomplete probabilities for ${id}`,
		);
	return { type: "choice", choice, confidence, probabilities };
}

/**
 * A parsed System One body checked against the questions asked: a
 * `SystemOneRequestFailed` unless it names the model that answered and
 * holds a complete, well-formed answer to every question. Usage it reports
 * in no usable form is dropped rather than failing the answer.
 */
export function parseSystemOneResponse(
	payload: unknown,
	questions: Readonly<Record<string, Question>>,
): SystemOneResult {
	const body = asMapping(payload);
	const rawAnswers = body === null ? null : asMapping(get(body, "answers"));
	if (body === null || rawAnswers === null)
		throw new SystemOneRequestFailed("The System One server returned no answers");
	const answeredModel = get(body, "model");
	if (typeof answeredModel !== "string" || !answeredModel)
		throw new SystemOneRequestFailed("The System One server returned no model");

	const usage = asMapping(get(body, "usage")) ?? {};
	const answers: Record<string, Answer> = {};
	for (const [questionId, question] of Object.entries(questions))
		answers[questionId] = parseAnswer(questionId, question, get(rawAnswers, questionId));
	return {
		model: answeredModel,
		answers,
		input_tokens: asCount(get(usage, "input_tokens")),
		output_tokens: asCount(get(usage, "output_tokens")),
	};
}

/** Each Clef model, and the selector its request names it by. */
export const CLEF_MODELS: Readonly<Record<string, "clef" | "clef-flash">> = Object.freeze({
	"@cf/cloudflare/clef": "clef",
	"@cf/cloudflare/clef-flash": "clef-flash",
});

/** Whether a Workers AI model is Clef, which answers System One questions rather than a conversation. */
export const isClefModel = (model: string): boolean => Object.hasOwn(CLEF_MODELS, model);

/** Clef's limits, checked before a request goes out: a `RangeError` (PostHog's `ValueError`). */
function checkClefRequest(questions: Readonly<Record<string, Question>>): void {
	const count = Object.keys(questions).length;
	if (count < 1 || count > CLEF_MAX_QUESTIONS)
		throw new RangeError(`A Clef request needs between 1 and ${CLEF_MAX_QUESTIONS} questions`);
	for (const [questionId, question] of Object.entries(questions)) {
		if (question.type !== "choice") continue;
		const options = choiceOptionCount(question);
		if (options < CLEF_MIN_CHOICE_OPTIONS || options > MAX_CHOICE_OPTIONS)
			throw new RangeError(
				`${pythonRepr(questionId)} needs between ${CLEF_MIN_CHOICE_OPTIONS} and ${MAX_CHOICE_OPTIONS} options`,
			);
	}
}

/**
 * The questions asked of a Clef model about `state`, through the binding
 * (and the deployment's gateway, where it names one), and its answers
 * checked. A binding failure is mapped as any Workers AI call's is; an
 * answer that fails the checks is a `StructuredOutputParseError`, as
 * PostHog's System One client makes it.
 */
export async function evaluateClef(
	model: string,
	state: JsonValue,
	questions: Readonly<Record<string, Question>>,
	transport: ModelTransport,
): Promise<SystemOneResult> {
	const selector = CLEF_MODELS[model];
	if (!isClefModel(model) || selector === undefined) throw new UnsupportedModelError(model);
	checkClefRequest(questions);
	const body = buildSystemOneBody({ state, questions, model: selector });
	const answer = await runWorkersAi(transport, model, body as Record<string, unknown>);
	try {
		return parseSystemOneResponse(answer, questions);
	} catch (error) {
		if (!(error instanceof SystemOneRequestFailed)) throw error;
		throw new StructuredOutputParseError(
			"The endpoint returned an invalid System One response. Check compatibility.",
			{ cause: error },
		);
	}
}
