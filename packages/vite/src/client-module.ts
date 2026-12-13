/**
 * The virtual modules the plugin serves.
 *
 * - `virtual:plovent/client` starts Plovent's own browser library,
 *   `@plovent/browser`, against the deployment, once per page, and is empty
 *   on a server, so it can be imported from code that runs on both. It
 *   exports `plovent`, the client's promise in a browser and undefined
 *   elsewhere, and `release`.
 * - `virtual:plovent/release` is the build's release, wherever it runs.
 * - `virtual:plovent/bootstrap` is for a server rendering a page: what it
 *   evaluated for the request (flags, the person's id, what was decided of
 *   consent) written into the page as a script, which the client reads as it
 *   starts, so nothing flickers.
 * - `virtual:plovent/consent` is the consent banner, `<plovent-consent>`,
 *   with the plugin's options for it, for a page that places it itself.
 * - `virtual:plovent/privacy` is the deployment's privacy notice for this
 *   project: its URL, and `privacyNotice()`, on a server or in the browser.
 *
 * The client is kept small for a content site: the library's core and its web
 * context, with event delivery loaded on the first event. Errors, flags,
 * replay, autocapture, heatmaps and dead clicks are `@plovent/browser`
 * extensions, each installed unless its setting is `false`
 * (`clientExtensions`); what each does beyond a small entry loads only once
 * it is on (replay's entry itself only where the project records sessions,
 * `@plovent/browser/on-demand`, and its recorder once a session is recorded;
 * autocapture's once the deployment lets it, heatmaps' and dead clicks'
 * where it records them).
 */

import { existsSync } from "node:fs";
import { resolve as resolvePath } from "node:path";

export const CLIENT_ID = "virtual:plovent/client";
export const RELEASE_ID = "virtual:plovent/release";
export const BOOTSTRAP_ID = "virtual:plovent/bootstrap";
export const SERVER_ID = "virtual:plovent/server";
export const CONSENT_ID = "virtual:plovent/consent";
export const PRIVACY_ID = "virtual:plovent/privacy";
/** The Worker's slot data (`plovent/slots.js`), a chunk of the server's own: never the client's. */
export const SLOT_DATA_ID = "virtual:plovent/slot-data";

/** Where a server-rendered page leaves its bootstrap for the client. */
export const BOOTSTRAP_GLOBAL = "__PLOVENT_BOOTSTRAP__";
/** Where the page keeps its one client, however many bundles import the module. */
export const CLIENT_GLOBAL = "__plovent";
/** Where the page keeps its one page-view beacon, however many bundles import the module. */
export const BEACON_GLOBAL = "__ploventBeacon";

/** The release as code sees it: no token, no URL, nothing a page may not show. */
export interface PublicRelease {
	name: string;
	version: string;
	commit?: string;
	branch?: string;
	/** The deployment's id for it, where the build made or found it: what exceptions send. */
	id?: string;
}

/** An extension's setting: off, on with its defaults, or on with these options. */
export type ExtensionSetting = boolean | Record<string, unknown>;

/** The consent banner's options, as `@plovent/browser/consent` takes them. */
export interface BannerOptions {
	privacyUrl?: string | undefined;
	position?: "bottom" | "bottom-left" | "bottom-right" | "inline" | undefined;
	text?: Record<string, string> | undefined;
}

/** Consent as the client handles it: where it asks, and the banner it shows, if any. */
export interface ClientConsent {
	ask: "auto" | "required" | "none";
	banner: false | BannerOptions;
}

/** What the browser's client is started with. */
export interface ClientConfig {
	projectToken: string;
	/** The deployment's origin. */
	host: string;
	/** In `vite dev`: the client starts opted out, and sends nothing. */
	quiet: boolean;
	/** More of `createPostHog`'s options, as given. */
	options: Record<string, unknown>;
	errors: ExtensionSetting;
	flags: ExtensionSetting;
	replay: ExtensionSetting;
	autocapture: ExtensionSetting;
	heatmaps: ExtensionSetting;
	deadClicks: ExtensionSetting;
	tracing: ExtensionSetting;
	cookie: ExtensionSetting;
	/** The site's tools for agents, registered with the page's WebMCP: none unless set. */
	tools?: ExtensionSetting | undefined;
	/**
	 * The site's module of exposure destinations, as an import names it, which
	 * `@plovent/browser/exposures` imports at the first exposure; none where unset.
	 */
	exposures?: string | undefined;
	/** Consent handling, or `false` for none: `@plovent/browser`'s own behaviour. */
	consent: false | ClientConsent;
	/** Where the site's own server serves capture, from the page's own origin; the deployment's address where unset. */
	firstParty?: string | undefined;
}

