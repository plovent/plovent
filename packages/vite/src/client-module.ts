/**
 * The virtual modules the plugin serves.
 *
 * - `virtual:plovent/client` starts plovent's own browser library,
 *   `@plovent/browser`, against the deployment, once per page, and is empty
 *   on a server, so it can be imported from code that runs on both. It
 *   exports `plovent`, the client's promise in a browser and undefined
 *   elsewhere, and `release`.
 * - `virtual:plovent/release` is the build's release, wherever it runs.
 * - `virtual:plovent/bootstrap` is for a server rendering a page: what it
 *   evaluated for the request (flags, the person's id) written into the page
 *   as a script, which the client reads as it starts, so nothing flickers.
 *
 * The client is kept small for a content site: the library's core and its web
 * context, with event delivery loaded on the first event. Errors, flags,
 * replay, autocapture, heatmaps and dead clicks are `@plovent/browser`
 * extensions, each installed unless its setting is `false`
 * (`clientExtensions`); what each does beyond a small entry loads only once
 * it is on (replay's recorder once a session is recorded, autocapture's once
 * the deployment lets it, heatmaps' and dead clicks' where it records them).
 */

export const CLIENT_ID = "virtual:plovent/client";
export const RELEASE_ID = "virtual:plovent/release";
export const BOOTSTRAP_ID = "virtual:plovent/bootstrap";
export const SERVER_ID = "virtual:plovent/server";

/** Where a server-rendered page leaves its bootstrap for the client. */
export const BOOTSTRAP_GLOBAL = "__PLOVENT_BOOTSTRAP__";
/** Where the page keeps its one client, however many bundles import the module. */
export const CLIENT_GLOBAL = "__plovent";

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
}

export function releaseModule(release: PublicRelease | undefined): string {
	return `export const release = ${JSON.stringify(release ?? null)};\n`;
}

/** The server's: nothing starts, and nothing of the browser library is imported. */
export function serverClientModule(): string {
	return `export const plovent = undefined;\nexport { release } from ${JSON.stringify(RELEASE_ID)};\n`;
}

/** Where capture cannot start: the module is there, and starts nothing. */
export function inertClientModule(): string {
	return serverClientModule();
}

/** Each extension: the setting that turns it on, and where `@plovent/browser` keeps it. */
const EXTENSIONS = [
	// Reads the chunk ids and release the build put in `_ploventChunkIds` and
	// `_ploventReleaseId` (chunk-ids.ts).
	{ setting: "errors", make: "errors", from: "@plovent/browser/errors" },
	// Starts from the page's bootstrap (`bootstrapModule`), so nothing flickers.
	{ setting: "flags", make: "flags", from: "@plovent/browser/flags" },
	// Its recorder loads lazily, once a session is recorded.
	{ setting: "replay", make: "sessionReplay", from: "@plovent/browser/replay" },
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
		if (value === false) continue;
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
	return { imports, installs };
}

/** The browser's: one client per page, started unless something started it already. */
export function browserClientModule(config: ClientConfig): string {
	const options: Record<string, unknown> = {
		projectToken: config.projectToken,
		apiHost: `${config.host}/posthog`,
		...(config.quiet ? { optOutByDefault: true } : {}),
		...config.options,
	};
	const { imports, installs } = clientExtensions(config);
	// The visitor a server rendered the page for, else the one the identity cookie names, which
	// another of the site's subdomains may have set: either taken on a first visit only.
	const bootstrap =
		config.cookie === false
			? `g.${BOOTSTRAP_GLOBAL}`
			: `g.${BOOTSTRAP_GLOBAL} ?? readIdentityCookie(g.document?.cookie, ${JSON.stringify(config.projectToken)})`;
	return [
		`import { createPostHog } from "@plovent/browser";`,
		...imports,
		`export { release } from ${JSON.stringify(RELEASE_ID)};`,
		`const g = typeof window === "undefined" ? undefined : window;`,
		// Unless the app names its own.
		`export const plovent = g && (g.${CLIENT_GLOBAL} ??= createPostHog({ bootstrap: ${bootstrap}, ...${JSON.stringify(options)}, extensions: [${installs.join(", ")}] }));`,
		"",
	].join("\n");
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
	bootstrap?: boolean | { timeoutMs?: number; flagKeys?: string[] };
	serverTiming?: boolean;
}

/**
 * `virtual:plovent/server`: the default export is the server's configuration
 * for `@plovent/worker` (the project's public token, the deployment's origin,
 * the release, and the server options), or null where the server does
 * nothing: capture or the server off, or no token or host.
 */
export function serverModule(config: ServerConfig | null): string {
	return `export default ${JSON.stringify(config)};\n`;
}
