/**
 * `@plovent/vite/react`: flags, experiments, consent and the privacy notice
 * in a React site, TanStack Start's and an Astro site's islands among them.
 *
 * Variants, from one snapshot. The site's server evaluates the visitor's
 * flags once, the page renders with them, and the browser hydrates with the
 * same: no flicker, no hydration mismatch, and no evaluation on the way.
 *
 * ```tsx
 * // src/routes/__root.tsx (TanStack Start, with `ploventRequest` in src/start.ts)
 * export const Route = createRootRoute({ beforeLoad: ploventContext, component: Root });
 * function Root() {
 *   const { plovent } = Route.useRouteContext();
 *   return <PloventProvider bootstrap={plovent}>…</PloventProvider>;
 * }
 *
 * // anywhere below
 * const { variant, payload } = useVariant("pricing-test");
 * <Experiment flag="hero-test" variants={{ control: <Hero />, bold: <BoldHero /> }} />
 * ```
 *
 * `useVariant` reads; `<Experiment>` renders one branch and reports the
 * visitor's exposure once it is shown (`visible`: once it is seen). A
 * background refresh of the browser's flags applies at the next navigation
 * (`ploventContext`, which a client-side navigation runs again), never under
 * a page already shown.
 *
 * Consent is `<plovent-consent>`, which the plugin already shows where a
 * visitor must be asked; these place it yourself, open the visitor's
 * choices, and render the deployment's notice.
 *
 * ```tsx
 * import { ConsentBanner, PrivacyChoices, PrivacyNotice } from "@plovent/vite/react";
 *
 * <PrivacyChoices>Privacy choices</PrivacyChoices>   // in the footer
 * <PrivacyNotice notice={loaderData.notice} />       // on the privacy page
 * ```
 *
 * The notice is the deployment's, written from what the project actually
 * does: fetch it where the page renders (`privacyNotice()` from
 * `virtual:plovent/privacy`, in a loader) and hand it over, or leave it out
 * and it is fetched in the browser.
 */

import type { ConsentPosition, ConsentText } from "@plovent/browser";
import { type NoticeHtmlOptions, noticeHtml, type PrivacyNotice } from "@plovent/browser/privacy";
import type { FeatureFlags } from "@plovent/browser/flags";
import {
	type ButtonHTMLAttributes,
	type ComponentType,
	createContext,
	createElement,
	type ReactElement,
	type ReactNode,
	useContext,
	useEffect,
	useMemo,
	useRef,
	useState,
} from "react";
import {
	type ExposureClient,
	exposeVariant,
	exposureOf,
	type FlagKey,
	isView,
	type LiteralKey,
	type PloventRequestContext,
	type PloventSnapshot,
	type PloventSource,
	type PloventView,
	type PloventViewVariant,
	pageClient,
	recordOf,
	type VariantOf,
	variantOf,
	variantOfRecord,
	type VariantResult,
	viewOf,
} from "./variants.ts";
import {
	defineSlotDefinition,
	FRAGMENT_ATTRIBUTE,
	resolveSlot,
	SLOT_ELEMENT,
	type SlotDefinition,
	type SlotOptions,
	shownSpec,
	type SlotImage as SlotImageValue,
	type SlotImageOptions,
	slotFragments,
	slotImage,
	slotView,
	swappedSlot,
} from "./slots.ts";

import { type LandingContent, landingFormMarkup, landingSections } from "./pages.ts";

/** Whether a slot renders in a variant's fragment: a slot within it renders none of its own. */
const FragmentContext = createContext(false);

export {
	SLOT_IMAGE,
	SLOT_IMAGE_ALT_MAX,
	SLOT_IMAGE_GENERATED,
	SLOT_IMAGE_ID,
	type SlotDefinition,
	type SlotImageOptions,
	type SlotOptions,
	type SlotResult,
	type SlotSchema,
} from "./slots.ts";

