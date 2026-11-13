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
 *
 * The binding is typed here by the methods the wrapper calls
 * (`FlagshipBinding`), not by the Workers runtime's own `Flagship`: this
 * package's declarations then name nothing a site without the runtime's
 * types lacks, as one that uses the hook from Node or Bun is. `env.FLAGS` is
 * one, and what comes back is typed as what was given.
 */

import { Exposures, type ExposureOptions, type Sending } from "./exposure.ts";

/** What the binding calls a provider in each exposure. */
export const BINDING_PROVIDER = "flagship-binding";

/** A value of an evaluation context, as Flagship takes one. */
export type FlagshipContextValue =
	| string
	| number
	| boolean
	| null
	| FlagshipContextValue[]
	| { [key: string]: FlagshipContextValue };

/** Who a flag is evaluated for: Flagship's evaluation context. */
export type FlagshipContext = Record<string, FlagshipContextValue>;

/** What the binding answers a `get*Details` call with. */
export interface FlagshipDetails<T> {
	flagKey: string;
	value: T;
	variant?: string | undefined;
	reason?: string | undefined;
	errorCode?: string | undefined;
	errorMessage?: string | undefined;
}

/** What `getValue` and `getDetails` take a default of. */
type FlagshipDefault = boolean | string | number | Record<string, unknown> | unknown[];

/**
 * Cloudflare Flagship's Workers binding, by the methods the wrapper calls
 * (workerd's `Flagship`, as `@cloudflare/workers-types` 5.20261104.1 declares
 * it). A Worker's `env.FLAGS` is one.
 */
export interface FlagshipBinding {
	/** The binding deprecates it for `getValue`. */
	get(flagKey: string, defaultValue?: unknown, context?: FlagshipContext): Promise<unknown>;
	getValue<T extends FlagshipDefault>(
		flagKey: string,
		defaultValue: T,
		context?: FlagshipContext,
	): Promise<unknown>;
	getDetails<T extends FlagshipDefault>(
		flagKey: string,
		defaultValue: T,
		context?: FlagshipContext,
	): Promise<FlagshipDetails<unknown>>;
	getBooleanValue(
		flagKey: string,
		defaultValue: boolean,
		context?: FlagshipContext,
	): Promise<boolean>;
	getStringValue(flagKey: string, defaultValue: string, context?: FlagshipContext): Promise<string>;
	getNumberValue(flagKey: string, defaultValue: number, context?: FlagshipContext): Promise<number>;
	getObjectValue<T extends object>(
		flagKey: string,
		defaultValue: T,
		context?: FlagshipContext,
	): Promise<T>;
	getBooleanDetails(
		flagKey: string,
		defaultValue: boolean,
		context?: FlagshipContext,
	): Promise<FlagshipDetails<boolean>>;
	getStringDetails(
		flagKey: string,
		defaultValue: string,
		context?: FlagshipContext,
	): Promise<FlagshipDetails<string>>;
	getNumberDetails(
		flagKey: string,
		defaultValue: number,
		context?: FlagshipContext,
	): Promise<FlagshipDetails<number>>;
	getObjectDetails<T extends object>(
		flagKey: string,
		defaultValue: T,
		context?: FlagshipContext,
	): Promise<FlagshipDetails<T>>;
}

/**
 * What a binding has beyond the methods wrapped, as a runtime newer than
 * this package may give it: each asked of the binding itself, unrecorded.
 */
function others(binding: object, wrapped: object): object {
	const own = binding as Record<string, unknown>;
	const out = {};
	try {
		for (
			let at: object | null = binding;
			at !== null && at !== Object.prototype;
			at = Object.getPrototypeOf(at) as object | null
		) {
			for (const key of Object.getOwnPropertyNames(at)) {
				if (key === "constructor" || key in wrapped || key in out) continue;
				Object.defineProperty(out, key, {
					enumerable: true,
					get: () => {
						const value = own[key];
						return typeof value === "function"
							? (...args: unknown[]) => (own[key] as (...given: unknown[]) => unknown)(...args)
							: value;
					},
				});
			}
		}
	} catch {
		// A binding whose members cannot be listed has the wrapped ones.
	}
	return out;
}

export function withExposures<B extends FlagshipBinding>(
	binding: B,
	options: Sending & ExposureOptions,
): B {
	const exposures = new Exposures(options, options);
	const recorded = async <T>(
		details: Promise<FlagshipDetails<T>>,
		context: FlagshipContext | undefined,
	): Promise<FlagshipDetails<T>> => {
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
	const wrapped: FlagshipBinding = {
		// The binding's own deprecated call, passed through as it is (see above).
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
			context?: FlagshipContext,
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
			context?: FlagshipContext,
		) => (await recorded(binding.getObjectDetails(flagKey, defaultValue, context), context)).value,
	};
	// Typed as what was given: these methods are the binding's own, each answering as it does.
	return Object.assign(others(binding, wrapped), wrapped) as B;
}
