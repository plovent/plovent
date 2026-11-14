/**
 * `@plovent/vite/variants`: a flag's variant as the page was rendered with
 * it, read from one snapshot, and its exposure reported where it is shown.
 * Framework-free: `@plovent/vite/react` builds on it, and `@plovent/astro`'s
 * `Astro.locals.plovent` and `<Exposure>` read it.
 *
 * The snapshot is what the site's server evaluated for the request, the
 * bootstrap `@plovent/worker` writes into the page's head as
 * `window.__PLOVENT_BOOTSTRAP__` (`FlagsBootstrap`): the server renders with
 * it, the browser hydrates with the same, and nothing evaluates a flag again
 * on the way, so what was rendered is what hydrates. A flag the snapshot has
 * no value for (a first visit the server could not decide, a flag it left to
 * the browser) gives no variant: the page shows its default, and no exposure
 * is reported, the visitor not having been shown a variant.
 *
 * Types: `plovent types` writes the project's flags and their variants into
 * `PloventFlags` (a declaration file in the site), and from then on a key
 * that is not a flag, or a variant a flag cannot give, fails the site's type
 * check. A key must be a string literal, written where it is read, so the
 * code-reference manifest names every flag a site reads: a `string`, a union
 * of keys or a template is refused by the type checker, and a constant by
 * `@plovent/vite/lint`'s `literal-flag-key`.
 */

import type { PostHog } from "@plovent/browser";
import type { FeatureFlags, FlagRecord, FlagsBootstrap, JsonType } from "@plovent/browser/flags";

/**
 * What the site's server evaluated for the request, as `@plovent/worker`
 * writes it into the page: the visitor, their flags, and what was decided of
 * consent. The one snapshot a page renders and hydrates with.
 */
export type PloventSnapshot = FlagsBootstrap;

/**
 * The project's flags by key, each with the variants it can give: empty
 * until `plovent types` writes the project's into a declaration file of the
 * site's, which adds to this interface.
 */
export interface PloventFlags {}

type Registered = Extract<keyof PloventFlags, string>;

/** A flag's key: one of the project's, once `plovent types` has written them; any string before. */
export type FlagKey = [Registered] extends [never] ? string : Registered;

/** The variants a flag can give: the experiment's variant keys, its string values, or `true` and `false`. */
export type VariantOf<K extends string> = K extends Registered ? PloventFlags[K] : string | boolean;

/** What a key that is not a single string literal is told. */
export type NotLiteral =
	"Plovent: write the flag's key as a string literal where it is read, so the code-reference manifest names it";

type IsUnion<T, All = T> = T extends unknown ? ([All] extends [T] ? false : true) : never;

/**
 * `K` itself where it is one string literal; else `NotLiteral`, which no key
 * is: `string`, a template (`` `cta-${string}` ``) and a union of keys are
 * refused. Taken as `key: K & LiteralKey<K>`.
 */
export type LiteralKey<K extends string> =
	Record<never, never> extends Record<K, true>
		? NotLiteral
		: true extends IsUnion<K>
			? NotLiteral
			: K;

/** A flag's variant, as the page was rendered with it. */
export interface VariantResult<V = string | boolean> {
	/**
	 * The variant shown: the experiment's variant key where an experiment
	 * split the visitor (its control for a bot), else the flag's value where
	 * it is a string or a boolean, else `true` (a number or an object, which
	 * is the payload). Undefined where the snapshot has no value for the flag:
	 * the page shows its default.
	 */
	readonly variant: V | undefined;
	/** The variant's payload: a number or an object the flag gives, or a Rules v1 flag's own. */
	readonly payload: JsonType | undefined;
}

const NO_VARIANT: VariantResult<never> = Object.freeze({ variant: undefined, payload: undefined });

const isObject = (value: unknown): value is Record<string, unknown> =>
	typeof value === "object" && value !== null && !Array.isArray(value);

/**
 * A flag's record in the snapshot: its `/flags` v3 record, or its value
 * alone where the snapshot gives values (`featureFlags`). Undefined where it
 * has none, or it failed.
 */
export function recordOf(
	snapshot: PloventSnapshot | null | undefined,
	key: string,
): FlagRecord | undefined {
	if (!snapshot) return undefined;
	const flags = snapshot.response?.flags;
	if (flags && Object.hasOwn(flags, key)) {
		const record = flags[key];
		return record && record.failed !== true ? record : undefined;
	}
	const values = snapshot.featureFlags;
	if (values && Object.hasOwn(values, key)) {
		const value = values[key];
		return value === undefined ? undefined : { key, value };
	}
	return undefined;
}