export {
	type ExposureClient,
	type FlagKey,
	getVariant,
	type LiteralKey,
	type NotLiteral,
	type PloventFlags,
	type PloventRequestContext,
	type PloventSnapshot,
	type PloventSource,
	type PloventView,
	type PloventViewVariant,
	type VariantOf,
	type VariantResult,
	type WithPloventContext,
} from "./variants.ts";

export interface ConsentBannerProps {
	/** The site's privacy page. Default: the plugin's (`capture.consent.banner.privacyUrl`), else the deployment's notice. */
	privacyUrl?: string | undefined;
	/** A corner (default `bottom-left`), the bottom edge, or `inline`, where it is placed. */
	position?: ConsentPosition | undefined;
	/** Words in place of the defaults. */
	text?: Partial<ConsentText> | undefined;
}

const ATTRIBUTES: Record<keyof ConsentText, string> = {
	message: "message",
	accept: "accept-label",
	reject: "reject-label",
	privacy: "privacy-label",
	close: "close-label",
	granted: "granted-message",
	denied: "denied-message",
	signal: "signal-message",
	visitMessage: "visit-message",
	label: "label",
	advertising: "advertising-label",
};

/**
 * `<plovent-consent>`, placed here rather than at the start of the page: shown
 * only where the visitor must be asked, or opens their choices. Its code
 * loads in the browser, once this renders.
 */
export function ConsentBanner({ privacyUrl, position, text }: ConsentBannerProps): ReactElement {
	useEffect(() => {
		void import("virtual:plovent/consent").then((banner) => banner.defineConsentElement());
	}, []);
	const attributes: Record<string, string | undefined> = { "privacy-url": privacyUrl, position };
	for (const [key, attribute] of Object.entries(ATTRIBUTES) as Array<[keyof ConsentText, string]>) {
		if (text?.[key]) attributes[attribute] = text[key];
	}
	return createElement("plovent-consent", attributes);
}

/**
 * A button that opens the visitor's privacy choices, where they can say yes or
 * no again: for a footer, as the law asks the choice be as easy to change as
 * to make. Its text defaults to "Privacy choices".
 */
export function PrivacyChoices({
	children,
	...props
}: ButtonHTMLAttributes<HTMLButtonElement>): ReactElement {
	return createElement(
		"button",
		{ type: "button", ...props, "data-plovent-consent-open": "" },
		children ?? "Privacy choices",
	);
}

export interface PrivacyNoticeProps extends NoticeHtmlOptions {
	/** The notice, fetched where the page rendered (`privacyNotice()`); without it, fetched in the browser. */
	notice?: PrivacyNotice | undefined;
	className?: string | undefined;
	/** What shows until it is fetched, or where it cannot be. */
	fallback?: ReactNode;
}

/**
 * The deployment's privacy notice for the project, its sections in the
 * page's own markup and styles: headings, paragraphs and lists, escaped.
 */
export function PrivacyNotice({
	notice,
	className,
	headingLevel,
	title,
	fallback = null,
}: PrivacyNoticeProps): ReactNode {
	const [fetched, setFetched] = useState<PrivacyNotice | undefined>(undefined);
	useEffect(() => {
		if (notice) return;
		let live = true;
		void import("virtual:plovent/privacy")
			.then((privacy) => privacy.privacyNotice())
			.then(
				(found) => {
					if (live) setFetched(found);
				},
				() => {},
			);
		return () => {
			live = false;
		};
	}, [notice]);
	const shown = notice ?? fetched;
	if (!shown) return fallback;
	return createElement("div", {
		className,
		dangerouslySetInnerHTML: { __html: noticeHtml(shown, { headingLevel, title }) },
	});
}

interface PloventValue {
	readonly snapshot: PloventSource | null;
	readonly client: ExposureClient | Promise<ExposureClient | undefined> | undefined;
	readonly preview: boolean;
}

const PloventContext = createContext<PloventValue>({
	snapshot: null,
	client: undefined,
	preview: false,
});

