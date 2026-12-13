/**
 * Plovent's Vite plugin. In a production build of the client:
 *
 * - **Source maps**: hidden maps are turned on, each chunk is given a chunk
 *   id as posthog-cli gives it, the chunks and their maps are uploaded to the
 *   deployment as symbol sets (API.md §5.22), and the maps are deleted, so
 *   they are never served.
 * - **The release**: worked out once from git (or options), made or found on
 *   the deployment, and pinned by the entry chunks in `_ploventReleaseId`,
 *   which the browser library sends with each exception. Code reads it from
 *   `virtual:plovent/release` or `import.meta.env.PLOVENT_RELEASE`.
 * - **Capture**: `virtual:plovent/client` starts Plovent's own browser
 *   library, `@plovent/browser`, against the deployment, and is imported into
 *   the client's entries for you. The library comes with this plugin, so an
 *   app installs nothing else.
 * - **Consent**, by default: a visitor where the law asks for it is counted
 *   cookieless until they say yes, and asked with `<plovent-consent>`, whose
 *   code loads only then; everyone else is captured as before, and may opt
 *   out. `virtual:plovent/consent` and `virtual:plovent/privacy` give a page
 *   the banner and the deployment's privacy notice to place itself.
 *
 * Server environments (a Worker, SSR) get the release and an empty client
 * module, and none of the rest: Cloudflare keeps a Worker's own logs, traces
 * and source maps. They get `virtual:plovent/server` too: the configuration
 * `@plovent/worker` reads in the site's own Worker, through
 * `@plovent/astro`'s middleware or `@plovent/vite/tanstack-start`, to set the
 * visitor on Cloudflare's spans, write a returning visitor's flags into their
 * page, and name each response's Ray ID.
 *
 * The injection follows PostHog's Rollup plugin (posthog-js
 * `packages/rollup-plugin`, MIT): under Rolldown, Vite 8's bundler, a
 * placeholder line goes in as `postBanner`, after minification and with the
 * map shifted by Rolldown, and is swapped for the snippet in `generateBundle`.
 */

