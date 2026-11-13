/**
 * Cloudflare Flagship's Workers binding, its evaluations sent to Plovent as
 * exposures. A binding's calls do not go through OpenFeature, so its hooks
 * never see them; this wraps the binding instead:
 *
 * ```ts
 * const flags = withExposures(env.FLAGS, { host, token, waitUntil: ctx.waitUntil.bind(ctx) });
 * const checkout = await flags.getStringValue("checkout", "control", { targetingKey: user.id });
 * ```
 *
 * The value methods, `getValue` and the typed `get*Value`, ask the binding
 * for details, which carry the reason and the variant, and answer the value
 * alone, as the binding would. `get()`, which the binding deprecates for
 * `getValue`, gives no details, so its evaluations are not recorded.
 */

import { Exposures, type ExposureOptions, type Sending } from "./exposure.ts";

/** What the binding calls a provider in each exposure. */
export const BINDING_PROVIDER = "flagship-binding";

export function withExposures(binding: Flagship, options: Sending & ExposureOptions): Flagship {
	const exposures = new Exposures(options, options);
	const recorded = async <T>(
		details: Promise<FlagshipEvaluationDetails<T>>,
		context: FlagshipEvaluationContext | undefined,
	): Promise<FlagshipEvaluationDetails<T>> => {
		const got = await details;
		exposures.record({
			flag: got.flagKey,
			value: got.value,
			variant: got.variant,
			reason: got.reason,
			context: context ?? {},
			provider: BINDING_PROVIDER,
		});
		return got;
	};
	return {
		// oxlint-disable-next-line typescript/no-deprecated -- the binding's own deprecated call, passed through as it is (see above)
		get: (flagKey, defaultValue, context) => binding.get(flagKey, defaultValue, context),
		getDetails: (flagKey, defaultValue, context) =>
			recorded(binding.getDetails(flagKey, defaultValue, context), context),
		getValue: async (flagKey, defaultValue, context) =>
			(await recorded(binding.getDetails(flagKey, defaultValue, context), context)).value,
		getBooleanDetails: (flagKey, defaultValue, context) =>
			recorded(binding.getBooleanDetails(flagKey, defaultValue, context), context),
		getStringDetails: (flagKey, defaultValue, context) =>
			recorded(binding.getStringDetails(flagKey, defaultValue, context), context),
		getNumberDetails: (flagKey, defaultValue, context) =>
			recorded(binding.getNumberDetails(flagKey, defaultValue, context), context),
		getObjectDetails: <T extends object>(
			flagKey: string,
			defaultValue: T,
			context?: FlagshipEvaluationContext,
		) => recorded(binding.getObjectDetails(flagKey, defaultValue, context), context),
		getBooleanValue: async (flagKey, defaultValue, context) =>
			(await recorded(binding.getBooleanDetails(flagKey, defaultValue, context), context)).value,
		getStringValue: async (flagKey, defaultValue, context) =>
			(await recorded(binding.getStringDetails(flagKey, defaultValue, context), context)).value,
		getNumberValue: async (flagKey, defaultValue, context) =>
			(await recorded(binding.getNumberDetails(flagKey, defaultValue, context), context)).value,
		getObjectValue: async <T extends object>(
			flagKey: string,
			defaultValue: T,
			context?: FlagshipEvaluationContext,
		) => (await recorded(binding.getObjectDetails(flagKey, defaultValue, context), context)).value,
	};
}