/** What the page shows, in the browser: what a navigation keeps where the browser has no flags yet. */
let shown: PloventSource | null = null;

export interface PloventProviderProps {
	/**
	 * What the page renders its flags from: its view, the same for anyone
	 * shown its variants (`ploventContext`'s `plovent`, or
	 * `await Astro.locals.plovent.view()` handed to an island), so a page
	 * `@plovent/worker` keeps hydrates for the next visitor as it was
	 * rendered; or a visitor's snapshot (`Astro.locals.plovent.snapshot()`),
	 * which makes the page theirs. Null or undefined where there is none:
	 * every flag then gives no variant, and the page its defaults.
	 */
	bootstrap: PloventSource | null | undefined;
	/** The client exposures are reported with. Default: the page's, where the plugin starts one. */
	client?: ExposureClient | Promise<ExposureClient | undefined> | undefined;
	/** A preview of a variant (a preview link's page): shown, never reported. */
	preview?: boolean | undefined;
	children?: ReactNode;
}

/**
 * The page's snapshot, for `useVariant` and `<Experiment>` below it. Read as
 * given, on the server and in the browser alike: what changes it is a new
 * `bootstrap`, which `ploventContext` gives at a navigation.
 */
export function PloventProvider({
	bootstrap,
	client,
	preview = false,
	children,
}: PloventProviderProps): ReactElement {
	const value = useMemo<PloventValue>(
		() => ({ snapshot: bootstrap ?? null, client, preview }),
		[bootstrap, client, preview],
	);
	useEffect(() => {
		shown = bootstrap ?? null;
	}, [bootstrap]);
	return createElement(PloventContext.Provider, { value }, children);
}

/**
 * A flag's variant and payload, from the page's view: at once, the same on
 * the server and in the browser. An experiment's: the visitor's variant, or
 * its control where they are shown its control's page. A flag that is no
 * experiment's gives none unless `ploventContext` was asked for it
 * (`flags`). No exposure is reported: render the variant with
 * `<Experiment>`, or report it where it is shown. Undefined outside a
 * `PloventProvider`, and where the view has no value for the flag, when the
 * page shows its default.
 */
export function useVariant<const K extends FlagKey>(
	key: K & LiteralKey<K>,
): VariantResult<VariantOf<K>> {
	const { snapshot } = useContext(PloventContext);
	return useMemo(() => variantOf(snapshot, key), [snapshot, key]);
}

/** A variant as a branch's name: `true` and `false` as text. */
type BranchOf<V> = V extends boolean ? `${V}` : V extends string ? V : never;

export interface ExperimentProps<K extends FlagKey> {
	/** The flag, as a string literal. */
	flag: K & LiteralKey<K>;
	/** Each variant's branch, by the variant's key (`"true"` and `"false"` for an on/off flag). */
	variants: { readonly [V in BranchOf<VariantOf<K>>]?: ReactNode };
	/**
	 * What shows where the snapshot has no value for the flag, or a variant
	 * with no branch here. Default: the `control` branch, else `false`'s, else
	 * nothing. Shown for a variant the snapshot decided, it is that variant's
	 * exposure, reported as any branch's is (`variants={{ test: <New /> }}
	 * fallback={<Old />}` reports the control's visitors too); shown for no
	 * value, nothing is.
	 */
	fallback?: ReactNode;
	/**
	 * Report the exposure once the branch is on screen rather than once it is
	 * shown: for an experiment below the fold. Its branch is wrapped in a
	 * `<div style="display: contents">`, which takes no box, so each of its
	 * elements can be watched.
	 */
	visible?: boolean | undefined;
}

/**
 * One branch of an experiment, the variant's the page's view shows, and the
 * visitor's exposure reported once it is shown in the browser: on mount, or
 * with `visible` once it is seen. Reported from the visitor's own decision,
 * their snapshot in the page's head, where it decided the variant shown,
 * whichever branch shows it (the fallback for a variant with no branch of
 * its own among them), so every arm is counted as it is shown, and Astro's
 * `<Exposure>` counts the same; with the feed that decided it. Never where
 * the view has no value for the flag, for a visitor shown the control's
 * page who is in no arm, a bot shown the control, an automated browser, a
 * prerendered page until it is shown, or a preview; once a visitor, flag,
 * variant and feed a day, counted with the browser's own reads.
 */
