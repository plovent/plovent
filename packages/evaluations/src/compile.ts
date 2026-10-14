/**
 * An evaluation's Hog compiled as PostHog compiles it
 * (products/ai_observability/backend/hog.py, `compile_ai_observability_hog`,
 * and posthog/cdp/validation.py, `compile_hog`, at 019dfc5109): parsed, a
 * hyphenated property name refused for the subtraction it compiles to, and
 * compiled as a destination's code with null-safe comparisons, so `null >
 * 5` is false rather than an error. Any other failure is "Hog code has
 * errors.", as PostHog says it.
 */

import {
	type Bytecode,
	createBytecode,
	HogContext,
	type Node,
	parseProgram,
	walk,
} from "@plovent/hog";

/** A compile refused: PostHog's `ValidationError({"hog": …})`, its message what a caller shows. */
export class HogCompileError extends Error {
	override name = "HogCompileError";
}

/**
 * What a destination's code may call (`CORE_SUPPORTED_FUNCTIONS` and the
 * `PRODUCT_ASYNC_FUNCTIONS` PostHog's validation module registers), which a
 * destination-typed compile takes as known: an evaluation's code is
 * compiled as one, though its runtime offers none of them.
 */
const SUPPORTED_FUNCTIONS = new Set([
	"fetch",
	"postHogCapture",
	"postHogGetTicket",
	"postHogUpdateTicket",
	"postHogSendTicketMessage",
	"postHogGetAccount",
]);

/**
 * A subtraction of a field from a property with no spaces round the minus:
 * a hyphenated name (`HyphenatedPropertyDetector`), as destinations'
 * validation finds them.
 */
function hyphenErrors(node: Node): string[] {
	const errors: string[] = [];
	walk(node, {
		exit: (current) => {
			if (current.node !== "ArithmeticOperation" || current.op !== "-") return;
			const { left, right } = current;
			if (
				left.node !== "Field" ||
				left.chain.length < 2 ||
				right.node !== "Field" ||
				right.chain.length !== 1
			)
				return;
			const adjacent =
				left.end === undefined || right.start === undefined || right.start - left.end === 1;
			if (!adjacent) return;
			const parent = left.chain.slice(0, -1).map(String).join(".");
			errors.push(
				`Hyphens are not supported in identifiers and are interpreted as subtraction. Use bracket notation: ${parent}['${String(left.chain.at(-1))}-${String(right.chain[0])}']`,
			);
		},
	});
	return errors;
}

/** An evaluation's Hog source as bytecode; a `HogCompileError` where it does not compile. */
export function compileEvaluationHog(source: string): Bytecode {
	let program: Node;
	try {
		program = parseProgram(source);
	} catch {
		throw new HogCompileError("Hog code has errors.");
	}
	const hyphens = hyphenErrors(program);
	if (hyphens.length > 0) throw new HogCompileError(hyphens[0] as string);
	try {
		return createBytecode(program, {
			supportedFunctions: SUPPORTED_FUNCTIONS,
			nullSafeComparisons: true,
			context: new HogContext(),
		}).bytecode;
	} catch {
		throw new HogCompileError("Hog code has errors.");
	}
}
