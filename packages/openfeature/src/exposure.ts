/**
 * Exposures from flags another service evaluates, Cloudflare Flagship's or
 * any OpenFeature provider's, sent to plovent so its experiments can read them
 * (API.md §5.18, `external`).
 *
 * An evaluation is an exposure when its reason says a split chose the variant:
 * OpenFeature's `SPLIT`, which Flagship gives a percentage rollout. A default,
 * a disabled flag, an error or a plain targeting match exposes no one. Each
 * becomes a `$feature_flag_called` that plovent's experiment questions count:
 * the flag, the variant as `$feature_flag_response`, and the Rules v2
 * contract's `experiment_split` as the reason. The first exposure of a person
 * to a flag is the one that counts, so each is sent once per instance.
 */

import type { BaseHook, FlagValue } from "@openfeature/core";
import { CaptureClient, type CaptureEvent, type CaptureOptions } from "./capture.ts";

/** OpenFeature's reason for a variant a random split chose. */
export const SPLIT = "SPLIT";

/** One flag's evaluation, as an OpenFeature hook or the Flagship binding sees it. */
export interface Evaluation {
	flag: string;
	value: unknown;
	variant?: string | undefined;
	reason?: string | undefined;
	/** The evaluation context: OpenFeature's, or the binding's attributes. */
	context: Readonly<Record<string, unknown>>;
	/** What evaluated it: the provider's name, `Flagship Server Provider`, or `flagship-binding`. */
	provider?: string | undefined;
}

export interface ExposureOptions {
	/** The reasons that are exposures: OpenFeature's `SPLIT`, unless said. */
	reasons?: readonly string[];
	/** Only these flags' evaluations: every flag's, unless said. */
	flags?: readonly string[];
	/**
	 * Who was exposed: the context's `targetingKey`, else `userId`, unless said.
	 * It must be the distinct id the app's other events use, which is also
	 * what Flagship hashes into the split.
	 */
	distinctId?: (context: Readonly<Record<string, unknown>>) => string | undefined;
	/** More properties on each exposure: `$groups`, for an experiment on groups. */
	properties?: (evaluation: Evaluation) => Record<string, unknown>;
}

/** Where exposures go: a client already made, or what to make one with. */
export type Sending = { client: CaptureClient } | CaptureOptions;

const DISTINCT_ID_KEYS = ["targetingKey", "userId"] as const;

function contextDistinctId(context: Readonly<Record<string, unknown>>): string | undefined {
	for (const key of DISTINCT_ID_KEYS) {
		const id = context[key];
		if (typeof id === "string" && id !== "") return id;
		if (typeof id === "number" && Number.isFinite(id)) return String(id);
	}
	return undefined;
}

/** The `$feature_flag_called` an evaluation is, or null where no split chose its variant. */
export function exposureOf(
	evaluation: Evaluation,
	options: ExposureOptions = {},
): CaptureEvent | null {
	const { flag, value, variant, reason } = evaluation;
	if (!(options.reasons ?? [SPLIT]).includes(reason ?? "")) return null;
	if (options.flags && !options.flags.includes(flag)) return null;
	const distinctId = (options.distinctId ?? contextDistinctId)(evaluation.context);
	if (!distinctId) return null;
	// The variant's name; a string's or a boolean's value where a provider names none.
	const response =
		variant ?? (typeof value === "string" || typeof value === "boolean" ? String(value) : null);
	if (response === null) return null;
	return {
		event: "$feature_flag_called",
		distinct_id: distinctId,
		properties: {
			$feature_flag: flag,
			$feature_flag_response: response,
			[`$feature/${flag}`]: response,
			$feature_flag_reason: "experiment_split",
			$feature_flag_reason_code: "experiment_split",
			$feature_flag_openfeature_reason: reason,
			...(variant === undefined ? {} : { $feature_flag_variant: variant }),
			...(evaluation.provider === undefined ? {} : { $feature_flag_provider: evaluation.provider }),
			// A server's address is not the visitor's.
			$geoip_disable: true,
			...options.properties?.(evaluation),
		},
	};
}

/** How many exposures an instance remembers having sent, before it starts again. */
const REMEMBERED = 10_000;

/** Sends each exposure once per person, flag and variant: the first is the one that counts. */
export class Exposures {
	readonly #client: CaptureClient;
	readonly #options: ExposureOptions;
	readonly #sent = new Set<string>();

	constructor(sending: Sending, options: ExposureOptions = {}) {
		this.#client = "client" in sending ? sending.client : new CaptureClient(sending);
		this.#options = options;
	}

	record(evaluation: Evaluation): void {
		const exposure = exposureOf(evaluation, this.#options);
		if (!exposure) return;
		const key = [
			exposure.distinct_id,
			evaluation.flag,
			String(exposure.properties.$feature_flag_response),
		].join("\u0000");
		if (this.#sent.has(key)) return;
		if (this.#sent.size >= REMEMBERED) this.#sent.clear();
		this.#sent.add(key);
		this.#client.capture(exposure);
	}

	/** Sends what is waiting. */
	flush(): Promise<void> {
		return this.#client.flush();
	}
}

/**
 * A hook's stages return nothing, which both OpenFeature SDKs take: the
 * server's, whose hooks may be async, and the web's, whose may not.
 */
export type ExposureHook = BaseHook<FlagValue, Record<string, unknown>, void, void> & {
	/** Sends what is waiting: at shutdown, or where there is no `waitUntil`. */
	flush(): Promise<void>;
};

/**
 * An OpenFeature hook that sends plovent each evaluation a split decided, as
 * an exposure. Register it on the API, a client or a provider:
 * `OpenFeature.addHooks(exposureHook({ host, token }))`.
 */
export function exposureHook(options: Sending & ExposureOptions): ExposureHook {
	const exposures = new Exposures(options, options);
	return {
		after(hookContext, details) {
			exposures.record({
				flag: details.flagKey,
				value: details.value,
				variant: details.variant,
				reason: details.reason,
				context: hookContext.context,
				provider: hookContext.providerMetadata.name,
			});
		},
		flush: () => exposures.flush(),
	};
}
