/**
 * A function's inputs for one event, as PostHog builds them
 * (`nodejs/src/cdp/services/hog-inputs.service.ts` at `6e7cc9f`): its inputs,
 * secret inputs and a mapping's, each rendered in its `order` by its
 * template's bytecode against the globals, and an input read by a later one
 * through `inputs.<key>`.
 *
 * Not here: Liquid templates, which no destination Plovent ships uses, and
 * integration inputs, which need an integration store Plovent does not have.
 */

import { convertHogToJS, exec, HOG_EXTERNAL } from "@plovent/hog";
import type {
	GlobalsWithInputs,
	InvocationGlobals,
	RunnableFunction,
	Inputs,
	FunctionInput,
} from "./types.ts";

export const EXTEND_OBJECT_KEY = "$$_extend_object";

/** The VM's limit for one template, PostHog's `DEFAULT_TIMEOUT_MS`. */
const INPUT_TIMEOUT_MS = 5_000;

const isBytecode = (value: unknown): value is unknown[] =>
	Array.isArray(value) && (value[0] === "_h" || value[0] === "_H");

/** One input's compiled template, run: its strings rendered, in the value's own shape. */
export function formatHogInput(
	bytecode: unknown,
	globals: GlobalsWithInputs,
	key?: string,
): unknown {
	if (bytecode === null || bytecode === undefined) return bytecode;
	if (isBytecode(bytecode)) {
		const result = exec(bytecode, { globals, timeout: INPUT_TIMEOUT_MS, external: HOG_EXTERNAL });
		if (!result.finished) {
			// An uncaught Hog exception comes back unfinished, the error attached. Its text can
			// quote an argument, and an argument can be a secret: only a missing global is named.
			const message: string = result.error?.message ?? "";
			const detail = message.startsWith("Global variable not found") ? `: ${message}` : "";
			throw new Error(`Could not execute bytecode for input field: ${key}${detail}`);
		}
		return convertHogToJS(result.result);
	}
	if (Array.isArray(bytecode)) return bytecode.map((item) => formatHogInput(item, globals, key));
	if (typeof bytecode === "object") {
		let out: Record<string, unknown> = {};
		const record = bytecode as Record<string, unknown>;
		if (record[EXTEND_OBJECT_KEY]) {
			const extended = formatHogInput(record[EXTEND_OBJECT_KEY], globals, key);
			if (extended && typeof extended === "object")
				out = { ...(extended as Record<string, unknown>) };
		}
		for (const [subkey, value] of Object.entries(record)) {
			if (subkey === EXTEND_OBJECT_KEY) continue;
			out[subkey] = formatHogInput(value, globals, key ? `${key}.${subkey}` : subkey);
		}
		return out;
	}
	return bytecode;
}

function formatInput(input: FunctionInput, globals: GlobalsWithInputs, key: string): unknown {
	const templating = input.templating ?? "hog";
	if (templating === "liquid")
		throw new Error(`Liquid templating is not supported: input field ${key}`);
	if (templating === "hog" && input.bytecode) return formatHogInput(input.bytecode, globals, key);
	return input.value;
}

/**
 * The inputs, rendered against the globals: secret ones over plain ones, a
 * mapping's over both, in `order`.
 */
export function buildInputs(
	fn: Pick<RunnableFunction, "inputs" | "encrypted_inputs" | "inputs_schema">,
	globals: InvocationGlobals,
	additionalInputs?: Inputs,
): Record<string, unknown> {
	const withInputs: GlobalsWithInputs = { ...globals, inputs: {} };
	const inputs: Inputs = { ...fn.inputs, ...fn.encrypted_inputs, ...additionalInputs };
	const types = new Map(fn.inputs_schema.map((schema) => [schema.key, schema.type]));
	const ordered = Object.entries(inputs).sort(
		([, a], [, b]) => (a?.order ?? -1) - (b?.order ?? -1),
	);
	for (const [key, input] of ordered) {
		if (!input) continue;
		let value = formatInput(input, withInputs, key);
		// A boolean field's template that rendered a string.
		if (types.get(key) === "boolean" && typeof value === "string") {
			const lower = value.trim().toLowerCase();
			value = lower === "true" || lower === "1";
		}
		withInputs.inputs[key] = value;
	}
	return withInputs.inputs;
}

export function globalsWithInputs(
	fn: Pick<RunnableFunction, "inputs" | "encrypted_inputs" | "inputs_schema">,
	globals: InvocationGlobals,
	additionalInputs?: Inputs,
): GlobalsWithInputs {
	return { ...globals, inputs: buildInputs(fn, globals, additionalInputs) };
}
