/**
 * `@plovent/worker`: Plovent in a site's own Cloudflare Worker.
 *
 * Cloudflare already keeps what a Worker does: its logs and traces, and its
 * errors, which Workers Issues groups and sends to a coding agent, with no SDK
 * (https://developers.cloudflare.com/workers/observability/issues/). What
 * Cloudflare cannot know is which of the site's visitors a request served.
 * This package tells it, and links back:
 *
 * - **Who was served, as random ids only.** The visitor's anonymous id and
 *   session, read from the tracing headers `@plovent/browser` adds to the
 *   page's own requests, or from its identity cookie on the page's first
 *   request, are set on the request's span as `user.id` and `session.id`, the
 *   attributes Issues shows beside each error (`tracing.getActiveSpan()` from
 *   `cloudflare:workers`). With the release, as `plovent.release`. Never the
 *   distinct id, which may be an email or the site's own user id: Cloudflare
 *   keeps what it is given until it expires, and nothing can delete it there
 *   sooner, so it is given only ids that are random, version 4 or 7 UUIDs,
 *   whose one link to the person is Plovent's, and goes with an erasure.
 * - **Flags without a flicker, and without a wait.** A returning visitor's
 *   flags are written into their page's head (`bootstrapScript`), so the
 *   browser starts with them. Where the Worker may read the project's local
 *   flags feed — through a service binding to the deployment's `Site`
 *   entrypoint, or with a token holding `feature_flag:read` — they are
 *   decided here, by the deployment's own code (`local.ts`), from the feed
 *   kept per isolate and refreshed behind the pages every 30 seconds, as
 *   PostHog's server libraries evaluate locally: a page never waits on the
 *   deployment, and a cold isolate's first pages go without while it is had.
 *   A flag that needs the stored person, and every flag depending on one, is
 *   left to the browser. Elsewhere, `/flags` is asked while the page renders
 *   (`fetchFlags`): never for a project with no active flags, as its remote
 *   config says; for at most 150 ms; and not for a minute after the
 *   deployment failed to answer, when the browser asks itself. A bot's page,
 *   by what its request says for certain (`isBotRequest`), is shown every
 *   experiment's control where its flags are decided here, and never asked
 *   `/flags` for: its browser, where it runs one, is shown the same there.
 *   A page that may be written with any of it, or with what was decided
 *   of consent, is one visitor's, and its headers say so: `Cache-Control:
 *   private`, so no shared cache gives it to the next visitor
 *   (`oneVisitors`).
 * - **A first visit decided too.** A visitor with no identity cookie, where
 *   they may be kept on their device as the browser library would keep them
 *   (`mayKeep`: they said yes or need not be asked, by their country and the
 *   project's rule; never a no, Global Privacy Control or a bot; where the
 *   site handles consent itself, only where it says so, and never where
 *   page views are recorded here: `makesFirstVisitors`), is given
 *   an id here (`firstVisitor`, a version 7 UUID as the library makes one):
 *   their page is written with it and the flags decided for it, and its
 *   response sets the identity cookie with the same id (`firstVisitCookie`),
 *   as GrowthBook's edge app persists its id on the first response. The next
 *   page knows them by it before any script runs, and the browser library
 *   takes the same visitor up, from the page's bootstrap or the cookie,
 *   replacing the server's copy on the page's host with the one it shares
 *   across the site's subdomains. Only where their flags are decided here or
 *   asked: else the browser makes its own, as before. No cookie is set for
 *   anyone else. A first visit that must be asked first, and has not
 *   answered, is given no id: their page is decided as their browser's
 *   `/flags` decides a cookieless visitor's, for their visit's daily hash
 *   (`cookielessIdOf`), worked out here from the days' salts the local feed
 *   carries to the deployment's own account through its `Site` entrypoint,
 *   and written for posthog-js's sentinel, which their browser is: an
 *   experiment splitting cookieless visitors by their visit's day shows
 *   them their variant on their first page, every other holding them in its
 *   control, and every one does in a country that reads the rule strictly
 *   (`strictlyHeld`). Nothing is kept on their device, and the hash is
 *   never the page's.
 * - **A page showing a variant, kept by its variants.** Flags decided here
 *   are decided before the page renders, and the handler is given them
 *   (`PageContext`): the experiments split to a variant other than their
 *   control, and their vector (`variantVector`). Where the handler lets a
 *   shared cache keep its page (`storable`) and rendered it from the
 *   variants alone, never reading the visitor's own snapshot, for a request
 *   carrying nothing of the site's own (`carriesCredentials`), it is kept in
 *   the location's cache under the vector, as Vercel's precompute and
 *   Contentful's rewrites key a variant's page by the variants in its path,
 *   and the digest of its view (`viewDigest`), so a flag edit changing what
 *   it could render is a page of its own, and served to the next such
 *   visitor shown the same variants without the handler; what is the visitor's own, their bootstrap and identity cookie,
 *   is added on the way out and never kept. The control's page is never kept here: it
 *   is the handler's, cached as it was. Past `MAX_VARIANT_PAGES` pages a
 *   route's experiments could make besides the control's, none is kept
 *   (`withinVectorCap`), said once in words.
 * - **Generative Slots** (`slots`, `slots.ts`). The build's route map
 *   leaves a slot experiment out of the view and vector of a page whose
 *   route renders none of its slot, so a route is as many pages as its own
 *   experiments make; and a prerendered page, had from the static assets
 *   (`run_worker_first`), is shown each slot's variant by the fragment the
 *   build rendered for it, swapped into its `<plovent-slot>`, with the same
 *   value written into the page's bootstrap (`slots`), which the browser
 *   hydrates the slot from. A variant with no fragment is shown as the
 *   control, with no exposure.
 * - **The Ray ID and the trace.** Each response names its request's Ray ID
 *   in `Server-Timing`, and the Worker's trace id
 *   (`tracing.getActiveSpan().spanContext().traceId`, the id Cloudflare keeps
 *   the request's trace and logs under, which Cloudflare's docs suggest
 *   returning to the client:
 *   https://developers.cloudflare.com/workers/observability/traces/custom-spans/),
 *   which a session recording's network capture keeps, so a request in a
 *   recording leads to what Cloudflare kept of it.
 * - **Consent.** The visitor's answer is read from the cookie the browser
 *   library keeps it in, and a browser's Global Privacy Control (`Sec-GPC`)
 *   is a no. Where the visitor must be asked and has not said yes, by their
 *   country (`request.cf.country`) and the project's rule, which its remote
 *   config carries (`consent.rule`) and this keeps as the flags' feed is
 *   kept, their identity cookie is not read; and each page is told what was
 *   decided (`__PLOVENT_BOOTSTRAP__.consent`), so the browser starts with it
 *   rather than waiting to hear from the deployment. Before the rule is had,
 *   a visitor who has not answered is taken as one who must be asked, and
 *   the browser decides.
 *
 * - **Capture from the site's own address.** Where the deployment is
 *   bound, the visitors' capture is served at `/_p/…` (`proxyCapture`) and
 *   passed on through the binding, so the browser sends it to the site
 *   itself: no other origin for a blocker's list to name, no CORS, and a
 *   policy of `connect-src 'self'`. The deployment is told it is the
 *   visitor's, and where Cloudflare placed them, so it is limited and
 *   located as one sent to it directly.
 * - **Page views without the browser library** (`pageviews`). For a site
 *   that wants its web analytics and no more, each page's view is a
 *   cookieless `$pageview` recorded here and sent to the deployment the way
 *   first-party capture goes: as the page's own beacon of about 1.2 KB
 *   reports it (`"beacon"`, `pageviewBeacon`), or with no script at all, as
 *   each page is served (`"requests"`, `wantsPageview`), with the page, its
 *   title, the referrer, campaign and browser. The beacon's own events
 *   (`capture`, a click's `data-plovent-event`) are recorded the same way,
 *   whichever records the views.
 * - **IndexNow's key file.** Where the project sets `indexnow` (API.md
 *   §5.72), `GET /<key>.txt` is answered with its key, from the local flags
 *   feed, as IndexNow's search engines check the deployment's posts of the
 *   site's changed pages by (`indexNowKeyFile`); any other path, and the
 *   same path while it is off, is the site's own.
 *
 * `handle(request, next, options)` does all of it around a handler, as
 * `@plovent/astro`'s middleware and `@plovent/vite/tanstack-start`'s do; each
 * piece is also its own function. Nothing here ever fails a request: whatever
 * cannot be done is left undone.
 *
 * The deployment is asked over the internet, or through a service binding
 * (`binding`): a Worker on the deployment's own zone, the same account's
 * workers.dev among them, must use one, as Cloudflare answers its fetches of
 * a Worker on its own zone with error 1042.
 */

import {
	COUNT_ID_PROPERTY,
	countCookie,
	type IdentityCookie,
	identityCookieName,
	liveSessionOf,
	mergeVisitKept,
	newCountId,
	readCountCookie,
	readIdentityCookie,
	readVisitCookie,
	serializeIdentityCookie,
	type VisitKept,
	visitCookie,
} from "@plovent/browser/cookie";
import {
	bootstrapScript,
	type FlagRecord,
	type FlagsBootstrap,
	fetchFlags,
} from "@plovent/browser/flags";
import {
	BEACON_MAX_BYTES,
	oneSite,
	pageViewProperties,
	readBeacon,
} from "@plovent/browser/page-view";
import {
	type BeforeAnswer,
	CLICK_ID_KINDS,
	type CountingMode,
	cookielessIdOf,
	countingOf,
	isBotRequest,
	indexNowKeyOf,
	isEditToken,
	linksOfParam,
	type LocalFeed,
	localFlags,
	pageFactsOf,
	pagesOf,
	type EditSession,
	editSessionOf,
	type Previewed,
	previewOf,
	readConsentRule,
	type RequestPlace,
	readLocalFeed,
	LINK_INTAKE_PATH,
	requestPropertiesOf,
	requiredFor,
	ROUTE_LINKS_PARAM,
	searchCrawlerOf,
	shownExperiments,
	SITE_SIGNATURE_HEADER,
	siteSignature,
	strictlyHeld,
	visitOf,
} from "./local.ts";
import { boundedText } from "./bounded.ts";
import { crawlRead, referrerOf } from "./crawls.ts";
import { type FormIo, type FormsOptions, formAsked, submitForm, variantKeysOf } from "./forms.ts";
import {
	isPrefetch,
	landingOf,
	LINK_WAIT_MS,
	type LinksOptions,
	linkAsked,
	linkPathsOf,
} from "./links.ts";
import {
	SITE_TOOLS_LIBRARY,
	type SiteToolsOptions,
	serveSiteTools,
	siteToolsAsked,
	siteToolsSettingsOf,
	TOOL_CALLED,
	withToolsInLlmsTxt,
} from "./site-tools.ts";
import {
	EDITOR_SCRIPT,
	editCookieOf,
	editorHeaders,
	editorScriptResponse,
	editorScriptTag,
	withEditorScript,
} from "./editor.ts";
import {
	exitPreview,
	forgetCookieOf,
	PREVIEW_FEED_WAIT_MS,
	type PreviewAsked,
	previewAsked,
	openPreview,
	previewBar,
	previewHeaders,
	withPreviewBar,
} from "./preview.ts";
import {
	canonicalJson,
	offRouteFlags,
	pagePath,
	prerenderedPath,
	type SlotManifest,
	type SlotSwaps,
	shownSlots,
	slotFlags,
	slotSwaps,
	swapSlots,
} from "./slots.ts";

export {
	canonicalJson,
	offRouteFlags,
	pagePath,
	prerenderedPage,
	prerenderedPath,
	readSlotManifest,
	routeMatches,
	routePath,
	routeSlots,
	SLOT_ELEMENT,
	type ShownSlot,
	type SlotManifest,
	type SlotSwap,
	type SlotSwaps,
	shownSlots,
	slotFlags,
	slotSwaps,
	specHashOf,
	swapSlots,
} from "./slots.ts";
import {
	convertible,
	isMarkdown,
	type MarkdownAsked,
	MARKDOWN_PATH_HEADER,
	type MarkdownOptions,
	markdownPathOf,
	markdownRequest,
	markdownResponse,
	markdownSettingsOf,
	prefersMarkdown,
	withVaryAccept,
} from "./markdown.ts";

export {
	convertible,
	DEFAULT_CONTENT_SIGNAL,
	decodeEntities,
	htmlToMarkdown,
	isMarkdown,
	MARKDOWN_MAX_BYTES,
	MARKDOWN_PATH_HEADER,
	MARKDOWN_TYPE,
	type MarkdownAsked,
	type MarkdownOptions,
	type MarkdownSettings,
	markdownPathOf,
	markdownRequest,
	markdownResponse,
	markdownSettingsOf,
	markdownSourcePath,
	type PageMarkdown,
	prefersMarkdown,
} from "./markdown.ts";
import {
	SLOT_ASSET_PATH,
	SLOT_IMAGE_ID,
	SLOT_IMAGE_TYPES,
	slotImagePreloads,
} from "./slot-images.ts";
import type { PageIndexEntry } from "./local.ts";
import {
	type LandingPage,
	PAGES_WAIT_MS,
	type PagesSource,
	pagesIndexOf,
	readLandingPage,
} from "./pages.ts";

export * from "./slot-images.ts";
// Landing pages made without a merge (§5.68): their reads, and the near-duplicate measure.
export {
	forgetLandingPages,
	type LandingPage,
	landingSitemap,
	PAGES_STALE_MS,
	PAGES_TTL_MS,
	PAGES_WAIT_MS,
	type PagesSource,
	pagesIndexOf,
	readLandingPage,
} from "./pages.ts";
export {
	type ComparedText,
	type CountingMode,
	NEAR_DUPLICATE_FAIL,
	NEAR_DUPLICATE_WARN,
	type NearDuplicate,
	type NearDuplicateOptions,
	nearDuplicates,
	PAGE_PREVIEW_PARAMETER,
	type PageContent,
	type PageIndexEntry,
	type PageSection,
	pageHash,
	proseOf,
} from "./local.ts";
export { LINK_WAIT_MS, LINKS_PATH, type LinksOptions } from "./links.ts";
export {
	FORM_SUBMITTED,
	FORMS_LIBRARY,
	FORMS_PATH,
	type FormsOptions,
	HONEYPOT_FIELD,
	NEXT_FIELD,
	SITEVERIFY_URL,
	TURNSTILE_FIELD,
} from "./forms.ts";
export {
	AI_CATALOG_PATH,
	CALLS_PER_MINUTE,
	forgetSitePages,
	SERVER_CARD_PATH,
	SITE_MCP_PATH,
	SITE_TOOLS_LIBRARY,
	type SiteForm,
	type SiteFormField,
	type SiteToolsOptions,
	TOOL_CALLED,
} from "./site-tools.ts";

/** The headers `@plovent/browser`'s tracing headers add to the page's own requests. */
export const DISTINCT_ID_HEADER = "x-plovent-distinct-id";
export const ANONYMOUS_ID_HEADER = "x-plovent-anonymous-id";
export const SESSION_ID_HEADER = "x-plovent-session-id";
export const WINDOW_ID_HEADER = "x-plovent-window-id";
/** posthog-js's, read too, for a page still running it. */
const POSTHOG_DISTINCT_ID_HEADER = "x-posthog-distinct-id";
const POSTHOG_SESSION_ID_HEADER = "x-posthog-session-id";
const POSTHOG_WINDOW_ID_HEADER = "x-posthog-window-id";

/**
 * Where the site asks its visitors before keeping anything on their device,
 * as its browser library does (`capture.consent`).
 */
export interface ConsentOptions {
	/**
	 * `"auto"` (default): as the deployment decides for the visitor's country,
	 * from the project's settings; `"required"`: everyone; `"none"`: no one.
	 */
	ask?: "auto" | "required" | "none" | undefined;
}

/** What a request says of the visitor's consent, and what was decided for them. */
export interface VisitorConsent {
	/** Their answer, from the cookie it is kept in; `denied` too where their browser sends Global Privacy Control. */
	readonly choice: "granted" | "denied" | "pending";
	/** `gpc` where the no is their browser's. */
	readonly signal?: "gpc" | undefined;
	/**
	 * Their answer about advertising, the consent banner's second choice,
	 * from the cookie beside the consent cookie (`__ph_opt_in_out_<token>_ads`):
	 * `denied` wherever `choice` is; `pending` until they answer it.
	 */
	readonly advertising?: "granted" | "denied" | "pending" | undefined;
	/**
	 * Whether they must be asked before anything is kept on their device;
	 * undefined where it was not needed, or the deployment could not say in time.
	 */
	readonly required: boolean | undefined;
	/** Their country, ISO 3166-1 alpha-2, upper case; null where unknown (Cloudflare's `XX`, Tor's `T1`). */
	readonly country: string | null;
	/**
	 * How they are counted before they answer (API.md §5.46, remote config's
	 * `consent.count`): by the daily hash, by the count cookie, page by page,
	 * or not at all. Said by `handle` and `bootstrapFor`, for a visitor who
	 * has not answered, where the Worker keeps the local flags feed to say it
	 * from (`countingOf`), and written into their page beside `required`;
	 * `consentOf` alone, which reads no feed, leaves it undefined, as it is
	 * wherever the feed is not had.
	 */
	readonly count?: CountingMode | undefined;
	/**
	 * Which way the project counts before an answer (API.md §5.46, remote
	 * config's `consent.before_answer`), said wherever `count` is, from the
	 * same feed: `hash`, as PostHog's cookieless mode counts everyone, their
	 * page then reading the device as PostHog's does; or `by_country`, where
	 * it names nothing of it. A feed from a deployment before the setting
	 * says `by_country`, as that deployment counts.
	 */
	readonly beforeAnswer?: BeforeAnswer | undefined;
	/** Whether their identity cookie may be read: a yes, or no answer where none is needed. */
	readonly mayRead: boolean;
	/**
	 * How `required` was had: by the project's rule as kept (`cached`); not yet,
	 * so taken as asked (`assumed required`); by the site's own setting
	 * (`set`); or not needed, as they answered (`answered`) or it was not
	 * asked (`not asked`).
	 */
	readonly decidedBy?: "cached" | "assumed required" | "set" | "answered" | "not asked" | undefined;
}

/** The visitor a request is for. */
export interface Visitor {
	/** Their Plovent distinct id: what their flags are asked for. Never set on a span. */
	readonly distinctId: string;
	/**
	 * Their anonymous id: random, made by the browser library on their first
	 * visit and again at each `reset()`, and merged into their person when they
	 * are identified. What `user.id` carries. Unknown for a posthog-js page's
	 * identified visitor, whose posthog-js keeps none.
	 */
	readonly anonymousId?: string | undefined;
	/** An identified person's id, rather than an anonymous visitor's. */
	readonly isIdentified: boolean;
	/** Their session, where the request names one that is still alive. */
	readonly sessionId?: string | undefined;
	/** The browser tab the request came from, where the page said. */
	readonly windowId?: string | undefined;
	/**
	 * Where it was read from: the page's tracing headers, its identity cookie,
	 * or the cookie posthog-js keeps, for a site moving from posthog-js; or
	 * `new`, a first visit's id made here (`firstVisitor`), which the page's
	 * response keeps in the identity cookie.
	 */
	readonly source: "headers" | "cookie" | "posthog-cookie" | "new";
	/**
	 * The cookieless visit they were carried from when they said yes, sealed,
	 * from their identity cookie (API.md §5.46): what their flags are asked
	 * with, so that the page answers as their browser does.
	 */
	readonly cookielessCarry?: string | undefined;
	/**
	 * The request says it is a bot's, for certain (`isBotRequest`): its user
	 * agent names a crawler, an AI agent's fetcher, an automated browser or an
	 * HTTP library, or Cloudflare verified it. Its page is shown every
	 * experiment's control, as `/flags` shows its browser (API.md §5.46).
	 */
	readonly bot?: boolean | undefined;
}

/** The release a Worker serves: a name and version, or a version alone. */
export type Release =
	| string
	| {
			readonly name?: string | undefined;
			readonly version?: string | undefined;
			readonly commit?: string | undefined;
	  };

/** What `cloudflare:workers`' `tracing.getActiveSpan()` returns, as far as this uses it. */
export interface SpanLike {
	readonly isTraced?: boolean;
	setAttributes(attributes: Record<string, string | number | boolean | undefined>): unknown;
	/** The span's ids (workerd 2026-10-26 on): its trace's, all zeros where observability is off. */
	spanContext?(): { readonly traceId?: string } | undefined;
}

/** `cloudflare:workers`' `tracing`, as far as this uses it. */
export interface TracingLike {
	getActiveSpan(): SpanLike | undefined;
}

export interface BootstrapOptions {
	/**
	 * How long the page's head waits for the visitor's flags, in milliseconds.
	 * Past it, the page goes without them and the browser asks itself, and the
	 * Worker asks no more for a minute. Default 150.
	 */
	timeoutMs?: number | undefined;
	/** Only these flags, and what they depend on. Default: all of them. */
	flagKeys?: readonly string[] | undefined;
	/**
	 * What a page's caching headers say once it may be written with what is
	 * one visitor's: their id, their flags, whether their country asks for
	 * consent and how it counts them before they answer. `"private"` (the
	 * default) keeps it out of every shared cache
	 * (`oneVisitors`); `"keep"` leaves the headers as the handler set them,
	 * for a site that knows no shared cache stores its pages.
	 */
	cache?: "private" | "keep" | undefined;
	/**
	 * A first visit's flags decided here too (default on where consent is
	 * handled here; where the site handles it itself, `consent: false`, only
	 * when `true`, and never with `pageviews`: `makesFirstVisitors`): a
	 * visitor with no identity cookie, where they may be kept on their device (`mayKeep`), is
	 * given an id here (`firstVisitor`), their page written with it and its
	 * flags, and the identity cookie set on the page's response, so the next
	 * page knows them before any script runs and the browser library takes
	 * the same visitor up. A visitor who must be asked first is given none:
	 * their page is decided as their browser's `/flags` decides a cookieless
	 * visitor's, by their visit's daily hash, where the feed carries the
	 * days' salts (`cookielessIdOf`). `false` leaves a first visit's flags to
	 * the browser, as before.
	 */
	firstVisit?: boolean | undefined;
	/**
	 * A page showing a variant kept in the location's cache (`caches.default`)
	 * by its variants (`variantCache`), where the handler lets it be shared
	 * (`storable`) and rendered it from the variants alone (it never read
	 * `snapshot()`), for a request carrying nothing of the site's own
	 * (`carriesCredentials`), and served from there to the next such visitor
	 * shown the same variants. Default on; `false` renders every such page.
	 */
	variantCache?: boolean | undefined;
	/**
	 * Which of a request's cookies the variant cache takes for the site's own
	 * (`carriesCredentials`), a request carrying one being rendered for its
	 * visitor alone. By default any cookie but Plovent's, Cloudflare's and
	 * the well-known analytics and ad cookies a page's scripts set and no
	 * server renders by (`ANALYTICS_COOKIES`: Google's, Meta's, Microsoft's,
	 * HubSpot's and the rest). `ignore` adds names to those passed over;
	 * `reads` names the cookies the site's handler does read, and then only
	 * those count. A name ending in `*` is a prefix.
	 */
	variantCacheCookies?: VariantCacheCookies | undefined;
}

/** Which of a request's cookies the variant cache takes for the site's own: see `BootstrapOptions.variantCacheCookies`. */
export interface VariantCacheCookies {
	/** Cookies besides the well-known analytics ones that no page is rendered by. */
	readonly ignore?: readonly string[] | undefined;
	/** The only cookies the site's handler reads; given, every other is passed over. */
	readonly reads?: readonly string[] | undefined;
}

/**
 * What a page is written with, as `window.__PLOVENT_BOOTSTRAP__`: the
 * visitor, their flags and what was decided of consent, `@plovent/browser`'s
 * `FlagsBootstrap`, which its client starts with.
 */
export type PageSnapshot = FlagsBootstrap;

/**
 * What `handle` gives the handler it wraps: the page's snapshot, and the
 * variants it is to be rendered with. Flags decided here, from the local
 * feed, are decided before the handler is called, so a page renders with
 * the variants its head is written with; flags asked of `/flags` are had
 * while it renders, and give it no variants.
 */