export function releaseModule(release: PublicRelease | undefined): string {
	return `export const release = ${JSON.stringify(release ?? null)};\n`;
}

/** The server's: nothing starts, and nothing of the browser library is imported. */
export function serverClientModule(): string {
	return `export const plovent = undefined;\nexport function capture() {}\nexport { release } from ${JSON.stringify(RELEASE_ID)};\n`;
}

/** Where capture cannot start: the module is there, and starts nothing. */
export function inertClientModule(): string {
	return serverClientModule();
}

/**
 * Where page views are recorded from each page's beacon (`capture:
 * "beacon"`): `@plovent/browser/beacon`, reporting each view to `path` (the
 * site's first-party path's `/v`), with the project's `token` where it is
 * known, started once per page, and no client: `plovent` is undefined in the
 * browser too. The site's own server records them, its own project's; a site
 * with none has them recorded by the deployment, which serves `/_p` on its
 * domain, and goes by the token. `capture` sends the site's own events the
 * same way, cookieless. Nothing starts in `vite dev` (`quiet`), as the
 * client sends nothing there.
 */
export function beaconClientModule(path: string, quiet: boolean, token?: string): string {
	const options = token ? { path, token } : { path };
	const start = quiet
		? [`export function capture() {}`]
		: [
				`import { pageviewBeacon } from "@plovent/browser/beacon";`,
				`export { capture } from "@plovent/browser/beacon";`,
				`const g = typeof window === "undefined" ? undefined : window;`,
				`if (g && !g.${BEACON_GLOBAL}) g.${BEACON_GLOBAL} = pageviewBeacon(${JSON.stringify(options)});`,
			];
	return [
		...start,
		`export const plovent = undefined;`,
		`export { release } from ${JSON.stringify(RELEASE_ID)};`,
		"",
	].join("\n");
}

/** Each extension: the setting that turns it on, and where `@plovent/browser` keeps it. */
const EXTENSIONS = [
	// Reads the chunk ids and release the build put in `_ploventChunkIds` and
	// `_ploventReleaseId` (chunk-ids.ts).
	{ setting: "errors", make: "errors", from: "@plovent/browser/errors" },
	// Starts from the page's bootstrap (`bootstrapModule`), so nothing flickers.
	{ setting: "flags", make: "flags", from: "@plovent/browser/flags" },
	// Its entry loads only where the project records sessions, its recorder once a session is.
	{ setting: "replay", make: "sessionReplay", from: "@plovent/browser/on-demand" },
	// What captures loads once the deployment's remote config lets it.
	{ setting: "autocapture", make: "autocapture", from: "@plovent/browser/autocapture" },
	// The collector loads only where the deployment records heatmaps.
	{ setting: "heatmaps", make: "heatmaps", from: "@plovent/browser/heatmaps" },
	// The detector loads only where the deployment captures dead clicks.
	{ setting: "deadClicks", make: "deadClicks", from: "@plovent/browser/dead-clicks" },
	// The visitor's ids on the page's own requests, which `@plovent/worker` sets on the Worker's spans.
	{ setting: "tracing", make: "tracingHeaders", from: "@plovent/browser/tracing" },
	// The visitor in a first-party cookie, which the site's server reads on a page's first request.
	{ setting: "cookie", make: "identityCookie", from: "@plovent/browser/cookie" },
	// The site's tools for agents, where the browser has WebMCP: nothing registered elsewhere.
	{ setting: "tools", make: "siteTools", from: "@plovent/browser/tools" },
] as const;