export function Experiment<const K extends FlagKey>({
	flag,
	variants,
	fallback,
	visible = false,
}: ExperimentProps<K>): ReactNode {
	const { snapshot, client, preview } = useContext(PloventContext);
	const record = useMemo(() => recordOf(snapshot, flag), [snapshot, flag]);
	const branches = variants as Readonly<Record<string, ReactNode>>;
	const { variant } = variantOfRecord(record);
	const branch = variant === undefined ? undefined : String(variant);
	const own = branch !== undefined && Object.hasOwn(branches, branch) ? branch : undefined;
	const content =
		own === undefined
			? (fallback ?? branches.control ?? branches.false ?? null)
			: (branches[own] ?? null);
	const wrapper = useRef<HTMLDivElement>(null);
	useEffect(() => {
		// The visitor was shown their variant, by its own branch or the fallback standing for it: their
		// own decision, read in the browser alone (the page's head), never as the page renders.
		const exposed = branch === undefined ? undefined : exposureOf(snapshot, flag);
		if (!exposed) return;
		const { record: decided, feedVersion } = exposed;
		const expose = () => exposeVariant(flag, decided, { client, preview, feedVersion });
		if (!visible) {
			expose();
			return;
		}
		let live = true;
		let stop: (() => void) | undefined;
		void import("./visible.ts").then(({ whenVisible }) => {
			const element = wrapper.current as { readonly children: ArrayLike<unknown> } | null;
			if (live && element) stop = whenVisible(element, expose);
		});
		return () => {
			live = false;
			stop?.();
		};
	}, [flag, branch, snapshot, client, preview, visible]);
	if (!visible) return content;
	return createElement(
		"div",
		{ ref: wrapper, style: { display: "contents" }, "data-plovent-experiment": flag },
		content,
	);
}

export interface SlotComponentOptions<K extends string, P extends object> extends SlotOptions<
	K,
	P
> {
	/** What renders the slot: the code's own, with the code's props or a variant's over them. */
	readonly Default: ComponentType<P>;
	/** Report the exposure once the slot is on screen rather than once it is shown, as `<Experiment visible>`. */
	readonly visible?: boolean | undefined;
}

/** A slot's component: rendered with the code's own props, the control's. */
/** A section slot, as `defineSlot` makes one, whatever its props. */
export type SectionComponent = ((props: never) => ReactNode) & {
	readonly slot: { readonly key: string };
};

/** What `<LandingSections>` renders: a landing page's content, with the landing route's section slots. */
export interface LandingSectionsProps {
	/** The page's content, as the route read it (`landingPage`). */
	content: LandingContent;
	/** The landing route's section slots: `defineSlot`'s components, one a section kind. */
	sections: readonly SectionComponent[];
	/** The code's props a slot needs beside the page's: its locked ones among them. */
	defaults?: Readonly<Record<string, object>>;
	/** Disable form submissions while showing a page preview. */
	preview?: boolean;
	/** Where the site handles first-party requests. */
	firstPartyPath?: string;
}

/**
 * A landing page made without a merge (§5.68), rendered with the site's own
 * section slots, in the page's order: each section's props checked against
 * its slot's schema as built, a section that does not pass skipped and said
 * once in the logs (`landingSections` of `@plovent/vite/pages`), and each
 * rendered through its slot, so a slot experiment on it shows its variants.
 */