export interface PageContext {
	/**
	 * The page's snapshot (`PageSnapshot`), as its head is written with it;
	 * undefined where nothing is. The visitor's own: their id and every flag
	 * of theirs. A page whose handler reads it, at any time before the page
	 * is whole, is never kept for anyone else; one rendered from `variants`
	 * or `view()` alone may be.
	 */
	snapshot(): Promise<PageSnapshot | undefined>;
	/**
	 * What the page renders its experiments from, the same for anyone shown
	 * its variants (`PageView`): nothing of the visitor's, so a page rendered
	 * from it alone may be kept and served to the next such visitor, and the
	 * framework dehydrates it for the browser to hydrate with. Undefined
	 * where no flag was decided for the page.
	 */
	view(): Promise<PageView | undefined>;
	/**
	 * The experiments the page shows a variant of other than their control,
	 * by flag key: the variant's key. Empty where every one is its control,
	 * for a bot, or where the flags were not decided here.
	 */
	readonly variants: Readonly<Record<string, string>>;
	/**
	 * Those variants as one key (`variantVector`): what the page is kept by,
	 * with its view's digest (`viewDigest`). Empty for the control's page,
	 * which is the handler's own, untouched.
	 */
	readonly vector: string;
}

/**
 * A variant a page shows: its key, its value, a Rules v1 flag's payload, and
 * whether it is the experiment's control (`true` only, decided here), which
 * a browser's navigation shows a visitor in no arm of it, as the server did.
 */
export interface PageVariant {
	readonly variant: string;
	readonly value: unknown;
	readonly payload?: unknown;
	readonly control?: true;
}

/**
 * A page's experiments, as anyone shown its variants is shown them: by flag
 * key, the variant shown. Where its flags are decided here, every running
 * experiment among `bootstrap.flagKeys` (every one in the feed where none
 * are named), at the visitor's variant where it is one of `variants`, else
 * at its control: a function of the page's variants and the feed alone,
 * which is what the page is kept by. Where they were asked of `/flags`
 * (the page is never kept), the experiments that split the visitor. No
 * distinct id, no consent, no flag that is no experiment's, no reason, and
 * nothing read of the request: the visitor's own is their snapshot, which
 * their head is written with.
 */
export interface PageView {
	readonly experiments: Readonly<Record<string, PageVariant>>;
}

export interface WorkerOptions {
	/** The project's public token: whose cookie to read, and whose flags. */
	projectToken: string;
	/** The deployment's origin, such as `https://plovent.example.com`. Without it, no flags are written into pages. */
	host?: string | undefined;
	/** The release this Worker serves, set on its spans. */
	release?: Release | undefined;
	/**
	 * This build's own id, new each build, which the variant cache's keys
	 * carry beside the release's name, version and commit, so a deploy is
	 * never served a page kept by the one before, its hashed assets gone:
	 * `@plovent/vite`'s plugin sets one. Without it, give `release` a
	 * version or commit that changes with each deploy.
	 */
	buildId?: string | undefined;
	/**
	 * A returning visitor's flags written into their HTML pages. Default on,
	 * where `host` is set; `false` turns it off.
	 */
	bootstrap?: boolean | BootstrapOptions | undefined;
	/**
	 * The visitor's place read by no flag, as `/flags` reads none where the
	 * site's browser asks it with `geoip_disable`: flags decided here read no
	 * `$geoip_*` property and no `$request.country`, `region` or `is_eu`, and
	 * `/flags` asked from here is asked with `geoip_disable` and sent no
	 * place. Set it where the site's browser library disables GeoIP, so its
	 * first page and its browser agree. Default off.
	 */
	disableGeoip?: boolean | undefined;
	/** Each response's Ray ID and trace id named in `Server-Timing`. Default on; `false` turns it off. */
	serverTiming?: boolean | undefined;
	/** `cloudflare:workers`' `tracing`; read from the runtime by default. `null` sets nothing. */
	tracing?: TracingLike | null | undefined;
	/** The `fetch` the deployment is asked with: `binding`'s, or the global one, by default. */
	fetch?: typeof fetch | undefined;
	/**
	 * A service binding to the deployment, by its name in the site's own
	 * wrangler config, such as `PLOVENT`: remote config and flags are asked
	 * through it, not over the internet. A Worker on the deployment's own
	 * zone, the same account's workers.dev among them, needs one: Cloudflare
	 * answers a Worker's fetch of another on its own zone with error 1042.
	 * (`global_fetch_strictly_public` in the site's compatibility flags is
	 * the other way.) `fetch`, where given, wins.
	 */
	binding?: string | undefined;
	/** The Worker's `env`, where `binding` and `PLOVENT_FLAGS_TOKEN` are read from: `cloudflare:workers`' by default. */
	env?: Record<string, unknown> | undefined;
	/**
	 * A token with `feature_flag:read` (PostHog's `local_evaluation` preset),
	 * for the project's local flags feed over the internet: `env`'s
	 * `PLOVENT_FLAGS_TOKEN` by default, a secret. Through a service binding to
	 * the deployment's `Site` entrypoint none is needed.
	 */
	flagsToken?: string | undefined;
	/**
	 * Flags decided here, from the project's local flags feed, where it can be
	 * read (a binding, or a token). Default on; `false` asks `/flags` for each
	 * page as without one.
	 */
	localFlags?: boolean | undefined;
	/**
	 * What keeps a refresh behind the pages alive past their responses:
	 * `cloudflare:workers`' `waitUntil` by default, a framework's own where it
	 * has one.
	 */
	waitUntil?: ((promise: Promise<unknown>) => void) | undefined;
	/**
	 * Consent, as the site's browser library handles it: the visitor's answer
	 * read; for one who has not answered, the deployment asked whether they
	 * must be (by their country, `?country=`), their identity cookie left
	 * unread unless not, and each page told what was decided. Default
	 * `{ ask: "auto" }`; `false` reads the cookie whatever the visitor said,
	 * but for a no, and makes no first visit's visitor unless
	 * `bootstrap.firstVisit` is `true` (`makesFirstVisitors`): the site's own
	 * banner decides, and nothing here knows its answer.
	 */
	consent?: false | ConsentOptions | undefined;
	/**
	 * Told of a page that writing its bootstrap gave a new body, with the
	 * handler's response it came from, once the response to serve is final
	 * (its Ray ID named too): for a framework that keeps track of which body
	 * is the page's own and asks to be told, as TanStack Start did up to 1.168
	 * (`transferResponseBodyOwnership`), and would otherwise cancel the page
	 * it no longer recognises. Returns the response to serve.
	 */
	derive?: ((source: Response, derived: Response) => Response) | undefined;
	/**
	 * The page's Content-Security-Policy nonce for scripts, where its policy
	 * is set after this runs, as by a middleware outside this one: the
	 * bootstrap runs under it. A policy already on the response names its own,
	 * which is used first.
	 */
	nonce?: string | undefined;
	/**
	 * The visitors' capture served from the site's own address, at `path`
	 * (`/_p` unless said), and passed on through `binding`, or, where no
	 * binding reaches the deployment, over the internet with `proxySecret`
	 * (`proxyCapture`): what the browser's client sends to where it is told
	 * the site serves it. Default on where `binding` or `proxySecret` is set;
	 * `false` turns it off. Never over the internet without the secret, where
	 * the deployment would see the site's Worker in place of each visitor.
	 */
	firstParty?: boolean | { path?: string | undefined } | undefined;
	/**
	 * A proxy secret (`capture:proxy`, API.md §8), for a site the deployment's
	 * binding cannot reach, as on another Cloudflare account: the visitors'
	 * capture goes to the deployment over the internet with it, and their
	 * address and place, which the deployment then takes as theirs. `env`'s
	 * `PLOVENT_PROXY_SECRET` by default, a secret; the deployment is `host`,
	 * else `env`'s `PLOVENT_HOST`. Never sent anywhere but the deployment.
	 */
	proxySecret?: string | undefined;
	/**
	 * Page views recorded here, on the site's server, for a site whose pages
	 * run no capture script: each a `$pageview`, counted cookieless, as the
	 * browser library counts a visitor before consent, and sent to the
	 * deployment as first-party capture goes, through `binding`, else over
	 * the internet with `proxySecret`, with the visitor's address and place;
	 * with neither, nothing is sent, said once.
	 *
	 * - `"beacon"`: each view as its page reports it to the first-party path's
	 *   `/v` (`pageviewBeacon`), from `@plovent/browser/beacon`'s script of
	 *   about 1.2 KB: every page, a single-page app's own navigations, a
	 *   page restored from the back-forward cache and one prerendered then
	 *   shown among them, whether or not this Worker served it.
	 * - `"requests"`, or `true`: each page this serves (`wantsPageview`), with
	 *   no script in the page at all. A beacon's view is then answered and
	 *   dropped, not passed on to the deployment, which would count it again.
	 *
	 * Either way, an event of the site's own that a page's beacon reports
	 * (`capture`, a click's `data-plovent-event`) is recorded here as a view
	 * is, under its own name, its properties beside the page's.
	 *
	 * Default off. A page whose own script captures as well is counted twice.
	 */
	pageviews?: boolean | "requests" | "beacon" | undefined;
	/**
	 * Each page this serves (`wantsPageview`) counted at the deployment as a
	 * plain number by page, day and country, for everyone: a visitor who said
	 * no, one whose browser sends Global Privacy Control, and one whose page
	 * runs no script among them (`countServed`, API.md §5.46). No id, no hash,
	 * nothing read of the device, nothing kept of the visitor. `false` to
	 * count none. On unless set, wherever there is a way to the deployment.
	 */
	servedPages?: boolean | undefined;
	/**
	 * What search engines' crawlers were answered, counted at the deployment
	 * beside the pages served (API.md §5.49, `crawls`): each request of a
	 * crawler Cloudflare verified as a search engine's or an SEO tool's, or
	 * whose user agent names a search engine's (`Googlebot`, `bingbot`), with
	 * its status, a redirect's target, and of an HTML page whether it said
	 * noindex and where its canonical points, read as the page streams past,
	 * never held or slowed. And each page not found (404 or 410) a person
	 * navigated to, with where the link to it was: the referring page's path
	 * on the site, else the other site's host; nothing of the person. Where
	 * the fetch handler is wrapped (`serveForAgents`), counted there, as it
	 * sees every request the Worker answers; else by `handle`. `false` to
	 * count neither. On wherever `servedPages` is.
	 */
	crawls?: boolean | undefined;
	/**
	 * What the site's build says of its Generative Slots (`@plovent/vite`'s
	 * `plovent/slots.js`, `SlotManifest`): which routes render each slot,
	 * so a page's view and variant vector hold only the slot experiments its
	 * route can show; and the fragments rendered for each prerendered page's
	 * live slot variants, which such a page, had from the static assets
	 * (`binding`) rather than `next`, is shown its variant by. None: every
	 * experiment on every page, as before.
	 */
	slots?: SlotManifest | null | undefined;
	/**
	 * Markdown versions of the site's pages, for agents (`markdown.ts`): made
	 * here from the page's own HTML, never written for agents alone. A
	 * request whose `Accept` prefers `text/markdown` is answered Markdown at
	 * the page's URL (`negotiate`); `<path>.md` is, where the Worker's fetch
	 * handler is wrapped (`serveForAgents`: `paths`). Each Markdown response
	 * carries `contentSignal` (`search=yes, ai-input=yes, ai-train=no` unless
	 * said) and is counted at the deployment beside pages served, as an
	 * agent's request (`web_ai_bots`' `agents`). An agent recognised as a bot
	 * is shown every experiment's control, as its HTML is; a person's browser
	 * asking for Markdown, their own variants. Default on; `false` turns it off.
	 */
	markdown?: boolean | MarkdownOptions | undefined;
	/**
	 * Forms posted to the site's own address (`forms.ts`, API.md §5.65):
	 * `<form method="post" action="/_p/f/<form>">`, its `_gotcha` honeypot
	 * and Turnstile token (`turnstileSecret`, else `env.TURNSTILE_SECRET_KEY`)
	 * checked here, handed to the deployment as first-party capture goes,
	 * through `binding` or with `proxySecret`, and answered with a redirect
	 * (without script) or JSON (a `fetch`); agents post to
	 * `/_p/f/<form>/agent`. A person's submission is recorded as
	 * `form_submitted`, with no value of it. Default on; `false` turns it off.
	 */
	forms?: boolean | FormsOptions | undefined;
	/**
	 * Campaign links followed on the site's own address (`links.ts`, API.md
	 * §5.71): `true` answers `/go/<key>`, `{ path: "/r" }` under a path of the
	 * site's own. The deployment is asked where the link lands, as first-party
	 * capture goes, through `binding` or with `proxySecret`, counts the click
	 * (never a prefetch's, a preview's or a bot's), and the visitor is
	 * redirected. `former` lists the paths the site answered under before,
	 * each followed as `path` is, so a changed path breaks no link already
	 * shared: never drop one while its links are out. A key that is no
	 * link's is the site's own page to answer. Set the project's
	 * `links.site_path` to the same path, so each link lists its address on
	 * the site. Default off.
	 */
	links?: boolean | LinksOptions | undefined;
	/**
	 * The site's tools for AI agents (`site-tools.ts`): an MCP endpoint at
	 * `<first-party path>/mcp` (`/_p/mcp`) with `list_pages`, `get_page` and
	 * a tool for each form `forms` names, its Server Card at
	 * `/_p/mcp/server-card`, the site's AI Catalog at
	 * `/.well-known/ai-catalog.json` (where the site has none of its own),
	 * and a line in its `llms.txt`, where the Worker's fetch handler is
	 * wrapped (`serveForAgents`). Each call recorded as `tool_called`. Off
	 * unless `true` or `{ mcp: true }`.
	 */
	siteTools?: boolean | SiteToolsOptions | undefined;
}

/** Where a site serves its visitors' capture from its own address, unless it says. */
export const FIRST_PARTY_PATH = "/_p";

/** The header the deployment reads a proxied visitor's place from, through its `Site` entrypoint or from a trusted proxy. */
export const VISITOR_HEADER = "x-plovent-visitor";

/** The header a trusted proxy's secret goes in, over the internet. */
export const PROXY_HEADER = "x-plovent-proxy";

/** The header a trusted proxy names its visitor's address in. */
export const CLIENT_IP_HEADER = "x-plovent-client-ip";

/** What of a visitor's `request.cf` is passed on with their capture: where they are, and their network. */
const PLACE_KEYS = [
	"country",
	"region",
	"regionCode",
	"city",
	"postalCode",
	"continent",
	"latitude",
	"longitude",
	"timezone",
	"asn",
	"asOrganization",
] as const;

/**
 * Of Bot Management's verdict on a visitor, where the site's zone has it,
 * only what the deployment's bot filter reads: the score, whether
 * Cloudflare verified the bot, and a verified bot's category
 * (`cf.verifiedBotCategory`), which the audit counts it by where its user
 * agent names nothing; and whether it is a signed agent, one Cloudflare
 * checked the Web Bot Auth signature of (`botManagement.signedAgent`),
 * which an agent's request is counted by (`web_ai_bots`' `agents`).
 * Undefined for a zone without it.
 */
function botVerdictOf(
	cf: Record<string, unknown> | undefined,
):
	| { score?: number; verifiedBot?: boolean; signedAgent?: boolean; verifiedBotCategory?: string }
	| undefined {
	const management = cf?.botManagement;
	if (typeof management !== "object" || management === null) return undefined;
	const { score, verifiedBot, signedAgent } = management as Record<string, unknown>;
	const category = cf?.verifiedBotCategory;
	const verdict = {
		...(typeof score === "number" ? { score } : {}),
		...(typeof verifiedBot === "boolean" ? { verifiedBot } : {}),
		...(typeof signedAgent === "boolean" ? { signedAgent } : {}),
		...(verifiedBot === true && typeof category === "string" && category !== ""
			? { verifiedBotCategory: category }
			: {}),
	};
	return Object.keys(verdict).length > 0 ? verdict : undefined;
}

/** The path the site serves capture at, where it does: `firstParty`'s, under a binding or with a proxy secret. */
export function firstPartyPath(
	options: Pick<WorkerOptions, "firstParty" | "binding" | "proxySecret">,
): string | undefined {
	const { firstParty } = options;
	// On by default only where the deployment is bound, or trusts the site's secret.
	if (
		firstParty === false ||
		(firstParty === undefined && !options.binding && !options.proxySecret)
	)
		return undefined;
	const path = (typeof firstParty === "object" && firstParty.path) || FIRST_PARTY_PATH;
	const trimmed = path.replace(/^\/+|\/+$/gu, "");
	return trimmed ? `/${trimmed}` : undefined;
}

/** A string setting from `env` (`cloudflare:workers`' by default); undefined where it is unset or empty. */
async function envString(
	name: string,
	env: Record<string, unknown> | undefined,
): Promise<string | undefined> {
	const value = (env ?? (await workersEnv()))?.[name];
	return typeof value === "string" && value.trim() !== "" ? value.trim() : undefined;
}

/** How a visitor's capture reaches the deployment, where it can. */
interface CaptureRoute {
	/** What sends it: undefined where nothing reaches the deployment. */
	readonly send: typeof fetch | undefined;
	/** The deployment: `host`, else `env`'s `PLOVENT_HOST`. */
	readonly host: string | undefined;
	/** The proxy secret, where it goes over the internet with one. */
	readonly secret: string | undefined;
}

/**
 * The way a visitor's capture takes to the deployment: through the service
 * binding where the Worker has it (`fetch`, where given without a proxy
 * secret, for tests); else over the internet, where the deployment trusts
 * the site's proxy secret; else none.
 */
async function captureRoute(
	options: Pick<WorkerOptions, "binding" | "fetch" | "env" | "host">,
	secret: string | undefined,
): Promise<CaptureRoute> {
	const bound = options.binding ? await bindingFetch(options.binding, options.env) : undefined;
	const host = options.host ?? (await envString("PLOVENT_HOST", options.env));
	const overInternet = !bound && secret !== undefined && host !== undefined;
	const chosen: typeof fetch | undefined = bound
		? (options.fetch ?? bound)
		: overInternet
			? (options.fetch ?? ((input, init) => globalThis.fetch(input, init)))
			: options.fetch;
	// Whichever it is, called through a closure and never as `route.send(…)`: a method call,
	// which workerd refuses with "Illegal invocation" for its own `fetch`, the global's or one
	// a site handed over as `fetch: fetch`.
	const send: typeof fetch | undefined = chosen ? (input, init) => chosen(input, init) : undefined;
	return { send, host, secret: overInternet ? secret : undefined };
}