/**
 * The extensions the client installs, for each setting that is not `false`:
 * each one's import, and the expression that makes it, with the setting's
 * options where it is an object.
 */
export function clientExtensions(config: ClientConfig): { imports: string[]; installs: string[] } {
	const imports: string[] = [];
	const installs: string[] = [];
	for (const { setting, make, from } of EXTENSIONS) {
		const value = config[setting];
		// Off where set so, and the tools where not set at all: they are asked for.
		if (value === false || value === undefined) continue;
		const options = JSON.stringify(typeof value === "object" ? value : {});
		// The cookie's reader too: a first visit to another of the site's subdomains starts as its visitor.
		const names = setting === "cookie" ? `${make}, readIdentityCookie` : make;
		imports.push(`import { ${names} } from ${JSON.stringify(from)};`);
		installs.push(
			setting === "flags"
				? `${make}({ ...${options}, bootstrap: g.${BOOTSTRAP_GLOBAL} })`
				: `${make}(${options})`,
		);
	}
	// The site's destinations, imported at the visitor's first exposure: their own chunk.
	if (config.exposures) {
		imports.push(`import { exposures } from "@plovent/browser/exposures";`);
		installs.push(`exposures({ load: () => import(${JSON.stringify(config.exposures)}) })`);
	}
	return { imports, installs };
}

/**
 * The site's module of exposure destinations, as the client's import names
 * it: one from the project's root (`/src/…`) as given, which Vite resolves
 * from the root; one relative to the root (`./src/…`, or `src/…` where the
 * root has that file) made absolute, since the client module, a virtual
 * one, has no directory of its own to resolve it from; else a package's.
 */
export function exposuresModule(module: string, root: string): string {
	if (module.startsWith("/")) return module;
	const file = resolvePath(root, module);
	return module.startsWith(".") || existsSync(file) ? file : module;
}

/** The deployment's own privacy notice for the project, as a page a banner can link to. */
export const noticeUrl = (host: string, projectToken: string): string =>
	`${host}/v0/privacy/notice?token=${encodeURIComponent(projectToken)}&format=html`;

/** The banner's options: the site's privacy page, else the deployment's notice. */
export const bannerOptions = (
	config: Pick<ClientConfig, "host" | "projectToken">,
	banner: BannerOptions,
) => ({
	...banner,
	privacyUrl: banner.privacyUrl ?? noticeUrl(config.host, config.projectToken),
});

/** The browser's: one client per page, started unless something started it already. */
export function browserClientModule(config: ClientConfig): string {
	// In `vite dev` nothing is sent, and no one is asked.
	const consent = config.quiet ? false : config.consent;
	const options: Record<string, unknown> = {
		projectToken: config.projectToken,
		...(config.firstParty ? {} : { apiHost: `${config.host}/posthog` }),
		...(consent ? { consent: consent.ask } : {}),
		...(config.quiet ? { optOutByDefault: true } : {}),
		...config.options,
	};
	const { imports, installs } = clientExtensions(config);
	// The visitor a server rendered the page for, else the one the identity cookie names, which
	// another of the site's subdomains may have set: either taken on a first visit only, and read
	// only once the visitor may be kept on the device.
	const bootstrap =
		config.cookie === false
			? `() => b`
			: `() => (b && b.distinctId ? b : readIdentityCookie(g.document?.cookie, ${JSON.stringify(config.projectToken)}))`;
	const banner =
		consent && consent.banner !== false ? bannerOptions(config, consent.banner) : undefined;
	return [
		`import { createPostHog${banner ? ", consentBanner" : ""} } from "@plovent/browser";`,
		...imports,
		`export { release } from ${JSON.stringify(RELEASE_ID)};`,
		`const g = typeof window === "undefined" ? undefined : window;`,
		`const b = g && g.${BOOTSTRAP_GLOBAL};`,
		// Unless the app names its own. What the page's server decided of consent, the client starts with.
		`const started = g && (g.${CLIENT_GLOBAL} ??= createPostHog({ bootstrap: ${bootstrap},${consent ? " consentRequired: b && b.consent ? b.consent.required : undefined," : ""}${config.firstParty ? ` apiHost: g.location.origin + ${JSON.stringify(config.firstParty)},` : ""} ...${JSON.stringify(options)}, extensions: [${installs.join(", ")}] }));`,
		`export const plovent = started;`,
		// The site's own event, as the beacon's `capture` reads: the client's, once it has started.
		`export function capture(event, properties) { if (started) Promise.resolve(started).then((client) => client.capture(event, properties)).catch(() => {}); }`,
		// The banner, loaded only where a visitor must be asked, or opens their choices.
		...(banner
			? [
					`if (started) Promise.resolve(started).then((client) => consentBanner(client, ${JSON.stringify(banner)})).catch(() => {});`,
				]
			: []),
		"",
	].join("\n");
}

