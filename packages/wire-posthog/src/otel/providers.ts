/**
 * Which spans are AI spans, and which event each becomes.
 *
 * Ported from PostHog (MIT, (c) PostHog Inc.), commit
 * 5a40956369fb2eac8ff4c1569416c9c94715322f: rust/capture/src/otel/providers.rs.
 */

import type { KeyValue } from "./model.ts";

export interface SupportedProvider {
	/** Accept any span whose attribute key starts with one of these prefixes. */
	prefixes: readonly string[];
	/** Maps a span's attributes to a PostHog event type. */
	classify: (attrs: Record<string, unknown>) => string;
}

/** `classify` of `attrs[key]`, or `$ai_span` when it is missing or not a string. */
function classifyByKey(
	attrs: Record<string, unknown>,
	key: string,
	classify: (value: string) => string,
): string {
	const value = attrs[key];
	return typeof value === "string" ? classify(value) : "$ai_span";
}

/** The standard OTel GenAI `gen_ai.operation.name`, as a PostHog event type. */
function classifyGenAiOperation(op: string): string {
	switch (op) {
		case "chat":
			return "$ai_generation";
		case "embeddings":
			return "$ai_embedding";
		default:
			return "$ai_span";
	}
}

/** OpenAI-style semantic conventions (`gen_ai.*`). */
const GEN_AI: SupportedProvider = {
	prefixes: ["gen_ai."],
	classify: (attrs) => classifyByKey(attrs, "gen_ai.operation.name", classifyGenAiOperation),
};

/**
 * Vercel AI SDK (`ai.*`) and Eve (`eve.*`). Eve root turn spans can omit `ai.*`
 * attributes, so its namespace must be accepted by the same provider.
 */
const VERCEL_AI: SupportedProvider = {
	prefixes: ["ai.", "eve."],
	classify: (attrs) => {
		const opId = attrs["ai.operationId"];
		if (typeof opId === "string") {
			if (opId.endsWith(".doGenerate") || opId.endsWith(".doStream")) return "$ai_generation";
			if (opId === "ai.embed.doEmbed" || opId === "ai.embedMany.doEmbed") return "$ai_embedding";
			return "$ai_span";
		}
		// AI SDK 7's gen_ai-native integration emits standard gen_ai.* semconv plus
		// supplemental ai.usage.* details, but no ai.operationId. Those ai.* keys make
		// this provider match first, so classify by the standard operation name
		// instead of defaulting the span to $ai_span.
		return classifyByKey(attrs, "gen_ai.operation.name", classifyGenAiOperation);
	},
};

/**
 * Traceloop OpenLLMetry SDK (`traceloop.*`). The classifier key
 * (`llm.request.type`) doesn't share the `traceloop.` prefix, so both prefixes
 * are needed to catch all Traceloop spans.
 */
const TRACELOOP: SupportedProvider = {
	prefixes: ["traceloop.", "llm.request.type"],
	classify: (attrs) =>
		classifyByKey(attrs, "llm.request.type", (requestType) => {
			switch (requestType) {
				case "chat":
				case "completion":
					return "$ai_generation";
				case "embedding":
				case "embeddings":
					return "$ai_embedding";
				default:
					return "$ai_span";
			}
		}),
};

/** Pydantic AI SDK (`pydantic_ai.*`). All its spans default to `$ai_span`. */
const PYDANTIC_AI: SupportedProvider = {
	prefixes: ["pydantic_ai."],
	classify: () => "$ai_span",
};

/**
 * Matched in order, first prefix match wins, so the specific come before the
 * generic: Vercel AI spans carry `gen_ai.*` attributes too, and GEN_AI would
 * match them without being able to classify them.
 */
export const SUPPORTED_PROVIDERS: readonly SupportedProvider[] = [
	// 1. Framework-specific — dedicated SDKs with their own attribute namespaces
	VERCEL_AI,
	PYDANTIC_AI,
	// 2. Spec variations — alternative telemetry standards with distinct classification keys
	TRACELOOP,
	// 3. Generic catch-all — standard OpenTelemetry semantic conventions (gen_ai.*)
	GEN_AI,
];

/** The provider a span's raw attributes match, by key prefix, or null: not an AI span. */
export function getProviderRaw(attrs: readonly KeyValue[]): SupportedProvider | null {
	return (
		SUPPORTED_PROVIDERS.find((provider) =>
			attrs.some((kv) => provider.prefixes.some((prefix) => kv.key.startsWith(prefix))),
		) ?? null
	);
}