/** What to set, where `what` has no way to the deployment. */
function noRoute(
	what: string,
	options: Pick<WorkerOptions, "binding">,
	host: string | undefined,
): string {
	return `Plovent: ${what} has no way to the deployment: ${
		options.binding
			? `this Worker has no service binding \`${options.binding}\` (\`"services": [{ "binding": "${options.binding}", "service": "<the deployment's Worker>", "entrypoint": "Site" }]\` in wrangler.jsonc, on the deployment's account)`
			: "bind the deployment's `Site` entrypoint (`server: { binding: \"PLOVENT\" }`, on the deployment's account)"
	}, or, on any other account, set PLOVENT_PROXY_SECRET (a proxy secret: POST /v0/tokens with "scopes": ["capture:proxy"]) as a secret${host ? "" : " and PLOVENT_HOST to the deployment's URL"}`;
}

/**
 * Capture V1's `Authorization`, where a request to `path`, below the
 * first-party path, carries it: the project's public token as a bearer,
 * which a batch names nowhere else (PostHog's Capture V1, `POST /i/v1/…`,
 * as `@plovent/browser` sends its events). At most 64 printable characters,
 * as the deployment takes a token. Anything else under that header is the
 * site's own, such as the Basic credentials a browser sends a site behind a
 * password, or a session's bearer: undefined.
 */
function captureToken(request: Request, path: string): string | undefined {
	if (!path.startsWith("/i/v1/")) return undefined;
	const given = request.headers.get("authorization")?.trim() ?? "";
	return /^bearer [\x21-\x7e]{1,64}$/iu.test(given) ? given : undefined;
}

/**
 * A visitor's request headers as the deployment takes a proxied visitor's:
 * the site's cookies and any `Authorization` of the site's left behind (a
 * capture to `capturePath` keeps Capture V1's own, `captureToken`), where
 * Cloudflare placed them in `x-plovent-visitor`, and, over the internet
 * (`secret`), the secret and their address in place of Cloudflare's own
 * headers, which there describe this Worker's request rather than theirs.
 */
function visitorHeaders(
	request: Request,
	secret: string | undefined,
	capturePath?: string,
): Headers {
	const headers = new Headers(request.headers);
	headers.delete("cookie");
	headers.delete("authorization");
	const token = capturePath === undefined ? undefined : captureToken(request, capturePath);
	if (token) headers.set("authorization", token);
	// A proxy's headers are the site's to set, never its visitor's; nor is the site's own signature.
	headers.delete(PROXY_HEADER);
	headers.delete(CLIENT_IP_HEADER);
	headers.delete(SITE_SIGNATURE_HEADER);
	const cf = (request as { cf?: Record<string, unknown> }).cf;
	const place: Record<string, unknown> = Object.fromEntries(
		PLACE_KEYS.flatMap((key) => (cf?.[key] === undefined ? [] : [[key, cf[key]]])),
	);
	const verdict = botVerdictOf(cf);
	if (verdict) place.botManagement = verdict;
	headers.set(VISITOR_HEADER, encodeURIComponent(JSON.stringify(place)));
	if (secret !== undefined) {
		const address = request.headers.get("cf-connecting-ip");
		// Named first, then deleted: deleting while iterating `Headers` skips names.
		const hops = Array.from(headers.keys()).filter(
			(name) => name.startsWith("cf-") || name === "x-forwarded-for" || name === "x-real-ip",
		);
		for (const name of hops) headers.delete(name);
		headers.set(PROXY_HEADER, secret);
		if (address) headers.set(CLIENT_IP_HEADER, address);
	}
	return headers;
}

/**
 * A visitor's capture, sent to the site's own address under `firstParty`'s
 * path, passed on to the deployment as its `/posthog/…`; undefined for any
 * other request. Through the service binding (`fetch`, where given without
 * a proxy secret, for tests); else, with a proxy secret, over the internet,
 * the secret, the visitor's `CF-Connecting-IP` and their place in the
 * headers the deployment trusts it for (API.md §5.46). Never over the
 * internet without one: the deployment would take the site's Worker for
 * each visitor, and limit them all as one. The visitor's cookies for the
 * site and any `Authorization` of the site's stay here; Capture V1's own
 * goes on with a batch (`/i/v1/…`), the project's public token as a bearer,
 * which the batch names nowhere else. Nothing the deployment answers sets a
 * cookie on the site. A page served (`SERVED_PATH`) is never passed on, 403:
 * it is this Worker's to count, and the deployment takes its word for it.
 */
export async function proxyCapture(
	request: Request,
	options: Pick<WorkerOptions, "firstParty" | "binding" | "fetch" | "env" | "host" | "proxySecret">,
): Promise<Response | undefined> {
	const secret = options.proxySecret ?? (await envString("PLOVENT_PROXY_SECRET", options.env));
	const path = firstPartyPath({ ...options, proxySecret: secret });
	if (!path) return undefined;
	const url = new URL(request.url);
	if (url.pathname !== path && !url.pathname.startsWith(`${path}/`)) return undefined;
	// A page served is this Worker's to count (`countServed`), never a visitor's to
	// send: passed on, it would reach the deployment as the site's own word, and
	// count whatever host and path it named. Answered as the deployment answers one
	// sent to it from the internet.
	// A form's submission is this Worker's to hand over (`forms.ts`), as a page served is to count,
	// and so is where a link followed on the site lands (`links.ts`): its click is counted by it.
	if (
		`/posthog${url.pathname.slice(path.length)}` === SERVED_PATH ||
		`/posthog${url.pathname.slice(path.length)}` === FORM_INTAKE_PATH ||
		`/posthog${url.pathname.slice(path.length)}` === LINK_INTAKE_PATH
	) {
		return new Response("A page served is counted by the site's own server", {
			status: 403,
			headers: { "content-type": "text/plain" },
		});
	}
	const route = await captureRoute(options, secret);
	if (!route.send) {
		const missing = noRoute(`capture at ${path}`, options, route.host);
		warnOnce(`first-party:${options.binding ?? ""}:${route.host ?? ""}`, missing);
		return new Response(missing, { status: 503, headers: { "content-type": "text/plain" } });
	}
	const send = route.send;
	const below = url.pathname.slice(path.length);
	const target = new URL(
		`/posthog${below}${url.search}`,
		route.host ?? "https://deployment.invalid",
	);
	const headers = visitorHeaders(request, route.secret, below);
	const bodied = request.method !== "GET" && request.method !== "HEAD";
	let answered: Response;
	try {
		answered = await send(
			new Request(target, {
				method: request.method,
				headers,
				// Streamed as it comes: `duplex` is what Node asks of a streamed body, and workerd lets be.
				...(bodied ? { body: request.body, duplex: "half" } : {}),
				redirect: "manual",
			} as RequestInit),
		);
	} catch {
		return new Response(null, { status: 502 });
	}
	const response = new Response(answered.body, answered);
	response.headers.delete("set-cookie");
	return response;
}

/** Where a site's Worker hands a form's submission to the deployment (`forms.ts`). */
export const FORM_INTAKE_PATH = "/posthog/form";

/** Of the visitor's request's headers, those that described it alone: never passed on with another. */
function withoutRequestHeaders(headers: Headers): Headers {
	for (const name of Array.from(headers.keys())) {
		if (
			name.startsWith("if-") ||
			name.startsWith("content-") ||
			name === "range" ||
			name === "accept" ||
			name === "origin" ||
			name === "referer"
		) {
			headers.delete(name);
		}
	}
	return headers;
}

/**
 * A form posted to the site's own address (`<first-party path>/f/<form>`,
 * `forms.ts`), whatever `firstParty` says of capture; undefined for any other
 * request, or where `forms` is `false`. Handed to the deployment through the
 * binding as the site's own request, which no visitor's request through it
 * is (theirs carries `x-plovent-visitor`), or over the internet with the
 * proxy secret and the visitor's address; `form_submitted` sent as the
 * visitor's capture, with their headers. The visitor is named as their page
 * would name them: not one who said no, and only where their cookie may be
 * read; their variants decided from the local flags feed, as their page's
 * were, where it is had.
 */
async function formSubmission(
	request: Request,
	options: WorkerOptions,
	at: number,
): Promise<Response | undefined> {
	if (options.forms === false) return undefined;
	const asked = formAsked(request, firstPartyBase(options));
	if (!asked) return undefined;
	const secret = options.proxySecret ?? (await envString("PLOVENT_PROXY_SECRET", options.env));
	const route = await captureRoute(options, secret);
	const deployment = (path: string) => new URL(path, route.host ?? "https://deployment.invalid");
	let resolved: WorkerOptions = options;
	try {
		resolved = { ...options, fetch: await deploymentFetch(options) };
	} catch {
		// the internet, then
	}
	type Seen = { distinctId?: string; sessionId?: string; saysNo: boolean };
	let seen: Promise<Seen> | undefined;
	const visitor = (): Promise<Seen> =>
		(seen ??= (async (): Promise<Seen> => {
			if (await saysNo(request, resolved)) return { saysNo: true };
			const decided =
				resolved.consent === false
					? undefined
					: await consentOf(request, resolved, { ask: true }).catch(() => undefined);
			const named =
				decided?.choice === "denied"
					? undefined
					: visitorOf(request, resolved.projectToken, Date.now(), {
							cookies: decided ? decided.mayRead : true,
						});
			return named
				? {
						saysNo: false,
						distinctId: named.distinctId,
						...(named.sessionId ? { sessionId: named.sessionId } : {}),
					}
				: { saysNo: false };
		})());
	const io: FormIo = {
		turnstileSecret: await envString("TURNSTILE_SECRET_KEY", options.env),
		waitUntil: (task) => inBackground(task, options),
		intake: (body) => {
			if (!route.send) {
				warnOnce(
					`forms:${options.binding ?? ""}:${route.host ?? ""}`,
					noRoute("forms", options, route.host),
				);
				return undefined;
			}
			// Through the binding, the site's own word: no visitor's header, which would make it theirs.
			const headers = route.secret
				? withoutRequestHeaders(visitorHeaders(request, route.secret))
				: new Headers();
			headers.set("content-type", "application/json");
			const text = JSON.stringify(body);
			const send = route.send;
			// Over the internet, signed: the secret alone is what any proxy of the site's sends too.
			return (async () => {
				if (route.secret)
					headers.set(
						SITE_SIGNATURE_HEADER,
						await siteSignature(route.secret, FORM_INTAKE_PATH, text),
					);
				return send(
					new Request(deployment(FORM_INTAKE_PATH), { method: "POST", headers, body: text }),
				);
			})();
		},
		capture: async (event) => {
			if (!route.send) return;
			const headers = withoutRequestHeaders(visitorHeaders(request, route.secret));
			headers.set("content-type", "application/json");
			const named = typeof event.distinct_id === "string";
			// The visitor's answer about advertising, as the browser library says it on its events, for
			// the conversions destinations (a form sent may be one): the event's own word first.
			const advertising = named
				? storedAnswer(
						request.headers.get("cookie") ?? "",
						options.projectToken,
						ADVERTISING_SUFFIX,
					)
				: undefined;
			await route.send(
				new Request(deployment("/posthog/batch/"), {
					method: "POST",
					headers,
					body: JSON.stringify({
						api_key: options.projectToken,
						batch: [
							{
								...event,
								distinct_id: named ? event.distinct_id : COOKIELESS_SENTINEL,
								properties: {
									...(advertising ? { ad_consent: advertising === "granted" } : {}),
									...(event.properties as Record<string, unknown>),
									...(named ? {} : { $cookieless_mode: true }),
									token: options.projectToken,
								},
							},
						],
					}),
				}),
			);
		},
		visitor,
		variants: async () => {
			const { distinctId } = await visitor();
			if (!distinctId) return {};
			const local = await localPlanned(resolved, await boundTo(options));
			if (local?.way !== "local" || !local.feed) return {};
			// The page they sent it from, as its own request was decided.
			const referer = request.headers.get("referer");
			const page =
				referer && URL.canParse(referer) && new URL(referer).host === new URL(request.url).host
					? new Request(referer, { headers: request.headers })
					: request;
			const answered = await localFlags(
				local.feed,
				{ distinctId, returning: true },
				{
					request: page,
					cf: (request as { cf?: unknown }).cf,
					now: Date.now(),
					geoipDisable: options.disableGeoip,
				},
			);
			return variantKeysOf(answered.response.flags);
		},
	};
	return submitForm(
		request,
		asked,
		{
			projectToken: options.projectToken,
			forms: typeof options.forms === "object" ? options.forms : undefined,
		},
		io,
		at,
	);
}

/**
 * A campaign link followed on the site's own address (`links.ts`, API.md
 * §5.71): the deployment asked where it lands, as the site's own word, and
 * the visitor redirected there, never kept by a cache. Undefined for any
 * other request, where `links` is off, for a key the deployment says is no
 * link's, and where nothing reaches the deployment: the site's own page
 * answers then. A deployment that fails, refuses or takes over
 * `LINK_WAIT_MS` sends the visitor to the site's front page: a shared link
 * never ends in an error.
 */
async function followedLink(
	request: Request,
	options: WorkerOptions,
): Promise<Response | undefined> {
	if (options.links === undefined || options.links === false) return undefined;
	const { paths, refused } = linkPathsOf(options.links, firstPartyBase(options));
	for (const { path, why } of refused) {
		warnOnce(`links-path:${path}`, `Plovent: links are not followed under \`${path}\`: it ${why}`);
	}
	const key = linkAsked(request, paths);
	if (key === undefined) return undefined;
	const secret = options.proxySecret ?? (await envString("PLOVENT_PROXY_SECRET", options.env));
	const route = await captureRoute(options, secret);
	if (!route.send) {
		warnOnce(
			`links:${options.binding ?? ""}:${route.host ?? ""}`,
			noRoute("links", options, route.host),
		);
		return undefined;
	}
	const url = new URL(request.url);
	const home = () =>
		new Response(null, {
			status: 302,
			headers: { location: new URL("/", url).href, "cache-control": "no-store" },
		});
	// Through the binding, the site's own word: no visitor's header, which would make it theirs.
	const headers = route.secret
		? withoutRequestHeaders(visitorHeaders(request, route.secret))
		: new Headers();
	headers.set("content-type", "application/json");
	const body = JSON.stringify({
		api_key: options.projectToken,
		key,
		query: url.search.slice(1),
		host: url.host,
		referrer: request.headers.get("referer"),
		counted: request.method === "GET" && !isPrefetch(request.headers),
		// Whose request it was, for the deployment to leave bots out and hold the limit: kept nowhere.
		visitor: {
			address: request.headers.get("cf-connecting-ip"),
			country: countryOf(request),
			user_agent: request.headers.get("user-agent"),
		},
	});
	let answered: Response;
	try {
		// Over the internet, signed: the secret alone is what any proxy of the site's sends too.
		if (route.secret)
			headers.set(SITE_SIGNATURE_HEADER, await siteSignature(route.secret, LINK_INTAKE_PATH, body));
		answered = await route.send(
			new Request(new URL(LINK_INTAKE_PATH, route.host ?? "https://deployment.invalid"), {
				method: "POST",
				headers,
				body,
				signal: AbortSignal.timeout(LINK_WAIT_MS),
			}),
		);
	} catch {
		return home();
	}
	// No link under that key: a page of the site's own may live there.
	if (answered.status === 404) return undefined;
	if (!answered.ok) {
		warnOnce(
			`links-answer:${answered.status}`,
			`Plovent: the deployment answered ${answered.status} to a link followed on the site`,
		);
		return home();
	}
	const landing = landingOf(await answered.json().catch(() => undefined));
	if (landing === undefined) return home();
	return new Response(null, {
		status: 302,
		headers: { location: landing, "cache-control": "no-store" },
	});
}

/** A path IndexNow's key file could be at: the deployment's keys are 32 lowercase hex characters. */
const INDEXNOW_KEY_PATH = /^\/([0-9a-f]{32})\.txt$/u;

/**
 * IndexNow's key file (API.md §5.72): `GET` or `HEAD /<key>.txt`, where the
 * project sets `indexnow` and `<key>` is its key, answered with the key as
 * UTF-8 plain text, which is what IndexNow's search engines check a post by
 * (indexnow.org's documentation, read 2026-12-13). The key is the local
 * flags feed's, read where local flags are off too, as landing pages read
 * it; before it is had, waited for at most `PREVIEW_FEED_WAIT_MS`, on that
 * one path alone. Undefined for anything else, the site's own then: any
 * other path, a key not the project's, IndexNow off, and a Worker that
 * cannot read the feed (no `Site` binding, no `PLOVENT_FLAGS_TOKEN`), whose
 * deployment's posts IndexNow then refuses 403, said on the Connections page.
 */
async function indexNowKeyFile(
	request: Request,
	given: WorkerOptions,
): Promise<Response | undefined> {
	if (request.method !== "GET" && request.method !== "HEAD") return undefined;
	const asked = INDEXNOW_KEY_PATH.exec(new URL(request.url).pathname)?.[1];
	if (!asked || !given.host) return undefined;
	let options = given;
	let bound = false;
	try {
		bound = await boundTo(given);
		options = { ...given, fetch: await deploymentFetch(given) };
	} catch {
		// the internet, then
	}
	const feed = await waitedFeed({ ...options, localFlags: true }, bound);
	if (indexNowKeyOf(feed) !== asked) return undefined;
	return new Response(request.method === "HEAD" ? null : asked, {
		headers: {
			"content-type": "text/plain; charset=utf-8",
			"cache-control": "public, max-age=300",
			"x-robots-tag": "noindex",
		},
	});
}

/** Where a page's beacon reports its view, below the first-party path: `/_p/v`. */
export const BEACON_PATH = "/v";

/** The first-party path as named, whether or not capture is served there: `/_p` unless said. */
function firstPartyBase(options: Pick<WorkerOptions, "firstParty">): string {
	const path =
		(typeof options.firstParty === "object" && options.firstParty.path) || FIRST_PARTY_PATH;
	const trimmed = path.replace(/^\/+|\/+$/gu, "");
	return trimmed ? `/${trimmed}` : FIRST_PARTY_PATH;
}

/** Whether a request is a page's beacon, `POST <first-party path>/v`. */
function isBeacon(request: Request, options: Pick<WorkerOptions, "firstParty">): boolean {
	return (
		request.method === "POST" &&
		new URL(request.url).pathname === `${firstPartyBase(options)}${BEACON_PATH}`
	);
}

/** An `Origin`'s host; empty for one that is none. */
function originHost(origin: string): string {
	try {
		return new URL(origin).host;
	} catch {
		return "";
	}
}

/**
 * A page's view as its own beacon reports it (`@plovent/browser/beacon`),
 * `POST <first-party path>/v`, where `pageviews` is `"beacon"`: recorded as a
 * view this Worker served would be (`recordPageview`), from the visitor's own
 * request, with the page, referrer, title and time zone the beacon names and
 * the screen and viewport it measured, for this Worker's project whatever
 * project the beacon names. Only a page of the site's own, whose host is the
 * one the beacon came to, sent from a page of the site (its `Origin`), but
 * for one's `www.` (`oneSite`). Answered at once, 204, the view recorded
 * behind it; 400 for what is no beacon. A visitor who said no (the consent
 * cookie) is answered and not recorded, as a page they are served is not,
 * whoever handles consent. Where
 * `pageviews` is `"requests"`, every page served is recorded already: a
 * beacon's view is answered, 204, and dropped. An event of the site's own
 * the beacon reports (`capture`, a click's `data-plovent-event`) is recorded
 * either way, under its name, with the beacon's id as its uuid. Undefined
 * for any other request.
 */
export async function pageviewBeacon(
	request: Request,
	options: WorkerOptions,
	at: number = Date.now(),
): Promise<Response | undefined> {
	const answered = () =>
		new Response(null, { status: 204, headers: { "cache-control": "no-store" } });
	if (!isBeacon(request, options)) return undefined;
	const served = options.pageviews === true || options.pageviews === "requests";
	if (!served && options.pageviews !== "beacon") return undefined;
	const host = new URL(request.url).host;
	let view: ReturnType<typeof readBeacon>;
	try {
		const text = await boundedText(request, BEACON_MAX_BYTES);
		view = text === undefined ? undefined : readBeacon(text);
	} catch {
		view = undefined;
	}
	// Every page served is counted already: its beacon's view, or what is none, answered and dropped.
	if (served && view?.event === undefined) return answered();
	const origin = request.headers.get("origin");
	if (
		!view ||
		!oneSite(view.url.host, host) ||
		(origin !== null && origin !== "null" && !oneSite(originHost(origin), view.url.host))
	) {
		return new Response(null, { status: 400 });
	}
	if (await saysNo(request, options)) {
		return answered();
	}
	inBackground(
		recordPageview(request, options, at, {
			url: view.url.href,
			referrer: view.referrer,
			title: view.title,
			timezone: view.timezone,
			measured: view.measured,
			library: BEACON_LIBRARY,
			event: view.event,
			properties: view.properties,
			id: view.id,
			// The count cookie's id the beacon read, where the request's own cookies do not carry it.
			...(view.countId ? { countId: view.countId } : {}),
		}),
		options,
	);
	return answered();
}

/** Where a page served is counted at the deployment, below its PostHog prefix. */
export const SERVED_PATH = "/posthog/served";

/**
 * A page this Worker served, counted at the deployment (`SERVED_PATH`): its
 * host and path, and nothing else of it. The visitor's headers go with it
 * only for the deployment to leave bots out and place the count in a
 * country, as a proxied visitor's capture goes (`visitorHeaders`, their
 * cookies left behind), and are kept nowhere. Where nothing reaches the
 * deployment, nothing is said: page views and capture say it.
 */
async function countServed(
	request: Request,
	options: WorkerOptions,
	kind?: AgentRequestKind | "missing",
	said: Readonly<Record<string, unknown>> = {},
): Promise<void> {
	const secret = options.proxySecret ?? (await envString("PLOVENT_PROXY_SECRET", options.env));
	const route = await captureRoute(options, secret);
	if (!route.send) return;
	const url = new URL(request.url);
	const headers = visitorHeaders(request, route.secret);
	// What described the page's own request means nothing to the count.
	for (const name of Array.from(headers.keys())) {
		if (
			name.startsWith("if-") ||
			name.startsWith("content-") ||
			name === "range" ||
			name === "accept"
		) {
			headers.delete(name);
		}
	}
	headers.set("content-type", "application/json");
	const body = JSON.stringify({
		api_key: options.projectToken,
		host: url.host,
		path: url.pathname,
		...(kind ? { kind } : {}),
		...said,
	});
	// Over the internet, signed: the secret alone is what any proxy of the site's sends too.
	if (route.secret)
		headers.set(SITE_SIGNATURE_HEADER, await siteSignature(route.secret, SERVED_PATH, body));
	await route.send(
		new Request(new URL(SERVED_PATH, route.host ?? "https://deployment.invalid"), {
			method: "POST",
			headers,
			body,
		}),
	);
}

/**
 * What an agent asked of the site, counted at the deployment beside pages
 * served (`web_ai_bots`' `agents`): a page's Markdown by negotiation
 * (`markdown`), at its `.md` path (`md`), and `/llms.txt` or
 * `/llms-full.txt` (`llms_txt`); and anything a search engine's crawler
 * asked, with what it was answered (`crawl`, `crawls`).
 */
export type AgentRequestKind = "markdown" | "md" | "llms_txt" | "crawl";

/** The files llmstxt.org names, counted where the Worker serves them. */
export const LLMS_TXT_PATHS: readonly string[] = ["/llms.txt", "/llms-full.txt"];

/**
 * An agent's request counted (`AgentRequestKind`), in the background: as a
 * page served is, its host, path and the visitor's headers for the
 * deployment to name the agent by, its user agent's name, Cloudflare's
 * verified bot category and whether Cloudflare checked its Web Bot Auth
 * signature; not left out for being a bot's, as an agent's request is one.
 * Nothing is sent where nothing reaches the deployment, or `servedPages` is
 * `false`.
 */
export function countAgentRequest(
	request: Request,
	kind: AgentRequestKind,
	options: WorkerOptions,
): void {
	if (options.servedPages === false) return;
	inBackground(
		countServed(request, options, kind).catch(() => undefined),
		options,
	);
}

/**
 * The projects whose fetch handler this isolate has seen wrapped
 * (`serveForAgents`), by token: there crawls and pages not found are
 * counted, as it sees every request the Worker answers, and `handle`,
 * which it runs inside, leaves them to it, so none is counted twice.
 */
const wrappedFetch = new Set<string>();

/**
 * Whether a response is a page not found a person navigated to: a `GET`
 * for a page (`Sec-Fetch-Dest: document`, or an `Accept` of `text/html`
 * from a browser sending no fetch metadata), no prefetch, answered 404 or
 * 410.
 */
function notFoundNavigation(request: Request, response: Response): boolean {
	if (request.method !== "GET" || (response.status !== 404 && response.status !== 410)) {
		return false;
	}
	const destination = request.headers.get("sec-fetch-dest");
	const navigation =
		destination !== null
			? destination === "document"
			: (request.headers.get("accept") ?? "").includes("text/html");
	return navigation && !isSpeculative(request);
}

/**
 * A search crawl's answer and a person's page not found, counted in the
 * background (`crawls`, API.md §5.49): the response served in place of
 * `response`, an HTML page read as it streams past for a crawl, else
 * `response` itself. Nothing where `crawls` or `servedPages` is `false`,
 * and nothing that fails the response.
 */
function countCrawl(request: Request, response: Response, options: WorkerOptions): Response {
	if (options.servedPages === false || options.crawls === false) return response;
	if (request.method !== "GET" && request.method !== "HEAD") return response;
	try {
		const crawler = searchCrawlerOf(request);
		const url = new URL(request.url);
		if (crawler !== undefined) {
			const read = crawlRead(response, url, crawler, request.method === "GET");
			inBackground(
				read.facts
					.then((facts) => countServed(request, options, "crawl", { ...facts }))
					.catch(() => undefined),
				options,
			);
			return read.response;
		}
		if (notFoundNavigation(request, response) && !isBotRequest(request)) {
			const referrer = referrerOf(request.headers.get("referer"), url, oneSite);
			inBackground(
				countServed(request, options, "missing", {
					status: response.status,
					...(referrer ? { referrer } : {}),
				}).catch(() => undefined),
				options,
			);
		}
	} catch {
		// the response is served whatever happens here
	}
	return response;
}

/** The library a page view recorded here names, as its `$lib`: one this Worker served. */
export const PAGEVIEW_LIBRARY = "plovent-worker";

/** The library a view its page's beacon reported names, as its `$lib`, as the deployment's do. */
export const BEACON_LIBRARY = "plovent-beacon";

/** How long a page view waits for its page's title to stream past before it goes without. */
const TITLE_WAIT_MS = 5_000;

/**
 * Whether a request asks for a page only in case it is shown: a link's
 * prefetch, or a prerender (`Sec-Purpose`, and the older `Purpose`,
 * `X-Purpose` and `X-Moz`). Cloudflare's Speed Brain prefetches so.
 */
const isSpeculative = (request: Request): boolean =>
	["sec-purpose", "purpose", "x-purpose", "x-moz"].some((name) =>
		/prefetch|prerender|preview/iu.test(request.headers.get(name) ?? ""),
	);

/**
 * Whether a response is a page's view to record (`pageviews`): a `GET` for
 * the page itself (`Sec-Fetch-Dest: document`, or, from a browser that
 * sends no fetch metadata, an `Accept` of `text/html`), answered with HTML
 * and a 2xx, and not a prefetch or prerender, which may never be seen. A
 * page loaded inside a frame, a redirect and an error page are no views.
 */
export function wantsPageview(request: Request, response: Response): boolean {
	if (request.method !== "GET") return false;
	const destination = request.headers.get("sec-fetch-dest");
	const navigation =
		destination !== null
			? destination === "document"
			: (request.headers.get("accept") ?? "").includes("text/html");
	if (!navigation || isSpeculative(request)) return false;
	if (response.status < 200 || response.status >= 300) return false;
	if (response.status === 204 || response.status === 206) return false;
	return /^\s*(text\/html|application\/xhtml\+xml)\b/iu.test(
		response.headers.get("content-type") ?? "",
	);
}

const NAMED_ENTITIES: Readonly<Record<string, string>> = {
	amp: "&",
	lt: "<",
	gt: ">",
	quot: '"',
	apos: "'",
	nbsp: " ",
};

/** A title's text as `document.title` reads it: its character references decoded, its whitespace collapsed. */
export function titleText(raw: string): string {
	return (
		raw
			.replace(/&(#x[0-9a-f]+|#[0-9]+|[a-z]+);/giu, (whole, name: string) => {
				if (name.startsWith("#")) {
					const code = /^#x/iu.test(name)
						? Number.parseInt(name.slice(2), 16)
						: Number.parseInt(name.slice(1), 10);
					return code > 0 && code <= 0x10ffff ? String.fromCodePoint(code) : whole;
				}
				return NAMED_ENTITIES[name.toLowerCase()] ?? whole;
			})
			// ASCII whitespace only, as the HTML standard strips and collapses a title's: not `trim()`'s.
			.replace(/[\t\n\f\r ]+/gu, " ")
			.replace(/^ | $/gu, "")
	);
}

/**
 * The page's title, read from its HTML as it streams past (the head's
 * `<title>`), where the runtime has `HTMLRewriter`; else, or for a page with
 * none, undefined.
 */