/**
 * `virtual:plovent/consent`: the banner and the plugin's options for it, in a
 * browser; in a server, the options alone, and nothing to define.
 */
export function consentModule(config: ClientConfig | null, browser: boolean): string {
	const consent = config?.consent;
	const options =
		config && consent && consent.banner !== false ? bannerOptions(config, consent.banner) : {};
	const lines = [`export const options = ${JSON.stringify(options)};`];
	if (browser) {
		lines.unshift(
			`export { CONSENT_ELEMENT, CONSENT_OPEN_ATTRIBUTE, defineConsentElement, mountConsent, openConsent } from "@plovent/browser/consent";`,
		);
	} else {
		lines.push(
			`export const CONSENT_ELEMENT = "plovent-consent";`,
			`export const CONSENT_OPEN_ATTRIBUTE = "data-plovent-consent-open";`,
			`export function defineConsentElement() { return undefined; }`,
			`export function mountConsent() { return undefined; }`,
			`export function openConsent() { return undefined; }`,
		);
	}
	return `${lines.join("\n")}\n`;
}

/**
 * `virtual:plovent/privacy`: the deployment's privacy notice for the project,
 * by its public token: where it is, and `privacyNotice()` to fetch it, on a
 * server rendering a page or building it, or in the browser. It throws where
 * the notice cannot be had, saying why, unless asked `{ required: false }`,
 * which answers null and warns. On a server with `binding`, a service
 * binding's name, it asks through that binding (`env[binding]`, from
 * `cloudflare:workers`), as a Worker on the deployment's own zone must;
 * building, where there is none, over the internet.
 */
export function privacyModule(target: {
	host?: string;
	projectToken?: string;
	/** The site's server's service binding to the deployment, for a server's module only. */
	binding?: string;
}): string {
	const known =
		target.host && target.projectToken
			? { host: target.host, projectToken: target.projectToken }
			: null;
	const lines = [
		`import { fetchPrivacyNotice, noticeHtml, privacyNoticeUrl } from "@plovent/browser/privacy";`,
		`export { noticeHtml };`,
		`const target = ${JSON.stringify(known)};`,
		`export const privacyUrl = target ? privacyNoticeUrl(target) : undefined;`,
	];
	if (target.binding) {
		lines.push(
			`const binding = ${JSON.stringify(target.binding)};`,
			// The binding's fetch, which in local development, with no deployment running beside the
			// site, asks over the internet instead (`@plovent/worker`'s `bindingFetch`).
			`async function bound() {`,
			`\ttry {`,
			`\t\treturn await (await import("@plovent/worker")).bindingFetch(binding);`,
			`\t} catch {}`,
			`\treturn undefined;`,
			`}`,
		);
	} else {
		lines.push(`const bound = async () => undefined;`);
	}
	lines.push(
		`export async function privacyNotice(asked = {}) {`,
		`\tconst { format = "json", required = true } = typeof asked === "string" ? { format: asked } : asked;`,
		`\ttry {`,
		`\t\tif (!target) throw new Error("no privacy notice to fetch: set PLOVENT_HOST and PLOVENT_PROJECT_TOKEN");`,
		`\t\tconst fetch = await bound();`,
		`\t\treturn await fetchPrivacyNotice({ ...target, format, ...(fetch ? { fetch } : {}) });`,
		`\t} catch (error) {`,
		`\t\tconst message = "Plovent: the privacy notice could not be had: " + (error && error.message ? error.message : String(error));`,
		`\t\tif (required) throw new Error(message, { cause: error });`,
		`\t\tconsole.warn(message);`,
		`\t\treturn null;`,
		`\t}`,
		`}`,
		"",
	);
	return lines.join("\n");
}