export function LandingSections({
	content,
	sections,
	defaults,
	preview,
	firstPartyPath,
}: LandingSectionsProps): ReactNode {
	const byKey = new Map(sections.map((component) => [component.slot.key, component]));
	const { sections: shown } = landingSections(
		content,
		sections.map((component) => component.slot as unknown as SlotDefinition<object>),
		defaults,
	);
	const checked = new Map(shown.map((section) => [section.index, section]));
	return content.sections.map((section, index) => {
		const key = `${index}:${section.slot}`;
		const html = landingFormMarkup(section, { preview, firstPartyPath });
		if (html) return createElement("div", { key, dangerouslySetInnerHTML: { __html: html } });
		const one = checked.get(index);
		const component = one && byKey.get(one.slot);
		return component
			? createElement(component as unknown as ComponentType<object>, { key, ...one.props })
			: null;
	});
}

export interface SlotComponent<P extends object> {
	(props: P): ReactNode;
	/** The slot's definition, as the catalogue reads it. */
	readonly slot: SlotDefinition<P>;
	displayName?: string;
}

/**
 * A slot: a part of the page whose props a slot experiment may change
 * within `schema` (Generative Slots, API.md §5.52). Render
 * it with the code's own props, the control's:
 *
 * ```tsx
 * export const Hero = defineSlot({
 *   key: "hero",
 *   version: 1,
 *   schema: z.object({ headline: z.string().max(80), cta: z.enum(["Start free", "Book a demo"]) }),
 *   locked: ["price"],
 *   Default: HeroView,
 * });
 * <Hero headline="Ship faster" cta="Start free" price={9} />
 * ```
 *
 * Shows the variant of the experiment in the page's view whose value names
 * the slot, its props over the code's (`locked` ones always the code's),
 * where it is the deployed slot's and passes the schema, read from the view
 * alone, so the browser hydrates with the props the server rendered; else
 * the code's props, and no exposure. A variant's exposure, and the
 * control's, is reported as `<Experiment>` reports one, with `$slot` and
 * `$slot_spec_hash`.
 */
export function defineSlot<const K extends string, P extends object>(
	options: SlotComponentOptions<K, P>,
): SlotComponent<P> {
	const definition = defineSlotDefinition<K, P>(options);
	const { Default, visible = false } = options;
	function Slot(props: P): ReactNode {
		const { snapshot, client, preview } = useContext(PloventContext);
		const inFragment = useContext(FragmentContext);
		const direct = resolveSlot(definition, snapshot, props);
		// A prerendered page's slot, built for no one: shown as the page's bootstrap says
		// `@plovent/worker` swapped it, the one source of its props in the browser.
		const swapped = useMemo(
			() => (direct.state === "none" ? swappedSlot(definition.key) : undefined),
			[direct.state],
		);
		const source = swapped ? slotView(swapped) : snapshot;
		const shown = swapped ? resolveSlot(definition, source, props) : direct;
		const wrapper = useRef<HTMLElement>(null);
		const { flag, exposed, specHash } = shown;
		useEffect(() => {
			// Only what was shown, the control or a valid variant: a variant that could not be, never.
			const decided = exposed && flag ? exposureOf(source, flag) : undefined;
			if (!flag || !decided) return;
			const expose = () =>
				exposeVariant(flag, decided.record, {
					client,
					preview,
					feedVersion: decided.feedVersion,
					slot: definition.key,
					slotSpecHash: specHash,
				});
			if (!visible) {
				expose();
				return;
			}
			let live = true;
			let stop: (() => void) | undefined;
			void import("./visible.ts").then(({ whenVisible }) => {
				const element = wrapper.current as { readonly children: ArrayLike<unknown> } | null;
				if (live && element) stop = whenVisible(element, expose);
			});
			return () => {
				live = false;
				stop?.();
			};
		}, [flag, exposed, specHash, source, client, preview]);
		const content = createElement(Default as ComponentType<object>, shown.props);
		// A page prerendered by the build: each live variant rendered beside the code's own props,
		// in a template the build takes out as the variant's fragment. Never in the browser, nor in
		// a fragment itself.
		const fragments =
			inFragment || (globalThis as { document?: unknown }).document !== undefined
				? []
				: slotFragments(definition, props);
		return createElement(
			SLOT_ELEMENT,
			{
				ref: wrapper,
				"data-slot": definition.key,
				"data-spec": shownSpec(shown),
				style: { display: "contents" },
			},
			content,
			...fragments.map((fragment) =>
				createElement(
					"template",
					{ key: fragment.spec, [FRAGMENT_ATTRIBUTE]: fragment.spec },
					createElement(
						FragmentContext.Provider,
						{ value: true },
						createElement(Default as ComponentType<object>, fragment.result.props),
					),
				),
			),
		);
	}
	Slot.displayName = `Slot(${definition.key})`;
	return Object.assign(Slot, { slot: definition }) as SlotComponent<P>;
}