function withTitle(response: Response): { response: Response; title: Promise<string | undefined> } {
	const Rewriter = (globalThis as { HTMLRewriter?: typeof HTMLRewriter }).HTMLRewriter;
	if (!Rewriter || !response.body) return { response, title: Promise.resolve(undefined) };
	let settle!: (title: string | undefined) => void;
	const title = new Promise<string | undefined>((resolve) => {
		settle = resolve;
	});
	let text = "";
	let read = false;
	const finish = (value: string | undefined): void => {
		if (read) return;
		read = true;
		settle(value);
	};
	try {
		const rewritten = new Rewriter()
			.on("head > title", {
				text(chunk) {
					if (read) return;
					text += chunk.text;
					if (chunk.lastInTextNode) finish(titleText(text));
				},
			})
			.onDocument({
				end() {
					finish(text ? titleText(text) : undefined);
				},
			})
			.transform(response);
		return { response: rewritten, title };
	} catch {
		return { response, title: Promise.resolve(undefined) };
	}
}

/** A version 7 UUID for `at`, as the browser library makes an event's. */
function uuidv7(at: number): string {
	const bytes = new Uint8Array(16);
	crypto.getRandomValues(bytes);
	let time = at;
	for (let index = 5; index >= 0; index--) {
		bytes[index] = time % 256;
		time = Math.floor(time / 256);
	}
	bytes[6] = ((bytes[6] ?? 0) & 0x0f) | 0x70;
	bytes[8] = ((bytes[8] ?? 0) & 0x3f) | 0x80;
	const hex = Array.from(bytes, (byte) => byte.toString(16).padStart(2, "0")).join("");
	return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
}

/** What was seen of a page that was viewed: from its request, or from its own beacon. */
interface PageSeen {
	/** The site's own event its beacon reported: else the page's view, a `$pageview`. */
	readonly event?: string | undefined;
	/** That event's properties, as its page named them. */
	readonly properties?: Readonly<Record<string, string | number | boolean | null>> | undefined;
	/** The beacon's id for it, the same in a retry of it: else one made here. */
	readonly id?: string | undefined;
	/** The page's URL. */
	readonly url: string;
	/** Where the visitor came from: the page's referrer. */
	readonly referrer: string | null | undefined;
	/** Its title: as its page said, or as its HTML streams past. */
	readonly title: string | Promise<string | undefined> | undefined;
	/** The browser's time zone, as its page said: else where Cloudflare placed the visitor. */
	readonly timezone?: string | undefined;
	/** What only the page measures, as the web context names it: its screen and viewport. */
	readonly measured?: Readonly<Record<string, number>> | undefined;
	/** What saw it, as its `$lib`: this Worker, unless said. */
	readonly library?: string | undefined;
	/** A count cookie's id the page itself sets, for a visitor whose request had none (§5.46). */
	readonly countId?: string | undefined;
}

/**
 * The page's view, sent to the deployment as its `/posthog/batch/` once the
 * page's title is known (as it streams past, at most `TITLE_WAIT_MS`): a cookieless
 * `$pageview` (posthog-js's sentinel and `$cookieless_mode`), whose distinct
 * id and session the deployment works out from the visitor's address and
 * user agent, as for the browser library's cookieless events, with the page,
 * referrer, campaign and browser (`pageViewProperties`), at the time the page
 * was asked for or said it was seen. It goes as first-party capture does
 * (`captureRoute`), with the visitor's headers, address and place, so the
 * deployment counts, places and filters it as the visitor's; where nothing
 * reaches the deployment it is said once, and nothing sent.
 */
async function recordPageview(
	request: Request,
	options: WorkerOptions,
	at: number,
	seen: PageSeen,
): Promise<void> {
	const secret = options.proxySecret ?? (await envString("PLOVENT_PROXY_SECRET", options.env));
	const route = await captureRoute(options, secret);
	if (!route.send) {
		warnOnce(
			`pageviews:${options.binding ?? ""}:${route.host ?? ""}`,
			noRoute("page views", options, route.host),
		);
		return;
	}
	const title = seen.title;
	const named =
		typeof title === "object"
			? await new Promise<string | undefined>((resolve) => {
					AbortSignal.timeout(TITLE_WAIT_MS).addEventListener("abort", () => resolve(undefined), {
						once: true,
					});
					title.then(resolve, () => resolve(undefined));
				})
			: title;
	const cf = (request as { cf?: Record<string, unknown> }).cf;
	const countId =
		seen.countId ?? readCountCookie(request.headers.get("cookie"), options.projectToken);
	const properties = {
		...pageViewProperties({
			url: seen.url,
			referrer: seen.referrer,
			userAgent: request.headers.get("user-agent"),
			acceptLanguage: request.headers.get("accept-language"),
			timezone: seen.timezone ?? (typeof cf?.timezone === "string" ? cf.timezone : undefined),
			title: named,
		}),
		...seen.measured,
		...seen.properties,
		// The visitor's count cookie's id, which the deployment counts them by where it counts
		// them so (§5.46), and leaves unread elsewhere.
		...(countId ? { [COUNT_ID_PROPERTY]: countId } : {}),
		$lib: seen.library ?? PAGEVIEW_LIBRARY,
		$cookieless_mode: true,
		$process_person_profile: false,
		token: options.projectToken,
	};
	const headers = visitorHeaders(request, route.secret);
	// What described the page's own request means nothing to the deployment's capture.
	for (const name of Array.from(headers.keys())) {
		if (
			name.startsWith("if-") ||
			name.startsWith("content-") ||
			name === "range" ||
			name === "accept"
		) {
			headers.delete(name);
		}
	}
	headers.set("content-type", "application/json");
	await route.send(
		new Request(new URL("/posthog/batch/", route.host ?? "https://deployment.invalid"), {
			method: "POST",
			headers,
			body: JSON.stringify({
				api_key: options.projectToken,
				batch: [
					{
						event: seen.event ?? "$pageview",
						distinct_id: COOKIELESS_SENTINEL,
						uuid: seen.id ?? uuidv7(at),
						timestamp: new Date(at).toISOString(),
						properties,
					},
				],
			}),
		}),
	);
}

// Remove C0 controls, DEL, and C1 controls from the ids, as posthog-node does
// with its tracing headers (PostHog, MIT, (c) PostHog Inc., commit
// 524cc47fa90e521e9c3fa65d09bba87c1b5c7e2a:
// packages/node/src/extensions/tracing-headers.ts, `sanitizeTracingHeaderValue`).
// oxlint-disable-next-line no-control-regex
const CONTROL_CHARACTERS = /[\x00-\x1f\x7f-\x9f]/g;
const HEADER_MAX_LENGTH = 200;

/** A header's id, cleaned: undefined where it is missing, empty or too long to be one. */
function headerId(request: Request, name: string): string | undefined {
	const value = request.headers.get(name);
	if (value === null) {
		return undefined;
	}
	const cleaned = value.replace(CONTROL_CHARACTERS, "").trim();
	return cleaned && cleaned.length <= HEADER_MAX_LENGTH ? cleaned : undefined;
}

/**
 * What posthog-js reads as consent denied: `0`, `false` or `no`, and granted:
 * `1`, `true` or `yes` (@posthog/core 1.55.3, MIT, (c) PostHog Inc.:
 * `noLikeValues` and `yesLikeValues`, which `isNoLike`, `isYesLike` and so
 * `ConsentManager` read the stored consent by).
 */
const DENIED = new Set(["0", "false", "no"]);
const GRANTED = new Set(["1", "true", "yes"]);

/** posthog-js's distinct id for every cookieless visitor: never anyone's, so never read as a visitor. */
const COOKIELESS_SENTINEL = "$posthog_cookieless";

/** What the browser library adds to the consent cookie's name for its answer about advertising. */
const ADVERTISING_SUFFIX = "_ads";

/**
 * The answer the browser library keeps for a project, decoded; undefined
 * where it keeps none. With `suffix`, the answer kept beside it: `_ads`,
 * about advertising.
 */
function storedAnswer(
	cookies: string,
	projectToken: string,
	suffix = "",
): "granted" | "denied" | undefined {
	const name = `__ph_opt_in_out_${projectToken}${suffix}`;
	for (const part of cookies.split(";")) {
		const cookie = part.trimStart();
		if (cookie.startsWith(`${name}=`)) {
			let value: string;
			try {
				value = decodeURIComponent(cookie.slice(name.length + 1))
					.trim()
					.toLowerCase();
			} catch {
				return undefined;
			}
			return DENIED.has(value) ? "denied" : GRANTED.has(value) ? "granted" : undefined;
		}
	}
	return undefined;
}

/** A country code as Cloudflare gives it, upper case; null for none, for its `XX`, and for Tor's `T1`. */
export function countryCode(value: unknown): string | null {
	if (typeof value !== "string") return null;
	const code = value.trim().toUpperCase();
	if (!/^[A-Z]{2}$/.test(code) || code === "XX" || code === "T1") return null;
	return code;
}

/**
 * The visitor's country: Cloudflare's `request.cf.country`, else the
 * request's `CF-IPCountry`, as the deployment places a browser's own
 * requests; null when neither says.
 */
export function countryOf(request: Request): string | null {
	const cf = (request as { cf?: { country?: unknown } }).cf;
	return countryCode(cf?.country) ?? countryCode(request.headers.get("cf-ipcountry"));
}

/** How long a project's local flags feed is kept before it is asked again, behind the pages: posthog-node's 30 seconds. */
export const LOCAL_FEED_TTL_MS = 30_000;
/**
 * How long past `LOCAL_FEED_TTL_MS` a kept feed still decides a page while it
 * is had again behind it, or where having it again fails: five minutes, as
 * the deployment's own copy of a project's flags is answered stale
 * (`DEFINITIONS_STALE_MS`). Past it nothing is decided from it: a flag rolled
 * back since, on a site quiet for longer or behind a deployment that does not
 * answer, is not served.
 */
export const LOCAL_FEED_STALE_MS = 5 * 60_000;
/** How long nothing is asked again after the deployment failed to answer, and no page asks `/flags` after it did. */
export const FLAGS_PAUSE_MS = 60_000;
/** How long a feed the deployment refused, or a deployment without one, goes unasked: ten minutes. */
const REFUSED_MS = 600_000;

/** An answer kept per isolate, and its refresh. */
interface Kept<T> {
	value: T | undefined;
	/** When it was had. */
	at: number;
	/** Past this a page still uses it, and it is asked again behind the pages. */
	freshUntil: number;
	/** Not asked again before this: it failed, or was refused, a moment ago. */
	retryAt: number;
	refreshing: boolean;
	etag?: string | undefined;
	/** Why the deployment would not give it: a status. */
	refused?: number | undefined;
}

/** The project's consent rule, as its remote config carries it (`consent.rule`, API.md §5.46). */
export interface ConsentRuleOf {
	/** `true` for everywhere, `false` for nowhere, or the countries asked. */
	readonly required: boolean | readonly string[];
	/** Whether a visitor whose country is unknown is asked. */
	readonly unknown_country: boolean;
	/** What a browser's privacy signal means where a visitor is asked: counted unless `refuse`. */
	readonly signal?: "count" | "refuse";
}

/** What a project's remote config says that the site's server keeps. */
export interface ProjectConfig {
	readonly rule: ConsentRuleOf | null;
	readonly hasFlags: boolean | undefined;
}

// Each project's remote config and local flags feed: had once, then kept fresh behind the pages.
const configs = new Map<string, Kept<ProjectConfig>>();
const feeds = new Map<string, Kept<LocalFeed>>();
// Where `/flags` last failed or ran out of time: until when no page asks it.
const flagsPaused = new Map<string, number>();
// What is being had behind the pages, for `settle`.
const inFlight = new Set<Promise<unknown>>();
const warned = new Set<string>();

/** Forgets what was kept of each project, any pause and any warning: for tests. */
export const forgetConsentRequirements = (): void => {
	configs.clear();
	feeds.clear();
	flagsPaused.clear();
	warned.clear();
};

/** Once everything being had behind the pages is had: for tests. */
export const settle = async (): Promise<void> => {
	while (inFlight.size > 0) await Promise.allSettled(inFlight);
};

const warnOnce = (key: string, message: string): void => {
	if (warned.has(key)) return;
	warned.add(key);
	console.warn(message);
};

const projectKey = (options: Pick<WorkerOptions, "host" | "projectToken">): string =>
	`${options.host ?? ""}\n${options.projectToken}`;

let runtimeEnv: Promise<Record<string, unknown> | undefined> | undefined;
/** `env` from `cloudflare:workers`, where the runtime has it; undefined anywhere else. */
const workersEnv = (): Promise<Record<string, unknown> | undefined> =>
	(runtimeEnv ??= import("cloudflare:workers").then(
		(module) => (module as unknown as { env?: Record<string, unknown> }).env,
		() => undefined,
	));
let runtimeWaitUntil: Promise<((promise: Promise<unknown>) => void) | undefined> | undefined;
/** `waitUntil` from `cloudflare:workers`, where the runtime has it. */
const workersWaitUntil = (): Promise<((promise: Promise<unknown>) => void) | undefined> =>
	(runtimeWaitUntil ??= import("cloudflare:workers").then(
		(module) =>
			(module as unknown as { waitUntil?: (promise: Promise<unknown>) => void }).waitUntil,
		() => undefined,
	));

/** `task` kept alive past the response that started it: `waitUntil`, given or the runtime's. */
function inBackground(task: Promise<unknown>, options: Pick<WorkerOptions, "waitUntil">): void {
	const kept = task.catch(() => undefined).finally(() => inFlight.delete(kept));
	inFlight.add(kept);
	if (options.waitUntil) {
		try {
			options.waitUntil(kept);
		} catch {
			// kept alive as long as the isolate is, then
		}
		return;
	}
	void workersWaitUntil().then((wait) => {
		try {
			wait?.(kept);
		} catch {
			// outside a request: nothing to keep alive
		}
	});
}

/**
 * Whether a service binding answered as one whose Worker is not running here:
 * `wrangler dev` and `vite dev`, with no local session of the deployment.
 * A deployed binding always has its Worker: Cloudflare refuses to deploy one
 * that names none. So this is only ever true in local development.
 */
async function localMiss(response: Response): Promise<boolean> {
	if (response.status !== 503) return false;
	const text = (
		await response
			.clone()
			.text()
			.catch(() => "")
	).toLowerCase();
	return /dev (registry|session)|running locally|local dev|not found in the (local )?dev/u.test(
		text,
	);
}

/**
 * The service binding `name`'s fetch, from `env` (`cloudflare:workers`' by
 * default); undefined where the Worker has none. In local development, where
 * the deployment's Worker is not running beside the site's, it is asked over
 * the internet instead, said once; never deployed.
 */
export async function bindingFetch(
	name: string,
	env?: Record<string, unknown>,
): Promise<typeof fetch | undefined> {
	const bound = (env ?? (await workersEnv()))?.[name] as { fetch?: unknown } | undefined;
	if (!bound || typeof bound.fetch !== "function") return undefined;
	const call = bound.fetch as typeof fetch;
	return (async (input: RequestInfo | URL, init?: RequestInit) => {
		let response: Response;
		try {
			response = await call.call(bound, input, init);
		} catch (error) {
			if (!/dev (registry|session)|running locally/iu.test(String(error))) throw error;
			warnOnce(
				`miss:${name}`,
				`Plovent: the service binding \`${name}\` has no Worker running here: asking the deployment over the internet, as only local development does`,
			);
			return globalThis.fetch(input, init);
		}
		if (!(await localMiss(response))) return response;
		warnOnce(
			`miss:${name}`,
			`Plovent: the service binding \`${name}\` has no Worker running here: asking the deployment over the internet, as only local development does`,
		);
		return globalThis.fetch(input, init);
	}) as typeof fetch;
}

/**
 * What the deployment is asked with: `fetch` where given, else the service
 * binding `binding` names, from `env` (`cloudflare:workers`' by default),
 * else the global `fetch`. A binding the Worker does not have is said once,
 * and the deployment asked over the internet.
 */
export async function deploymentFetch(
	options: Pick<WorkerOptions, "fetch" | "binding" | "env">,
): Promise<typeof fetch> {
	if (options.fetch) return options.fetch;
	if (options.binding) {
		const bound = await bindingFetch(options.binding, options.env);
		if (bound) return bound;
		warnOnce(
			`binding:${options.binding}`,
			`Plovent: the Worker has no service binding \`${options.binding}\`: asking the deployment over the internet`,
		);
	}
	return globalThis.fetch;
}

const maxAgeOf = (response: Response): number => {
	const match = /max-age=(\d+)/u.exec(response.headers.get("cache-control") ?? "");
	return match ? Math.min(Number(match[1]), 3600) * 1000 : 300_000;
};

/** The project's remote config, as far as the site's server keeps it; undefined where it did not answer. */
async function fetchConfig(
	options: Pick<WorkerOptions, "host" | "projectToken" | "fetch">,
): Promise<{ config: ProjectConfig; maxAge: number } | undefined> {
	if (!options.host) return undefined;
	const url = new URL(
		`/posthog/array/${encodeURIComponent(options.projectToken)}/config`,
		`${options.host.replace(/\/+$/u, "")}/`,
	);
	const response = await (options.fetch ?? globalThis.fetch)(url, {
		signal: AbortSignal.timeout(5000),
	});
	if (!response.ok) return undefined;
	const body = (await response.json()) as {
		hasFeatureFlags?: unknown;
		consent?: { rule?: unknown };
	} | null;
	return {
		config: {
			rule: readConsentRule(body?.consent?.rule),
			hasFlags: typeof body?.hasFeatureFlags === "boolean" ? body.hasFeatureFlags : undefined,
		},
		maxAge: maxAgeOf(response),
	};
}

/**
 * The project's remote config as kept per isolate: whether it has active
 * flags, and its consent rule. Never waited for: had behind the pages the
 * first time it is wanted, and again once it is as old as the deployment says
 * it may be; a page uses what is kept meanwhile, or nothing yet (`cold`).
 */
export function projectConfig(
	options: Pick<WorkerOptions, "host" | "projectToken" | "fetch" | "waitUntil">,
): { readonly config?: ProjectConfig; readonly state: "cached" | "cold" } {
	if (!options.host) return { state: "cold" };
	const key = projectKey(options);
	const now = Date.now();
	let kept = configs.get(key);
	if (!kept) {
		kept = { value: undefined, at: 0, freshUntil: 0, retryAt: 0, refreshing: false };
		configs.set(key, kept);
	}
	if (kept.freshUntil <= now && !kept.refreshing && kept.retryAt <= now) {
		const entry = kept;
		entry.refreshing = true;
		inBackground(
			(async () => {
				try {
					const had = await fetchConfig(options);
					const at = Date.now();
					if (had) {
						entry.value = had.config;
						entry.at = at;
						entry.freshUntil = at + had.maxAge;
					} else {
						entry.retryAt = at + FLAGS_PAUSE_MS;
					}
				} catch {
					entry.retryAt = Date.now() + FLAGS_PAUSE_MS;
				} finally {
					entry.refreshing = false;
				}
			})(),
			options,
		);
	}
	return kept.value ? { config: kept.value, state: "cached" } : { state: "cold" };
}

/**
 * Whether a visitor in `country` is asked before anything is kept on their
 * device, by the project's rule as kept (`projectConfig`); undefined before
 * it is had, when the visitor is taken as one who is asked.
 */
export function consentRequirement(
	country: string | null,
	options: Pick<WorkerOptions, "host" | "projectToken" | "fetch" | "waitUntil">,
): boolean | undefined {
	const { config } = projectConfig(options);
	return config?.rule ? requiredFor(config.rule, country) : undefined;
}

/**
 * Whether a page's head would ask `/flags` now: `"ask"`; `"none"` where the
 * project's remote config says it has no active flags; `"paused"` for a
 * minute after `/flags` failed or ran out of time.
 */
export function flagsPlan(
	options: Pick<WorkerOptions, "host" | "projectToken" | "fetch" | "waitUntil">,
): "ask" | "none" | "paused" {
	const key = projectKey(options);
	if ((flagsPaused.get(key) ?? 0) > Date.now()) return "paused";
	return projectConfig(options).config?.hasFlags === false ? "none" : "ask";
}

/** The local flags feed's source: the Worker's binding, or a token; undefined where it has neither, or it is off. */
async function feedSourceOf(
	options: WorkerOptions,
	bound: boolean,
): Promise<{ readonly token?: string } | undefined> {
	if (options.localFlags === false || !options.host) return undefined;
	const token =
		options.flagsToken ??
		(() => {
			const value = (options.env ?? undefined)?.PLOVENT_FLAGS_TOKEN;
			return typeof value === "string" && value !== "" ? value : undefined;
		})() ??
		(await workersEnv().then((env) => {
			const value = env?.PLOVENT_FLAGS_TOKEN;
			return typeof value === "string" && value !== "" ? value : undefined;
		}));
	if (token) return { token };
	return bound ? {} : undefined;
}

/** The project's local flags feed, asked of the deployment; why not, where it would not give it. */
async function fetchFeed(
	options: WorkerOptions,
	source: { readonly token?: string },
	etag: string | undefined,
): Promise<
	| { feed: LocalFeed; etag: string | undefined }
	| { notModified: true }
	| { refused: number }
	| undefined
> {
	const url = new URL("/v0/flags/local", `${(options.host ?? "").replace(/\/+$/u, "")}/`);
	url.searchParams.set("token", options.projectToken);
	const headers: Record<string, string> = {};
	if (source.token) headers.authorization = `Bearer ${source.token}`;
	if (etag) headers["if-none-match"] = etag;
	const response = await (options.fetch ?? globalThis.fetch)(url, {
		headers,
		signal: AbortSignal.timeout(5000),
	});
	if (response.status === 304) return { notModified: true };
	if ((response.status >= 400 && response.status < 500) || response.status === 501) {
		return { refused: response.status };
	}
	if (!response.ok) return undefined;
	const feed = readLocalFeed(await response.json());
	return feed ? { feed, etag: response.headers.get("etag") ?? undefined } : undefined;
}

/**
 * The project's local flags feed as kept per isolate: never waited for. Had
 * behind the pages the first time it is wanted and every 30 seconds after; a
 * page uses what is kept meanwhile (`fresh` or `stale`), or nothing yet
 * (`cold`). A feed kept longer than `LOCAL_FEED_STALE_MS` past its 30
 * seconds, on a site no one asked a page of meanwhile or behind a deployment
 * that would not give it again, is `cold` too: nothing is decided from it
 * until it is had again. A deployment that refuses it, or has none, is said
 * once, and asked again ten minutes on (`refused`).
 */
function localFeedOf(
	options: WorkerOptions,
	source: { readonly token?: string },
): {
	readonly feed?: LocalFeed;
	/** The feed's version: its ETag's opaque value, where the deployment gave one. */
	readonly version?: string;
	readonly state: "fresh" | "stale" | "cold" | "refused";
	readonly ageMs?: number;
} {
	const key = projectKey(options);
	const now = Date.now();
	let kept = feeds.get(key);
	if (!kept) {
		kept = { value: undefined, at: 0, freshUntil: 0, retryAt: 0, refreshing: false };
		feeds.set(key, kept);
	}
	if (kept.freshUntil <= now && !kept.refreshing && kept.retryAt <= now) {
		const entry = kept;
		entry.refreshing = true;
		inBackground(
			(async () => {
				try {
					const had = await fetchFeed(options, source, entry.value ? entry.etag : undefined);
					const at = Date.now();
					if (had && "feed" in had) {
						entry.value = had.feed;
						entry.etag = had.etag;
						entry.at = at;
						entry.freshUntil = at + LOCAL_FEED_TTL_MS;
						entry.refused = undefined;
					} else if (had && "notModified" in had) {
						entry.at = at;
						entry.freshUntil = at + LOCAL_FEED_TTL_MS;
					} else if (had && "refused" in had) {
						entry.value = undefined;
						entry.refused = had.refused;
						entry.retryAt = at + REFUSED_MS;
						warnOnce(
							`feed:${key}`,
							`Plovent: the deployment refused the local flags feed (${had.refused}): each page asks /flags instead. Bind its \`Site\` entrypoint (\`"entrypoint": "Site"\` in the service binding), or set PLOVENT_FLAGS_TOKEN to a token with feature_flag:read`,
						);
					} else {
						entry.retryAt = at + FLAGS_PAUSE_MS;
					}
				} catch {
					entry.retryAt = Date.now() + FLAGS_PAUSE_MS;
				} finally {
					entry.refreshing = false;
				}
			})(),
			options,
		);
	}
	if (kept.refused !== undefined && !kept.value) return { state: "refused" };
	// Kept past its bound, it decides no page: still kept, for its ETag to say it has not changed.
	if (!kept.value || now - kept.at >= LOCAL_FEED_TTL_MS + LOCAL_FEED_STALE_MS) {
		return { state: "cold" };
	}
	const version = feedVersionOf(kept.etag);
	return {
		feed: kept.value,
		...(version ? { version } : {}),
		state: kept.freshUntil > now ? "fresh" : "stale",
		ageMs: now - kept.at,
	};
}

