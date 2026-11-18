/*
 * `@plovent/browser/exposures`: the visitor's experiment exposures handed to
 * the site's other tools (the internal plan's F8), Plovent's own.
 *
 * One hook, `onExposure(experiment, variant, exposure)`, and opt-in recipes
 * that are each a module of their own (`@plovent/browser/exposures/ga4` and
 * the rest), so a page carries only the tools it forwards to.
 *
 * - **What is an exposure.** What Plovent counts as one: a
 *   `$feature_flag_called` the client captures that names the variant an
 *   experiment split the visitor into (`$feature_flag_variant`), its reason
 *   the split's (`experiment_split`) where it names one. A bot, a
 *   cookieless visitor or the global holdout shown the control, a cut arm's
 *   control, a holdout, a rollout's miss, a preview and a plain flag are
 *   none. Heard from the client's own events (`onEvent`), so a variant read
 *   in the browser and one a server rendered (`@plovent/vite`'s
 *   `<Experiment>` and slots, Astro's `<Exposure>`, which report through the
 *   flags' `reportShown`) are heard alike.
 * - **Once a visitor and variant.** The flags report an exposure once a
 *   visitor, flag, value and feed a day (`$flag_call_reported`); each
 *   destination hears each experiment's variant once a visitor, kept beside
 *   the client's state (`$exposures_forwarded`), forgotten where the
 *   visitor changes (an identified person identified as another, a reset)
 *   or what was kept is forgotten (a no). An anonymous visitor identified
 *   is the same visitor: the flags report again for the new id, and a
 *   destination, which links the two itself, hears nothing more.
 * - **Consent.** A destination hears an exposure only once the client keeps
 *   the visitor (`consent: "granted"`, the default): one counted cookieless,
 *   before a yes where consent is asked, is held in memory, never on the
 *   device, and handed over at the yes; a no, or the page going away first,
 *   drops it. `consent: "any"` hears it at once, cookieless or not, for a
 *   destination that keeps nothing of the visitor or asks for consent
 *   itself (Google's consent mode behind Tag Manager). A visitor who said
 *   no is captured not at all, so nothing is heard of them.
 */

import type { BrowserClient } from "../browser-client.ts";
import type { Disposable, Extension, ExtensionToken } from "../common/index.ts";

/** One exposure, as a destination hears it. */
export interface Exposure {
	/** The experiment's flag key. */
	readonly experiment: string;
	/** The variant's key. */
	readonly variant: string;
	/** Plovent's id of the experiment, where the flag's record names it. */
	readonly experimentId?: number | undefined;
	/** The Generative Slot the variant was shown in (`$slot`), where it was one. */
	readonly slot?: string | undefined;
	/**
	 * Whether Plovent counted it cookieless, before the client could keep the
	 * visitor: a `consent: "any"` destination hears such at once; any other
	 * only once the visitor said yes on the page.
	 */
	readonly cookieless: boolean;
}

/** The hook: told each experiment's variant the visitor is shown, once a visitor and variant. */
export type OnExposure = (experiment: string, variant: string, exposure: Exposure) => void;

/**
 * When a destination may hear an exposure: `granted`, once the client keeps
 * the visitor (they said yes, or need not be asked); `any`, cookieless too.
 */
export type ExposureConsent = "granted" | "any";

/** A destination: a recipe's, or the site's own. */
export interface ExposureDestination {
	/** Its name, one a destination: what it is counted by, once a visitor and variant. */
	readonly name: string;
	/** When it may hear an exposure. Default `granted`. */
	readonly consent?: ExposureConsent | undefined;
	readonly onExposure: OnExposure;
}

/** A destination, or a bare hook (`onExposure`, consent `granted`). */
export type Destination = ExposureDestination | OnExposure;

/** What a site's own module of destinations gives: one, a list, or either as its default export. */
export type Destinations =
	| Destination
	| readonly Destination[]
	| { readonly default: Destination | readonly Destination[] };

export interface ExposuresOptions {
	/** The site's own hook: heard as a destination named `onExposure`. */
	readonly onExposure?: OnExposure | undefined;
	/** When `onExposure` may hear one. Default `granted`. */
	readonly consent?: ExposureConsent | undefined;
	/** The recipes' and the site's destinations. */
	readonly destinations?: Destinations | undefined;
	/**
	 * More destinations, imported at the first exposure,
	 * `() => import("./exposures.ts")`: a page shown none loads none of them.
	 */
	readonly load?: (() => Promise<Destinations>) | undefined;
}

export interface Exposures extends Extension {
	/** How many exposures wait for the visitor's yes, or for the destinations to load. */
	readonly held: number;
}

/** Resolve installed exposure forwarding without importing it. */
export const ExposuresExtension = "exposures" as ExtensionToken<Exposures>;

/** Where each destination's forwarded exposures are kept: `<name>|<experiment>|<variant>`. */
export const FORWARDED = "$exposures_forwarded";
/** At most this many kept; the oldest go first. */
const KEEP = 500;
/** At most this many held at once; past it, the newest are dropped. */
const HOLD = 100;

const listOf = (value: Destinations): ExposureDestination[] => {
	const one = value as { default?: unknown };
	const list = (
		typeof one === "object" && one !== null && !Array.isArray(one) && "default" in one
			? one.default
			: value
	) as Destination | readonly Destination[];
	return (Array.isArray(list) ? list : [list]).map((destination: Destination) =>
		typeof destination === "function"
			? { name: "onExposure", onExposure: destination }
			: destination,
	);
};

