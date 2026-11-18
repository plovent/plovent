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
import type {
	FeatureFlags,
	FlagRecord,
	FlagsBootstrap,
	FlagValue,
	JsonType,
} from "@plovent/browser/flags";

/**
 * What the site's server evaluated for the request, as `@plovent/worker`
 * writes it into the page: the visitor, their flags, and what was decided of
 * consent. The visitor's own: what their browser's client starts with, and
 * what an exposure of a variant they were shown reports.
 */
export type PloventSnapshot = FlagsBootstrap;

/**
 * A variant a page shows: its key, its value, a Rules v1 flag's payload, and
 * whether it is its experiment's control (`true` only, as `@plovent/worker`
 * decides it from the feed), which a navigation in the browser goes on
 * showing a visitor in no arm of the experiment, as the server did.
 */
export interface PloventViewVariant {
	readonly variant?: string | undefined;
	readonly value: FlagValue;
	readonly payload?: JsonType | undefined;
	readonly control?: true | undefined;
	/** A router's, shown only where a route decided (API.md §5.62): a slot it names is its. */
	readonly router?: true | undefined;
}

/**
 * What a page renders its flags from, and hydrates with (`@plovent/worker`'s
 * `PageView`): the experiments it shows, by flag key, the same for anyone
 * shown its variants, every running experiment at the visitor's variant or
 * its control. Nothing of the visitor's: no distinct id, no consent, no
 * reason, no flag that is no experiment's, nothing read of the request; so
 * the site's server renders from it a page `@plovent/worker` may keep and
 * serve the next visitor shown the same variants, and the browser hydrates
 * with the same, dehydrated with the page. The visitor's own snapshot is
 * their head's (`window.__PLOVENT_BOOTSTRAP__`), written for each request,
 * which their exposures report.
 *
 * `flags` holds flags that are no experiment's which a page asked to render
 * on its server (`ploventContext`'s `flags`): the visitor's own values,
 * read from their snapshot, which makes the page theirs, never kept.
 */
export interface PloventView {
	readonly experiments: Readonly<Record<string, PloventViewVariant>>;
	readonly flags?: Readonly<Record<string, PloventViewVariant>> | undefined;
	/**
	 * The visitor's snapshot the view was made from, where it was made in the
	 * browser (a navigation's, from the browser's flags): what its exposures
	 * report. Never on a server's view, whose exposures report the page's
	 * head (`headSnapshot`), and never dehydrated.
	 */
	readonly own?: PloventSnapshot | undefined;
}

/** What a page renders with: its view, or a snapshot (an island handed one, or the browser's flags at a navigation). */
export type PloventSource = PloventView | PloventSnapshot;

/** Whether `source` is a page's view rather than a visitor's snapshot. */
export const isView = (source: PloventSource | null | undefined): source is PloventView =>
	typeof source === "object" &&
	source !== null &&
	typeof (source as { experiments?: unknown }).experiments === "object" &&
	(source as { experiments?: unknown }).experiments !== null;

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
 * A flag's record in a snapshot: its `/flags` v3 record, or its value
 * alone where the snapshot gives values (`featureFlags`); in a page's view,
 * the variant it shows, as a record of no one's (no reason). Undefined
 * where it has none, or it failed.
 */