/** An ETag's opaque value, without its weak mark and quotes: `local-<hash>`, the feed's own. */
const feedVersionOf = (etag: string | undefined): string | undefined => {
	const value = etag?.trim().replace(/^W\//u, "").replace(/^"|"$/gu, "");
	return value && /^[\x21-\x7e]{1,128}$/u.test(value) ? value : undefined;
};

/**
 * What a request says of the visitor's consent: their answer, from the
 * cookie the browser library keeps it in (`__ph_opt_in_out_<token>`, as
 * posthog-js names it), or their browser's Global Privacy Control
 * (`Sec-GPC: 1`), which is a no; and, for a visitor who has not answered,
 * whether they must be asked, by their country and the project's rule as
 * kept (`consentRequirement`), never waited for. `ask: false` leaves the
 * rule unread.
 */
export async function consentOf(
	request: Request,
	options: Pick<WorkerOptions, "host" | "projectToken" | "fetch" | "consent" | "waitUntil">,
	{ ask = true }: { readonly ask?: boolean } = {},
): Promise<VisitorConsent> {
	const settings = typeof options.consent === "object" ? options.consent : {};
	const country = countryOf(request);
	const gpc = request.headers.get("sec-gpc")?.trim() === "1";
	const cookies = request.headers.get("cookie") ?? "";
	const stored = storedAnswer(cookies, options.projectToken);
	const choice = gpc ? "denied" : (stored ?? "pending");
	const advertising =
		choice === "denied"
			? choice
			: (storedAnswer(cookies, options.projectToken, ADVERTISING_SUFFIX) ?? "pending");
	const setting = settings.ask ?? "auto";
	let required: boolean | undefined;
	let decidedBy: VisitorConsent["decidedBy"];
	if (setting === "required" || setting === "none") {
		required = setting === "required";
		decidedBy = "set";
	} else if (choice === "pending" && ask) {
		required = consentRequirement(country, options);
		decidedBy = required === undefined ? "assumed required" : "cached";
	} else {
		decidedBy = choice === "pending" ? "not asked" : "answered";
	}
	return {
		choice,
		...(gpc ? { signal: "gpc" as const } : {}),
		advertising,
		required,
		country,
		mayRead: choice === "granted" || (choice === "pending" && required === false),
		decidedBy,
	};
}

/**
 * Whether a visitor said no, whoever handles consent: the consent cookie
 * says so (`optedOut`); or their browser's Global Privacy Control
 * (`Sec-GPC: 1`) does, where they must be asked and the project takes it as
 * a no (`consent_privacy_signal: "refuse"`, its rule as kept here, which the
 * deployment holds a view to as well). Nothing of theirs is recorded here.
 * Elsewhere the signal is no such no: a view recorded here keeps nothing on
 * the device, and is counted as the browser library counts a visitor with
 * it, cookieless. The rule is asked for as everything else of the deployment
 * is, through the service binding where one is named (`deploymentFetch`).
 */
async function saysNo(
	request: Request,
	options: Pick<WorkerOptions, "host" | "projectToken" | "fetch" | "binding" | "env" | "waitUntil">,
): Promise<boolean> {
	if (optedOut(request.headers.get("cookie") ?? "", options.projectToken)) return true;
	if (request.headers.get("sec-gpc")?.trim() !== "1") return false;
	const rule = projectConfig({ ...options, fetch: await deploymentFetch(options) }).config?.rule;
	return rule?.signal === "refuse" && requiredFor(rule, countryOf(request));
}

/**
 * Whether posthog-js's consent cookie says the visitor opted out: where a site
 * keeps consent in a cookie (`opt_out_capturing_persistence_type: 'cookie'`),
 * under its default name, `__ph_opt_in_out_<token>` (posthog-js, MIT, (c)
 * PostHog Inc., commit 524cc47fa90e521e9c3fa65d09bba87c1b5c7e2a:
 * `ConsentManager` in packages/browser/src/consent.ts). posthog-js keeps it in
 * localStorage otherwise, which a server never sees, and its tracing headers
 * and cookie go on after an opt-out. `@plovent/browser` keeps consent in the
 * page's storage too, but on opting out deletes its identity cookie and stops
 * its tracing headers, so its visitor is then no one.
 */
function optedOut(cookies: string, projectToken: string): boolean {
	const name = `__ph_opt_in_out_${projectToken}`;
	for (const part of cookies.split(";")) {
		const cookie = part.trimStart();
		if (cookie.startsWith(`${name}=`)) {
			try {
				return DENIED.has(decodeURIComponent(cookie.slice(name.length + 1)).trim());
			} catch {
				return false;
			}
		}
	}
	return false;
}

/**
 * The visitor posthog-js keeps in its own cookie, `ph_<token>_posthog`, for
 * a site moving from it. Ported from PostHog (MIT, (c) PostHog Inc.), commit
 * 524cc47fa90e521e9c3fa65d09bba87c1b5c7e2a: `getPostHogCookieName` and
 * `parsePostHogCookie` in packages/core/src/cookie.ts. Changed for Plovent:
 * an anonymous visitor's distinct id is their anonymous id; an identified
 * one's posthog-js does not keep, so it is unknown.
 */
function postHogCookieVisitor(cookies: string, projectToken: string): IdentityCookie | undefined {
	const name = `ph_${projectToken.replace(/\+/g, "PL").replace(/\//g, "SL").replace(/=/g, "EQ")}_posthog`;
	for (const part of cookies.split(";")) {
		const cookie = part.trimStart();
		if (!cookie.startsWith(`${name}=`)) continue;
		try {
			const parsed: unknown = JSON.parse(decodeURIComponent(cookie.slice(name.length + 1)));
			if (typeof parsed !== "object" || parsed === null) return undefined;
			const record = parsed as Record<string, unknown>;
			if (typeof record.distinct_id !== "string" || record.distinct_id === "") return undefined;
			// $sesid is stored as [lastActivityTimestamp, sessionId, sessionStartTimestamp]
			const sesid = Array.isArray(record.$sesid) ? record.$sesid : [];
			return {
				distinctId: record.distinct_id,
				isIdentified: record.$user_state === "identified",
				// Only where posthog-js says the visitor is anonymous: an old cookie says nothing.
				...(record.$user_state === "anonymous" ? { anonymousId: record.distinct_id } : {}),
				...(typeof sesid[1] === "string"
					? {
							sessionId: sesid[1],
							...(typeof sesid[2] === "number" ? { sessionStartTimestamp: sesid[2] } : {}),
							...(typeof sesid[0] === "number" ? { lastActivityTimestamp: sesid[0] } : {}),
						}
					: {}),
			};
		} catch {
			return undefined;
		}
	}
	return undefined;
}

/**
 * The visitor a request is for: from the page's tracing headers where it sent
 * them (the page's own fetches), else from its identity cookie (the page's
 * first request, before any script ran), else from posthog-js's cookie.
 * Undefined for a request from no known visitor: a first visit, a client that
 * keeps nothing, or a visitor whose posthog-js consent cookie says they opted
 * out.
 */
export function visitorOf(
	request: Request,
	projectToken: string,
	now: number = Date.now(),
	read: { readonly cookies?: boolean } = {},
): Visitor | undefined {
	const cookies = request.headers.get("cookie") ?? "";
	if (cookies && optedOut(cookies, projectToken)) {
		return undefined;
	}
	// Where the visitor must be asked and has not said yes, their identity cookie is not read.
	const readCookies = read.cookies !== false && cookies !== "";
	const ploventCookie = readCookies ? readIdentityCookie(cookies, projectToken) : undefined;
	const cookie =
		ploventCookie ?? (readCookies ? postHogCookieVisitor(cookies, projectToken) : undefined);
	const named =
		headerId(request, DISTINCT_ID_HEADER) ?? headerId(request, POSTHOG_DISTINCT_ID_HEADER);
	// A cookieless page names no one; posthog-js's sentinel is no one's.
	const distinctId = named === COOKIELESS_SENTINEL ? undefined : named;
	if (distinctId) {
		const sessionId =
			headerId(request, SESSION_ID_HEADER) ?? headerId(request, POSTHOG_SESSION_ID_HEADER);
		const windowId =
			headerId(request, WINDOW_ID_HEADER) ?? headerId(request, POSTHOG_WINDOW_ID_HEADER);
		// The headers do not say whether the visitor is identified, nor, from posthog-js, their
		// anonymous id; the cookie does, where it is the same visitor's.
		const same = cookie?.distinctId === distinctId ? cookie : undefined;
		const anonymousId = headerId(request, ANONYMOUS_ID_HEADER) ?? same?.anonymousId;
		const carry = same?.cookielessCarry;
		return {
			distinctId,
			...(anonymousId ? { anonymousId } : {}),
			...(carry ? { cookielessCarry: carry } : {}),
			...(isBotRequest(request) ? { bot: true } : {}),
			isIdentified: same?.isIdentified ?? false,
			...(sessionId ? { sessionId } : {}),
			...(windowId ? { windowId } : {}),
			source: "headers",
		};
	}
	if (!cookie || cookie.distinctId === COOKIELESS_SENTINEL) {
		return undefined;
	}
	const sessionId = liveSessionOf(cookie, now);
	const carry = cookie.cookielessCarry;
	return {
		distinctId: cookie.distinctId,
		...(cookie.anonymousId ? { anonymousId: cookie.anonymousId } : {}),
		...(carry ? { cookielessCarry: carry } : {}),
		...(isBotRequest(request) ? { bot: true } : {}),
		isIdentified: cookie.isIdentified,
		...(sessionId ? { sessionId } : {}),
		source: ploventCookie ? "cookie" : "posthog-cookie",
	};
}

/**
 * Whether a first visit's id may be kept on the visitor's device, as the
 * browser library would keep its own there: never for a visitor who said no
 * (the consent cookie) or whose browser sends Global Privacy Control; where
 * consent is handled (`consent`), only for one who said yes or need not be
 * asked, by their country and the project's rule as kept, so never before
 * the rule is had, nor in a country where it asks first, the strict ones
 * among them.
 */
export function mayKeep(
	request: Request,
	projectToken: string,
	consent: VisitorConsent | undefined,
): boolean {
	if (optedOut(request.headers.get("cookie") ?? "", projectToken)) return false;
	if (request.headers.get("sec-gpc")?.trim() === "1") return false;
	return consent === undefined || (consent.choice !== "denied" && consent.mayRead);
}

/**
 * Whether a first visit's visitor is made here at all (`firstVisit`): by
 * default where consent is handled here (`consent`), which decides for each
 * visitor whether they may be kept (`mayKeep`). Where the site handles
 * consent itself (`consent: false`), only where it says so
 * (`firstVisit: true`): nothing here knows whether its own banner was
 * answered, and a cookie set on every first page, in every country, would
 * come before it. Never where page views are recorded here (`pageviews`),
 * cookieless by the site's choice, with no browser library to take the
 * visitor up.
 */
export function makesFirstVisitors(
	options: Pick<WorkerOptions, "consent" | "pageviews">,
	settings: Pick<BootstrapOptions, "firstVisit">,
): boolean {
	if (options.pageviews) return false;
	if (options.consent === false) return settings.firstVisit === true;
	return settings.firstVisit !== false;
}

/**
 * A first visit's visitor, made here: a version 7 UUID, as the browser
 * library makes a new visitor's distinct id and anonymous id, which its
 * client takes up from the page's bootstrap or the identity cookie
 * (`createPostHog`'s `bootstrap`, which takes a server's visitor on a first
 * visit only).
 */
export function firstVisitor(at: number = Date.now()): Visitor {
	const id = uuidv7(at);
	return { distinctId: id, anonymousId: id, isIdentified: false, source: "new" };
}

/** How long a first visit's identity cookie lasts: the browser library's year (`identityCookie`'s `days`). */
const FIRST_VISIT_COOKIE_SECONDS = 365 * 24 * 60 * 60;

/**
 * The identity cookie for a visitor made here, as the browser library writes
 * its own (`identityCookie`): `plovent_<token>`, the visitor's id alone,
 * `SameSite=Lax`, `path=/`, a year, `Secure` on https. On the page's own
 * host only: which of its parent domains is the site's is the browser's to
 * find (`chooseCookieDomain`), and its library, writing the cookie it shares
 * across the site's subdomains, deletes this one.
 */
export function firstVisitCookie(visitor: Visitor, projectToken: string, url: string): string {
	const value = serializeIdentityCookie({ distinctId: visitor.distinctId, isIdentified: false });
	const secure = new URL(url).protocol === "https:";
	return `${identityCookieName(projectToken)}=${encodeURIComponent(value)}; Path=/; Max-Age=${FIRST_VISIT_COOKIE_SECONDS}; SameSite=Lax${secure ? "; Secure" : ""}`;
}

/**
 * A random id, as the browser library and posthog-js make theirs (version 7),
 * or a version 4, as the browser library's first releases made: the only kind
 * of id set on a span.
 * An email, a site's own user id, or a name-based UUID made from one (version
 * 3 or 5, which anyone holding the name can make again) is none.
 */
export function isRandomId(value: string | undefined): value is string {
	return (
		value !== undefined &&
		/^[0-9a-f]{8}-[0-9a-f]{4}-[47][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(value)
	);
}

/** The release as the span's attribute: `name@version`, or the version alone. */
function releaseName(release: Release | undefined): string | undefined {
	if (!release) return undefined;
	if (typeof release === "string") return release || undefined;
	if (release.name && release.version) return `${release.name}@${release.version}`;
	return release.version || release.name || undefined;
}

/**
 * The span attributes for a visitor and release: `user.id`, the visitor's
 * anonymous id, and `session.id`, which Workers Issues shows on each
 * occurrence, and Plovent's own beside them. Only random ids
 * (`isRandomId`): never the distinct id, and no id where the visitor's is
 * not random, or unknown.
 */
export function spanAttributes(
	visitor: Visitor | undefined,
	release?: Release,
): Record<string, string | boolean> {
	const attributes: Record<string, string | boolean> = {};
	if (visitor) {
		if (isRandomId(visitor.anonymousId)) attributes["user.id"] = visitor.anonymousId;
		attributes["plovent.identified"] = visitor.isIdentified;
		if (isRandomId(visitor.sessionId)) attributes["session.id"] = visitor.sessionId;
		if (isRandomId(visitor.windowId)) attributes["plovent.window_id"] = visitor.windowId;
	}
	const name = releaseName(release);
	if (name) attributes["plovent.release"] = name;
	if (release && typeof release === "object" && release.commit) {
		attributes["plovent.commit"] = release.commit;
	}
	return attributes;
}

let runtimeTracing: Promise<TracingLike | undefined> | undefined;
/** `tracing` from `cloudflare:workers`, where the runtime has it; undefined anywhere else. */
const workersTracing = (): Promise<TracingLike | undefined> =>
	(runtimeTracing ??= import("cloudflare:workers").then(
		(module) => (module as { tracing?: TracingLike }).tracing,
		() => undefined,
	));

/**
 * Sets the visitor and release on the request's span: the invocation's root
 * span, where no custom span is active, which Cloudflare's traces and Issues
 * show. Nothing where tracing is off or the runtime has none.
 */
export async function annotateSpan(
	visitor: Visitor | undefined,
	options: Pick<WorkerOptions, "release" | "tracing"> = {},
): Promise<void> {
	const attributes = spanAttributes(visitor, options.release);
	if (Object.keys(attributes).length === 0 || options.tracing === null) {
		return;
	}
	try {
		const tracing = options.tracing ?? (await workersTracing());
		// A runtime from before the span API (workerd 2026-09-04) has `tracing` without it.
		if (typeof tracing?.getActiveSpan === "function") {
			tracing.getActiveSpan()?.setAttributes(attributes);
		}
	} catch {
		// tracing is Cloudflare's to keep; a request never fails for it
	}
}

const RAY_ID = /^[0-9a-f]{16}(-[A-Z]{3})?$/i;
/** A W3C trace id: 32 lowercase hex characters, not all zeros. */
const TRACE_ID = /^(?!0{32}$)[0-9a-f]{32}$/;

/**
 * The request's trace id, as Cloudflare keeps its trace and logs under it:
 * the active span's (`spanContext().traceId`), the invocation's root span's
 * where no custom span is active. None where observability is off (all
 * zeros), the runtime has no span context, or tracing is not to be read.
 */
export async function spanTraceId(
	options: Pick<WorkerOptions, "tracing"> = {},
): Promise<string | undefined> {
	if (options.tracing === null) return undefined;
	try {
		const tracing = options.tracing ?? (await workersTracing());
		if (typeof tracing?.getActiveSpan !== "function") return undefined;
		const span = tracing.getActiveSpan();
		const traceId =
			typeof span?.spanContext === "function" ? span.spanContext()?.traceId : undefined;
		return typeof traceId === "string" && TRACE_ID.test(traceId) ? traceId : undefined;
	} catch {
		return undefined;
	}
}

/**
 * The response with `Server-Timing` values added: a copy made from the
 * response itself, which keeps what is the response's besides its status
 * and headers, workerd's `encodeBody` among it. Rebuilt from those alone, a
 * body its handler compressed itself (`encodeBody: "manual"`) would be
 * compressed again as it is sent.
 */
function withServerTiming(response: Response, values: readonly string[]): Response {
	const named = new Response(response.body, response);
	for (const value of values) named.headers.append("Server-Timing", value);
	return named;
}

/**
 * The response, naming its request's Ray ID in `Server-Timing`
 * (`cf-ray;desc="…"`), and its trace id where given (`cf-trace;desc="…"`),
 * which the page's performance entries carry, and so a session recording's
 * network capture. The response unchanged where the request has neither,
 * or the response cannot take headers.
 */
export function withRayTiming(request: Request, response: Response, traceId?: string): Response {
	const header = request.headers.get("cf-ray");
	const ray = header && RAY_ID.test(header) ? header : undefined;
	const trace = traceId && TRACE_ID.test(traceId) ? traceId : undefined;
	if ((!ray && !trace) || response.status === 101 || response.webSocket) {
		return response;
	}
	try {
		return withServerTiming(response, [
			...(ray ? [`cf-ray;desc="${ray}"`] : []),
			...(trace ? [`cf-trace;desc="${trace}"`] : []),
		]);
	} catch {
		return response;
	}
}

/** Whether a request is a page's own navigation: a GET for HTML. */
const isPageRequest = (request: Request): boolean =>
	request.method === "GET" &&
	((request.headers.get("sec-fetch-dest") ?? "") === "document" ||
		(request.headers.get("accept") ?? "").includes("text/html"));

const bootstrapOptionsOf = (options: WorkerOptions): BootstrapOptions | undefined =>
	options.bootstrap === false
		? undefined
		: typeof options.bootstrap === "object"
			? options.bootstrap
			: {};

/** How a page's flags are had: where the head's flags come from, as `Server-Timing` names it. */
export type FlagsWay = "local" | "cold" | "asked" | "none" | "paused" | "bot" | "not asked";

/** How a visitor's page has its flags: the way, and the feed and its age where they are decided here. */
interface FlagsPlanned {
	readonly way: FlagsWay;
	readonly feed?: LocalFeed;
	/** The feed's version (`localFeedOf`), which the page's snapshot names as `feedVersion`. */
	readonly feedVersion?: string;
	readonly ageMs?: number;
}

/**
 * How a visitor's page has its flags, from what is kept, never waiting:
 * decided here from the local flags feed (`local`), or not yet had (`cold`);
 * else `/flags` asked (`asked`), unless the project has none (`none`), it
 * failed a moment ago (`paused`), or the visitor is a bot (`bot`), whose
 * browser, where it runs one, is shown the experiments' control by
 * `/flags` itself; and `not asked` for no one, or the sentinel, whose flags
 * a server cannot ask.
 */
async function planFlags(
	visitor: Visitor | undefined,
	options: WorkerOptions,
	bound: boolean,
): Promise<FlagsPlanned> {
	if (!visitor || !options.host || visitor.distinctId === COOKIELESS_SENTINEL) {
		return { way: "not asked" };
	}
	const local = await localPlanned(options, bound);
	if (local) return local;
	const plan = flagsPlan(options);
	if (plan === "ask" && visitor.bot) return { way: "bot" };
	return { way: plan === "ask" ? "asked" : plan };
}

/** Whether page views are recorded here, by each page's request or by its beacon (`pageviews`). */
const recordsPageviews = (options: WorkerOptions): boolean =>
	options.pageviews === true || options.pageviews === "requests" || options.pageviews === "beacon";

/**
 * The local flags feed as kept, never waited for, for how a visitor is
 * counted before they answer (`countingOf`): whether or not the project has
 * flags. Undefined where the Worker may not read it, or has not had it yet.
 */
async function countingFeedOf(
	options: WorkerOptions,
	bound: boolean,
): Promise<LocalFeed | undefined> {
	const source = await feedSourceOf(options, bound);
	return source ? localFeedOf(options, source).feed : undefined;
}

/**
 * What was decided of a visitor's consent, with how they are counted before
 * they answer (`count`), for their page to be told (API.md §5.46: the
 * bootstrap's `consent.count`, as remote config's), so their browser waits
 * for no one to say it: by the local flags feed as kept, never waited for
 * (`countingFeedOf`), its consent rule and strict countries, as the
 * deployment counts them (`countingOf`). As given, so that the page waits
 * for remote config as before, for a visitor who has answered, themselves
 * or by their browser's privacy signal, whose browser waits for nothing;
 * where nothing is told of their consent (`required` undefined), their page
 * then being no one's own; and where the Worker has no feed, not yet or at
 * all, or one from before it carried the rule. One that says it already is
 * left as it says.
 */
async function withCounting(
	consent: VisitorConsent | undefined,
	options: WorkerOptions,
	bound: boolean,
): Promise<VisitorConsent | undefined> {
	if (
		!consent ||
		consent.count !== undefined ||
		consent.choice !== "pending" ||
		consent.required === undefined
	) {
		return consent;
	}
	const feed = await countingFeedOf(options, bound);
	const rule = feed ? readConsentRule(feed.consent) : null;
	return feed && rule
		? {
				...consent,
				count: countingOf(feed, consent.country).counting,
				beforeAnswer: rule.before_answer,
			}
		: consent;
}

/**
 * How a page's flags are had from the local flags feed, where the Worker may
 * read it: decided here (`local`), `none` for a project with none, or `cold`
 * before it is had; undefined where it may not be read, or was refused.
 */
async function localPlanned(
	options: WorkerOptions,
	bound: boolean,
): Promise<FlagsPlanned | undefined> {
	const source = await feedSourceOf(options, bound);
	if (!source) return undefined;
	const kept = localFeedOf(options, source);
	if (kept.state === "refused") return undefined;
	if (!kept.feed) return { way: "cold" };
	const age = kept.ageMs === undefined ? {} : { ageMs: kept.ageMs };
	return kept.feed.hasFeatureFlags
		? {
				way: "local",
				feed: kept.feed,
				...(kept.version ? { feedVersion: kept.version } : {}),
				...age,
			}
		: { way: "none", ...age };
}

/**
 * Whether `scriptFor` may give a script at all, which is what makes a page
 * one visitor's: what was decided of their consent, or a known visitor's
 * flags, decided here or asked; and a visitor made here, whose id it always
 * names. Not where the project has no flags, the feed is not had yet, or
 * `/flags` failed a moment ago, with no consent to tell: nothing is written
 * then, and the page's headers stay as they were.
 */
const writesBootstrap = (
	planned: FlagsPlanned,
	consent: VisitorConsent | undefined,
	visitor: Visitor | undefined,
): boolean => consent?.required !== undefined || visitor?.source === "new" || decidesFlags(planned);

/** Whether a page's flags are had as planned: decided here from the feed, or asked of `/flags`. */
const decidesFlags = (planned: FlagsPlanned): boolean =>
	planned.way === "asked" || (planned.way === "local" && planned.feed !== undefined);

/** A cookieless visitor's first page, as decided here: their visit's daily hash, and the experiments holding them in control. */
interface CookielessVisit {
	readonly id: string;
	readonly held: readonly number[];
	/**
	 * Their count cookie's id, where it counts them before they answer (API.md
	 * §5.46, `consent.count`): the one their browser sent, or one made here,
	 * which their page then sets (`made`).
	 */
	readonly count?: { readonly id: string; readonly made: boolean } | undefined;
	/**
	 * Their visit, kept where the project keeps visits (API.md §5.46,
	 * `visits`): what its cookie said it kept, and the rest drawn.
	 */
	readonly visit?: { readonly kept: VisitKept; readonly draw: true } | undefined;
	/**
	 * The routes their page address carries in `plv_rt` (API.md §5.62, a
	 * router's `cookieless: "links"`), and the rest drawn: what a router
	 * carrying its routes so shows them, and their browser then carries on.
	 */
	readonly links?: { readonly kept: VisitKept; readonly draw: true } | undefined;
}

/** What a page is written with: its snapshot, and the experiments it shows a variant of. */
interface PageDecided {
	/** `window.__PLOVENT_BOOTSTRAP__`'s value; undefined where nothing is written. */
	readonly snapshot: PageSnapshot | undefined;
	/** The experiments split to a variant other than their control, by flag key; empty where none, or the flags were asked. */
	readonly variants: Readonly<Record<string, string>>;
	/** What a cookieless visit keeps of its experiments, for its cookie (`visits`); absent where none is kept. */
	readonly visit?: VisitKept;
}

const NOTHING_DECIDED: PageDecided = { snapshot: undefined, variants: {} };

/** The page's snapshot, as planned: what its bootstrap is written with. */
async function snapshotFor(
	planned: FlagsPlanned,
	visitor: Visitor | undefined,
	options: WorkerOptions,
	consent: VisitorConsent | undefined,
	cf: unknown,
	cookieless?: CookielessVisit,
	request?: Request,
): Promise<PageDecided> {
	const bootstrap = bootstrapOptionsOf(options);
	if (!bootstrap) return NOTHING_DECIDED;
	// What was decided of their consent, and how they are counted before they answer where the
	// feed says (`withCounting`): each their country's, on a page that is theirs alone.
	const decided =
		consent?.required === undefined
			? {}
			: {
					consent: {
						required: consent.required,
						country: consent.country,
						...(consent.count ? { count: consent.count } : {}),
						...(consent.beforeAnswer ? { before_answer: consent.beforeAnswer } : {}),
					},
				};
	// A visitor made here is named whatever else is had: the browser takes them up from it.
	const consentOnly: PageDecided = {
		snapshot:
			visitor?.source === "new"
				? { distinctId: visitor.distinctId, isIdentified: false, ...decided }
				: decided.consent
					? decided
					: undefined,
		variants: {},
	};
	// A cookieless visitor's first page: decided for their visit's daily hash, as `/flags` decides
	// their browser's, and written for posthog-js's sentinel, which their browser is.
	if (cookieless && !visitor && planned.way === "local" && planned.feed) {
		const answered = await localFlags(
			planned.feed,
			{
				distinctId: cookieless.id,
				cookieless: true,
				held: cookieless.held,
				...(cookieless.visit ? { visit: cookieless.visit } : {}),
				...(cookieless.links ? { links: cookieless.links } : {}),
			},
			{
				request,
				cf,
				flagKeys: bootstrap.flagKeys,
				now: Date.now(),
				geoipDisable: options.disableGeoip,
			},
		);
		return {
			snapshot: {
				distinctId: COOKIELESS_SENTINEL,
				isIdentified: false,
				response: answered.response as PageSnapshot["response"],
				...(answered.unavailable > 0 ? { partial: true } : {}),
				...(planned.feedVersion ? { feedVersion: planned.feedVersion } : {}),
				...decided,
			},
			variants: answered.variants,
			...(answered.visit ? { visit: answered.visit } : {}),
		};
	}
	if (!visitor || !options.host) return consentOnly;
	if (planned.way === "local" && planned.feed) {
		const answered = await localFlags(
			planned.feed,
			{
				distinctId: visitor.distinctId,
				cookielessCarry: visitor.cookielessCarry,
				bot: visitor.bot,
				returning: visitor.source !== "new",
			},
			{
				request,
				cf,
				flagKeys: bootstrap.flagKeys,
				now: Date.now(),
				geoipDisable: options.disableGeoip,
			},
		);
		return {
			snapshot: {
				distinctId: visitor.distinctId,
				isIdentified: visitor.isIdentified,
				response: answered.response as PageSnapshot["response"],
				// Flags left out for what only `/flags` has (the stored person, a cohort, a stored
				// group): the page says so, and its browser asks `/flags` behind these, laying its
				// answer over.
				...(answered.unavailable > 0 ? { partial: true } : {}),
				// The feed that decided them, which the page's exposures name.
				...(planned.feedVersion ? { feedVersion: planned.feedVersion } : {}),
				...decided,
			},
			variants: answered.variants,
		};
	}
	if (planned.way !== "asked") return consentOnly;
	const timeoutMs = bootstrap.timeoutMs ?? 150;
	const response = await fetchFlags({
		apiHost: `${options.host.replace(/\/+$/u, "")}/posthog`,
		projectToken: options.projectToken,
		distinctId: visitor.distinctId,
		// Carried from a cookieless visit, the page answers with the visit's buckets, as the browser does.
		...(visitor.cookielessCarry ? { cookielessCarry: visitor.cookielessCarry } : {}),
		// The page, and what this read of the visitor's own request: `/flags` reads none of this
		// server's request, which is not theirs (FLAGS.md §3).
		...(request
			? {
					page: pageFactsOf(request, visitor.source !== "new"),
					personProperties: requestPropertiesOf({
						headers: request.headers,
						place: options.disableGeoip ? undefined : (cf as RequestPlace | undefined),
						bot: visitor.bot === true,
					}),
				}
			: {}),
		timeoutMs,
		...(options.disableGeoip ? { disableGeoip: true } : {}),
		...(bootstrap.flagKeys ? { flagKeys: bootstrap.flagKeys } : {}),
		...(options.fetch ? { fetch: options.fetch } : {}),
	});
	if (!response) {
		// Failed, or out of time: the next pages go without for a minute, and their browsers ask.
		flagsPaused.set(projectKey(options), Date.now() + FLAGS_PAUSE_MS);
		return consentOnly;
	}
	return {
		snapshot: {
			distinctId: visitor.distinctId,
			isIdentified: visitor.isIdentified,
			response,
			...decided,
		},
		variants: {},
	};
}

/** The page's bootstrap script, as planned. */
async function scriptFor(
	planned: FlagsPlanned,
	visitor: Visitor | undefined,
	options: WorkerOptions,
	consent: VisitorConsent | undefined,
	cf: unknown,
): Promise<string | undefined> {
	const { snapshot } = await snapshotFor(planned, visitor, options, consent, cf);
	return snapshot ? bootstrapScript(snapshot) : undefined;
}

/**
 * The bootstrap script for a visitor's page, as `window.__PLOVENT_BOOTSTRAP__`:
 * what was decided of their consent, where consent is handled, with how
 * they are counted before they answer where the local flags feed as kept
 * says (`withCounting`), and their
 * flags, where the visitor is known and there is a host: decided here from
 * the local flags feed where it is kept (`local.ts`), else asked of
 * `/flags`. Undefined where there is neither, or the flags could not be had
 * and there is no consent to tell: the page then loads its flags in the
 * browser. `cf` is the visitor's request's, which places them as their
 * browser's own request to `/flags` is placed.
 */
export async function bootstrapFor(
	visitor: Visitor | undefined,
	options: WorkerOptions,
	consent?: VisitorConsent,
	cf?: unknown,
): Promise<string | undefined> {
	if (!bootstrapOptionsOf(options)) return undefined;
	const bound = await boundTo(options);
	const resolved = { ...options, fetch: await deploymentFetch(options) };
	return scriptFor(
		await planFlags(visitor, resolved, bound),
		visitor,
		resolved,
		await withCounting(consent, resolved, bound),
		cf,
	);
}

/** Whether the deployment is asked through the Worker's service binding. */
async function boundTo(
	options: Pick<WorkerOptions, "fetch" | "binding" | "env">,
): Promise<boolean> {
	if (options.fetch || !options.binding) return false;
	return (await bindingFetch(options.binding, options.env)) !== undefined;
}

/** A nonce as a policy writes one, base64 or base64url: nothing that could close the attribute. */
const NONCE = /^[A-Za-z0-9+/=_-]+$/u;

/** The Content-Security-Policy nonce for scripts the response's own policy names, where it names one. */
function scriptNonce(response: Response): string | undefined {
	const policy = response.headers.get("content-security-policy") ?? "";
	return /'nonce-([A-Za-z0-9+/=_-]+)'/u.exec(policy)?.[1];
}

/** A `Cache-Control`'s directives: cut at its commas, but for those inside a quoted list. */
function cacheDirectives(value: string): string[] {
	const directives: string[] = [];
	let from = 0;
	let quoted = false;
	for (let at = 0; at < value.length; at++) {
		const char = value[at];
		if (quoted && char === "\\") at++;
		else if (char === '"') quoted = !quoted;
		else if (char === "," && !quoted) {
			directives.push(value.slice(from, at));
			from = at + 1;
		}
	}
	directives.push(value.slice(from));
	return directives.map((directive) => directive.trim()).filter((directive) => directive !== "");
}

/** What only a shared cache reads, and `private` itself, which may name fields and so leave the rest shared. */
const SHARED_DIRECTIVE = /^(?:public|private|s-maxage)(?:\s*=|$)/iu;

/**
 * A `Cache-Control` for a page that is one visitor's: `private`, and what
 * it said besides of anyone's own cache (`max-age`, `no-cache`, `no-store`,
 * `must-revalidate` and the rest), without `public` and `s-maxage`. One
 * that said nothing says `private`.
 */
export function privateCacheControl(value: string | null): string {
	const kept = cacheDirectives(value ?? "").filter(
		(directive) => !SHARED_DIRECTIVE.test(directive),
	);
	return ["private", ...kept].join(", ");
}

/** A CDN's own caching header (RFC 9213's `CDN-Cache-Control`, a vendor's, `Surrogate-Control`), which it reads before `Cache-Control`. */
const CDN_CACHE_HEADER = /^(?:(?:[a-z0-9]+-)*cdn-cache-control|surrogate-control)$/iu;

/** Whether what a visit keeps now differs from what its cookie kept. */
function changesVisit(had: VisitKept, now: VisitKept): boolean {
	return Object.entries(now).some(([id, token]) => had[id] !== token);
}

/**
 * The response as one visitor's, kept out of every shared cache: its
 * `Cache-Control` made private (`privateCacheControl`), the headers a CDN
 * reads before that one dropped, and a strong `ETag` made weak, the body
 * being no longer the bytes it named, though the same page. A cache in front
 * of the Worker, another CDN or the site's own `caches.default` around this,
 * would else give one visitor's page to the next: their id and flags, and
 * what their country asks of consent and how it counts them.
 */
export function oneVisitors(response: Response): Response {
	// A copy made from the response itself, as `withServerTiming` makes its own.
	const own = new Response(response.body, response);
	own.headers.set("cache-control", privateCacheControl(response.headers.get("cache-control")));
	// Named from the response it was copied from, the copy being what changes.
	for (const name of response.headers.keys()) {
		if (CDN_CACHE_HEADER.test(name)) own.headers.delete(name);
	}
	const etag = own.headers.get("etag")?.trim();
	if (etag && !etag.startsWith("W/")) own.headers.set("etag", `W/${etag}`);
	return own;
}

/** Whether a response is a page: HTML, which a bootstrap is written into. */
const isHtml = (response: Response): boolean =>
	(response.headers.get("content-type") ?? "").includes("text/html");

/**
 * The response with `script` written first into its `<head>`, while the page
 * streams: the head waits for the script, and nothing else does. It runs
 * under the nonce the response's policy names, else `nonce`, the one a
 * policy set later will. The page is one visitor's from here, and its
 * headers say so (`oneVisitors`) unless `cache` is `"keep"`: decided before
 * the script is had, the headers going first, so a page that then goes
 * without one is private all the same. The response unchanged where it is
 * not HTML, or the runtime has no `HTMLRewriter`.
 */
export function injectBootstrap(
	response: Response,
	script: Promise<string | undefined>,
	nonce?: string,
	cache: "private" | "keep" = "private",
): Response {
	if (typeof HTMLRewriter === "undefined" || !isHtml(response)) {
		return response;
	}
	const runsUnder = scriptNonce(response) ?? (nonce && NONCE.test(nonce) ? nonce : undefined);
	const page = cache === "keep" ? response : oneVisitors(response);
	return new HTMLRewriter()
		.on("head", {
			async element(head) {
				const text = await script.catch(() => undefined);
				if (text) {
					head.prepend(`<script${runsUnder ? ` nonce="${runsUnder}"` : ""}>${text}</script>`, {
						html: true,
					});
				}
			},
		})
		.transform(page);
}

/**
 * The page with `links` (a slot's `<link rel="preload">`s) written first
 * into its `<head>` as it streams; unchanged where there are none, or no
 * `HTMLRewriter`.
 */
export function withPreloads(response: Response, links: Promise<readonly string[]>): Response {
	if (typeof HTMLRewriter === "undefined" || !isHtml(response)) return response;
	return new HTMLRewriter()
		.on("head", {
			async element(head) {
				const had = await links.catch(() => []);
				if (had.length > 0) head.prepend(had.join(""), { html: true });
			},
		})
		.transform(response);
}

/** How long a slot's image is kept by browsers and the location: a year, its name being its bytes. */
const IMMUTABLE = "public, max-age=31536000, immutable";

/**
 * A slot's uploaded image (API.md §5.52), asked of the site at `/_p/a/<sha256>.<ext>`
 * (`SLOT_ASSET_PATH`): from the location's cache, else from the deployment
 * (`GET /v0/slots/assets/<id>?token=`, which needs no secret: the name is its
 * bytes' SHA-256), through the service binding where the Worker has one,
 * else over the internet to `host`. Its bytes are checked against the name
 * before they are served or kept, then kept a year, immutable. Undefined for
 * any other request.
 */
export async function slotAsset(
	request: Request,
	options: Pick<WorkerOptions, "binding" | "fetch" | "env" | "host" | "projectToken" | "waitUntil">,
): Promise<Response | undefined> {
	const url = new URL(request.url);
	if (!url.pathname.startsWith(SLOT_ASSET_PATH)) return undefined;
	const name = url.pathname.slice(SLOT_ASSET_PATH.length);
	const plain = (status: number, text: string, headers: Record<string, string> = {}) =>
		new Response(request.method === "HEAD" ? null : text, {
			status,
			headers: { "content-type": "text/plain", "cache-control": "no-store", ...headers },
		});
	if (!SLOT_IMAGE_ID.test(name)) return plain(404, "No such image");
	if (request.method !== "GET" && request.method !== "HEAD") {
		return plain(405, "An image is read", { allow: "GET, HEAD" });
	}
	const head = (response: Response) =>
		request.method === "HEAD" ? new Response(null, response) : response;
	const cache = (globalThis as { caches?: { default?: Cache } }).caches?.default;
	const key = new Request(`${url.origin}${SLOT_ASSET_PATH}${name}`);
	const kept = await cache?.match(key).catch(() => undefined);
	if (kept) return head(new Response(kept.body, kept));
	const bound = options.binding ? await bindingFetch(options.binding, options.env) : undefined;
	const host = options.host ?? (await envString("PLOVENT_HOST", options.env));
	const send = bound ?? (host ? (options.fetch ?? globalThis.fetch) : options.fetch);
	if (!send) {
		warnOnce(
			"slot-assets",
			`Plovent: a slot's image (${SLOT_ASSET_PATH}…) has no way to the deployment: bind its \`Site\` entrypoint, or set PLOVENT_HOST to its URL`,
		);
		return plain(503, "No way to the deployment");
	}
	let answered: Response;
	try {
		answered = await send(
			new Request(
				new URL(
					`/v0/slots/assets/${name}?token=${encodeURIComponent(options.projectToken)}`,
					host ?? "https://deployment.invalid",
				),
				{ method: "GET", redirect: "manual" },
			),
		);
	} catch {
		return plain(502, "The deployment did not answer");
	}
	if (answered.status === 404) return plain(404, "No such image");
	if (!answered.ok) return plain(502, "The deployment did not give the image");
	const bytes = new Uint8Array(await answered.arrayBuffer());
	const digest = new Uint8Array(await crypto.subtle.digest("SHA-256", bytes));
	const hex = [...digest].map((byte) => byte.toString(16).padStart(2, "0")).join("");
	// Never kept for a year under a name that is not its bytes'.
	if (`${hex}.${name.slice(65)}` !== name) return plain(502, "The image is not what its name says");
	const type = SLOT_IMAGE_TYPES[name.slice(65) as keyof typeof SLOT_IMAGE_TYPES];
	const response = new Response(bytes, {
		headers: {
			"content-type": type,
			"cache-control": IMMUTABLE,
			etag: `"${hex}"`,
			"x-content-type-options": "nosniff",
			"content-security-policy": "default-src 'none'; sandbox",
		},
	});
	if (cache) inBackground(cache.put(key, response.clone()), options);
	return head(response);
}

/**
 * The response, saying in `Server-Timing` what Plovent's step did: how long
 * its consent decision took (`dur`), how it was had (`consent cached`,
 * `assumed required` before the project's rule is kept, `answered`, `set`
 * or `not asked`), and how the page's flags were had (`flags local`, decided
 * here from the feed, with its age; `cold` before the feed is had; `asked`,
 * the head waiting for `/flags` at most the bootstrap's `timeoutMs`; `none`;
 * `paused`; or `not asked`); and `visitor new` where a first visit's
 * visitor was made here (`firstVisitor`).
 */
export function withPloventTiming(
	response: Response,
	timing: {
		readonly consentMs: number;
		readonly flags: string;
		readonly consent?: string | undefined;
		readonly feedAgeMs?: number | undefined;
		/** `new` for a first visit's visitor made here. */
		readonly visitor?: string | undefined;
		/** A page showing a variant: `hit`, `miss` (rendered to be kept once whole), or `over cap` (`variantCache`). */
		readonly variant?: string | undefined;
		/** A preview link's: `shown`, or why not (`unchecked`, `invalid`, `expired`). */
		readonly preview?: string | undefined;
		/** A prerendered page's slots: each `<slot> swapped`, or `<slot> slot_fragment_missing`. */
		readonly slots?: string | undefined;
	},
): Response {
	if (response.status === 101 || response.webSocket) {
		return response;
	}
	try {
		const parts = [
			...(timing.consent ? [`consent ${timing.consent}`] : []),
			...(timing.visitor ? [`visitor ${timing.visitor}`] : []),
			`flags ${timing.flags}`,
			...(timing.feedAgeMs === undefined
				? []
				: [`feed ${Math.round(timing.feedAgeMs / 1000)}s old`]),
			...(timing.variant ? [`variant ${timing.variant}`] : []),
			...(timing.preview ? [`preview ${timing.preview}`] : []),
			...(timing.slots ? [`slots ${timing.slots}`] : []),
		];
		return withServerTiming(response, [
			`plovent;dur=${Math.max(0, timing.consentMs).toFixed(1)};desc="${parts.join(", ")}"`,
		]);
	} catch {
		return response;
	}
}

/**
 * How many pages besides the control's one route's experiments may make
 * before none of them is kept (`withinVectorCap`): as many variant vectors
 * as the cache keeps for a route, which every visitor's variants share.
 */
export const MAX_VARIANT_PAGES = 16;

/** Where pages showing a variant are kept in the location's cache, below the page's own origin. */
export const VARIANT_CACHE_PATH = "/__pv";

const base64urlOf = (bytes: Uint8Array): string => {
	let binary = "";
	for (const byte of bytes) binary += String.fromCharCode(byte);
	return btoa(binary).replace(/\+/gu, "-").replace(/\//gu, "_").replace(/=+$/u, "");
};

const base64url = (text: string): string => base64urlOf(new TextEncoder().encode(text));

/**
 * A page's variants as one key: its experiments shown a variant other than
 * their control, `key:variant`, sorted, as JSON, base64url. Empty for none:
 * the control's page.
 */
export function variantVector(variants: Readonly<Record<string, string>>): string {
	const pairs = Object.entries(variants)
		.map(([key, variant]) => `${key}:${variant}`)
		.sort();
	return pairs.length === 0 ? "" : base64url(JSON.stringify(pairs));
}

/**
 * What a page's view shows as a key: its experiments, by flag key, each with
 * its variant, value, payload and whether it is the control, as JSON with
 * sorted keys, SHA-256, its first 16 bytes base64url. Kept pages are keyed
 * by it beside their variants, so a flag edit that changes what a kept page
 * could render (a variant's value or payload, an experiment launched or
 * ended among the page's) makes it a page of its own at once, and one that
 * changes nothing in it (another flag's rollout, an experiment the page is
 * not told of) leaves the page kept.
 */
export async function viewDigest(view: PageView | undefined): Promise<string> {
	const text = canonicalJson(view?.experiments ?? {});
	const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(text));
	return base64urlOf(new Uint8Array(digest, 0, 16));
}

/**
 * Whether a route's experiments make few enough pages for each to be kept:
 * at most `MAX_VARIANT_PAGES` besides the control's. The route's are those
 * of `flagKeys`, else every one in the feed, less the slot experiments the
 * build's route map puts on other routes (`skip`, `offRouteFlags`). Past it
 * nothing showing a variant is kept, said once in words; the pages are
 * rendered for each visitor, and the control's page is as it was.
 */
export function withinVectorCap(
	feed: LocalFeed,
	flagKeys?: readonly string[],
	skip?: ReadonlySet<string>,
): boolean {
	const pages = pagesOf(feed, flagKeys, skip);
	if (pages - 1 <= MAX_VARIANT_PAGES) return true;
	warnOnce(
		`vectors:${feed.project}:${flagKeys?.join(",") ?? ""}:${[...(skip ?? [])].sort().join(",")}`,
		`Plovent: the running experiments ${flagKeys ? "among bootstrap.flagKeys " : ""}can make a page into ${pages - 1} pages besides the control's, over the ${MAX_VARIANT_PAGES} kept for a route: pages showing a variant are rendered for each visitor and none is kept. Name only a route's flags in bootstrap.flagKeys, or end an experiment.`,
	);
	return false;
}

/**
 * The page's view (`PageView`): decided here, the feed's running
 * experiments at the page's variants or their control (`shownExperiments`);
 * asked of `/flags`, the experiments that split the visitor, whose page is
 * never kept. Undefined where no flag was decided.
 */
async function viewOf(
	decision: Promise<PageDecided> | undefined,
	planned: FlagsPlanned | undefined,
	way: string,
	variants: Readonly<Record<string, string>>,
	flagKeys: readonly string[] | undefined,
	skip?: ReadonlySet<string>,
): Promise<PageView | undefined> {
	if (!decision) return undefined;
	if (way === "local" && planned?.feed) {
		const shown = shownExperiments(planned.feed, variants, flagKeys, skip);
		return { experiments: shown };
	}
	const records = (await decision).snapshot?.response?.flags;
	if (!records) return undefined;
	const experiments: Record<string, PageVariant> = {};
	for (const [key, record] of Object.entries(records)) {
		const variant = record.metadata?.variant_key;
		if (record.failed || typeof variant !== "string" || variant === "" || skip?.has(key)) continue;
		const payload = record.metadata?.payload;
		experiments[key] = {
			variant,
			value: record.value,
			...(payload === undefined || payload === null ? {} : { payload }),
		};
	}
	return { experiments };
}

/**
 * A view with a preview link's variant laid over, its control's too: a draft
 * experiment's flag is no running experiment's, which the view has, and a
 * preview's page is never kept, so the visitor's link may name it.
 */
function withPreview(view: PageView | undefined, preview: Previewed): PageView {
	return {
		experiments: {
			...view?.experiments,
			[preview.flag]: { variant: preview.variant, value: preview.record.value },
		},
	};
}

/** A page showing a variant, as the location's cache keeps it. */
interface VariantCache {
	match(): Promise<Response | undefined>;
	put(response: Response): Promise<void>;
	/** Whether a page writes a value its key left out (`UNKEYED_PARAMETERS`): its request's own, never kept. */
	echoes(body: string): boolean;
}

/**
 * The cookies no page is rendered by: Plovent's own (the identity cookie,
 * the consent cookie, posthog-js's), which `handle` reads for the page and
 * gives its handler only as its snapshot, and Cloudflare's own (Bot
 * Management's, its visitor id, a challenge's clearance, a load balancer's
 * session), which its edge sets and the site never does.
 */
const NOT_THE_SITES_COOKIE =
	/^(?:plovent_.+|__ph_opt_in_out_.+|ph_.+_posthog|__cf_bm|_cfuvid|cf_clearance|__cflb)$/u;

/**
 * The well-known analytics and ad cookies a page's own scripts set, each to
 * count or attribute its visitor in the browser, and no server renders a
 * page by: passed over by the variant cache by default, so the visitors of
 * a paid landing page, nearly all of whom carry some, are still served its
 * kept page. A name ending in `*` is a prefix. Google Analytics' (`_ga`,
 * `_ga_<stream>`, `_gid`, `_gat*`, Universal Analytics' `__utm*`), Google
 * Tag Manager's (`_dc_gtm_*`) and Google Ads' conversion linker
 * (`_gcl_*`); Meta's pixel (`_fbp`, and `_fbc`, the click's id it keeps);
 * Microsoft's UET (`_uet*`) and Clarity (`_clck`, `_clsk`); Hotjar's
 * (`_hj*`); HubSpot's tracking code (`hubspotutk`, `__hs*`); TikTok's pixel
 * (`_ttp`, `ttcsid*`); Reddit's (`_rdt_uuid`, `_rdt_cid`); LinkedIn's
 * Insight Tag (`li_fat_id`, `li_giant`); Pinterest's (`_pin_unauth`);
 * Snap's (`_scid*`, `_sctr`); Segment's (`ajs_*`); Mixpanel's
 * (`mp_<token>_mixpanel`); Amplitude's (`amp_*`, `AMP_*`); Heap's
 * (`_hp2_*`); and Matomo's (`_pk_*`).
 */
export const ANALYTICS_COOKIES: readonly string[] = [
	"_ga",
	"_ga_*",
	"_gid",
	"_gat*",
	"__utm*",
	"_dc_gtm_*",
	"_gcl_*",
	"_fbp",
	"_fbc",
	"_uet*",
	"_clck",
	"_clsk",
	"_hj*",
	"hubspotutk",
	"__hs*",
	"_ttp",
	"ttcsid*",
	"_rdt_uuid",
	"_rdt_cid",
	"li_fat_id",
	"li_giant",
	"_pin_unauth",
	"_scid*",
	"_sctr",
	"ajs_*",
	"mp_*_mixpanel",
	"amp_*",
	"AMP_*",
	"_hp2_*",
	"_pk_*",
];

/** Cookie names as one pattern: each exact, but where a `*` stands for anything. */
function cookieNames(names: readonly string[]): RegExp {
	const patterns = names
		.filter((name) => name !== "")
		.map((name) =>
			name
				.split("*")
				.map((part) => part.replace(/[.+?^${}()|[\]\\]/gu, "\\$&"))
				.join(".*"),
		);
	return patterns.length === 0 ? /(?!)/u : new RegExp(`^(?:${patterns.join("|")})$`, "u");
}

const ANALYTICS_COOKIE = cookieNames(ANALYTICS_COOKIES);

/** The patterns a site's own `variantCacheCookies` make, kept per list given. */
const siteCookiePatterns = new WeakMap<VariantCacheCookies, { ignore: RegExp; reads?: RegExp }>();

function patternsOf(cookies: VariantCacheCookies): { ignore: RegExp; reads?: RegExp } {
	let made = siteCookiePatterns.get(cookies);
	if (!made) {
		made = {
			ignore: cookieNames(cookies.ignore ?? []),
			...(cookies.reads ? { reads: cookieNames(cookies.reads) } : {}),
		};
		siteCookiePatterns.set(cookies, made);
	}
	return made;
}

/**
 * Whether a request carries what the site's own handler may render one
 * visitor's page by: `Authorization`, or a cookie of the site's own, as a
 * session's. A cookie is the site's unless it is Plovent's or Cloudflare's
 * (`NOT_THE_SITES_COOKIE`), a well-known analytics or ad cookie
 * (`ANALYTICS_COOKIES`), or one the site passes over (`cookies.ignore`);
 * where the site names the cookies its handler reads (`cookies.reads`),
 * only those are. Such a request is neither given a kept page nor has its
 * page kept, as a shared cache in front of a site passes a request with a
 * cookie or credentials by (Varnish's built-in rule).
 */
export function carriesCredentials(request: Request, cookies?: VariantCacheCookies): boolean {
	if (request.headers.has("authorization")) return true;
	const site = cookies ? patternsOf(cookies) : undefined;
	return (request.headers.get("cookie") ?? "").split(";").some((pair) => {
		const name = pair.slice(0, pair.includes("=") ? pair.indexOf("=") : pair.length).trim();
		if (name === "" || NOT_THE_SITES_COOKIE.test(name)) return false;
		if (site?.reads) return site.reads.test(name);
		return !ANALYTICS_COOKIE.test(name) && !site?.ignore.test(name);
	});
}

/**
 * The query parameters a kept page's key leaves out: the ad click ids
 * (`CLICK_ID_KINDS`, `$request.click_id_kind`'s), each one click's own, so
 * kept by them no paid visitor would ever be served a kept page and each
 * click would write one. No page is rendered by a click's id; one that
 * writes it (its own address, say) is never kept (`echoes`). A campaign's
 * UTM tags stay in the key: a campaign has few values, each kept once, and
 * a page may well be rendered by them.
 */
const UNKEYED_PARAMETERS: readonly string[] = CLICK_ID_KINDS;

/** An element carrying a nonce: a script or style that runs under one visitor's policy. */
const NONCED_ELEMENT = /<[a-z][^>]*\snonce\s*=/iu;

/**
 * The location's cache for a page showing a set of variants: keyed
 * `<origin>/__pv/<vector>.<view>[@<deploy>]/<path>?<query>` (`entry` the
 * vector and its view's digest, `viewDigest`), so each set of variants, each
 * view of them the feed gives, and each deploy (`deployKey`), is its own
 * entry, and the control's page none; the query without the ad click ids
 * (`UNKEYED_PARAMETERS`), so each click is not an entry of its own.
 * Undefined where the runtime has no `caches.default`; where the request
 * carries credentials or the site's own cookies (`carriesCredentials`),
 * whose page no one else is given and who is given no one else's; and where
 * the page's scripts run under a nonce it is given (`nonce`), one request's.
 */
function variantCache(
	request: Request,
	entry: string,
	options: Pick<WorkerOptions, "release" | "nonce" | "buildId">,
	cookies?: VariantCacheCookies,
): VariantCache | undefined {
	const cache = (globalThis as { caches?: { default?: Cache } }).caches?.default;
	if (!cache || options.nonce || carriesCredentials(request, cookies)) return undefined;
	const url = new URL(request.url);
	const unkeyed: string[] = [];
	for (const name of UNKEYED_PARAMETERS) {
		// Only where there is one: deleting re-encodes the rest of the query.
		if (!url.searchParams.has(name)) continue;
		unkeyed.push(...url.searchParams.getAll(name).filter((value) => value !== ""));
		url.searchParams.delete(name);
	}
	const deploy = deployKey(options);
	const key = new Request(
		`${url.origin}${VARIANT_CACHE_PATH}/${entry}${deploy ? `@${encodeURIComponent(deploy)}` : ""}${url.pathname}${url.search}`,
	);
	return {
		echoes: (body) =>
			unkeyed.some((value) => body.includes(value) || body.includes(encodeURIComponent(value))),
		match: async () => {
			const kept = await cache.match(key).catch(() => undefined);
			// A copy, its headers the Worker's to add to.
			return kept ? new Response(kept.body, kept) : undefined;
		},
		put: (response) => cache.put(key, response).catch(() => undefined),
	};
}

/**
 * What tells one deploy's kept pages from another's: the release's name and
 * version, its commit, and the build's own id (`buildId`), those given.
 * A version alone may be a `package.json`'s, the same over many deploys.
 */
function deployKey(options: Pick<WorkerOptions, "release" | "buildId">): string | undefined {
	const release = options.release;
	const commit = typeof release === "object" ? release.commit : undefined;
	const parts = [releaseName(release), commit, options.buildId].filter(
		(part): part is string => typeof part === "string" && part !== "",
	);
	return parts.length === 0 ? undefined : parts.join("~");
}

/** Whether a `Vary` names more than the encoding, which one entry by the page's variants cannot hold. */
const variesBeyondEncoding = (vary: string | null): boolean =>
	(vary ?? "")
		.split(",")
		.map((field) => field.trim().toLowerCase())
		.some((field) => field !== "" && field !== "accept-encoding");

/**
 * Whether the handler's page may be kept and given to the next visitor shown
 * the same variants: a 200 of HTML that sets no cookie, varies by nothing
 * but its encoding, runs no script under a nonce its policy names (one
 * request's, which the next visitor's policy would not), and says a shared
 * cache may keep it (`public` or `s-maxage`, and none of `private`,
 * `no-store` or `no-cache`) for a while: its lifetime for a shared cache,
 * `s-maxage` where it says one and `max-age` otherwise, is not none, as
 * `caches.default` keeps nothing stale at once (`public, max-age=0`, what
 * Cloudflare's static assets send by default). The handler's own say that
 * its page is anyone's. What the Worker adds for the visitor (their
 * bootstrap, their identity cookie) is added after, on the way out, and
 * never kept.
 */
export function storable(response: Response): boolean {
	if (response.status !== 200 || response.webSocket || !isHtml(response)) return false;
	if (response.headers.has("set-cookie") || variesBeyondEncoding(response.headers.get("vary"))) {
		return false;
	}
	for (const name of ["content-security-policy", "content-security-policy-report-only"]) {
		if (response.headers.get(name)?.includes("'nonce-")) return false;
	}
	const directives = cacheDirectives(response.headers.get("cache-control") ?? "").map((directive) =>
		directive.toLowerCase(),
	);
	if (directives.some((directive) => /^(?:private|no-store|no-cache)(?:\s*=|$)/u.test(directive))) {
		return false;
	}
	// Seconds a directive gives, as a cache reads them: one it cannot read is none (RFC 9111 §4.2.1).
	const seconds = (name: string): number | undefined => {
		const said = directives.find((directive) => new RegExp(`^${name}\\s*=`, "u").test(directive));
		if (said === undefined) return undefined;
		const value = /=\s*"?(\d+)"?$/u.exec(said)?.[1];
		return value === undefined ? 0 : Number(value);
	};
	const lifetime = seconds("s-maxage") ?? seconds("max-age");
	if (lifetime !== undefined && lifetime <= 0) return false;
	return directives.some((directive) => /^(?:public$|s-maxage\s*=)/u.test(directive));
}

/**
 * A page kept once the whole of it is had, and only then decided: not where
 * the handler read the visitor's own snapshot by its end (`theirs`), as a
 * streaming render may once its headers are out, where an element runs
 * under a nonce (`NONCED_ELEMENT`), as one written by a policy set outside
 * this, which names it in no header here, nor where it writes an ad click's
 * id its key left out (`echoes`).
 */
async function keepWhole(
	cache: VariantCache,
	copy: Response,
	theirs: () => boolean,
): Promise<void> {
	try {
		const body = await copy.arrayBuffer();
		if (theirs()) return;
		const text = new TextDecoder().decode(body);
		if (NONCED_ELEMENT.test(text) || cache.echoes(text)) return;
		await cache.put(new Response(body, copy));
	} catch {
		// not kept, then
	}
}

/**
 * The project's local flags feed, to check a preview link's token by: what
 * is kept, else, before it is had, waited for at most
 * `PREVIEW_FEED_WAIT_MS`, as a preview is one person's look, worth the wait
 * on a cold isolate where a visitor's page waits for nothing. Undefined
 * where the Worker may not read it, or it is not had in time.
 */
async function previewFeed(options: WorkerOptions, bound: boolean): Promise<LocalFeed | undefined> {
	return waitedFeed(options, bound);
}

/**
 * The project's local flags feed: what is kept, else, before it is had,
 * waited for at most `PREVIEW_FEED_WAIT_MS`. For a request worth the wait
 * on a cold isolate (a preview link, IndexNow's key file), never a page.
 */
async function waitedFeed(options: WorkerOptions, bound: boolean): Promise<LocalFeed | undefined> {
	const source = await feedSourceOf(options, bound);
	if (!source) return undefined;
	let kept = localFeedOf(options, source);
	const until = Date.now() + PREVIEW_FEED_WAIT_MS;
	while (!kept.feed && kept.state !== "refused" && Date.now() < until) {
		if (!feeds.get(projectKey(options))?.refreshing) break;
		await new Promise((resolve) => setTimeout(resolve, 20));
		kept = localFeedOf(options, source);
	}
	return kept.feed;
}

/**
 * What a page's preview link, or its cookie, shows (`previewOf`), checked
 * with the project's preview key: the flag and variant, or why nothing is
 * shown, as `Server-Timing` names it (`preview unchecked` where the feed is
 * not had or carries no key, `invalid`, `expired`).
 */
async function checkPreview(
	asked: Extract<PreviewAsked, { token: string }>,
	options: WorkerOptions,
	bound: boolean,
	now: number,
): Promise<Previewed | { edit: EditSession } | "unchecked" | "invalid" | "expired"> {
	const feed = await previewFeed(options, bound);
	if (!feed) return "unchecked";
	// An editor's session (§5.67), by its token's prefix: checked as a preview link is.
	if (isEditToken(asked.token)) {
		const session = await editSessionOf(feed, asked.token, now);
		return typeof session === "string" ? session : { edit: session };
	}
	return previewOf(feed, asked.token, now);
}

/**
 * How a landing page's route asks the deployment (§5.68): as the local flags
 * feed is asked, through the Worker's binding or with its flags token, the
 * project's token as `?token=`. Undefined where it has neither.
 */
async function pagesSourceOf(given: WorkerOptions): Promise<PagesSource | undefined> {
	if (!given.host) return undefined;
	let options = given;
	let bound = false;
	try {
		bound = await boundTo(given);
		options = { ...given, fetch: await deploymentFetch(given) };
	} catch {
		// the internet, then
	}
	const source = await feedSourceOf({ ...options, localFlags: true }, bound);
	if (!source) return undefined;
	const host = (options.host ?? "").replace(/\/+$/u, "");
	return {
		key: projectKey(options),
		ask: (path, etag) => {
			const url = new URL(path, `${host}/`);
			url.searchParams.set("token", options.projectToken);
			const headers: Record<string, string> = {};
			if (source.token) headers.authorization = `Bearer ${source.token}`;
			if (etag) headers["if-none-match"] = etag;
			return (options.fetch ?? globalThis.fetch)(url, {
				headers,
				signal: AbortSignal.timeout(PAGES_WAIT_MS),
			});
		},
		feed: () => previewFeed(options, bound),
		background: (task) => inBackground(task, options),
	};
}

/**
 * A landing page made without a merge (§5.68), for the site's landing route:
 * the live version at `slug`, or a preview link's, with the headers its
 * response carries; or why there is none: `missing` (404, the site's own)
 * or `unavailable` (503, the deployment not had in time, never told to
 * search engines as gone).
 */
export async function landingPage(
	request: Request,
	slug: string,
	options: WorkerOptions,
): Promise<LandingPage> {
	const source = await pagesSourceOf(options);
	if (!source) {
		return {
			found: false,
			reason: "unavailable",
			status: 503,
			headers: { "retry-after": "30", "cache-control": "no-store" },
		};
	}
	return readLandingPage(request, slug, source);
}

/** The live landing pages, for the site's sitemap (`landingSitemap`); undefined where they are not had. */
export async function landingPages(
	options: WorkerOptions,
): Promise<readonly PageIndexEntry[] | undefined> {
	const source = await pagesSourceOf(options);
	const index = source ? await pagesIndexOf(source) : undefined;
	return index ? [...index.values()] : undefined;
}

/**
 * The editor's script (§5.67), asked at `<first-party path>/editor.js`:
 * served to a request carrying an editor's session that checks, its origin
 * the session's, and to nothing else (404, as if there were none).
 * Undefined for any other path.
 */
async function editorScriptAsked(
	request: Request,
	given: WorkerOptions,
	now: number,
): Promise<Response | undefined> {
	const url = new URL(request.url);
	if (url.pathname !== `${firstPartyBase(given)}/${EDITOR_SCRIPT}`) return undefined;
	const none = () =>
		new Response("Not found", {
			status: 404,
			headers: { "content-type": "text/plain", "cache-control": "private, no-store" },
		});
	const token = editCookieOf(request);
	if (request.method !== "GET" || !token || !given.host) return none();
	let options = given;
	let bound = false;
	try {
		bound = await boundTo(given);
		options = { ...given, fetch: await deploymentFetch(given) };
	} catch {
		// the internet, then
	}
	const feed = await previewFeed(options, bound);
	const session = feed ? await editSessionOf(feed, token, now) : "unchecked";
	return typeof session === "string" ? none() : editorScriptResponse(session.origin);
}

/** The page's variants with a preview's laid over: its variant, or none where it is its control's. */
function previewedVariants(
	variants: Readonly<Record<string, string>>,
	preview: Previewed,
): Readonly<Record<string, string>> {
	const { [preview.flag]: _own, ...rest } = variants;
	return preview.control ? rest : { ...rest, [preview.flag]: preview.variant };
}

/** A page's variants without those of `skip`: slot experiments on other routes than the page's. */
function withoutFlags(
	variants: Readonly<Record<string, string>>,
	skip: ReadonlySet<string> | undefined,
): Readonly<Record<string, string>> {
	if (!skip || skip.size === 0) return variants;
	return Object.fromEntries(Object.entries(variants).filter(([key]) => !skip.has(key)));
}

/**
 * The static assets' fetch a prerendered page is had from: the binding the
 * build names (`SlotManifest.binding`, `ASSETS` unless it says), from
 * `env`. Undefined where the Worker has none, said once: its pages are then
 * the handler's.
 */
async function assetsFetch(
	manifest: SlotManifest,
	options: Pick<WorkerOptions, "env">,
): Promise<typeof fetch | undefined> {
	const name = manifest.binding ?? "ASSETS";
	const bound = (options.env ?? (await workersEnv()))?.[name] as { fetch?: unknown } | undefined;
	if (bound && typeof bound.fetch === "function") {
		const call = bound.fetch as typeof fetch;
		return ((input: RequestInfo | URL, init?: RequestInit) =>
			call.call(bound, input, init)) as typeof fetch;
	}
	warnOnce(
		`assets:${name}`,
		`Plovent: the Worker has no static assets binding \`${name}\`, so its prerendered pages are not shown their slots' variants: give its assets the binding (\`"assets": { "binding": "${name}" }\` in its wrangler config).`,
	);
	return undefined;
}

/**
 * A prerendered page's request as its static asset is asked for: without
 * what makes it conditional, so the whole page is had to swap slots into,
 * never a 304 the visitor's browser would answer with a page swapped for
 * another value; and at its file's path (`page`) where that is not the
 * request's, below the router's base, the static assets serving each file at
 * its own path.
 */
function assetRequest(request: Request, page?: string): Request {
	const headers = new Headers(request.headers);
	for (const name of ["if-none-match", "if-modified-since", "if-match", "if-range", "range"]) {
		headers.delete(name);
	}
	const url = new URL(request.url);
	if (page !== undefined && page !== pagePath(url.pathname)) url.pathname = page;
	return new Request(url, { method: request.method, headers, redirect: "manual" });
}

/**
 * The page with its slots' fragments swapped in (`swapSlots`), and without
 * the validators of the file it was built as, which name bytes it no longer
 * is.
 */
function withSwaps(response: Response, shown: SlotSwaps): Response {
	if (shown.swaps.length === 0) return response;
	const own = new Response(response.body, response);
	own.headers.delete("etag");
	own.headers.delete("last-modified");
	own.headers.delete("content-length");
	return swapSlots(own, shown.swaps);
}

/**
 * A prerendered page's slots, as `Server-Timing` names them: each swapped,
 * or `slot_fragment_missing`, a variant made or changed since the build,
 * which the page shows as the control, reporting no exposure; said once in
 * words too.
 */
function slotsTiming(
	shown: SlotSwaps,
	manifest: SlotManifest | undefined,
	path: string,
): string | undefined {
	for (const slot of shown.missing) {
		warnOnce(
			`fragment:${manifest?.build ?? ""}:${pagePath(path)}:${slot}`,
			`Plovent: slot_fragment_missing: the variant of the slot \`${slot}\` shown on ${pagePath(path)} has no fragment in this build, made or changed since it was built: the page shows its control, and no exposure is reported. Build and deploy the site again to render it.`,
		);
	}
	const parts = [
		...shown.swaps.map((one) => `${one.slot} swapped`),
		...shown.missing.map((slot) => `${slot} slot_fragment_missing`),
		...shown.nested.map((slot) => `${slot} slot_nested`),
	];
	return parts.length === 0 ? undefined : parts.join(" ");
}

/**
 * Plovent around a Worker's own handler: the visitor and release set on the
 * request's span, a visitor's flags written into their page (a first
 * visit's too, where they may be kept), and the Ray ID named for
 * recordings. `next` is the handler, given the page's variants and snapshot
 * (`PageContext`): flags decided here from the local feed are decided
 * before it is called, so it renders with the variants the head is written
 * with. A page showing a variant is kept in the location's cache by its
 * variants (`variantCache`) where the handler lets a shared cache keep it,
 * and the next visitor shown the same variants is served it without the
 * handler, their own head and cookie added on the way out; the control's
 * page is the handler's, as it was. Nothing here waits on the deployment
 * but `/flags`, asked only where the local flags feed cannot be read.
 */
export async function handle(
	request: Request,
	next: (page: PageContext) => Promise<Response> | Response,
	given: WorkerOptions,
): Promise<Response> {
	const response = await handlePage(request, next, given);
	// A crawl's answer and a page not found, where no wrapped fetch handler counts them.
	return wrappedFetch.has(given.projectToken) ? response : countCrawl(request, response, given);
}

/** `handle`'s own work: the page, as the handler served it and Plovent wrote it. */
async function handlePage(
	request: Request,
	next: (page: PageContext) => Promise<Response> | Response,
	given: WorkerOptions,
): Promise<Response> {
	const started = Date.now();
	// A slot's uploaded image: the site's own, from the deployment once a location.
	const image = await slotAsset(request, given).catch(() => undefined);
	if (image) return image;
	// The props editor's script (§5.67): to an editor's session alone.
	const script = await editorScriptAsked(request, given, started).catch(() => undefined);
	if (script) return script;
	// A page's view, as its beacon reports it, where the site's server records them.
	const reported = await pageviewBeacon(request, given, started).catch(() => undefined);
	if (reported) return reported;
	// A form posted to the site's own address (§5.65): checked, handed over, answered.
	const formed = await formSubmission(request, given, started).catch(() => undefined);
	if (formed) return formed;
	// A campaign link followed on the site's own address (§5.71): asked of the deployment, redirected.
	const followed = await followedLink(request, given).catch(() => undefined);
	if (followed) return followed;
	// IndexNow's key file (§5.72), where the project sets it and the path is its key's.
	const keyFile = await indexNowKeyFile(request, given).catch(() => undefined);
	if (keyFile) return keyFile;
	// The visitors' capture, where the site serves it: passed on, and nothing else done.
	const captured = await proxyCapture(request, given).catch(() => undefined);
	if (captured) return captured;
	let options = given;
	let bound = false;
	try {
		bound = await boundTo(given);
		// Asked through the service binding, where one is named, from here on.
		options = { ...given, fetch: await deploymentFetch(given) };
	} catch {
		// the internet, then
	}
	// A page's Markdown asked for (`markdown.ts`): at `.md`, as the fetch handler's wrapper asks it
	// (`serveForAgents`), or by `Accept`. A page request all the same, decided as its HTML is.
	const markdown = markdownSettingsOf(given.markdown);
	let asMarkdown: MarkdownAsked | undefined;
	if (markdown && request.method === "GET") {
		if (markdown.paths && request.headers.get(MARKDOWN_PATH_HEADER) === "path") asMarkdown = "path";
		else if (markdown.negotiate && prefersMarkdown(request.headers.get("accept"))) {
			asMarkdown = "negotiated";
		}
	}
	const page = isPageRequest(request) || asMarkdown !== undefined;
	// An agent's read of the page, by what marks it: its Markdown, or the wrapper's own request for
	// the page (`serveForAgents`' `.md`, the site's tools' `get_page`), marked whether or not this
	// site makes Markdown (`markdown: false`). Never a page view, a page served or a visitor to count.
	const marked = request.headers.get(MARKDOWN_PATH_HEADER) === "path";
	const agentRead = asMarkdown !== undefined || marked;
	// A preview link's, or its cookie's: its way out answered at once, else checked here, the
	// variant then shown whatever the visitor's own, and the page never the variant cache's.
	let previewing: PreviewAsked | undefined;
	let preview: Previewed | undefined;
	// An editor's session (§5.67): the page in the app's frame, its variant shown as a preview's.
	let editing: EditSession | undefined;
	let previewDone: string | undefined;
	try {
		previewing = page && options.host ? previewAsked(request) : undefined;
		if (previewing && "exit" in previewing) return exitPreview(request);
		if (previewing) {
			const checked = await checkPreview(previewing, options, bound, started);
			if (typeof checked === "string") previewDone = checked;
			else if ("edit" in checked) {
				editing = checked.edit;
				preview = checked.edit.preview;
				previewDone = "editing";
			} else {
				preview = checked;
				previewDone = "shown";
			}
			// A link's opening: its token kept in the cookie, and the page asked again without it, so
			// the token stays out of the address bar, history, referrers and `$current_url`.
			if (previewing.from === "link") {
				return openPreview(
					request,
					previewing.token,
					editing ?? preview ?? (previewDone === "unchecked" ? "unchecked" : undefined),
					Date.now(),
					options.serverTiming === false ? undefined : `plovent;desc="preview ${previewDone}"`,
				);
			}
		}
	} catch {
		// shown as the visitor's own, then
		previewDone = "unchecked";
	}
	let consent: Promise<VisitorConsent | undefined> = Promise.resolve(undefined);
	try {
		if (options.consent !== false) {
			// A page's first request may need the project's rule, kept; anything else goes by what the request carries.
			consent = consentOf(request, options, { ask: page }).catch(() => undefined);
		}
	} catch {
		// the page is served whatever happens here
	}
	let visitor: Visitor | undefined;
	let decision: Promise<PageDecided> | undefined;
	let planned: FlagsPlanned | undefined;
	let writes = false;
	let consentMs = 0;
	let flagsDone: string = "not asked";
	let feedAgeMs: number | undefined;
	let decided: VisitorConsent | undefined;
	let traceId: string | undefined;
	let cookieless: CookielessVisit | undefined;
	// A count cookie's id made here for a page whose view is recorded here, decided nowhere else.
	let pageCount: string | undefined;
	const settings = bootstrapOptionsOf(options);
	try {
		decided = await consent;
		consentMs = Date.now() - started;
		// A no, the visitor's or their browser's, names no one.
		visitor =
			decided?.choice === "denied"
				? undefined
				: visitorOf(request, options.projectToken, Date.now(), {
						cookies: decided ? decided.mayRead : true,
					});
		// A first visit, where they may be kept on their device: made here, where their flags are
		// decided here or asked, so their first page is decided as every page after it.
		if (
			!visitor &&
			page &&
			settings &&
			makesFirstVisitors(options, settings) &&
			options.host &&
			!isBotRequest(request) &&
			mayKeep(request, options.projectToken, decided)
		) {
			const made = firstVisitor(started);
			const tried = await planFlags(made, options, bound);
			if (decidesFlags(tried)) {
				visitor = made;
				planned = tried;
			}
		}
		// A first visit that must be asked before anything is kept, and has not answered: no id,
		// decided as their browser's `/flags` decides a cookieless visitor, by their visit's daily
		// hash, where the feed carries the days' salts; held in every experiment's control in a
		// country that reads the rule strictly.
		if (
			!visitor &&
			page &&
			settings &&
			settings.firstVisit !== false &&
			options.host &&
			decided?.choice === "pending" &&
			decided.required === true &&
			!isBotRequest(request)
		) {
			const local = await localPlanned(options, bound);
			if (local?.way === "local" && local.feed) {
				// Counted by the count cookie where the project counts them so (§5.46): the one their
				// browser sent, else one made here, which this page sets.
				const sent = readCountCookie(request.headers.get("cookie"), options.projectToken);
				const count =
					countingOf(local.feed, decided.country).counting === "cookie"
						? { id: sent ?? newCountId(), made: sent === undefined }
						: undefined;
				const id = await cookielessIdOf(local.feed, request, started, decided.country, count?.id);
				if (id) {
					// Their visit kept where the project keeps visits: its cookie, the one read of theirs.
					const visit = visitOf(
						local.feed,
						decided.country,
						readVisitCookie(request.headers.get("cookie"), options.projectToken),
					);
					// The routes their page address carries, which the rest of their visit's links carry.
					const links = linksOfParam(new URL(request.url).searchParams.get(ROUTE_LINKS_PARAM));
					cookieless = {
						id,
						held: strictlyHeld(local.feed, decided.country, count?.id),
						...(visit ? { visit } : {}),
						...(count ? { count } : {}),
						links: { kept: links ?? {}, draw: true },
					};
					planned = local;
				}
			}
		}
		// A page whose view is recorded here, by its request or its beacon (`pageviews`), for a
		// visitor not yet answered whom the project counts by the count cookie (§5.46), where no page
		// decided above made one: one made here, which this page sets, so that its view, and the
		// beacon's sends after it, which carry it, are one visitor's from the first page. Counted as
		// the local flags feed says, strict countries included; nothing where it is not had.
		if (
			!cookieless?.count &&
			!visitor &&
			page &&
			!agentRead &&
			recordsPageviews(given) &&
			decided?.choice === "pending" &&
			decided.required !== false &&
			!isBotRequest(request) &&
			readCountCookie(request.headers.get("cookie"), options.projectToken) === undefined
		) {
			const feed = await countingFeedOf(options, bound);
			if (feed && countingOf(feed, decided.country).counting === "cookie") {
				pageCount = newCountId();
			}
		}
		await annotateSpan(visitor, options);
		traceId = options.serverTiming === false ? undefined : await spanTraceId(options);
		if ((visitor || decided?.required !== undefined) && page && settings) {
			planned ??= await planFlags(visitor, options, bound);
			flagsDone = planned.way;
			feedAgeMs = planned.ageMs;
			writes = writesBootstrap(planned, decided, visitor);
			decision = snapshotFor(
				planned,
				visitor,
				options,
				// With how they are counted before they answer, where the feed as kept says.
				await withCounting(decided, options, bound),
				(request as { cf?: unknown }).cf,
				cookieless,
				request,
			).catch(() => NOTHING_DECIDED);
		}
	} catch {
		// the page is served whatever happens here
	}
	// Decided here, from the feed: before the page renders, which is given them, as nothing waits
	// on the deployment. Asked of `/flags`: while it renders, not after.
	// A preview's variant written into the page's snapshot over what was decided, never in place of
	// the visitor's own flags: the browser lays it over whatever `/flags` answers, and reports none.
	if (preview && settings) {
		const shown = preview;
		decision = (decision ?? Promise.resolve(NOTHING_DECIDED)).then((had) => ({
			snapshot: { ...had.snapshot, preview: { [shown.flag]: shown.record as FlagRecord } },
			variants: had.variants,
		}));
		writes = true;
	}
	// The build's slots (and the catalogue's route map): the slot experiments the page's route cannot
	// show left out of its view and vector, and a prerendered page shown its slots' variants.
	const manifest = options.slots ?? undefined;
	const path = new URL(request.url).pathname;
	let skip: ReadonlySet<string> | undefined;
	try {
		if (manifest && planned?.feed) skip = offRouteFlags(planned.feed, manifest, path);
	} catch {
		// every experiment, then
	}
	let variants: Readonly<Record<string, string>> = {};
	if (decision && flagsDone === "local") variants = withoutFlags((await decision).variants, skip);
	if (preview) variants = previewedVariants(variants, preview);
	const vector = variantVector(variants);
	// Whether the handler read the visitor's own snapshot: their id and every flag of theirs, which
	// makes the page theirs, never kept for anyone else.
	let theirs = false;
	let view: Promise<PageView | undefined> | undefined;
	const context: PageContext = {
		snapshot: async () => {
			theirs = true;
			return decision ? (await decision).snapshot : undefined;
		},
		// Anyone's shown these variants: reading it leaves the page keepable.
		view: () =>
			(view ??= viewOf(decision, planned, flagsDone, variants, settings?.flagKeys, skip).then(
				(had) => (preview ? withPreview(had, preview) : had),
			)),
		variants,
		vector,
	};
	// A page showing a variant, kept by its variants where the site lets its pages be shared.
	let cached: VariantCache | undefined;
	let cacheDone: string | undefined;
	try {
		if (vector && settings && settings.variantCache !== false && planned?.feed && !previewing) {
			const within = withinVectorCap(planned.feed, settings.flagKeys, skip);
			cacheDone = within ? undefined : "over cap";
			// Keyed by what the page could render of them too: a flag edit changing it is a page of its own.
			if (within) {
				const entry = `${vector}.${await viewDigest(await context.view())}`;
				cached = variantCache(request, entry, options, settings.variantCacheCookies);
			}
		}
	} catch {
		// rendered, then
	}
	// A prerendered page with slots: had from the static assets, as the build wrote it, each slot
	// shown the variant of the page's view by the fragment rendered for it.
	let swapped: Promise<SlotSwaps> | undefined;
	let fromAssets: typeof fetch | undefined;
	let prerendered: string | undefined;
	try {
		prerendered = manifest ? prerenderedPath(manifest, path) : undefined;
		if (page && manifest && prerendered !== undefined) {
			fromAssets = await assetsFetch(manifest, options);
			if (fromAssets) {
				swapped = context
					.view()
					.then((shown) =>
						slotSwaps(
							shown?.experiments ?? {},
							manifest,
							path,
							planned?.feed ? slotFlags(planned.feed) : undefined,
						),
					)
					.catch(() => ({ swaps: [], missing: [], nested: [] }));
			}
		}
	} catch {
		// the handler's page, then
	}
	let hit = false;
	const rendering = (async () => {
		const kept = cached ? await cached.match() : undefined;
		if (kept) {
			hit = true;
			return kept;
		}
		let rendered = fromAssets
			? await fromAssets(assetRequest(request, prerendered))
			: await next(context);
		if (swapped && rendered.status === 200 && isHtml(rendered)) {
			rendered = withSwaps(rendered, await swapped);
		}
		if (cached && !theirs && storable(rendered)) {
			inBackground(
				keepWhole(cached, rendered.clone(), () => theirs),
				given,
			);
			cacheDone = "miss";
		}
		return rendered;
	})();
	rendering.catch(() => {});
	let flags: Promise<string | undefined> | undefined;
	if (decision) {
		const shown = swapped;
		flags = decision.then(async ({ snapshot }) => {
			if (!snapshot) return undefined;
			// The slots swapped into a prerendered page, which the browser renders them with.
			const swaps = shown ? (await shown).swaps : [];
			return bootstrapScript(
				swaps.length > 0 ? { ...snapshot, slots: shownSlots(swaps) } : snapshot,
			);
		});
	}
	const served = await rendering;
	let response = served;
	const made = visitor?.source === "new" ? visitor : undefined;
	try {
		if (flags) {
			// Private where something of the visitor's may be written, the headers going first.
			response = injectBootstrap(
				response,
				flags,
				options.nonce,
				writes ? bootstrapOptionsOf(options)?.cache : "keep",
			);
		}
		// A slot defined with `lcp`: the image of the variant its view shows asked for as soon
		// as the head is read. Of the view alone, as the page's cache key is, so a kept page too; the
		// view holds no slot experiment the route cannot show (`offRouteFlags`).
		const lcp = manifest?.lcp;
		if (page && lcp && Object.keys(lcp).length > 0 && isHtml(response)) {
			response = withPreloads(
				response,
				context.view().then((shown) => slotImagePreloads(shown?.experiments ?? {}, lcp)),
			);
		}
		// A visitor made here kept in the identity cookie, for the next page to know them by: on
		// their page, which is theirs alone whatever the site says of its cache (`cache: "keep"`),
		// as no one else may be given their id.
		if (made && isHtml(response)) {
			response = oneVisitors(response);
			response.headers.append(
				"set-cookie",
				firstVisitCookie(made, options.projectToken, request.url),
			);
		}
		// A cookieless visit counted by its count cookie (API.md §5.46): the one made here, set on
		// this visitor's page alone.
		const madeCount = cookieless?.count?.made ? cookieless.count.id : pageCount;
		if (madeCount && isHtml(response)) {
			response = oneVisitors(response);
			response.headers.append(
				"set-cookie",
				countCookie(options.projectToken, madeCount, new URL(request.url).protocol === "https:"),
			);
		}
		// A cookieless visit's experiments kept for it (API.md §5.46, `visits`): what was drawn here,
		// with what its cookie kept, in its session cookie, on this visitor's page alone.
		const kept = cookieless?.visit && decision ? (await decision).visit : undefined;
		if (
			cookieless?.visit &&
			kept &&
			changesVisit(cookieless.visit.kept, kept) &&
			isHtml(response)
		) {
			response = oneVisitors(response);
			response.headers.append(
				"set-cookie",
				visitCookie(
					options.projectToken,
					mergeVisitKept(cookieless.visit.kept, kept),
					new URL(request.url).protocol === "https:",
				),
			);
		}
		// A preview's page: its bar, its headers, and the cookie keeping it, set where a link opened
		// it; a cookie that shows nothing any more is forgotten.
		if (editing && isHtml(response)) {
			// The editor's frame (§5.67): framed by the app alone, its script in, no bar (the app
			// says what is shown), the visitor's own page as a preview's is.
			const nonce = scriptNonce(response) ?? options.nonce;
			response = previewHeaders(
				editorHeaders(
					withEditorScript(response, editorScriptTag(firstPartyBase(options), nonce)),
					editing.origin,
				),
			);
		} else if (preview && isHtml(response)) {
			response = previewHeaders(
				withPreviewBar(
					response,
					previewBar(preview, request.url, scriptNonce(response) ?? options.nonce),
				),
			);
		} else if (
			previewing &&
			"from" in previewing &&
			previewing.from === "cookie" &&
			(previewDone === "invalid" || previewDone === "expired")
		) {
			response = new Response(response.body, response);
			response.headers.append("set-cookie", forgetCookieOf(previewing.token, request.url));
		}
		// The page's Markdown, made last from the page as it would be served (`markdown.ts`): an
		// agent's request, counted as one, and never a page view. The HTML kept by its variants
		// stays HTML: the Markdown is made from it on each request, never kept.
		if (asMarkdown && markdown && convertible(response)) {
			const made = await markdownResponse(response, pageUrlOf(request), asMarkdown, markdown);
			response = made.response;
			if (made.read) {
				// At `.md`, the fetch handler's wrapper counts it, as it alone serves that path; and a
				// tool's read is recorded as its call, here too where the site's `.md` paths are off.
				if (asMarkdown === "negotiated" && !marked) countAgentRequest(request, "markdown", given);
			} else {
				response = new Response(response.body, response);
				withVaryAccept(response.headers);
			}
		} else if (markdown?.negotiate && page && convertible(response)) {
			// The page's HTML, which its URL also answers as Markdown: said, for caches and agents.
			response = new Response(response.body, response);
			withVaryAccept(response.headers);
			response.headers.append(
				"link",
				`<${pageUrlOf(request)}>; rel="alternate"; type="text/markdown"`,
			);
		}
		if (
			!agentRead &&
			(given.pageviews === true || given.pageviews === "requests") &&
			page &&
			wantsPageview(request, served) &&
			// Asked with what the deployment is asked with from here on: the binding's fetch.
			!(await saysNo(request, options))
		) {
			const titled = withTitle(response);
			response = titled.response;
			inBackground(
				recordPageview(request, given, started, {
					url: request.url,
					referrer: request.headers.get("referer"),
					title: titled.title,
					// The count cookie this page sets, where it counts the visitor and they had none.
					...(madeCount ? { countId: madeCount } : {}),
				}),
				given,
			);
		}
		// Every page served, counted as a plain number for everyone, a no included: nothing of them
		// is kept, so the analytics' gap is seen rather than guessed.
		if (!agentRead && given.servedPages !== false && page && wantsPageview(request, served)) {
			inBackground(countServed(request, given), given);
		}
		if (options.serverTiming !== false) {
			response = withRayTiming(request, response, traceId);
			if (page && bootstrapOptionsOf(options)) {
				response = withPloventTiming(response, {
					consentMs,
					flags: flagsDone,
					consent: decided?.decidedBy,
					feedAgeMs,
					visitor: made ? "new" : cookieless ? "cookieless" : undefined,
					variant: hit ? "hit" : cacheDone,
					preview: previewDone,
					slots: swapped ? slotsTiming(await swapped, manifest, path) : undefined,
				});
			}
		}
		// Told of the response served, after both: the Ray ID's wraps the bootstrap's body. A page
		// kept by its variants is none of the handler's to be told of.
		if (options.derive && !hit && served.body && response.body && response.body !== served.body) {
			response = options.derive(served, response);
		}
	} catch {
		// the page is served whatever happens here
	}
	return response;
}

/** A page's URL, as its Markdown's `Link` names it: the request's, without a fragment. */
function pageUrlOf(request: Request): string {
	const url = new URL(request.url);
	url.hash = "";
	return url.href;
}

/**
 * A Worker's fetch handler, with what agents ask of a site that a
 * middleware cannot answer, as it runs after the framework's router:
 *
 * - **`<path>.md`** (`markdown.paths`): the page at `<path>` asked for in
 *   its place, for Markdown (`markdownRequest`), and its Markdown served
 *   with `X-Robots-Tag: noindex` and `Link: rel="canonical"` to the HTML:
 *   made by `handle` where the handler runs it, else here. Counted (`md`).
 *   Where `<path>` answers no page (not 200 HTML or Markdown), the handler
 *   is asked for the `.md` path as it came, so a site's own `.md` files and
 *   routes are served, uncounted; where it answers 404 to that and the page
 *   has moved, the page's redirect is.
 * - **A page asked for with `Accept: text/markdown`**, where the handler
 *   does not run `handle`: its Markdown made here, and counted (`markdown`).
 * - **A page's HTML**: `Link: <path.md>; rel="alternate"; type="text/markdown"`
 *   and `Vary: Accept`, so an agent finds its Markdown.
 * - **`/llms.txt` and `/llms-full.txt`**: served by the handler, as the site
 *   has them, and counted (`llms_txt`) where answered 200.
 *
 * Only what reaches the Worker: a file served from its static assets first
 * never does, unless `run_worker_first` names it (Cloudflare's
 * `assets.run_worker_first`), so a prerendered page and a static
 * `llms.txt` are served and counted only where it does. Nothing here fails
 * a request: where anything goes wrong, the handler's answer is served.
 */
export async function serveForAgents(
	request: Request,
	handler: (request: Request) => Response | Promise<Response>,
	options: WorkerOptions,
): Promise<Response> {
	wrappedFetch.add(options.projectToken);
	return countCrawl(request, await servedForAgents(request, handler, options), options);
}

/** `serveForAgents`' own work: what agents ask, else the handler's answer. */
async function servedForAgents(
	request: Request,
	handler: (request: Request) => Response | Promise<Response>,
	options: WorkerOptions,
): Promise<Response> {
	// IndexNow's key file (§5.72): here, as the wrapper sees every request the Worker is asked.
	const keyFile = await indexNowKeyFile(request, options).catch(() => undefined);
	if (keyFile) return keyFile;
	const settings = markdownSettingsOf(options.markdown);
	const url = new URL(request.url);
	// The site's tools for agents, where it offers them (`site-tools.ts`).
	const tools = siteToolsSettingsOf(options.siteTools);
	const toolsAsked = tools ? siteToolsAsked(request, firstPartyBase(options)) : undefined;
	if (tools && toolsAsked) {
		return serveSiteTools(request, toolsAsked, tools, {
			handler: async (one) => handler(one),
			submitForm:
				options.forms === false ? undefined : (one) => formSubmission(one, options, Date.now()),
			record: (page, properties) =>
				inBackground(
					recordPageview(request, options, Date.now(), {
						event: TOOL_CALLED,
						properties,
						url: page,
						referrer: null,
						title: undefined,
						library: SITE_TOOLS_LIBRARY,
					}),
					options,
				),
			firstParty: firstPartyBase(options),
			env: options.env ?? (await workersEnv()),
		});
	}
	if (request.method === "GET" && LLMS_TXT_PATHS.includes(url.pathname)) {
		const response = await handler(request);
		if (response.status === 200) countAgentRequest(request, "llms_txt", options);
		if (tools && url.pathname === "/llms.txt") {
			return withToolsInLlmsTxt(response, request, firstPartyBase(options)).catch(() => response);
		}
		return response;
	}
	const asked = settings?.paths ? markdownRequest(request) : undefined;
	if (asked && settings) {
		const response = await handler(asked);
		let page = false;
		try {
			if (isMarkdown(response) && response.status === 200) {
				countAgentRequest(request, "md", options);
				return response;
			}
			page = convertible(response);
			if (page) {
				const made = await markdownResponse(response, pageUrlOf(asked), "path", settings);
				if (made.read) countAgentRequest(request, "md", options);
				return made.response;
			}
		} catch {
			return response;
		}
		// No page there to make Markdown of, so the path is the site's own to answer as it was
		// asked: a `.md` file or route of its own, else its own refusal. Where it has none and the
		// page has moved, the page's redirect stands.
		let own: Response;
		try {
			own = await handler(request);
		} catch {
			return response;
		}
		const moved = response.status >= 300 && response.status < 400;
		const [served, dropped] = own.status === 404 && moved ? [response, own] : [own, response];
		await dropped.body?.cancel().catch(() => undefined);
		return served;
	}
	const response = await handler(request);
	if (!settings || request.method !== "GET" || !convertible(response)) return response;
	try {
		if (settings.negotiate && prefersMarkdown(request.headers.get("accept"))) {
			const made = await markdownResponse(response, pageUrlOf(request), "negotiated", settings);
			if (made.read) {
				countAgentRequest(request, "markdown", options);
				return made.response;
			}
			const kept = new Response(made.response.body, made.response);
			withVaryAccept(kept.headers);
			return kept;
		}
		if (!settings.paths) return response;
		const html = new Response(response.body, response);
		if (settings.negotiate) withVaryAccept(html.headers);
		const md = new URL(url.href);
		md.hash = "";
		md.pathname = markdownPathOf(url.pathname);
		html.headers.append("link", `<${md.href}>; rel="alternate"; type="text/markdown"`);
		return html;
	} catch {
		return response;
	}
}