/**
 * `bootstrapScript(value)`: a script's text that leaves `value` where the
 * client reads it, for a server to put in the page's head. Safe to inline:
 * `<`, U+2028 and U+2029 are escaped, so nothing in it ends the script.
 */
export function bootstrapModule(): string {
	return [
		`export const BOOTSTRAP_GLOBAL = ${JSON.stringify(BOOTSTRAP_GLOBAL)};`,
		`export function bootstrapScript(value) {`,
		`\tconst json = JSON.stringify(value ?? null).replace(/</g, "\\\\u003c").replace(/\\u2028/g, "\\\\u2028").replace(/\\u2029/g, "\\\\u2029");`,
		`\treturn ${JSON.stringify(`window.${BOOTSTRAP_GLOBAL}=`)} + json + ";";`,
		`}`,
		"",
	].join("\n");
}

/** What the site's server is configured with: `@plovent/worker`'s options, from the build's. */
export interface ServerConfig {
	projectToken: string;
	host?: string;
	release?: { name?: string; version?: string; commit?: string };
	/** This build's own id, new each build: the variant cache's keys carry it, so no deploy is served a page kept by the one before. */
	buildId?: string;
	bootstrap?:
		| boolean
		| {
				timeoutMs?: number;
				flagKeys?: string[];
				cache?: "private" | "keep";
				firstVisit?: boolean;
				variantCache?: boolean;
		  };
	serverTiming?: boolean;
	/** The site's service binding to the deployment, by name: asked through it, not the internet. */
	binding?: string;
	/** Consent as the site's browser library handles it: where it asks, or `false`. */
	consent?: false | { ask: "auto" | "required" | "none" };
	/** Where the site serves capture: `@plovent/worker`'s `firstParty`. */
	firstParty?: boolean | { path?: string };
	/** Page views recorded by the site's server: from each page's beacon, or as each page is served. */
	pageviews?: "beacon" | "requests";
	/** Campaign links followed on the site's own address: `@plovent/worker`'s `links`. */
	links?: boolean | { path?: string; former?: string[] };
	/** Each page served counted at the deployment: `@plovent/worker`'s `servedPages`. */
	servedPages?: boolean;
	/** What search crawlers were answered, and pages not found: `@plovent/worker`'s `crawls`. */
	crawls?: boolean;
}

/** What `virtual:plovent/server` gives a server's build besides its configuration: its slots. */
export interface ServerSlots {
	/**
	 * The live variants of each slot, by slot, as the build had them from the
	 * deployment: what its prerendered pages render each slot's fragments with.
	 */
	readonly prerender: Readonly<Record<string, readonly unknown[]>> | null;
	/** Whether the build writes the Worker's slot data (`plovent/slots.js`), which `slotData()` imports. */
	readonly data: boolean;
}

/**
 * `virtual:plovent/server`: the default export is the server's configuration
 * for `@plovent/worker` (the project's public token, the deployment's origin,
 * the release, and the server options), or null where the server does
 * nothing: capture or the server off, or no token or host. `prerenderSlots`
 * is the live slot variants a prerendered page renders fragments of, and
 * `slotData()` the Worker's slot data (`SlotManifest`), the route map and
 * the prerendered pages' fragments, or null where the build has none.
 */
export function serverModule(
	config: ServerConfig | null,
	slots: ServerSlots = { prerender: null, data: false },
): string {
	const data = slots.data
		? `() => import(${JSON.stringify(SLOT_DATA_ID)}).then((module) => module.default, () => null)`
		: "async () => null";
	return [
		`export default ${JSON.stringify(config)};`,
		`export const prerenderSlots = ${JSON.stringify(slots.prerender)};`,
		`export const slotData = ${data};`,
		"",
	].join("\n");
}
