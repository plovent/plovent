/**
 * A findings digest's prose, written last (API.md §5.58): Plovent's
 * template sentences stand unless the project lets a model rephrase them
 * (`prose: "model"`, the default, with the deployment's Workers AI), and a
 * model never writes a number.
 *
 * The model is given each finding's sentence as a shape, every number and
 * every name the site sent (a page, a channel, a country) a placeholder,
 * `{f1.current}`; it never sees the values, so nothing the site sent can
 * instruct it. Its text is kept only where every placeholder it wrote is
 * one it was given, each finding's subject and change are still there,
 * and it wrote no digit of its own; the values are put in after. Anything
 * else, or a failed call, leaves the templates, said as `by: "template"`
 * with why.
 *
 * One call a digest, at most `MAX_OUTPUT_TOKENS` out: a weekly digest is
 * a few hundred neurons, well within Workers AI's free allowance, and the
 * neurons it took are kept on the digest.
 */

import { DEFAULT_DIAGNOSIS_MODEL, USD_PER_NEURON } from "@plovent/error-tracking";
import {
	type ChatRequest,
	type ChatResponse,
	LlmError,
	ProviderConnectionError,
	ProviderHttpError,
	type ResponseFormat,
	RetryableRateLimitError,
	StructuredOutputParseError,
	workersAiCost,
} from "@plovent/evaluations";
import type { Finding } from "./findings.ts";

/** The model a digest is phrased by: the diagnoses' own. */
export const PROSE_MODEL = DEFAULT_DIAGNOSIS_MODEL;
export const MAX_OUTPUT_TOKENS = 1_200;
/** Neurons counted for a call whose usage went unsaid. */
const UNSAID_NEURONS = 300;
/** The longest text kept. */
const MOST_CHARACTERS = 3_000;

export const PROSE_SYSTEM_PROMPT = `You edit a weekly analytics digest for a website's team.
You are given sentences with placeholders in braces, such as {f1.subject} or {f2.relative}.
Rewrite them as one short, plain paragraph a busy person reads in ten seconds: lead with the biggest change, join related findings, keep each finding's meaning and direction.
Rules:
- Copy placeholders exactly, braces included; use only those given; keep every {fN.subject} and {fN.relative}.
- Never write a digit or a number of your own, not even in words: every number is a placeholder.
- Say nothing the sentences do not say: no causes, no advice.
Answer as JSON: {"text": "..."}.`;

const FORMAT: ResponseFormat<{ text: string }> = {
	name: "FindingsDigest",
	schema: {
		type: "object",
		properties: { text: { type: "string", description: "The paragraph, its placeholders copied" } },
		required: ["text"],
		additionalProperties: false,
	},
	parse(value) {
		if (
			value === null ||
			typeof value !== "object" ||
			typeof (value as { text?: unknown }).text !== "string"
		) {
			throw new StructuredOutputParseError("the digest is not {text}");
		}
		return { text: (value as { text: string }).text.slice(0, MOST_CHARACTERS * 2) };
	},
};

/** Each finding's shape with its placeholders numbered, and their values. */
export function placeholdersOf(findings: readonly Pick<Finding, "shape" | "parts">[]): {
	shapes: string[];
	values: Map<string, string>;
} {
	const values = new Map<string, string>();
	const shapes = findings.map((finding, i) => {
		for (const [name, value] of Object.entries(finding.parts))
			values.set(`f${i + 1}.${name}`, value);
		return finding.shape.replace(/\{([a-z_]+)\}/g, (whole, name: string) =>
			name in finding.parts ? `{f${i + 1}.${name}}` : whole,
		);
	});
	return { shapes, values };
}

const NUMBER_WORDS =
	/\b(zero|two|three|four|five|six|seven|eight|nine|ten|eleven|twelve|twenty|thirty|forty|fifty|hundred|thousand|million|half|double|twice|percent)\b/i;

