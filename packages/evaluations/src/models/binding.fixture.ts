/**
 * The deployment's `AI` binding, as the Workers AI, Clef and AI Gateway
 * tests stand it in: `run` answers from a list, in turn, and records what it
 * was asked — the model, the inputs, and the options (the gateway, where the
 * transport names one). An `Error` in the list is thrown as the binding
 * throws its `InferenceUpstreamError`.
 */

import type { AiBinding, ModelTransport } from "./types.ts";

export interface BindingCall {
	model: string;
	inputs: Record<string, unknown>;
	options: unknown;
}

/** A transport with a fake `AI` binding answering `answers` in turn; `calls` holds what it was asked. */
export function bindingTransport(
	answers: readonly unknown[],
	extra: Omit<ModelTransport, "fetch" | "ai"> = {},
): { transport: ModelTransport; calls: BindingCall[] } {
	const calls: BindingCall[] = [];
	const queue = [...answers];
	const ai: AiBinding = {
		run(model, inputs, options) {
			calls.push({ model, inputs, options });
			if (queue.length === 0) return Promise.reject(new Error(`No answer left for ${model}`));
			const answer = queue.shift();
			return answer instanceof Error ? Promise.reject(answer) : Promise.resolve(answer);
		},
	};
	const transport: ModelTransport = {
		...extra,
		ai,
		fetch: () => Promise.reject(new Error("A binding call made a fetch")),
	};
	return { transport, calls };
}

/** The error the binding throws for a failed call: workerd's message, `"{code}: {description}"`. */
export function inferenceError(code: number, description: string): Error {
	const error = new Error(`${code}: ${description}`);
	error.name = "InferenceUpstreamError";
	return error;
}

/** The binding option a call carries through AI Gateway `evals`, logs off. */
export const GATEWAY_OPTION = { gateway: { id: "evals", collectLog: false } };