export interface SlotImageProps extends SlotImageOptions {
	/** A slot's image prop: an uploaded image by `id`, or the code's own by `src`. */
	readonly image: SlotImageValue | null | undefined;
	/** The page's largest paint: loaded eagerly and asked for first, as the Worker's preload asks. */
	readonly priority?: boolean | undefined;
	readonly className?: string | undefined;
}

/**
 * A slot's image: an `<img>` with its width and height, so nothing
 * shifts as it loads, its alt text, and with `widths` Cloudflare Images'
 * sizes of an uploaded image. For a slot defined with `lcp`, give it the
 * same options with `priority`: `<SlotImage image={props.image} {...Hero.slot.lcp} priority />`.
 * Nothing where the image names no source.
 */
export function SlotImage({ image, priority, className, ...options }: SlotImageProps): ReactNode {
	const shown = slotImage(image, { ...options, priority });
	if (!shown) return null;
	return createElement("img", {
		src: shown.src,
		width: shown.width,
		height: shown.height,
		alt: shown.alt,
		...(shown.srcset ? { srcSet: shown.srcset, sizes: shown.sizes } : {}),
		loading: shown.loading,
		decoding: shown.decoding,
		...(shown.fetchpriority ? { fetchPriority: shown.fetchpriority } : {}),
		...(className ? { className } : {}),
	});
}

/** How long a navigation waits for the page's client before keeping the snapshot it shows. */
const CLIENT_WAIT_MS = 100;

export interface PloventContextOptions {
	/**
	 * Flags that are no experiment's which the page renders on its server
	 * (a rollout, a `$request.*` rule's): read from the visitor's own
	 * snapshot, so the page is theirs and `@plovent/worker` keeps it for no
	 * one else. An experiment needs no naming: the view has every one.
	 */
	readonly flags?: readonly string[] | undefined;
}

/**
 * The page's view in a router's context, as `{ plovent }`: for a root
 * route's `beforeLoad` (TanStack Start), which the page's render reads it
 * from and dehydrates with the page, so the browser hydrates with what the
 * server rendered and runs no `beforeLoad` to do it.
 *
 * On the server, the request's (`ploventRequest`, which TanStack Start
 * passes on as `beforeLoad`'s `serverContext.plovent`), had the first time
 * a render asks: the experiments the page shows (`PloventView`), the same
 * for anyone shown its variants, and nothing of the visitor's (no distinct
 * id, consent, reason, or flag that is no experiment's), so
 * `@plovent/worker` may keep the page and serve it to the next visitor
 * shown the same variants, who hydrates with the same. Who the visitor is,
 * and their own flags, their browser's client takes from the head the
 * site's server writes for each request (`window.__PLOVENT_BOOTSTRAP__`),
 * a kept page's too, and their exposures report it. A flag that is no
 * experiment's is rendered on the server only where named (`flags`), which
 * reads the visitor's snapshot and makes the page theirs:
 * `beforeLoad: (ctx) => ploventContext(ctx, { flags: ["beta-banner"] })`.
 *
 * At a navigation in the browser, the browser's flags as they are now, as
 * a view: the experiments that split the visitor, the control the page
 * showed of each they are in no arm of (`control`), and the flags named, so
 * a refresh behind the page applies from the next page on; the one shown,
 * where they have not loaded.
 */