/**
 * The model's text with the values put in, or why it is not kept: a
 * placeholder it was not given, a finding's subject or change dropped, a
 * digit or a number word of its own, or too long.
 */
export function phrased(
	text: string,
	values: ReadonlyMap<string, string>,
	findings: number,
): { text: string } | { rejected: string } {
	const used = [...text.matchAll(/\{(f\d+\.[a-z_]+)\}/g)].map((m) => m[1] as string);
	const unknown = used.find((name) => !values.has(name));
	if (unknown) return { rejected: `wrote a placeholder it was not given: ${unknown}` };
	for (let i = 1; i <= findings; i++) {
		for (const part of ["subject", "relative"]) {
			if (!used.includes(`f${i}.${part}`)) return { rejected: `dropped {f${i}.${part}}` };
		}
	}
	const bare = text.replace(/\{f\d+\.[a-z_]+\}/g, "");
	if (/[0-9]/.test(bare)) return { rejected: "wrote a digit of its own" };
	if (/[{}]/.test(bare)) return { rejected: "wrote a brace that is no placeholder" };
	const word = bare.match(NUMBER_WORDS);
	if (word) return { rejected: `wrote a number of its own ("${word[0]}")` };
	const filled = text.replace(
		/\{(f\d+\.[a-z_]+)\}/g,
		(_whole, name: string) => values.get(name) ?? "",
	);
	if (filled.length > MOST_CHARACTERS) return { rejected: "too long" };
	return { text: filled.trim() };
}

/** Whether a failure may pass on a retry: the step tries it again. */
export function passing(error: unknown): boolean {
	if (!(error instanceof LlmError)) return true;
	if (error instanceof RetryableRateLimitError || error instanceof ProviderConnectionError)
		return true;
	return error instanceof ProviderHttpError && (error.status === 429 || error.status >= 500);
}

export interface Prose {
	by: "model" | "template";
	text: string;
	finding_ids: string[];
	model?: string;
	neurons?: number;
	/** Why a model's text was not kept, where it was not. */
	rejected?: string;
}

/**
 * The digest's findings phrased by the model, or the templates with why
 * not. A failure that may pass is thrown, so the Workflow's step retries.
 */
export async function phraseFindings(
	complete: (request: ChatRequest) => Promise<ChatResponse>,
	findings: readonly Pick<Finding, "id" | "shape" | "parts" | "sentence">[],
	template: string,
): Promise<Prose> {
	const ids = findings.map((one) => one.id);
	if (findings.length === 0) return { by: "template", text: template, finding_ids: ids };
	const { shapes, values } = placeholdersOf(findings);
	let response: ChatResponse;
	try {
		response = await complete({
			provider: "workers_ai",
			model: PROSE_MODEL,
			system: PROSE_SYSTEM_PROMPT,
			messages: [
				{ role: "user", content: shapes.map((shape, i) => `${i + 1}. ${shape}`).join("\n") },
			],
			responseFormat: FORMAT,
			maxTokens: MAX_OUTPUT_TOKENS,
		});
	} catch (error) {
		if (passing(error)) throw error;
		return {
			by: "template",
			text: template,
			finding_ids: ids,
			model: PROSE_MODEL,
			neurons: UNSAID_NEURONS,
			rejected: "the model's answer could not be read",
		};
	}
	const priced = workersAiCost(response.model, response.usage);
	const neurons = Math.round(
		priced ? (priced.input_cost_usd + priced.output_cost_usd) / USD_PER_NEURON : UNSAID_NEURONS,
	);
	const parsed = response.parsed as { text: string } | null;
	const out = parsed ? phrased(parsed.text, values, findings.length) : { rejected: "no text" };
	if ("rejected" in out) {
		return {
			by: "template",
			text: template,
			finding_ids: ids,
			model: PROSE_MODEL,
			neurons,
			rejected: out.rejected,
		};
	}
	return { by: "model", text: out.text, finding_ids: ids, model: PROSE_MODEL, neurons };
}