/** A record's variant and payload, as `VariantResult` says; the payload as `@plovent/browser` reads it. */
export function variantOfRecord(record: FlagRecord | undefined): VariantResult {
	if (!record || record.value === null || record.value === undefined) return NO_VARIANT;
	const value = record.value;
	const key = record.metadata?.variant_key;
	const variant =
		typeof key === "string" && key !== ""
			? key
			: typeof value === "string" || typeof value === "boolean"
				? value
				: true;
	const own = record.metadata?.payload;
	const payload =
		own !== undefined && own !== null
			? own
			: typeof value === "number" || isObject(value)
				? (value as JsonType)
				: undefined;
	return { variant, payload };
}

/** A flag's variant in the snapshot. */
export function variantOf<K extends string>(
	snapshot: PloventSnapshot | null | undefined,
	key: K,
): VariantResult<VariantOf<K>> {
	return variantOfRecord(recordOf(snapshot, key)) as VariantResult<VariantOf<K>>;
}

/** Where a loader finds the snapshot: its router context's `plovent`, as `ploventContext` leaves it. */
export interface WithPloventContext {
	readonly context: { readonly plovent?: PloventSnapshot | null | undefined };
}

/**
 * A flag's variant in a loader, from the snapshot its route's context has
 * (`ploventContext` in the root route's `beforeLoad`), or from a snapshot
 * given as it is. The same on the server and in the browser: the snapshot
 * is the page's, dehydrated with it.
 *
 * ```ts
 * loader: (ctx) => ({ hero: getVariant(ctx, "hero-test").variant }),
 * ```
 */
export function getVariant<const K extends FlagKey>(
	from: WithPloventContext | PloventSnapshot | null | undefined,
	key: K & LiteralKey<K>,
): VariantResult<VariantOf<K>> {
	const snapshot =
		from && "context" in from && isObject(from.context)
			? (from as WithPloventContext).context.plovent
			: (from as PloventSnapshot | null | undefined);
	return variantOf(snapshot, key);
}

/**
 * What the site's own server puts in a request's context
 * (`@plovent/vite/tanstack-start`'s `ploventRequest`, as `serverContext.plovent`):
 * the request's snapshot, evaluated once, the first time a render asks.
 */
export interface PloventRequestContext {
	snapshot(): Promise<PloventSnapshot | undefined>;
}

/** The browser client as exposure uses it: the page's, from `virtual:plovent/client`, or the site's own. */
export type ExposureClient = Pick<PostHog, "capture" | "getExtension">;

export interface ExposureOptions {
	/** The client to report with. Default: the page's (`virtual:plovent/client`), where the plugin starts one. */
	readonly client?: ExposureClient | Promise<ExposureClient | undefined> | undefined;
	/** A preview of a variant, not a visitor's assignment: nothing is reported. */
	readonly preview?: boolean | undefined;
}

/** The query parameter a preview link carries (the internal plan's A5): its views are no exposure. */
export const PREVIEW_PARAMETER = "__plovent_preview";

/** How long an exposure waits for the browser's flags before reporting from the snapshot alone. */
const FLAGS_WAIT_MS = 3000;

/** What the page has of the browser, where it runs in one: read without the DOM's types. */
interface PageGlobals {
	readonly document?: {
		readonly prerendering?: boolean;
		addEventListener(type: string, listener: () => void, options?: { once?: boolean }): void;
	};
	readonly navigator?: { readonly webdriver?: boolean };
	readonly location?: { readonly search?: string };
}

const page = (): PageGlobals => globalThis as unknown as PageGlobals;

/** Exposures reported from this page: each flag and variant once, however many components show it. */
const reported = new Set<string>();

/** A value as text, for telling one reported value from another, as `@plovent/browser` keys them. */
const valueKey = (value: unknown): string =>
	isObject(value) || Array.isArray(value) ? JSON.stringify(value) : String(value);

/** The page's client, where the plugin starts one: undefined on a server, and where capture is off. */
export async function pageClient(): Promise<ExposureClient | undefined> {
	try {
		const module = await import("virtual:plovent/client");
		return await module.plovent;
	} catch {
		return undefined;
	}
}