import { createHash, randomUUID } from "node:crypto";
import {
	buildManifest,
	type FoundReference,
	REFERENCE_SOURCE,
	REFERENCES_FILE,
	scanReferences,
	type CodeReferencesOptions,
	environmentOf,
	READS_BY_TEXT,
	siteOf,
	UNSCANNED_SOURCE,
	uploadCodeReferences,
} from "./code-references.ts";
import { mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { dirname, isAbsolute, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import type { Logger, Plugin } from "vite";
import {
	CatalogueRefused,
	type Deployment,
	DeploymentError,
	deployedSlotCount,
	type LiveSlotVariant,
	liveSlotVariants,
	resolveRelease,
	type SymbolSet,
	uploadSlotCatalogue,
	uploadSymbolSets,
} from "./api.ts";
import {
	chunkIdOf,
	createChunkIdComment,
	createChunkIdSnippet,
	createStableChunkId,
} from "./chunk-ids.ts";
import {
	type BannerOptions,
	beaconClientModule,
	BOOTSTRAP_ID,
	bootstrapModule,
	browserClientModule,
	CLIENT_ID,
	type ClientConfig,
	type ClientConsent,
	CONSENT_ID,
	consentModule,
	type ExtensionSetting,
	inertClientModule,
	PRIVACY_ID,
	privacyModule,
	type PublicRelease,
	RELEASE_ID,
	releaseModule,
	SERVER_ID,
	SLOT_DATA_ID,
	exposuresModule,
	serverClientModule,
	serverModule,
} from "./client-module.ts";
import { type Env, ploventEnv, proxySecretSet } from "./env.ts";
import type { SiteForm } from "@plovent/browser/tools";
import { type LlmsTxtOptions, writeLlmsTxt } from "./llms-txt.ts";
import { PRERENDER_HEADER } from "./prerender.ts";
import { finishHeadCheck, pendingHeads, reportHeads, type SeoOptions } from "./seo.ts";
import { type ReleaseInfo, type ReleaseOptions, releaseInfo } from "./release.ts";
import {
	buildCatalogue,
	type CatalogueSlot,
	catalogueFile,
	fileOf,
	type FoundSlot,
	loadSlots,
	routesFrom,
	routeTree,
	type ModuleGraph,
	SLOT_SOURCE,
	scanSlots,
} from "./slot-catalogue.ts";
import {
	checkSlotFragmentsOnExit,
	exactRoutes,
	finishSlotFragments,
	pendingSlots,
	routerBaseOf,
	SLOT_DATA_FILE,
	type SlotData,
	slotDataModule,
	writeSlotData,
} from "./slot-fragments.ts";
import { COMPRESSES, encodeSourceAndMap, MAX_SOURCE_AND_MAP_BYTES } from "./symbol-data.ts";

/**
 * Where visitors are asked before anything is kept on their device: Plovent's
 * consent handling, which `@plovent/browser` documents (`consent`).
 */
export type ConsentSetting = "auto" | "required" | "none";

export interface ConsentOptions {
	/** Where to ask. Default `"auto"`: where the visitor's country requires it, as the project's settings say. */
	ask?: ConsentSetting;
	/**
	 * The banner, `<plovent-consent>`, shown where a visitor must be asked,
	 * and opened by anything carrying `data-plovent-consent-open`: its code
	 * loads only then. Its privacy link goes to the deployment's own notice
	 * unless `privacyUrl` names the site's page. `false` shows none: the site
	 * places its own, or asks some other way (`plovent.optIn()`).
	 */
	banner?: boolean | BannerOptions;
}

export interface CaptureOptions {
	/**
	 * Start capture in every page without an import: an HTML entry gets a
	 * module script, and a JavaScript entry, such as TanStack Start's client
	 * entry, imports `virtual:plovent/client`. Default `true`.
	 */
	inject?: boolean;
	/** Send events from `vite dev` too. Default `false`: the client starts opted out. */
	dev?: boolean;
	/**
	 * Exceptions captured, their frames named by the chunk ids this build
	 * injects: `@plovent/browser/errors`, with these options. Default `true`.
	 */
	errors?: ExtensionSetting;
	/**
	 * Feature flags from the deployment's `/flags`: `@plovent/browser/flags`,
	 * with these options. A server that evaluated them for the request can
	 * hand them over with `virtual:plovent/bootstrap`. Default `true`.
	 */
	flags?: ExtensionSetting;
	/**
	 * Session replay, where the deployment records it: `@plovent/browser/replay`,
	 * its recorder loaded lazily. Default `true`.
	 */
	replay?: ExtensionSetting;
	/**
	 * Clicks, changes and submits as `$autocapture`, which actions match by
	 * their elements, and rage clicks: `@plovent/browser/autocapture`, where
	 * the deployment's remote config lets it capture. Default `true`.
	 */
	autocapture?: ExtensionSetting;
	/**
	 * Click, rage click, dead click and mouse points for heatmaps:
	 * `@plovent/browser/heatmaps`, where the deployment records heatmaps
	 * (`HEATMAPS_OPT_IN`). Default `true`.
	 */
	heatmaps?: ExtensionSetting;
	/**
	 * Clicks that change nothing, as `$dead_click`: `@plovent/browser/dead-clicks`,
	 * where the deployment captures them (`CAPTURE_DEAD_CLICKS`). Default `true`.
	 */
	deadClicks?: ExtensionSetting;
	/**
	 * The visitor's distinct id, session id and window id on the page's own
	 * requests (`x-plovent-*`), which `@plovent/worker` sets on the Worker's
	 * spans for Cloudflare's Issues and traces: `@plovent/browser/tracing`,
	 * on the page's own hostname by default. Default `true`, but for a site
	 * with no server of its own (`server: false`), where nothing reads them,
	 * whose pages carry none of it.
	 */
	tracing?: ExtensionSetting;
	/**
	 * The visitor in a first-party cookie (`plovent_<project token>`), which
	 * the site's server reads on a page's first request, so a returning
	 * visitor's page is rendered with their flags: `@plovent/browser/cookie`.
	 * Nothing is set where the client keeps nothing, or before consent where
	 * consent is asked first. Default `true`.
	 */
	cookie?: ExtensionSetting;
	/**
	 * Consent, handled for the site. `"auto"` (the default): a visitor whose
	 * country requires it, by default the EU, the EEA, the UK and Switzerland
	 * as the project's settings say, is counted cookieless (nothing kept on
	 * their device) and asked; a yes keeps them from then on, and a no stops
	 * capture. Everyone else is captured as without it, and may opt out.
	 * Global Privacy Control keeps nothing and asks nothing, and the visitor is
	 * still counted cookieless, unless the project takes it as a no where
	 * consent is asked (`consent_privacy_signal: "refuse"`). `"required"` asks
	 * everyone; `"none"` asks no one; `false`
	 * leaves consent to the app, as `@plovent/browser` does without it. These
	 * defaults follow the common reading of the EU's rules; they are not legal
	 * advice.
	 */
	consent?: ConsentSetting | false | ConsentOptions;
	/**
	 * The visitor's experiment exposures handed to the site's other tools:
	 * a module of the site's, as Vite resolves an import from the project's
	 * root (`"/src/exposures.ts"`) or a package, whose default export is the
	 * destinations, `@plovent/browser/exposures`' recipes (`ga4()`,
	 * `segment()`, …) or the site's own `onExposure` hook. The client
	 * installs `@plovent/browser/exposures` with it, which imports the module
	 * at the visitor's first exposure, a variant rendered on the server
	 * (`<Experiment>`, slots) or read in the browser, so a page shown none
	 * loads none of it; each tool hears an experiment's variant once a
	 * visitor, and, where consent is asked, only after the yes. Default none.
	 */
	exposures?: string | false;
	/** More of `createPostHog`'s options, given as JSON. They win over the plugin's. */
	options?: Record<string, unknown>;
}

/** The consent the client handles, from the capture options: none where capture is off. */
function consentOf(capture: CaptureOptions | undefined): false | ClientConsent {
	const setting = capture?.consent;
	if (!capture || setting === false) return false;
	if (typeof setting === "string") return { ask: setting, banner: {} };
	const banner = setting?.banner;
	return {
		ask: setting?.ask ?? "auto",
		banner: banner === false ? false : typeof banner === "object" ? banner : {},
	};
}

export interface ServerOptions {
	/**
	 * A returning visitor's flags, evaluated as their page renders and written
	 * into its head, so the browser starts with them: never where the
	 * project's remote config says it has no active flags, and not for a
	 * minute after the deployment failed to answer. `timeoutMs` is how long
	 * the head waits for them (default 150). A page that may be written with
	 * them is marked `Cache-Control: private`, so no shared cache gives one
	 * visitor's page to the next; `cache: "keep"` leaves its headers as the
	 * site set them. A first visit is given an id and the identity cookie on
	 * its first page where consent is handled here (`capture.consent`), as
	 * `@plovent/worker` decides it (`firstVisit`); where the site handles
	 * consent itself (`capture.consent: false`) only with `firstVisit: true`,
	 * and never with `capture: "beacon"` or `"server"`, which are cookieless.
	 * `variantCache: false` keeps no page showing a variant. Default `true`.
	 */
	bootstrap?:
		| boolean
		| {
				timeoutMs?: number;
				flagKeys?: string[];
				cache?: "private" | "keep";
				firstVisit?: boolean;
				variantCache?: boolean;
		  };
	/**
	 * Each response's Ray ID named in `Server-Timing`, which recordings keep,
	 * and what Plovent's step did (`plovent;dur=…;desc="flags …"`). Default `true`.
	 */
	serverTiming?: boolean;
	/**
	 * A service binding to the deployment, by its name in the site's own
	 * wrangler config, such as `"PLOVENT"`: the site's server asks remote
	 * config, flags and the privacy notice through it, not over the internet.
	 * A site on the deployment's own zone, the same account's workers.dev
	 * among them, needs one: Cloudflare answers a Worker's fetch of another
	 * on its own zone with error 1042. `global_fetch_strictly_public` in the
	 * site's compatibility flags is the other way.
	 */
	binding?: string;
	/**
	 * The visitors' capture served from the site's own address, at `path`
	 * (`/_p` unless said), and passed on to the deployment through `binding`:
	 * the browser sends to the site itself, so no blocker's list of other
	 * origins names it. Default on where `binding` is set; `false` sends to
	 * the deployment's own address, as without a binding. On a site the
	 * binding cannot reach, as on another Cloudflare account, `true` serves it
	 * all the same, passed on over the internet with the Worker's
	 * `PLOVENT_PROXY_SECRET`, a proxy secret, which the deployment takes the
	 * visitor's address and place on trust for.
	 */
	firstParty?: boolean | { path?: string };
	/**
	 * Markdown versions of the site's pages, for agents, made by the site's
	 * own server from each page's HTML (`@plovent/worker`'s `markdown`): an
	 * `Accept` preferring `text/markdown` answered Markdown at the page's URL
	 * (`negotiate`), and `<path>.md` where the Worker's fetch handler is
	 * wrapped (`paths`, `serveForAgents`), each with `contentSignal`
	 * (`search=yes, ai-input=yes, ai-train=no` unless said; `false` for none).
	 * Default on; `false` turns it off.
	 */
	markdown?: boolean | { negotiate?: boolean; paths?: boolean; contentSignal?: string | false };
	/**
	 * Campaign links followed on the site's own address (`@plovent/worker`'s
	 * `links`): `true` answers `/go/<key>`, `{ path: "/r" }` under a path of
	 * the site's own, the deployment saying where each lands and counting its
	 * click. `former` lists the paths the site answered under before, each
	 * still followed, so a changed path breaks no link already shared. Set
	 * the project's `links.site_path` to the same path. Default off.
	 */
	links?: boolean | { path?: string; former?: string[] };
	/**
	 * Each page the site's server serves counted at the deployment as a plain
	 * number by page, day and country, for everyone, with nothing of the
	 * visitor kept (`@plovent/worker`'s `servedPages`, API.md §5.46). `false`
	 * to count none. On unless set.
	 */
	servedPages?: boolean;
	/**
	 * What search engines' crawlers were answered, and the pages not found
	 * people navigated to, counted at the deployment beside the pages served
	 * (`@plovent/worker`'s `crawls`, API.md §5.49). `false` to count neither.
	 * On wherever `servedPages` is.
	 */
	crawls?: boolean;
}

/** The first-party path as named, whether or not capture is served there: `/_p` unless said, as forms are posted below. */
function firstPartyBaseOf(server: ServerOptions | undefined): string {
	const named = typeof server?.firstParty === "object" && server.firstParty.path;
	const trimmed = (named || "/_p").replace(/^\/+|\/+$/gu, "");
	return `/${trimmed || "_p"}`;
}

/** Where the site serves capture, as `@plovent/worker`'s `firstPartyPath` decides it for the server. */
export function firstPartyPathOf(server: ServerOptions | undefined): string | undefined {
	if (!server || server.firstParty === false) return undefined;
	// Without a binding, only where asked: the Worker then needs its proxy secret.
	if (!server.binding && server.firstParty === undefined) return undefined;
	const path = (typeof server.firstParty === "object" && server.firstParty.path) || "/_p";
	const trimmed = path.replace(/^\/+|\/+$/gu, "");
	return trimmed ? `/${trimmed}` : undefined;
}

export interface SourcemapOptions {
	/**
	 * A token with `error_tracking:write`. Default `PLOVENT_API_TOKEN`. It is
	 * sent to the deployment and nowhere else, and never printed.
	 */
	apiToken?: string;
	/**
	 * Delete the `.map` files once the upload is done, whether it succeeded or
	 * not, so a failed upload never leaves them to be served. Default: when
	 * the plugin turned them on.
	 */
	deleteAfterUpload?: boolean;
	/** Fail the build when the upload fails. Default `false`: a warning. The maps go either way, as `deleteAfterUpload` says. */
	failOnError?: boolean;
}

export interface PloventOptions {
	/** The deployment's URL, such as `https://plovent.example.com`. Default `PLOVENT_HOST`. */
	host?: string;
	/** The project's public token, which pages capture with. Default `PLOVENT_PROJECT_TOKEN`. */
	projectToken?: string;
	/** For a deployment serving several projects, which one uploads go to. Default `PLOVENT_PROJECT`. */
	project?: string;
	/**
	 * Capture in the browser with `@plovent/browser`. `false` to start it
	 * yourself. For a site that wants its web analytics and no more, page
	 * views recorded on a server instead, each cookieless, with no browser
	 * library in the page:
	 *
	 * - `"beacon"`: each page reports its own views with
	 *   `@plovent/browser/beacon`, about 1.2 KB, a single-page app's own
	 *   navigations and a static page among them, to `/_p/v` on the site's
	 *   domain: recorded by the site's own server (`server` on, reaching the
	 *   deployment: a `binding`, or the Worker's `PLOVENT_PROXY_SECRET`), or,
	 *   for a site with none (`server: false`, a static site), by the
	 *   deployment, whose capture Worker serves the domain's `/_p` ("Serve
	 *   capture from your domain" on /start), for the project
	 *   `PLOVENT_PROJECT_TOKEN` names.
	 * - `"server"`: no script at all; the site's own server records each page
	 *   it serves (`server` must be on, and reach the deployment), and so
	 *   misses what it does not serve: a single-page app's own navigations,
	 *   and a page served from the Worker's static assets.
	 */
	capture?: boolean | "beacon" | "server" | CaptureOptions;
	/** Source maps uploaded for error tracking. `false` to leave the build's maps alone. */
	sourcemaps?: boolean | SourcemapOptions;
	release?: ReleaseOptions;
	/**
	 * Generative Slots' catalogue: every `defineSlot` of the site's, written
	 * to `plovent/slots.json` under the server's build output and sent to the
	 * deployment (`POST /v0/slots/catalogue`, a token with `release:write`,
	 * the `build` template's, in `PLOVENT_API_TOKEN`), which refuses one that would leave live slot
	 * variants a schema they no longer fit, and the build fails with its
	 * words. `false` to leave it out.
	 */
	slots?: false | SlotsOptions;
	/**
	 * The site's own server, with `@plovent/worker`, as `@plovent/astro`'s
	 * middleware and `@plovent/vite/tanstack-start`'s read it from
	 * `virtual:plovent/server`. `false` to leave it out.
	 */
	server?: boolean | ServerOptions;
	/**
	 * Where the site's source reads each flag, written to
	 * `plovent/code-references.json` and sent to the deployment
	 * (`POST /v0/code_references`, a token with `release:write`, the `build`
	 * template's, in `PLOVENT_API_TOKEN`) with each build, its
	 * site and environment said, so a flag's graduation sees the production
	 * deploy that stops reading it (API.md §5.54). `false` to leave it out.
	 */
	codeReferences?: false | CodeReferencesOptions;
	/**
	 * `llms.txt` written into the static output from the build's sitemap
	 * (`llms-txt.ts`): the site's name, what it is, and each page with its
	 * title, as llmstxt.org lays one out; never over one the site has, and
	 * none without a sitemap. Shipped because it is cheap, not as
	 * answer-engine optimization: Ahrefs found 97% of valid `llms.txt` files
	 * never requested; its readers are coding agents and SEO tools. Default
	 * on; `false` to leave it out.
	 */
	llmsTxt?: false | LlmsTxtOptions;
	/**
	 * The build's check of its prerendered pages' heads (`seo.ts`, API.md
	 * §5.72): once the pages are written, each `.html` in the client's output
	 * is read, and one block warns of a missing or empty title, no meta
	 * description, no canonical or one to another host, `noindex` in a
	 * production build, no `<h1>` or more than one, JSON-LD that does not
	 * parse, and titles pages share. A page rendered only on request is never
	 * seen. It never fails the build unless `strict`. Default on; `false` to
	 * leave it out.
	 */
	seo?: false | SeoOptions;
	/**
	 * The site's tools for AI agents: `list_pages`, `get_page`, and a tool for
	 * each of `forms`, defined once (`@plovent/browser/tools`) and offered two
	 * ways. `mcp`: an MCP endpoint at the first-party path's `/mcp` (`/_p/mcp`),
	 * served by the site's own Worker (`@plovent/worker`'s `siteTools`, where
	 * its fetch handler is wrapped: `ploventFetch`), with its Server Card, the
	 * site's AI Catalog and a line in its `llms.txt`. `webmcp`: the same tools
	 * registered with the page's WebMCP (`document.modelContext`), where the
	 * browser has it, by the browser client. Each call is recorded as
	 * `tool_called`. Off unless set; `true` turns both on, with no forms.
	 */
	siteTools?: boolean | SiteToolsSetting;
}

/** The site's tools for agents (`PloventOptions.siteTools`). */
export interface SiteToolsSetting {
	/** The MCP endpoint, served by the site's own Worker. Default `true`. */
	mcp?: boolean;
	/** The tools registered with the page's WebMCP, where the browser has it. Default `true`. */
	webmcp?: boolean;
	/**
	 * The forms agents may send, each a tool, posted to its agents' path
	 * (`/_p/f/<form>/agent`): its id as the deployment knows it, what it is
	 * for, and its fields. None unless named.
	 */
	forms?: SiteForm[];
	/** The site's name, as the endpoint's Server Card says it: its host unless given. */
	name?: string;
	/** What the site is, as its Server Card says it. */
	description?: string;
	/** Origins besides the site's own whose pages may call the endpoint from a browser. */
	origins?: string[];
	/** A Workers rate limiting binding (`ratelimits` in wrangler.jsonc) tool calls are held to, by address. */
	rateLimiter?: string;
}

export interface SlotsOptions {
	/**
	 * Keep the catalogue however the project's live slot experiments compare
	 * with it: their variants a changed slot cannot show go back to the
	 * control. Also `PLOVENT_SLOTS_FORCE=1`. Default: false.
	 */
	force?: boolean;
	/** Fail the build where the catalogue cannot be sent at all (no access, the deployment down), not only where it is refused. */
	failOnError?: boolean;
}

/** What a framework's integration tells the plugin; `@plovent/astro`'s, not an app's. */
export interface IntegrationHints {
	/** The framework starts capture in each page itself. */
	injectsCapture?: boolean;
	/**
	 * The framework writes the client's `build.sourcemap` itself, so the value
	 * Vite sees is not the app's; this is what the app asked for, if anything.
	 */
	appSourcemap?: { value: boolean | "inline" | "hidden" | undefined };
	/**
	 * The framework takes small scripts out of the bundle in `generateBundle`
	 * and inlines them in its pages, as Astro does. Chunk ids then go in after
	 * it: an inlined script runs at the page's URL and positions, which no
	 * symbol set of its chunk would resolve, so it gets none.
	 */
	inlinesScripts?: boolean;
	/** The framework writes `llms.txt` itself, once its pages are all written, as Astro's integration does. */
	writesLlmsTxt?: boolean;
	/** The framework checks its pages' heads itself, once they are all written, as Astro's integration does. */
	checksHeads?: boolean;
}

/** TanStack Start's plugin that prerenders the site's pages once the build is done (read in 1.173.0). */
const TANSTACK_POST_BUILD = "tanstack-start-core:post-build";
const PLACEHOLDER = "/*plovent-chunk-id-snippet*/";
/** Vite's own test for a stylesheet's module id, `CSS_LANGS_RE`. */
const CSS_ID = /\.(?:css|less|sass|scss|styl|stylus|pcss|postcss|sss)(?:$|\?)/u;
/** The modules the plugin serves, by their ids. */
const VIRTUAL = new Set([
	CLIENT_ID,
	RELEASE_ID,
	BOOTSTRAP_ID,
	SERVER_ID,
	CONSENT_ID,
	PRIVACY_ID,
	SLOT_DATA_ID,
]);
/** Those that import the browser library, resolved from this package. */
const OWN = new Set([`\0${CLIENT_ID}`, `\0${CONSENT_ID}`, `\0${PRIVACY_ID}`]);
/** What has been said once in this process: one note however many builds run in it. */
const said = new Set<string>();
/** The privacy notice asked once a process: what it lacks, said as the build ends. */
let noticeCheck: Promise<string | undefined> | undefined;

/**
 * What the deployment's privacy notice for the project lacks, as a warning:
 * who runs the site, and how to reach them (its `facts.missing`). Nothing
 * where it lacks neither, or cannot be asked: a build never fails for it.
 */
async function noticeLacks(origin: string, token: string): Promise<string | undefined> {
	try {
		const url = new URL("/v0/privacy/notice", origin);
		url.searchParams.set("token", token);
		url.searchParams.set("format", "json");
		const response = await fetch(url, { signal: AbortSignal.timeout(3000) });
		if (!response.ok) return undefined;
		const missing = ((await response.json()) as { facts?: { missing?: unknown } })?.facts?.missing;
		if (!Array.isArray(missing) || missing.length === 0) return undefined;
		const lacks = [
			missing.includes("privacy_controller") ? "who runs the site" : null,
			missing.includes("privacy_contact") ? "how to reach them" : null,
		].filter((part): part is string => part !== null);
		return `Plovent: the privacy notice does not say ${lacks.join(", or ")}: set ${missing.map((name) => `\`${name}\``).join(" and ")} in the project's settings (PATCH /v0/project/settings), or in its entry in the deployment's PROJECTS.`;
	} catch {
		return undefined;
	}
}
const JS = /\.(?:js|mjs|cjs)$/u;
/** This module: where the browser library is resolved from, as a dependency of this package. */
const SELF = fileURLToPath(import.meta.url);

type Addon = string | ((chunk: { fileName: string }) => string | Promise<string>);

interface ChunkRecord {
	chunkId: string;
	/** The chunk as rendered, before its snippet: what its content hash is of. */
	pristine: string;
	withRelease: boolean;
	mapFileName: string;
}

interface EnvironmentLike {
	name?: string;
	config?: { consumer?: string };
}

const isClient = (environment: EnvironmentLike | undefined) =>
	environment?.config?.consumer === "client" ||
	(environment?.config?.consumer === undefined && environment?.name === "client");

function normalizeHost(raw: string | undefined): string | undefined {
	const value = raw?.trim();
	if (!value) return undefined;
	try {
		const url = new URL(value);
		if (url.protocol !== "https:" && url.protocol !== "http:") return undefined;
		return `${url.origin}${url.pathname.replace(/\/+$/u, "")}`;
	} catch {
		return undefined;
	}
}

const sha512 = (...parts: string[]) => {
	const hash = createHash("sha512");
	for (const part of parts) hash.update(part);
	return hash.digest("hex");
};

export function plovent(options: PloventOptions = {}, hints: IntegrationHints = {}): Plugin {
	let root = process.cwd();
	let command: "build" | "serve" = "build";
	/** The build's mode: `noindex` is a problem in a production build's pages alone. */
	let mode = "production";
	let env: Env = {};
	let release: ReleaseInfo | undefined;
	let logger: Pick<Logger, "info" | "warn"> = {
		info: (message) => console.info(message),
		warn: (message) => console.warn(message),
	};
	let releaseId: string | undefined;
	/** Whose maps the client's are: turned on here, the app's own, or none to upload. */
	let maps: "ours" | "app" | "off" | "inline" = "off";
	/** Slots found as the build transforms the site's modules, by module; and the routes each module renders on. */
	const slotsFound = new Map<string, FoundSlot[]>();
	const slotProblems = new Set<string>();
	const slotRoutes = new Map<string, Set<string>>();
	/** Every route the build's module graphs hold, by id: the route tree a layout's pages are read from. */
	const routeIds = new Set<string>();
	/** Where the server environments write, by name: the catalogue goes in the server's own (`serverOutDir`). */
	const serverOutDirs: Array<{ name: string; dir: string }> = [];
	/** Where the client's build writes, which the framework writes its prerendered pages under. */
	let clientOutDir: string | undefined;
	/** The router's base path (`/docs`), which the catalogue's routes are below; none at the root. */
	let routerBase: string | undefined;
	/**
	 * The project's live slot variants, by slot, had once a build from the
	 * deployment as it starts, and how many slots it holds; or why they could
	 * not be had, said once the build knows it has slots.
	 */
	let liveVariants:
		| Promise<
				{ variants: Record<string, LiveSlotVariant[]>; deployed: number } | { error: string } | null
		  >
		| undefined;
	/** The live variants as a prerender renders them, where they were had: none where the deployment had none. */
	const prerenderVariants = async (): Promise<Record<string, LiveSlotVariant[]> | null> => {
		const had = await (liveVariants ?? Promise.resolve(null));
		return had && "variants" in had && Object.keys(had.variants).length > 0 ? had.variants : null;
	};
	let alias: unknown = [];
	/** Whether the whole app is built by Vite's builder, whose `buildApp` ends it. */
	let builderMode = false;
	/** The client's output, where `llms.txt` is written once the build is done. */
	let staticDir: string | undefined;
	/**
	 * `llms.txt` from the sitemap, once a build: where the sitemap is written
	 * after this plugin's last step (TanStack Start writes its own once every
	 * build step is done), looked for again as the build's process ends.
	 */
	let llmsDone = false;
	const llms = async (late = false): Promise<void> => {
		if (llmsDone || command !== "build" || options.llmsTxt === false || hints.writesLlmsTxt) return;
		const dir = staticDir;
		if (!dir) return;
		const settings = typeof options.llmsTxt === "object" ? options.llmsTxt : {};
		try {
			const done = await writeLlmsTxt(dir, settings);
			if (done.written || done.message.includes("its own")) {
				llmsDone = true;
				if (done.written) logger.info(done.message);
				return;
			}
			if (late) {
				llmsDone = true;
				logger.info(done.message);
				return;
			}
			process.once("beforeExit", () => {
				void llms(true);
			});
		} catch (error) {
			llmsDone = true;
			logger.warn(`Plovent: llms.txt not written: ${(error as Error).message}`);
		}
	};
	/**
	 * The prerendered pages' heads checked, once a build: where the framework
	 * prerenders on a preview of the build after this plugin's last step
	 * (TanStack Start's), as that preview closes, else at once.
	 */
	let headsDone = false;
	const heads = async (): Promise<void> => {
		if (headsDone || command !== "build" || options.seo === false || hints.checksHeads) return;
		const dir = staticDir;
		if (!dir) return;
		headsDone = true;
		await reportHeads(dir, options.seo ?? {}, {
			production: mode === "production",
			info: (message) => logger.info(message),
			warn: (message) => logger.warn(message),
		});
	};
	let catalogued = false;
	const slotOptions = options.slots === false ? undefined : (options.slots ?? {});
	const records = new Map<string, Map<string, ChunkRecord>>();
	const warned = new Set<string>();
	const warnOnce = (key: string, message: string) => {
		if (warned.has(key)) return;
		warned.add(key);
		logger.warn(message);
	};

	const sourcemapOptions =
		options.sourcemaps === false
			? undefined
			: typeof options.sourcemaps === "object"
				? options.sourcemaps
				: {};
	/** Page views recorded by the site's own server, with no browser library: from each page's beacon, or as each is served. */
	const pageviews =
		options.capture === "beacon"
			? ("beacon" as const)
			: options.capture === "server"
				? ("requests" as const)
				: undefined;
	const captureOptions =
		options.capture === false || pageviews
			? undefined
			: typeof options.capture === "object"
				? options.capture
				: {};
	const consent = consentOf(captureOptions);
	/** The site's tools for agents, as set: none unless asked for. */
	const siteTools: SiteToolsSetting | undefined =
		options.siteTools === true
			? {}
			: typeof options.siteTools === "object"
				? options.siteTools
				: undefined;
	/** What the browser's client is started with, for the deployment and token known. */
	const clientConfig = (origin: string, token: string): ClientConfig => ({
		projectToken: token,
		host: origin,
		quiet: command === "serve" && !captureOptions?.dev,
		options: captureOptions?.options ?? {},
		errors: captureOptions?.errors ?? true,
		flags: captureOptions?.flags ?? true,
		replay: captureOptions?.replay ?? true,
		autocapture: captureOptions?.autocapture ?? true,
		heatmaps: captureOptions?.heatmaps ?? true,
		deadClicks: captureOptions?.deadClicks ?? true,
		// Read by the site's own server, so off where it has none.
		tracing: captureOptions?.tracing ?? options.server !== false,
		cookie: captureOptions?.cookie ?? true,
		// The site's tools in the page's WebMCP, its forms posted below the first-party path.
		...(siteTools && siteTools.webmcp !== false
			? {
					tools: {
						...(siteTools.forms ? { forms: siteTools.forms } : {}),
						path: firstPartyBaseOf(serverOptions),
					},
				}
			: {}),
		...(captureOptions?.exposures
			? { exposures: exposuresModule(captureOptions.exposures, root) }
			: {}),
		consent,
		...(firstParty() ? { firstParty: firstParty() } : {}),
	});

	const host = () => normalizeHost(options.host ?? env.PLOVENT_HOST);
	const deployment = (): Deployment | undefined => {
		const origin = host();
		const token = sourcemapOptions?.apiToken ?? env.PLOVENT_API_TOKEN;
		if (!sourcemapOptions || !origin || !token) return undefined;
		const project = options.project ?? env.PLOVENT_PROJECT;
		return { host: origin, token, ...(project ? { project } : {}) };
	};
	/** Whether this build uploads: a production build, told where and with what. */
	const uploads = () => command === "build" && deployment() !== undefined;
	const injecting = () => uploads() && (maps === "ours" || maps === "app");

	/** This build's own id, new each build (`@plovent/worker`'s `buildId`). */
	const buildId = randomUUID();
	const serverOptions =
		options.server === false ? undefined : typeof options.server === "object" ? options.server : {};
	const firstParty = () => firstPartyPathOf(serverOptions);
	/** What `virtual:plovent/server` gives the site's own server: null where it does nothing. */
	const serverConfig = () => {
		const token = options.projectToken ?? env.PLOVENT_PROJECT_TOKEN;
		if (!serverOptions || !token) return null;
		const origin = host();
		const shown = publicRelease();
		return {
			projectToken: token,
			...(origin ? { host: origin } : {}),
			// New each build: what tells a deploy's kept variant pages from the one before's.
			buildId,
			...(shown
				? {
						release: {
							name: shown.name,
							version: shown.version,
							...(shown.commit ? { commit: shown.commit } : {}),
						},
					}
				: {}),
			...(serverOptions.bootstrap !== undefined ? { bootstrap: serverOptions.bootstrap } : {}),
			...(serverOptions.serverTiming !== undefined
				? { serverTiming: serverOptions.serverTiming }
				: {}),
			...(serverOptions.binding ? { binding: serverOptions.binding } : {}),
			...(serverOptions.firstParty !== undefined ? { firstParty: serverOptions.firstParty } : {}),
			...(serverOptions.markdown !== undefined ? { markdown: serverOptions.markdown } : {}),
			...(serverOptions.links !== undefined ? { links: serverOptions.links } : {}),
			...(serverOptions.servedPages !== undefined
				? { servedPages: serverOptions.servedPages }
				: {}),
			...(serverOptions.crawls !== undefined ? { crawls: serverOptions.crawls } : {}),
			// The site's tools for agents, over MCP, where the site offers them.
			...(siteTools && siteTools.mcp !== false
				? {
						siteTools: {
							mcp: true,
							...(siteTools.forms ? { forms: siteTools.forms } : {}),
							...(siteTools.name ? { name: siteTools.name } : {}),
							...(siteTools.description ? { description: siteTools.description } : {}),
							...(siteTools.origins ? { origins: siteTools.origins } : {}),
							...(siteTools.rateLimiter ? { rateLimiter: siteTools.rateLimiter } : {}),
						},
					}
				: {}),
			// The site's server decides as its pages do, and tells each page what it decided.
			...(captureOptions ? { consent: consent ? { ask: consent.ask } : (false as const) } : {}),
			// Page views recorded here, cookieless: no client to start with flags or a decision,
			// and no consent to ask for, but a no its consent cookie keeps.
			...(pageviews
				? {
						pageviews,
						...(serverOptions.bootstrap === undefined ? { bootstrap: false } : {}),
						consent: false as const,
					}
				: {}),
		};
	};
	/** Where a page's beacon reports its views: the site's first-party path's `/v`, as `@plovent/worker` takes them. */
	const beaconPath = () => {
		const named = typeof serverOptions?.firstParty === "object" && serverOptions.firstParty.path;
		const trimmed = (named || "/_p").replace(/^\/+|\/+$/gu, "");
		return `/${trimmed || "_p"}/v`;
	};
	/** Whether each page starts something: the client, or the page-view beacon. */
	const injects = () =>
		(captureOptions !== undefined && captureOptions.inject !== false) || pageviews === "beacon";

	const publicRelease = (): PublicRelease | undefined =>
		release && {
			name: release.name,
			version: release.version,
			...(release.git ? { commit: release.git.commit_id, branch: release.git.branch } : {}),
		};

	/** Where the site's source reads each flag, by module, found as the build transforms it (§5.54). */
	const referencesFound = new Map<string, FoundReference[]>();
	/** Vue, Svelte and MDX modules whose text reads a flag: reads the manifest cannot name. */
	const referencesUnscanned = new Set<string>();
	const referenceOptions = (): CodeReferencesOptions =>
		options.codeReferences === false || options.codeReferences === undefined
			? {}
			: options.codeReferences;
	let referenced = false;
	/**
	 * The build's code references, once it is done: written beside the
	 * catalogue, and sent to the deployment, where a flag's graduation reads
	 * them. Never fails the build: a flag it cannot name is said, and a
	 * deployment that refuses them is said. Once a build.
	 */
	const references = async () => {
		if (referenced || command !== "build" || options.codeReferences === false) return;
		referenced = true;
		const shown = publicRelease();
		const told = referenceOptions();
		const { manifest, problems } = buildManifest({
			root,
			buildId,
			site: siteOf(root, env, told, release?.name),
			environment: environmentOf(env, told, release?.git?.branch),
			unscanned: [...referencesUnscanned].sort(),
			release: shown
				? {
						name: shown.name,
						version: shown.version,
						...(shown.commit ? { commit: shown.commit } : {}),
					}
				: null,
			found: referencesFound,
		});
		for (const problem of problems) warnOnce(problem, problem);
		const origin = host();
		const token = sourcemapOptions?.apiToken ?? env.PLOVENT_API_TOKEN;
		const project = options.project ?? env.PLOVENT_PROJECT;
		if (manifest.references.length > 0) {
			const server = serverOutDir(serverOutDirs);
			const file = server
				? resolve(server, REFERENCES_FILE)
				: resolve(root, ".plovent", "code-references.json");
			await mkdir(dirname(file), { recursive: true });
			await writeFile(file, `${JSON.stringify(manifest, null, "\t")}\n`);
		}
		if (!origin || !token) return;
		try {
			const kept = await uploadCodeReferences(
				{ host: origin, token, ...(project ? { project } : {}) },
				manifest,
			);
			const flags = `${kept.flags} ${kept.flags === 1 ? "flag" : "flags"}`;
			const gone = kept.extinct.length > 0 ? `; no longer read: ${kept.extinct.join(", ")}` : "";
			logger.info(
				kept.kept
					? `Plovent: code references of ${manifest.site} (production): ${kept.references} to ${flags} sent${gone}.`
					: `Plovent: code references of ${manifest.site} (${manifest.environment}): ${kept.references} to ${flags} checked against its production build, not kept: only a production build's count toward a graduation${gone}. Set PLOVENT_ENVIRONMENT=production where this build is the one deployed.`,
			);
		} catch (error) {
			logger.warn(
				`Plovent: the code references were not sent, so a flag's graduation cannot see this deploy: ${(error as Error).message}.`,
			);
		}
	};

	/**
	 * The build's slot catalogue, once it is done: written beside the server's
	 * output and sent to the deployment, which may refuse it in words, which
	 * fail the build. Once a build.
	 */
	const catalogue = async () => {
		if (catalogued || command !== "build" || !slotOptions) return;
		catalogued = true;
		if (slotProblems.size > 0) throw new Error([...slotProblems].join("\n"));
		const found = [...slotsFound.values()].flat();
		const origin = host();
		const token = sourcemapOptions?.apiToken ?? env.PLOVENT_API_TOKEN;
		const project = options.project ?? env.PLOVENT_PROJECT;
		const target: Deployment | undefined =
			origin && token ? { host: origin, token, ...(project ? { project } : {}) } : undefined;
		if (found.length === 0 && !target) return;
		const loaded = await loadSlots([...new Set(found.map((one) => one.file))], root, alias);
		for (const failure of loaded.failed) {
			logger.warn(
				`Plovent: ${failure.file.slice(root.length + 1)} could not be loaded to read its slots' schemas (${failure.error}), so they are left out of the catalogue.`,
			);
		}
		const shown = publicRelease();
		const built = buildCatalogue({
			root,
			buildId,
			release: shown
				? {
						name: shown.name,
						version: shown.version,
						...(shown.commit ? { commit: shown.commit } : {}),
					}
				: null,
			found,
			definitions: loaded.definitions,
			routes: slotRoutes,
		});
		if (built.errors.length > 0) throw new Error(built.errors.join("\n"));
		for (const warning of built.warnings) logger.warn(warning);
		const { catalogue: made } = built;
		const server = serverOutDir(serverOutDirs);
		if (made.slots.length > 0) {
			// Under the server's output, which no one is served; a static site's beside its own.
			const file = server ? catalogueFile(server) : resolve(root, ".plovent", "slots.json");
			await mkdir(dirname(file), { recursive: true });
			await writeFile(file, `${JSON.stringify(made, null, "\t")}\n`);
		}
		if (server) await slotData(server, made);
		if (!target) return;
		// A site with no slot is asked of only where the deployment holds some: its last one removed.
		const had = await (liveVariants ?? Promise.resolve(null));
		// The listing had as the build started, where it was: asked again only where it was not.
		const deployed = had
			? "deployed" in had
				? had.deployed
				: undefined
			: await deployedSlotCount(target);
		if (made.slots.length === 0 && !(deployed ?? 0)) return;
		const force = slotOptions.force === true || env.PLOVENT_SLOTS_FORCE === "1";
		try {
			const kept = await uploadSlotCatalogue(target, made, force);
			const more = [
				kept.migrated.length > 0 ? `${kept.migrated.length} live variants migrated` : null,
				kept.forced.length > 0
					? `${kept.forced.length} live variants forced back to their control`
					: null,
			].filter(Boolean);
			logger.info(
				`Plovent: slot catalogue: ${kept.slots} ${kept.slots === 1 ? "slot" : "slots"} sent${more.length > 0 ? `, ${more.join(", ")}` : ""}.`,
			);
		} catch (error) {
			if (error instanceof CatalogueRefused)
				throw new Error(`Plovent: ${error.message}`, { cause: error });
			const message = `Plovent: the slot catalogue was not sent: ${(error as Error).message}.`;
			if (slotOptions.failOnError || !(error instanceof DeploymentError))
				throw new Error(message, { cause: error });
			logger.warn(message);
		}
	};

	/**
	 * The Worker's slot data (`plovent/slots.js`), where the server's build
	 * made its module: the catalogue's route map, and, once the framework has
	 * prerendered its pages with the live variants, their fragments
	 * (`finishSlotFragments`), handed on in `pendingSlots`.
	 */
	const slotData = async (
		server: string,
		made: {
			slots: Array<{ key: string; lcp?: CatalogueSlot["lcp"] }>;
			routes: Record<string, string[]>;
		},
	) => {
		// The slots holding a page's largest paint, whose variant's image the Worker preloads (API.md §5.52).
		const lcp = Object.fromEntries(
			made.slots.flatMap((slot) => (slot.lcp ? [[slot.key, slot.lcp]] : [])),
		);
		const data: SlotData = {
			format: 1,
			build: buildId,
			slots: made.slots.map((slot) => slot.key),
			// Each layout's routes read from the module graph's, so its slot is on its own pages alone.
			routes: exactRoutes(made.routes, routeIds),
			pages: {},
			html: [],
			...(Object.keys(lcp).length > 0 ? { lcp } : {}),
			...(routerBase ? { base: routerBase } : {}),
		};
		try {
			await readFile(join(server, SLOT_DATA_FILE));
		} catch {
			return; // no module of the Worker's to write
		}
		await writeSlotData(server, data);
		const had = await (liveVariants ?? Promise.resolve(null));
		if (had && "error" in had && made.slots.length > 0) {
			warnOnce(
				"slot-variants",
				`Plovent: the live slot variants could not be had (${had.error}), so prerendered pages show each slot's control: a token with experiment:read (PLOVENT_API_TOKEN) lets the build render their fragments.`,
			);
		}
		const prerender = await prerenderVariants();
		if (clientOutDir && prerender) {
			pendingSlots.set(root, {
				clientDir: clientOutDir,
				serverDir: server,
				data,
				warn: (message) => logger.warn(message),
				info: (message) => logger.info(message),
			});
			// Taken out as the framework's prerender ends; where it never does, as the process exits.
			checkSlotFragmentsOnExit(root);
		}
	};

	return {
		name: "plovent",

		config(userConfig, configEnv) {
			root = resolve(userConfig.root ?? process.cwd());
			command = configEnv.command;
			mode = configEnv.mode;
			const envDir =
				typeof userConfig.envDir === "string" ? resolve(root, userConfig.envDir) : root;
			env = ploventEnv(envDir, configEnv.mode);
			release = releaseInfo(root, options.release ?? {}, env);
			return {
				define: {
					"import.meta.env.PLOVENT_RELEASE": release
						? JSON.stringify(release.version)
						: "undefined",
				},
			};
		},

		configResolved(config) {
			root = config.root;
			logger = config.logger;
			routerBase = routerBaseOf(config);
			// The live slot variants a prerendered page renders fragments of, asked once as the build
			// starts: a deployment that cannot be asked leaves its pages with their controls alone.
			const preview = (config as { isPreview?: boolean }).isPreview === true;
			if (command === "build" && !preview && slotOptions && !liveVariants) {
				const origin = host();
				const token = sourcemapOptions?.apiToken ?? env.PLOVENT_API_TOKEN;
				const project = options.project ?? env.PLOVENT_PROJECT;
				liveVariants =
					origin && token
						? liveSlotVariants({ host: origin, token, ...(project ? { project } : {}) }).catch(
								(error: unknown) => ({ error: (error as Error).message }),
							)
						: Promise.resolve(null);
			}
			alias = config.resolve?.alias ?? [];
			builderMode = (config as { builder?: unknown }).builder !== undefined;
			// Capture at /_p with no binding needs the Worker's proxy secret, which only
			// development can see here (`.dev.vars`, `.env`); a build's is set on Cloudflare.
			const served = firstParty();
			if (command === "serve" && served && !serverOptions?.binding && !proxySecretSet(root, env))
				warnOnce(
					"no-proxy-secret",
					`Plovent: capture at ${served} has no service binding, and no PLOVENT_PROXY_SECRET in .dev.vars or .env, so it answers 503. Bind the deployment (server: { binding: "PLOVENT" }) on its own account; on another, issue a proxy secret (POST /v0/tokens with "scopes": ["capture:proxy"]) and set it: \`wrangler secret put PLOVENT_PROXY_SECRET\`, and in .dev.vars for development.`,
				);
			if (pageviews) {
				const mode = options.capture as string;
				if (pageviews === "beacon" && !(options.projectToken ?? env.PLOVENT_PROJECT_TOKEN)) {
					warnOnce(
						"pageviews-no-token",
						`Plovent: capture: "beacon" has no PLOVENT_PROJECT_TOKEN, so its views name no project: only the site's own server can record them. Set it for a site the deployment serves /_p for ("Serve capture from your domain" on /start).`,
					);
				}
				if (!serverOptions) {
					if (pageviews === "requests")
						warnOnce(
							"pageviews-no-server",
							`Plovent: capture: "${mode}" records page views in the site's own server, which server: false leaves out, so nothing is recorded.`,
						);
				} else if (command === "serve" && !serverOptions.binding && !proxySecretSet(root, env)) {
					warnOnce(
						"pageviews-no-route",
						`Plovent: page views have no way to the deployment: no service binding, and no PLOVENT_PROXY_SECRET in .dev.vars or .env. Bind the deployment (server: { binding: "PLOVENT" }) on its own account; on another, issue a proxy secret (POST /v0/tokens with "scopes": ["capture:proxy"]) and set it: \`wrangler secret put PLOVENT_PROXY_SECRET\`, and in .dev.vars for development.`,
					);
				}
				// A single-page app asks its server for a visit's first page only.
				if (
					pageviews === "requests" &&
					config.plugins.some((plugin) => /^tanstack-[a-z-]*start/u.test(plugin.name))
				) {
					warnOnce(
						"pageviews-spa",
						`Plovent: capture: "server" counts the pages the site's server serves, and TanStack Start serves a visit's first alone: its own navigations go uncounted. capture: "beacon" counts them, with a script of about 1.2 KB.`,
					);
				}
			}
			if (command !== "build" || !sourcemapOptions) return;
			if (!host() || !(sourcemapOptions.apiToken ?? env.PLOVENT_API_TOKEN)) {
				const asked = options.sourcemaps !== undefined;
				const message = `Plovent: source maps not uploaded: set ${host() ? "" : "PLOVENT_HOST and "}PLOVENT_API_TOKEN (a token on the build template) to upload them.`;
				if (asked) warnOnce("no-upload", message);
				// A note, once a process: a framework may run several Vite builds in one.
				else if (!said.has(message)) {
					said.add(message);
					logger.info(message);
				}
			}
		},

		configEnvironment(name, config) {
			const consumer = config.consumer ?? (name === "client" ? "client" : "server");
			// Plovent's own packages import Plovent's virtual modules, which a dependency
			// optimizer, bundling them ahead of the plugins, could not resolve.
			const optimizeDeps = { exclude: ["@plovent/vite", "@plovent/astro", "@plovent/worker"] };
			if (consumer !== "client" || command !== "build" || !uploads()) return { optimizeDeps };
			const asked = hints.appSourcemap ? hints.appSourcemap.value : config.build?.sourcemap;
			if (asked === undefined || asked === null) {
				maps = "ours";
				return { optimizeDeps, build: { sourcemap: "hidden" } };
			}
			if (asked === true || asked === "hidden") {
				maps = "app";
				return { optimizeDeps };
			}
			maps = asked === "inline" ? "inline" : "off";
			warnOnce(
				"maps-off",
				`Plovent: source maps not uploaded: the client's build.sourcemap is ${JSON.stringify(asked)}. Leave it unset, or set it to "hidden", to upload them.`,
			);
			return { optimizeDeps };
		},

		resolveId(id, importer) {
			if (VIRTUAL.has(id)) {
				return `\0${id}`;
			}
			// The libraries come with the plugin, whether or not the app installed
			// them: the browser's, and the server's binding fetch (`@plovent/worker`),
			// which an app that installed only the plugin cannot resolve itself, and a
			// bundle would otherwise leave as an import the Worker cannot load.
			if (
				importer &&
				OWN.has(importer) &&
				(id.startsWith("@plovent/browser") || id === "@plovent/worker")
			) {
				return this.resolve(id, SELF, { skipSelf: true });
			}
			return null;
		},

		load(id) {
			if (id === `\0${RELEASE_ID}`) {
				// The client is built once the release is known; a server may be built first.
				const known = isClient(this.environment) && releaseId ? { id: releaseId } : {};
				const shown = publicRelease();
				return releaseModule(shown && { ...shown, ...known });
			}
			if (id === `\0${BOOTSTRAP_ID}`) return bootstrapModule();
			if (id === `\0${PRIVACY_ID}`) {
				const token = options.projectToken ?? env.PLOVENT_PROJECT_TOKEN;
				const origin = host();
				return privacyModule({
					...(origin ? { host: origin } : {}),
					...(token ? { projectToken: token } : {}),
					// The site's server asks through its binding; a browser over the internet.
					...(serverOptions?.binding && !isClient(this.environment)
						? { binding: serverOptions.binding }
						: {}),
				});
			}
			if (id === `\0${CONSENT_ID}`) {
				const origin = host();
				const token = options.projectToken ?? env.PLOVENT_PROJECT_TOKEN;
				return consentModule(
					origin && token ? clientConfig(origin, token) : null,
					isClient(this.environment),
				);
			}
			if (id === `\0${SERVER_ID}`) {
				if (isClient(this.environment)) return serverModule(null);
				const built = command === "build" && slotOptions !== undefined;
				const config = serverConfig();
				if (!built || !liveVariants) return serverModule(config, { prerender: null, data: built });
				// The live slot variants, asked as the build started: what its prerender renders.
				return prerenderVariants().then((prerender) =>
					serverModule(config, { prerender, data: true }),
				);
			}
			// The Worker's slot data: written whole once the build has its catalogue and pages.
			if (id === `\0${SLOT_DATA_ID}`) return slotDataModule(null);
			if (id !== `\0${CLIENT_ID}`) return null;
			if (!isClient(this.environment)) return serverClientModule();
			if (pageviews === "beacon")
				return beaconClientModule(
					beaconPath(),
					command === "serve",
					options.projectToken ?? env.PLOVENT_PROJECT_TOKEN,
				);
			if (!captureOptions) return inertClientModule();
			const origin = host();
			const token = options.projectToken ?? env.PLOVENT_PROJECT_TOKEN;
			if (!origin || !token) {
				warnOnce(
					"no-capture",
					`Plovent: nothing is captured: set ${origin ? "" : "PLOVENT_HOST and "}PLOVENT_PROJECT_TOKEN, or turn capture off with capture: false.`,
				);
				return inertClientModule();
			}
			return browserClientModule(clientConfig(origin, token));
		},

		configurePreviewServer(server) {
			// TanStack Start's prerender, run on a preview of the build just made: its requests carry
			// the build's id, so the site's server renders each slot's live variants beside the page
			// (`PRERENDER_HEADER`), and the fragments are taken out once it has written the pages.
			// The pages' heads are checked as it closes too, once their fragments are out.
			const pending = pendingSlots.get(root);
			if (process.env.TSS_PRERENDERING !== "true") return;
			if (!pending && !pendingHeads.has(root)) return;
			if (pending) {
				server.middlewares.use((request, _response, next) => {
					request.headers[PRERENDER_HEADER] = pending.data.build;
					next();
				});
			}
			const close = server.close.bind(server);
			server.close = async () => {
				await close();
				await finishSlotFragments(root);
				await finishHeadCheck(root);
			};
		},

		onLog(_level, log) {
			// Maps Plovent turned on are its own: a stylesheet's, which it never uploads, being
			// off concerns no one, and a script's is said in Plovent's words, once.
			if (maps !== "ours" || log.code !== "SOURCEMAP_BROKEN") return;
			const id = (log as { id?: unknown }).id;
			const plugin = typeof log.plugin === "string" ? log.plugin : "a plugin";
			if (typeof id === "string" ? CSS_ID.test(id) : /css/iu.test(plugin)) return false;
			if (typeof id !== "string") return;
			warnOnce(
				`broken-map:${plugin}:${id}`,
				`Plovent: ${plugin} changes ${id} without a source map, so exceptions in it will be shown against the wrong lines of source. Its documentation may say how to turn its source maps on.`,
			);
			return false;
		},

		transformIndexHtml: {
			// Before Vite's own pass, which bundles a page's module scripts: this one with them.
			order: "pre",
			handler() {
				if (!injects() || hints.injectsCapture) return;
				return [
					{
						tag: "script",
						attrs: { type: "module" },
						children: `import ${JSON.stringify(CLIENT_ID)};`,
						injectTo: "head",
					},
				];
			},
		},

		async transform(code, id) {
			if (command === "build" && options.codeReferences !== false) {
				// Where the site's own source reads a flag, read from the module's own text once (§5.54).
				// Outside the root too, as a workspace package the site imports is its source as much.
				const file = fileOf(id);
				const own = isAbsolute(file) && !file.includes("/node_modules/");
				if (own && !referencesFound.has(file) && REFERENCE_SOURCE.test(file)) {
					const source = await readFile(file, "utf8").catch(() => null);
					referencesFound.set(file, source === null ? [] : await scanReferences(source, file));
				} else if (own && UNSCANNED_SOURCE.test(file) && !referencesUnscanned.has(file)) {
					const source = await readFile(file, "utf8").catch(() => null);
					if (source !== null && READS_BY_TEXT.test(source)) referencesUnscanned.add(file);
				}
			}
			if (command === "build" && slotOptions && code.includes("defineSlot")) {
				const file = fileOf(id);
				if (
					!slotsFound.has(file) &&
					SLOT_SOURCE.test(file) &&
					file.startsWith(root) &&
					!file.includes("/node_modules/")
				) {
					// The module's own source, whose lines are the ones to name.
					const source = await readFile(file, "utf8").catch(() => code);
					const found = await scanSlots(source, file);
					slotsFound.set(
						file,
						found.flatMap((one) =>
							one.key === null ? [] : [{ key: one.key, file, line: one.line }],
						),
					);
					for (const one of found) {
						if (one.key === null)
							slotProblems.add(
								`Plovent: the slot at ${file.slice(root.length + 1)}:${one.line} has no string literal key, so the catalogue cannot name it: write its key as a string literal.`,
							);
					}
				}
			}
			if (command !== "build" || !injects()) return null;
			if (hints.injectsCapture || !isClient(this.environment)) return null;
			if (id.startsWith("\0") || /\.html(?:$|\?)/u.test(id)) return null;
			if (!this.getModuleInfo(id)?.isEntry) return null;
			// At the end, where it moves no code, so the module's map holds; an
			// import is evaluated before the module's own code wherever it is.
			return { code: `${code}\nimport ${JSON.stringify(CLIENT_ID)};\n`, map: null };
		},

		async buildStart() {
			if (!isClient(this.environment)) {
				// The Worker's slot data, a module of its own at a name of its own, which the build
				// writes whole once it knows the catalogue and the prerendered pages.
				if (command === "build" && slotOptions && serverOptions) {
					this.emitFile({ type: "chunk", id: SLOT_DATA_ID, fileName: SLOT_DATA_FILE });
				}
				return;
			}
			// Whether the site's privacy notice names who runs it: asked as an uploading build
			// starts, which talks to the deployment anyway, and said as it ends.
			const token = options.projectToken ?? env.PLOVENT_PROJECT_TOKEN;
			const origin = host();
			if (uploads() && consent && origin && token) {
				noticeCheck ??= noticeLacks(origin, token);
			}
			if (!injecting()) return;
			records.set(this.environment.name, new Map());
			releaseId = undefined;
			const target = deployment();
			if (!release || !target) return;
			try {
				releaseId = await resolveRelease(target, release);
			} catch (error) {
				const message = `Plovent: the release ${release.name}@${release.version} could not be made: ${(error as Error).message}. Its exceptions will carry no release.`;
				if (sourcemapOptions?.failOnError) throw new Error(message, { cause: error });
				warnOnce("release", message);
			}
		},

		outputOptions: {
			order: "post",
			handler(outputOptions) {
				if (!injecting()) return null;
				if (this.environment && !isClient(this.environment)) return null;
				// Rollup has no postBanner: the snippet then goes at the chunk's end.
				if (!(this.meta as { rolldownVersion?: string }).rolldownVersion) return null;
				const own = (outputOptions as { postBanner?: Addon }).postBanner;
				const postBanner = async (chunk: { fileName: string }) => {
					const before = typeof own === "function" ? await own(chunk) : (own ?? "");
					const placeholder = JS.test(chunk.fileName) ? PLACEHOLDER : "";
					return [before, placeholder].filter(Boolean).join("\n");
				};
				return { ...outputOptions, postBanner } as typeof outputOptions;
			},
		},

		augmentChunkHash(chunk) {
			// An entry carries the release, so a new release renames it rather
			// than changing its bytes under a name a browser has cached.
			if (!isClient(this.environment) || !chunk.isEntry || releaseId === undefined) return;
			return releaseId;
		},

		generateBundle: {
			// Ahead of plugins that hash the final code, such as SRI's; after a
			// framework that inlines small scripts, which must not carry an id.
			order: hints.inlinesScripts ? "post" : "pre",
			handler(_outputOptions, bundle) {
				const client = isClient(this.environment);
				const kept = client && injecting() ? records.get(this.environment.name) : undefined;
				const rolldown = Boolean((this.meta as { rolldownVersion?: string }).rolldownVersion);
				for (const chunk of Object.values(bundle)) {
					if (chunk.type !== "chunk" || !JS.test(chunk.fileName)) continue;
					// A chunk with no map, such as Vite's preload helper, has nothing to upload;
					// Rolldown lists maps in the bundle, Rollup writes them later.
					const mapFileName = chunk.sourcemapFileName;
					const hasMap = mapFileName != null && (!rolldown || bundle[mapFileName] !== undefined);
					if (!kept || !hasMap) {
						if (chunk.code.includes(PLACEHOLDER)) chunk.code = chunk.code.replace(PLACEHOLDER, "");
						continue;
					}
					// Already given one: a watch rebuild, or another tool.
					if (chunkIdOf(chunk.code)) {
						chunk.code = chunk.code.replace(PLACEHOLDER, "");
						continue;
					}
					const pristine = chunk.code;
					const chunkId = createStableChunkId(pristine);
					const withRelease = chunk.isEntry && releaseId !== undefined;
					const snippet = createChunkIdSnippet(chunkId, withRelease ? releaseId : undefined);
					chunk.code = pristine.includes(PLACEHOLDER)
						? pristine.replace(PLACEHOLDER, () => snippet)
						: `${pristine}\n${snippet}`;
					chunk.code += createChunkIdComment(chunkId);
					kept.set(chunk.fileName, { chunkId, pristine, withRelease, mapFileName });
				}
				// Every map Plovent turned on whose script it does not upload goes: a chunk a
				// framework inlined into its pages, and a web worker's, which Vite emits as an
				// asset beside its script. Plovent's client does not run in workers.
				if (kept && maps === "ours" && sourcemapOptions?.deleteAfterUpload !== false) {
					for (const [fileName, output] of Object.entries(bundle)) {
						if (
							output.type === "asset" &&
							fileName.endsWith(".map") &&
							!kept.has(fileName.slice(0, -4))
						) {
							delete bundle[fileName];
						}
					}
				}
			},
		},

		buildEnd() {
			if (command !== "build" || !slotOptions) return;
			const environment = this.environment as
				| (EnvironmentLike & { config?: { build?: { outDir?: string } } })
				| undefined;
			const outDir = environment?.config?.build?.outDir;
			if (outDir && environment && !isClient(environment))
				serverOutDirs.push({ name: environment.name ?? "", dir: resolve(root, outDir) });
			if (outDir && environment && isClient(environment)) clientOutDir = resolve(root, outDir);
			const files = new Set(
				[...slotsFound].filter(([, found]) => found.length > 0).map(([file]) => file),
			);
			if (files.size === 0) return;
			for (const id of routeTree(this as unknown as ModuleGraph, root)) routeIds.add(id);
			for (const [file, routes] of routesFrom(this as unknown as ModuleGraph, files, root)) {
				const known = slotRoutes.get(file) ?? new Set<string>();
				for (const route of routes) known.add(route);
				slotRoutes.set(file, known);
			}
		},

		buildApp: {
			order: "post",
			async handler(builder) {
				const environments = Object.values(builder.environments);
				// Built here where nothing built them yet, as Vite's own fallback would after this.
				if (environments.every((environment) => !environment.isBuilt)) {
					for (const environment of environments) await builder.build(environment);
				}
				await catalogue();
				await references();
				await llms();
				// TanStack Start prerenders after this, on a preview of the build: checked as it closes,
				// else as the process ends, where it never runs one.
				if (builder.config.plugins.some((one) => one.name === TANSTACK_POST_BUILD)) {
					if (headsDone || options.seo === false || hints.checksHeads) return;
					pendingHeads.set(root, heads);
					process.once("beforeExit", () => {
						finishHeadCheck(root).catch((error: unknown) => {
							logger.warn((error as Error).message);
							process.exitCode = 1;
						});
					});
					return;
				}
				await heads();
			},
		},

		async closeBundle() {
			// A build of one environment, not the builder's: its catalogue once it is done.
			if (!builderMode && (!this.environment || isClient(this.environment))) {
				await catalogue();
				await references();
				await llms();
				await heads();
			}
			if (!noticeCheck || (this.environment && !isClient(this.environment))) return;
			const message = await noticeCheck.catch(() => undefined);
			// Once a process, however many builds a framework runs in it; never failing one.
			if (message && !said.has(message)) {
				said.add(message);
				logger.warn(message);
			}
		},

		writeBundle: {
			sequential: true,
			async handler(outputOptions, bundle) {
				const dir = outputOptions.dir ?? (outputOptions.file ? dirname(outputOptions.file) : root);
				if (isClient(this.environment)) staticDir = dir;
				if (!isClient(this.environment) || !injecting()) return;
				const kept = records.get(this.environment.name);
				const target = deployment();
				// A web worker's map, which Vite adds to the bundle after Plovent's look at it: written,
				// never uploaded (Plovent's client does not run in workers), so it goes from disk.
				if (kept && maps === "ours" && sourcemapOptions?.deleteAfterUpload !== false) {
					const late = Object.keys(bundle).filter(
						(fileName) => fileName.endsWith(".map") && !kept.has(fileName.slice(0, -4)),
					);
					await Promise.allSettled(
						late.map((fileName) => rm(join(dir, fileName), { force: true })),
					);
				}
				if (!kept || kept.size === 0 || !target) return;
				const sets: SymbolSet[] = [];
				const mapPaths: string[] = [];
				const deleting = sourcemapOptions?.deleteAfterUpload ?? maps === "ours";
				for (const [fileName, record] of kept) {
					const chunk = bundle[fileName];
					if (!chunk || chunk.type !== "chunk") continue;
					const read = await mapOf(bundle, dir, record.mapFileName);
					if (read === undefined) continue;
					// The map names its chunk too, as posthog-cli writes it: in the file
					// an app keeps, as well as in what is uploaded.
					const map = withChunkId(read, record.chunkId);
					const mapPath = join(dir, record.mapFileName);
					if (!deleting && map !== read) await writeFile(mapPath, map);
					mapPaths.push(mapPath);
					if (Buffer.byteLength(chunk.code) + Buffer.byteLength(map) > MAX_SOURCE_AND_MAP_BYTES) {
						logger.warn(
							`Plovent: ${fileName} and its map are past what Plovent reads (16 MB), so its frames will not resolve.`,
						);
						continue;
					}
					sets.push({
						chunkId: record.chunkId,
						data: encodeSourceAndMap(chunk.code, map),
						contentHash: sha512(
							record.pristine,
							"\0",
							map,
							"\0",
							record.withRelease ? "with-release" : "chunk-id-only",
						),
					});
				}
				// Said once a process: the uploads are larger, and take longer, than on a Node with zstd.
				const uncompressed =
					"Plovent: this Node has no zstd (Node 22.15 and later have it), so source maps are uploaded uncompressed.";
				if (!COMPRESSES && sets.length > 0 && !said.has(uncompressed)) {
					said.add(uncompressed);
					logger.info(uncompressed);
				}
				let failure: Error | undefined;
				try {
					const summary = await uploadSymbolSets(target, sets);
					const named = release ? ` for ${release.name}@${release.version}` : "";
					logger.info(
						`Plovent: source maps${named}: ${summary.uploaded} uploaded, ${summary.present} already held.`,
					);
				} catch (error) {
					failure = error as Error;
				}
				// Uploaded or not, the maps that were to go are deleted: a failed upload
				// must not leave them where the site would serve them.
				if (deleting) {
					const results = await Promise.allSettled(
						mapPaths.map((path) => rm(path, { force: true })),
					);
					results.forEach((result, index) => {
						if (result.status === "rejected") {
							logger.warn(
								`Plovent: ${mapPaths[index]} could not be deleted, and would be served with the site.`,
							);
						}
					});
				}
				if (failure) {
					const left = deleting
						? "The .map files were deleted, so they will not be served, and this build's frames will not resolve to their source."
						: `The .map files are left in ${dir}, as the app keeps its own.`;
					const message = `Plovent: source maps not uploaded: ${failure.message}. ${left}`;
					if (sourcemapOptions?.failOnError) throw new Error(message, { cause: failure });
					logger.warn(message);
				}
			},
		},
	};
}