export async function ploventContext(
	{
		serverContext,
	}: {
		/** What the request's middleware passed on, as TanStack Start hands it a route's `beforeLoad` on the server. */
		readonly serverContext?: unknown;
	},
	options: PloventContextOptions = {},
): Promise<{ plovent: PloventSource | null }> {
	const server = (serverContext as { plovent?: PloventRequestContext } | null | undefined)?.plovent;
	if (server && typeof server.view === "function") {
		const view = await server.view().catch(() => undefined);
		const named = options.flags ?? [];
		if (named.length === 0) return { plovent: view ? { experiments: view.experiments } : null };
		// Read of the visitor's own snapshot: the page is theirs from here.
		const snapshot = await server.snapshot().catch(() => undefined);
		return { plovent: withFlags(view ?? { experiments: {} }, snapshot, named) };
	}
	if ((globalThis as { document?: unknown }).document === undefined) return { plovent: null };
	return { plovent: await latestView(options.flags ?? []) };
}

/** A view with the named flags' values from a visitor's snapshot added (`flags`), the visitor's own. */
function withFlags(
	view: PloventView,
	snapshot: PloventSnapshot | undefined,
	named: readonly string[],
): PloventView {
	const flags: Record<string, PloventViewVariant> = {};
	for (const key of named) {
		const record = recordOf(snapshot, key);
		if (!record || record.value === undefined) continue;
		const variant = record.metadata?.variant_key;
		const payload = record.metadata?.payload;
		flags[key] = {
			...(typeof variant === "string" && variant !== "" ? { variant } : {}),
			value: record.value,
			...(payload === undefined || payload === null ? {} : { payload }),
		};
	}
	return { experiments: view.experiments, flags };
}

/** The browser's flags as a view, with what it was made from for its exposures; or what is shown, where they have not loaded. */
async function latestView(named: readonly string[]): Promise<PloventSource | null> {
	const snapshot = await latestSnapshot();
	if (!snapshot) return shown;
	const view = withFlags(withControls(viewOf(snapshot), snapshot), snapshot, named);
	return { ...view, own: snapshot };
}

/**
 * The browser's view with the controls the page shows kept (`control`): an
 * experiment the visitor is in no arm of, its flag still among the
 * browser's and giving them no variant, is shown its control at a
 * navigation, as the server shows it from the feed, which the browser has
 * not, rather than the page's default.
 */
function withControls(view: PloventView | undefined, snapshot: PloventSnapshot): PloventView {
	const experiments: Record<string, PloventViewVariant> = { ...view?.experiments };
	if (isView(shown)) {
		const flags = snapshot.response?.flags ?? {};
		for (const [key, entry] of Object.entries(shown.experiments)) {
			if (entry.control !== true || Object.hasOwn(experiments, key)) continue;
			const record = Object.hasOwn(flags, key) ? flags[key] : undefined;
			if (record && record.failed !== true) experiments[key] = entry;
		}
	}
	return { experiments };
}

/** The browser's flags as a snapshot; undefined where they have not loaded. */
async function latestSnapshot(): Promise<PloventSnapshot | undefined> {
	let timer: unknown;
	const client = await Promise.race([
		pageClient(),
		new Promise<undefined>((resolve) => {
			timer = setTimeout(() => resolve(undefined), CLIENT_WAIT_MS);
		}),
	]);
	clearTimeout(timer as Parameters<typeof clearTimeout>[0]);
	const flags = client?.getExtension<FeatureFlags>("featureFlags");
	if (!flags?.hasLoadedFlags) return undefined;
	const records = Object.fromEntries(
		flags
			.getAllFeatureFlags()
			.map((flag) => [
				flag.key,
				{ key: flag.key, value: flag.value, reason: flag.reason, metadata: flag.metadata },
			]),
	);
	return { response: { flags: records, errorsWhileComputingFlags: false } };
}