/** Whether the page is one whose views are no exposure: a preview, or an automated browser's. */
function noExposure(options: ExposureOptions): boolean {
	if (options.preview) return true;
	const globals = page();
	if (globals.navigator?.webdriver === true) return true;
	try {
		return new URLSearchParams(globals.location?.search ?? "").has(PREVIEW_PARAMETER);
	} catch {
		return false;
	}
}

/**
 * The visitor was shown `record`'s variant of `key`: its exposure,
 * `$feature_flag_called`, reported once the page is shown (a page
 * prerendered by Speculation Rules waits until it is), in the browser only.
 * Not for a bot shown the control (`bot_control`), an automated browser, or a
 * preview. Through the browser's flags, which report each flag and value
 * once a visitor with the reason and experiment the deployment gave, where
 * they hold the same value; else, as where its flags changed since the page
 * was rendered, as the snapshot has it, so what is counted is what was shown.
 */
export function exposeVariant(
	key: string,
	record: FlagRecord,
	options: ExposureOptions = {},
): void {
	const globals = page();
	if (!globals.document) return;
	if (record.value === null || record.value === undefined) return;
	if (record.reason?.code === "bot_control" || noExposure(options)) return;
	const once = `${key}\u0000${valueKey(record.value)}`;
	if (reported.has(once)) return;
	reported.add(once);
	const report = () => {
		void reportExposure(key, record, options).catch(() => {
			reported.delete(once);
		});
	};
	if (globals.document.prerendering === true) {
		globals.document.addEventListener("prerenderingchange", report, { once: true });
	} else {
		report();
	}
}

async function reportExposure(key: string, record: FlagRecord, options: ExposureOptions) {
	const client = await (options.client ?? pageClient());
	if (!client) throw new Error("no client");
	const flags = client.getExtension<FeatureFlags>("featureFlags");
	if (flags) {
		await flagsLoaded(flags, FLAGS_WAIT_MS);
		const held = flags.getFeatureFlag(key, { sendEvent: false });
		if (held && valueKey(held.value) === valueKey(record.value)) {
			flags.getFeatureFlag(key);
			return;
		}
	}
	client.capture("$feature_flag_called", calledProperties(key, record));
}

/** Once the browser's flags have loaded, or `ms` have passed. */
function flagsLoaded(flags: FeatureFlags, ms: number): Promise<void> {
	if (flags.hasLoadedFlags) return Promise.resolve();
	return new Promise((resolve) => {
		let done = false;
		let subscription: { dispose(): void } | undefined;
		const finish = () => {
			if (done) return;
			done = true;
			clearTimeout(timer);
			subscription?.dispose();
			resolve();
		};
		const timer = setTimeout(finish, ms);
		subscription = flags.onFeatureFlags(finish);
		if (done) subscription.dispose();
	});
}

/**
 * `$feature_flag_called` as the snapshot has the flag: what `@plovent/browser`
 * sends for a read (`feature-flags.ts`, `_captureFeatureFlagCalled`), from the
 * record the page was rendered with.
 */
export function calledProperties(key: string, record: FlagRecord): Record<string, unknown> {
	const value = record.value;
	const { payload } = variantOfRecord(record);
	const properties: Record<string, unknown> = {
		$feature_flag: key,
		$feature_flag_response:
			value === null
				? false
				: typeof value === "boolean" || (typeof value === "string" && value !== "")
					? value
					: true,
		$feature_flag_payload: payload ?? null,
		$feature_flag_bootstrapped_response: value,
		$used_bootstrap_value: true,
	};
	const add = (name: string, given: unknown) => {
		if (given !== undefined && given !== null && given !== "") {
			properties[`$feature_flag_${name}`] = given;
		}
	};
	const { metadata, reason } = record;
	add("has_experiment", metadata?.has_experiment);
	add("version", metadata?.version);
	add("reason", reason?.description ?? reason?.code);
	add("reason_code", reason?.code);
	add("id", metadata?.id || undefined);
	add("config_version", metadata?.config_version);
	if (metadata?.config_version === 2) {
		add("rule_id", metadata.rule_id);
		add("rule_type", metadata.rule_type);
		add("holdout_id", metadata.holdout_id);
	}
	add("experiment_id", metadata?.experiment_id);
	add("variant", metadata?.variant_key);
	return properties;
}

/** For tests: forget what this page reported. */
export function forgetExposures(): void {
	reported.clear();
}