/** The exposure a captured `$feature_flag_called` is, or none where it split no one. */
export const exposureOf = (
	event: string,
	properties: Readonly<Record<string, unknown>>,
): Exposure | undefined => {
	if (event !== "$feature_flag_called") return undefined;
	const experiment = properties.$feature_flag;
	const variant = properties.$feature_flag_variant;
	const code = properties.$feature_flag_reason_code;
	if (
		typeof experiment !== "string" ||
		typeof variant !== "string" ||
		variant === "" ||
		(code !== undefined && code !== "experiment_split")
	) {
		return undefined;
	}
	const id = properties.$feature_flag_experiment_id;
	const slot = properties.$slot;
	return {
		experiment,
		variant,
		...(typeof id === "number" ? { experimentId: id } : {}),
		...(typeof slot === "string" && slot !== "" ? { slot } : {}),
		cookieless: properties.$cookieless_mode === true,
	};
};

/** The visitor's experiment exposures, handed to the site's own hook and the recipes' tools. */
export const exposures = (options: ExposuresOptions = {}): Exposures => {
	const own: ExposureDestination[] = options.onExposure
		? [{ name: "onExposure", consent: options.consent, onExposure: options.onExposure }]
		: [];
	const given = [...own, ...(options.destinations ? listOf(options.destinations) : [])];
	const loader = options.load;
	/** What `load` gave, once it has. */
	let loaded: ExposureDestination[] | undefined;
	let loading: Promise<void> | undefined;
	/** Exposures heard before `load`'s destinations loaded. */
	let pending: Exposure[] = [];
	/** Exposures a destination may hear only once the visitor says yes. */
	let held: Array<[ExposureDestination, Exposure]> = [];
	let client: BrowserClient | undefined;
	const subscriptions: Disposable[] = [];

	const forget = (): void => {
		try {
			client?.kv.remove(FORWARDED);
		} catch {
			// Nothing kept, nothing to forget.
		}
	};

	/** Whether `destination` is still to hear `exposure`, kept as heard where it is. */
	const claim = (destination: ExposureDestination, exposure: Exposure): boolean => {
		const key = `${destination.name}|${exposure.experiment}|${exposure.variant}`;
		// Kept with the client's state: on the device once the visitor is kept, in memory before.
		const stored = client?.kv.get<string[]>(FORWARDED);
		const list = Array.isArray(stored) ? stored : [];
		if (list.includes(key)) return false;
		client?.kv.set(FORWARDED, [...list, key].slice(-KEEP));
		return true;
	};

	const send = (destination: ExposureDestination, exposure: Exposure): void => {
		if (!claim(destination, exposure)) return;
		try {
			destination.onExposure(exposure.experiment, exposure.variant, exposure);
		} catch (error) {
			client?.logger.error(`Exposure destination "${destination.name}" failed`, error);
		}
	};

	/** Whether the client keeps the visitor now: they said yes, or need not be asked. */
	const kept = (): boolean => client?.cookieless === false && client.canCapture;

	const deliver = (exposure: Exposure, to: readonly ExposureDestination[]): void => {
		for (const destination of to) {
			if (exposure.cookieless && destination.consent !== "any" && !kept()) {
				if (held.length < HOLD) held.push([destination, exposure]);
			} else {
				send(destination, exposure);
			}
		}
	};

	/** `load`'s destinations, loaded once the first exposure is heard. */
	const load = (): void => {
		if (!loader || loading) return;
		loading = loader().then(
			(destinations) => {
				loading = undefined;
				if (!client) return;
				loaded = listOf(destinations);
				for (const exposure of pending.splice(0)) deliver(exposure, loaded);
			},
			(error: unknown) => {
				// Tried again at the next exposure.
				loading = undefined;
				client?.logger.error("Exposure destinations could not load", error);
			},
		);
	};

	const extension: Exposures = {
		name: ExposuresExtension,
		get held() {
			return held.length + pending.length;
		},
		setup: (value) => {
			client = value as BrowserClient;
			subscriptions.push(
				value.onEvent(({ event, properties }) => {
					const exposure = exposureOf(event, properties);
					if (!exposure) return;
					deliver(exposure, given);
					if (loaded) {
						deliver(exposure, loaded);
					} else if (loader) {
						if (pending.length < HOLD) pending.push(exposure);
						load();
					}
				}),
			);
			if (value.onConsentChange) {
				subscriptions.push(
					value.onConsentChange((change) => {
						if (change.forget) forget();
						if (change.forget || !change.canCapture) {
							held = [];
							pending = [];
						} else if (change.cookieless === false) {
							for (const [destination, exposure] of held.splice(0)) send(destination, exposure);
						}
					}),
				);
			}
			const browser = value as Partial<BrowserClient>;
			if (browser.onIdentify) {
				subscriptions.push(
					// Another person: an anonymous visitor identified is the same one, and keeps theirs.
					browser.onIdentify(({ distinctId, previousDistinctId, wasIdentified }) => {
						if (wasIdentified && distinctId !== previousDistinctId) forget();
					}),
				);
			}
			if (browser.onReset) subscriptions.push(browser.onReset(forget));
		},
		dispose: () => {
			subscriptions.splice(0).forEach((subscription) => subscription.dispose());
			client = undefined;
			held = [];
			pending = [];
		},
	};
	return extension;
};