/**
 * The server's own output, where the catalogue is written: the `ssr`
 * environment's (TanStack Start's Worker, Astro's server), else the first
 * that is not a hidden one (Astro's `.prerender`, removed once it has run).
 */
function serverOutDir(dirs: ReadonlyArray<{ name: string; dir: string }>): string | undefined {
	return (
		dirs.find((one) => one.name === "ssr")?.dir ??
		dirs.find((one) => !/[\\/]\./u.test(one.dir))?.dir ??
		dirs[0]?.dir
	);
}

const sourceText = (source: string | Uint8Array) =>
	typeof source === "string" ? source : new TextDecoder().decode(source);

/** A map with its chunk's id in it, `chunk_id`, as posthog-cli writes it; unchanged if it does not read. */
function withChunkId(map: string, chunkId: string): string {
	try {
		const parsed = JSON.parse(map) as Record<string, unknown>;
		if (parsed.chunk_id === chunkId) return map;
		return JSON.stringify({ ...parsed, chunk_id: chunkId });
	} catch {
		return map;
	}
}

/** A chunk's map: the bundle's asset under Rolldown, else the file written. */
async function mapOf(
	bundle: Record<string, { type: string; source?: string | Uint8Array }>,
	dir: string,
	mapFileName: string,
): Promise<string | undefined> {
	const asset = bundle[mapFileName];
	if (asset?.type === "asset" && asset.source !== undefined) return sourceText(asset.source);
	try {
		return await readFile(join(dir, mapFileName), "utf8");
	} catch {
		return undefined;
	}
}