export function recordOf(
	source: PloventSource | null | undefined,
	key: string,
): FlagRecord | undefined {
	if (!source) return undefined;
	if (isView(source)) {
		const shown = Object.hasOwn(source.experiments, key)
			? source.experiments[key]
			: source.flags && Object.hasOwn(source.flags, key)
				? source.flags[key]
				: undefined;
		if (!shown || shown.value === undefined) return undefined;
		const metadata = {
			...(shown.variant ? { variant_key: shown.variant } : {}),
			...(shown.payload === undefined ? {} : { payload: shown.payload }),
		};
		return { key, value: shown.value, metadata } as FlagRecord;
	}
	const snapshot = source;
	// A preview link's variant, as the page shows it (A5): over whatever the visitor's own is.
	const previewed = snapshot.preview?.[key];
	if (previewed) return previewed;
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

/** A flag's variant in a page's view, or a snapshot. */
export function variantOf<K extends string>(
	source: PloventSource | null | undefined,
	key: K,
): VariantResult<VariantOf<K>> {
	return variantOfRecord(recordOf(source, key)) as VariantResult<VariantOf<K>>;
}

/**
 * A page's view from a visitor's snapshot: the experiments that split them,
 * at their variant (a record with a variant key), and nothing else of
 * theirs. What a page renders from where `@plovent/worker` gave it none
 * (its flags asked of `/flags`, when the page is never kept), and what a
 * navigation renders from in the browser.
 */
export function viewOf(snapshot: PloventSnapshot | null | undefined): PloventView | undefined {
	const flags = snapshot?.response?.flags;
	if (!flags) return undefined;
	const experiments: Record<string, PloventViewVariant> = {};
	for (const [key, record] of Object.entries(flags)) {
		const variant = record.metadata?.variant_key;
		if (record.failed === true || typeof variant !== "string" || variant === "") continue;
		const payload = record.metadata?.payload;
		experiments[key] = {
			variant,
			value: record.value,
			...(payload === undefined || payload === null ? {} : { payload }),
		};
	}
	return { experiments };
}

/** Where a loader finds the page's view: its router context's `plovent`, as `ploventContext` leaves it. */
export interface WithPloventContext {
	readonly context: { readonly plovent?: PloventSource | null | undefined };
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
	from: WithPloventContext | PloventSource | null | undefined,
	key: K & LiteralKey<K>,
): VariantResult<VariantOf<K>> {
	const source =
		from && "context" in from && isObject(from.context)
			? (from as WithPloventContext).context.plovent
			: (from as PloventSource | null | undefined);
	return variantOf(source, key);
}

/**
 * What the site's own server puts in a request's context
 * (`@plovent/vite/tanstack-start`'s `ploventRequest`, as `serverContext.plovent`):
 * the page's view, which a page that may be kept renders from, and the
 * visitor's snapshot, which makes the page theirs (`@plovent/worker` keeps
 * none whose render read it); each had once, the first time a render asks.
 */
export interface PloventRequestContext {
	view(): Promise<PloventView | undefined>;
	snapshot(): Promise<PloventSnapshot | undefined>;
}

/** The browser client as exposure uses it: the page's, from `virtual:plovent/client`, or the site's own. */
export type ExposureClient = Pick<PostHog, "capture" | "getExtension">;

export interface ExposureOptions {
	/** The client to report with. Default: the page's (`virtual:plovent/client`), where the plugin starts one. */
	readonly client?: ExposureClient | Promise<ExposureClient | undefined> | undefined;
	/** A preview of a variant, not a visitor's assignment: nothing is reported. */
	readonly preview?: boolean | undefined;
	/** The version of the flags feed that decided the variant (the snapshot's `feedVersion`), which the exposure names. */
	readonly feedVersion?: string | undefined;
	/** The slot the variant was shown in (`$slot`): a slot experiment's. */
	readonly slot?: string | undefined;
	/** The hash of the slot variant's value as shown (`$slot_spec_hash`): what was rendered. */
	readonly slotSpecHash?: string | undefined;
}

/** The query parameter a preview link carries (the internal plan's A5): its views are no exposure. */
export const PREVIEW_PARAMETER = "__plovent_preview";

/**
 * The property an exposure names the feed that decided it by:
 * `@plovent/browser/flags`' `FEED_VERSION_PROPERTY`, written here rather
 * than imported, so the page's code holds none of the flags' entry.
 */
export const FEED_VERSION_PROPERTY = "$feature_flag_feed_version";

/** Where the page's head leaves the visitor's snapshot: `window.__PLOVENT_BOOTSTRAP__`. */
const BOOTSTRAP_GLOBAL = "__PLOVENT_BOOTSTRAP__";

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

/** Exposures reported from this page: each flag, variant and feed once, however many components show it. */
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

/**
 * The visitor's own snapshot, as the page's head left it for the browser's
 * client (`window.__PLOVENT_BOOTSTRAP__`), written for each request, a page
 * served from `@plovent/worker`'s variant cache too. Undefined on a server,
 * and where the page has none.
 */
export function headSnapshot(): PloventSnapshot | undefined {
	if (!page().document) return undefined;
	const value = (globalThis as Record<string, unknown>)[BOOTSTRAP_GLOBAL];
	return isObject(value) ? (value as PloventSnapshot) : undefined;
}

/** A flag's decision for the visitor shown it, as an exposure reports it: their record, and the feed that decided it. */
export interface Exposed {
	readonly record: FlagRecord;
	readonly feedVersion?: string | undefined;
}

/**
 * What an exposure of `key` reports where the page shows it from `source`:
 * the visitor's own decision. A snapshot's own record (an island handed
 * one, the browser's flags at a navigation). For a page's view, which is
 * anyone's shown its variants, the record of the visitor's own snapshot in
 * the page's head, where it decided the variant shown: a visitor shown an
 * experiment's control's page who is not in the experiment (a rollout's
 * miss, a holdout, a flag left to the browser) has none, and is not
 * counted. Undefined where nothing is to be reported.
 */
export function exposureOf(
	source: PloventSource | null | undefined,
	key: string,
): Exposed | undefined {
	if (!source) return undefined;
	if (!isView(source)) {
		const record = recordOf(source, key);
		if (!record) return undefined;
		return { record, ...(source.feedVersion ? { feedVersion: source.feedVersion } : {}) };
	}
	const shown = variantOfRecord(recordOf(source, key)).variant;
	if (shown === undefined) return undefined;
	const own = source.own ?? headSnapshot();
	const record = recordOf(own, key);
	// Compared as text: a branch's name, as `<Exposure>` carries it, is the variant's.
	if (!record || String(variantOfRecord(record).variant) !== String(shown)) return undefined;
	return { record, ...(own?.feedVersion ? { feedVersion: own.feedVersion } : {}) };
}

/**
 * Whether the page is one whose views are no exposure: a preview (said so,
 * a preview link's, or a page whose head shows a preview's flags), or an
 * automated browser's.
 */
function noExposure(options: ExposureOptions): boolean {
	if (options.preview) return true;
	const globals = page();
	if (globals.navigator?.webdriver === true) return true;
	const previewed = headSnapshot()?.preview;
	if (isObject(previewed) && Object.keys(previewed).length > 0) return true;
	try {
		return new URLSearchParams(globals.location?.search ?? "").has(PREVIEW_PARAMETER);
	} catch {
		return false;
	}
}

/**
 * The visitor was shown `record`'s variant of `key`: its exposure,
 * `$feature_flag_called`, reported once the page is shown (a page
 * prerendered by Speculation Rules waits until it is; one only prefetched
 * runs nothing until it is opened), in the browser only, from `record`, the
 * decision the visitor's snapshot holds, naming the feed that decided it
 * (`feedVersion`, as `$feature_flag_feed_version`). Not for a bot shown the
 * control (`bot_control`), a preview's flag or page, or an automated
 * browser. Through the browser's flags (`reportShown`), which count it with
 * their own reads' reports: once a visitor, flag, value and feed version a
 * day, so a variant rendered on the server and read again in the browser is
 * one exposure. A client without them reports it once a page.
 */
export function exposeVariant(
	key: string,
	record: FlagRecord,
	options: ExposureOptions = {},
): void {
	const globals = page();
	if (!globals.document) return;
	if (record.value === null || record.value === undefined) return;
	const code = record.reason?.code;
	if (code === "bot_control" || code === "preview" || noExposure(options)) return;
	const once = `${key}\u0000${valueKey(record.value)}\u0000${options.feedVersion ?? ""}`;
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

/**
 * What an exposure of a variant rendered on the site's server adds to the
 * flag's own report: the snapshot's value as the bootstrap's, the feed that
 * decided it, and for a slot's variant the slot (`$slot`) and the hash of
 * the value shown (`$slot_spec_hash`), so a replay or a heatmap can be
 * filtered by what was rendered.
 */
function exposureProperties(record: FlagRecord, options: ExposureOptions): Record<string, unknown> {
	return {
		$feature_flag_bootstrapped_response: record.value,
		$used_bootstrap_value: true,
		...(options.feedVersion ? { [FEED_VERSION_PROPERTY]: options.feedVersion } : {}),
		...(options.slot ? { [SLOT_PROPERTY]: options.slot } : {}),
		...(options.slotSpecHash ? { [SLOT_SPEC_HASH_PROPERTY]: options.slotSpecHash } : {}),
	};
}

/** The property a slot variant's exposure names its slot by. */
export const SLOT_PROPERTY = "$slot";

/** The property a slot variant's exposure names what was rendered by: its value's hash. */
export const SLOT_SPEC_HASH_PROPERTY = "$slot_spec_hash";

async function reportExposure(key: string, record: FlagRecord, options: ExposureOptions) {
	const client = await (options.client ?? pageClient());
	if (!client) throw new Error("no client");
	const own = exposureProperties(record, options);
	const flags = client.getExtension<FeatureFlags>("featureFlags");
	if (flags && typeof flags.reportShown === "function") {
		flags.reportShown(key, record, own);
		return;
	}
	client.capture("$feature_flag_called", { ...(await calledProperties(key, record)), ...own });
}

/**
 * `$feature_flag_called` as the snapshot has the flag: what `@plovent/browser`
 * sends for a read (`reportFlagCall`), from the record the page was rendered
 * with, its value the snapshot's own. The browser's flags are had as the
 * exposure is reported, never with the page's code: a page reports one only
 * where its client runs, which holds them already, and a static import here
 * would split the site's entry into more chunks.
 */
export async function calledProperties(
	key: string,
	record: FlagRecord,
): Promise<Record<string, unknown>> {
	const { reportFlagCall } = await import("@plovent/browser/flags");
	return {
		...reportFlagCall(key, record),
		$feature_flag_bootstrapped_response: record.value,
		$used_bootstrap_value: true,
	};
}

/** For tests: forget what this page reported. */
export function forgetExposures(): void {
	reported.clear();
}
