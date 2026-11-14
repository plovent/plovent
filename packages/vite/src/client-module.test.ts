/** The modules the plugin serves, as code: what each environment gets. */

import { runInNewContext } from "node:vm";
import { describe, expect, it } from "vitest";
import {
	BEACON_GLOBAL,
	beaconClientModule,
	bootstrapModule,
	browserClientModule,
	type ClientConfig,
	consentModule,
	privacyModule,
	releaseModule,
	serverClientModule,
	serverModule,
} from "./client-module.ts";

const CONFIG: ClientConfig = {
	projectToken: "phc_x",
	host: "https://plovent.example.com",
	quiet: false,
	options: {},
	errors: true,
	flags: true,
	replay: true,
	autocapture: true,
	heatmaps: true,
	deadClicks: true,
	tracing: true,
	cookie: true,
	consent: { ask: "auto", banner: {} },
};
const NOTICE = "https://plovent.example.com/v0/privacy/notice?token=phc_x&format=html";

/** A module's code run as a classic script: its imports and exports taken out. */
async function run(code: string, globals: Record<string, unknown>) {
	const body = code
		.replace(/^import .*$/gmu, "")
		.replace(/^export \{[^}]*\} from .*$/gmu, "")
		.replace(/^export \{[^}]*\};$/gmu, "")
		.replace(/^export const (\w+) =/gmu, "exports.$1 =")
		.replace(/^export function (\w+)/gmu, "exports.$1 = function $1")
		.replace(/^export async function (\w+)/gmu, "exports.$1 = async function $1");
	const exports: Record<string, unknown> = {};
	runInNewContext(body, { ...globals, exports });
	return exports;
}

/** Stand-ins for the extensions' factories: each records what it was made with. */
const EXTENSIONS = {
	errors: (options: unknown) => ({ name: "errors", options }),
	flags: (options: unknown) => ({ name: "flags", options }),
	sessionReplay: (options: unknown) => ({ name: "replay", options }),
	autocapture: (options: unknown) => ({ name: "autocapture", options }),
	heatmaps: (options: unknown) => ({ name: "heatmaps", options }),
	deadClicks: (options: unknown) => ({ name: "deadClicks", options }),
	tracingHeaders: (options: unknown) => ({ name: "tracing", options }),
	identityCookie: (options: unknown) => ({ name: "cookie", options }),
	readIdentityCookie: (cookies: string | undefined, token: string) =>
		cookies?.includes(`plovent_${token}=`)
			? { distinctId: "from-cookie", isIdentified: true }
			: undefined,
	consentBanner: () => ({ dispose() {} }),
};

/** The visitor the client starts as: its bootstrap is read only once it may keep one. */
const bootstrapOf = (options: Record<string, unknown> | undefined) =>
	typeof options?.bootstrap === "function"
		? (options.bootstrap as () => unknown)()
		: options?.bootstrap;

describe("the browser's client module", () => {
	it("starts @plovent/browser against the deployment's PostHog prefix, once per page", async () => {
		const code = browserClientModule(CONFIG);
		expect(code).toContain('import { createPostHog, consentBanner } from "@plovent/browser";');
		const calls: unknown[] = [];
		const window: Record<string, unknown> = {};
		const createPostHog = (options: unknown) => {
			calls.push(options);
			return Promise.resolve({ started: true });
		};
		const first = await run(code, { window, createPostHog, ...EXTENSIONS });
		const second = await run(code, { window, createPostHog, ...EXTENSIONS });
		expect(calls).toEqual([
			{
				bootstrap: expect.any(Function),
				consentRequired: undefined,
				projectToken: "phc_x",
				apiHost: "https://plovent.example.com/posthog",
				consent: "auto",
				extensions: [
					{ name: "errors", options: {} },
					{ name: "flags", options: {} },
					{ name: "replay", options: {} },
					{ name: "autocapture", options: {} },
					{ name: "heatmaps", options: {} },
					{ name: "deadClicks", options: {} },
					{ name: "tracing", options: {} },
					{ name: "cookie", options: {} },
				],
			},
		]);
		expect(first.plovent).toBe(window.__plovent);
		expect(second.plovent).toBe(first.plovent);
	});

	it("sends the site's own event through the client, once it has started", async () => {
		const captured: unknown[] = [];
		const createPostHog = () =>
			Promise.resolve({
				capture: (event: string, properties: unknown) => captured.push([event, properties]),
			});
		const exports = await run(browserClientModule(CONFIG), {
			window: {},
			createPostHog,
			...EXTENSIONS,
		});
		(exports.capture as (event: string, properties?: unknown) => void)("signup", { plan: "pro" });
		await new Promise((resolve) => setTimeout(resolve, 0));
		expect(captured).toEqual([["signup", { plan: "pro" }]]);
	});

	it("sends to the page's own origin where the site's server serves capture, unless the app says", async () => {
		const sent = async (config: ClientConfig) => {
			const calls: Record<string, unknown>[] = [];
			const window = { location: { origin: "https://example.com" } };
			const createPostHog = (options: Record<string, unknown>) => {
				calls.push(options);
				return Promise.resolve({});
			};
			await run(browserClientModule(config), { window, createPostHog, ...EXTENSIONS });
			return calls[0]?.apiHost;
		};
		expect(await sent({ ...CONFIG, firstParty: "/_p" })).toBe("https://example.com/_p");
		expect(
			await sent({
				...CONFIG,
				firstParty: "/_p",
				options: { apiHost: "https://elsewhere.example" },
			}),
		).toBe("https://elsewhere.example");
	});

	it("installs errors, flags and replay from their own entries, each unless its setting is false", () => {
		const code = browserClientModule(CONFIG);
		expect(code).toContain('import { errors } from "@plovent/browser/errors";');
		expect(code).toContain('import { flags } from "@plovent/browser/flags";');
		// Replay's entry itself loads only where the project records sessions.
		expect(code).toContain('import { sessionReplay } from "@plovent/browser/on-demand";');
		expect(code).toContain('import { autocapture } from "@plovent/browser/autocapture";');
		expect(code).toContain('import { heatmaps } from "@plovent/browser/heatmaps";');
		expect(code).toContain('import { deadClicks } from "@plovent/browser/dead-clicks";');
		expect(code).toContain('import { tracingHeaders } from "@plovent/browser/tracing";');
		expect(code).toContain(
			'import { identityCookie, readIdentityCookie } from "@plovent/browser/cookie";',
		);
		const none = browserClientModule({
			...CONFIG,
			errors: false,
			flags: false,
			replay: false,
			autocapture: false,
			heatmaps: false,
			deadClicks: false,
			tracing: false,
			cookie: false,
		});
		expect(none).not.toContain("@plovent/browser/");
		expect(none).toContain("extensions: []");
		const errorsOnly = browserClientModule({
			...CONFIG,
			flags: false,
			replay: false,
			autocapture: false,
			heatmaps: false,
			deadClicks: false,
			tracing: false,
			cookie: false,
		});
		expect(errorsOnly).toContain("@plovent/browser/errors");
		expect(errorsOnly).not.toContain("@plovent/browser/flags");
		expect(errorsOnly).not.toContain("@plovent/browser/replay");
	});

	it("gives each extension its options, and flags and the client the page's bootstrap", async () => {
		const calls: Array<Record<string, unknown>> = [];
		const bootstrap = { distinctId: "visitor-1", featureFlags: { beta: true } };
		await run(
			browserClientModule({
				...CONFIG,
				errors: { capture: { consoleErrors: true } },
				flags: { refreshIntervalMs: 0 },
				replay: { maskAllText: true },
				autocapture: { captureCopiedText: true },
				heatmaps: { enabled: true },
				deadClicks: { mutationThresholdMs: 1000 },
				tracing: { hosts: ["api.example.com"] },
				cookie: { days: 30 },
			}),
			{
				window: { __PLOVENT_BOOTSTRAP__: bootstrap },
				createPostHog: (options: Record<string, unknown>) => calls.push(options),
				...EXTENSIONS,
			},
		);
		expect(bootstrapOf(calls[0])).toBe(bootstrap);
		expect(calls[0]).toMatchObject({
			extensions: [
				{ name: "errors", options: { capture: { consoleErrors: true } } },
				{ name: "flags", options: { refreshIntervalMs: 0, bootstrap } },
				{ name: "replay", options: { maskAllText: true } },
				{ name: "autocapture", options: { captureCopiedText: true } },
				{ name: "heatmaps", options: { enabled: true } },
				{ name: "deadClicks", options: { mutationThresholdMs: 1000 } },
				{ name: "tracing", options: { hosts: ["api.example.com"] } },
				{ name: "cookie", options: { days: 30 } },
			],
		});
	});

	it("starts a first visit to another of the site's subdomains as the visitor its cookie names", async () => {
		const calls: Array<Record<string, unknown>> = [];
		await run(browserClientModule(CONFIG), {
			window: { document: { cookie: "theme=dark; plovent_phc_x=%7B%7D" } },
			createPostHog: (options: Record<string, unknown>) => calls.push(options),
			...EXTENSIONS,
		});
		expect(bootstrapOf(calls[0])).toEqual({ distinctId: "from-cookie", isIdentified: true });

		// the server's bootstrap wins, and without the cookie extension the cookie is not read
		calls.length = 0;
		await run(browserClientModule(CONFIG), {
			window: {
				__PLOVENT_BOOTSTRAP__: { distinctId: "rendered" },
				document: { cookie: "plovent_phc_x=%7B%7D" },
			},
			createPostHog: (options: Record<string, unknown>) => calls.push(options),
			...EXTENSIONS,
		});
		expect(bootstrapOf(calls[0])).toEqual({ distinctId: "rendered" });
		calls.length = 0;
		await run(browserClientModule({ ...CONFIG, cookie: false }), {
			window: { document: { cookie: "plovent_phc_x=%7B%7D" } },
			createPostHog: (options: Record<string, unknown>) => calls.push(options),
			...EXTENSIONS,
		});
		expect(bootstrapOf(calls[0])).toBeUndefined();
	});

	it("lets the app's own bootstrap win over the page's", async () => {
		const calls: Array<Record<string, unknown>> = [];
		await run(
			browserClientModule({
				...CONFIG,
				options: { bootstrap: { distinctId: "chosen" } },
			}),
			{
				window: { __PLOVENT_BOOTSTRAP__: { distinctId: "page" } },
				createPostHog: (options: Record<string, unknown>) => calls.push(options),
				...EXTENSIONS,
			},
		);
		expect(bootstrapOf(calls[0])).toEqual({ distinctId: "chosen" });
	});

	it("starts opted out in `vite dev`, and takes the app's options last", async () => {
		const calls: Array<Record<string, unknown>> = [];
		await run(
			browserClientModule({
				...CONFIG,
				quiet: true,
				options: { personProfiles: "always", debug: true },
			}),
			{
				window: {},
				createPostHog: (options: Record<string, unknown>) => calls.push(options),
				...EXTENSIONS,
			},
		);
		expect(calls[0]).toMatchObject({
			optOutByDefault: true,
			personProfiles: "always",
			debug: true,
		});
		// No one is asked in `vite dev`, where nothing is sent.
		expect(calls[0]?.consent).toBeUndefined();
	});

	it("handles consent by default: asked where required, the page's decision first, the banner where asked", async () => {
		const calls: Array<Record<string, unknown>> = [];
		const banners: unknown[][] = [];
		const code = browserClientModule(CONFIG);
		await run(code, {
			window: { __PLOVENT_BOOTSTRAP__: { consent: { required: false, country: "US" } } },
			createPostHog: (options: Record<string, unknown>) => {
				calls.push(options);
				return Promise.resolve({ name: "client" });
			},
			...EXTENSIONS,
			consentBanner: (...args: unknown[]) => banners.push(args),
			Promise,
		});
		expect(calls[0]).toMatchObject({ consent: "auto", consentRequired: false });
		await new Promise((resolve) => setTimeout(resolve, 0));
		expect(banners).toEqual([[{ name: "client" }, { privacyUrl: NOTICE }]]);
		expect(code).toContain('import { createPostHog, consentBanner } from "@plovent/browser";');

		// The site's own privacy page, where it names one; no banner where it shows its own.
		expect(
			browserClientModule({
				...CONFIG,
				consent: { ask: "required", banner: { privacyUrl: "/privacy" } },
			}),
		).toContain('{"privacyUrl":"/privacy"}');
		const own = browserClientModule({ ...CONFIG, consent: { ask: "auto", banner: false } });
		expect(own).not.toContain("consentBanner");
		expect(own).toContain('"consent":"auto"');
		// And none of it where the app handles consent itself.
		const off = browserClientModule({ ...CONFIG, consent: false });
		expect(off).not.toContain("consent");
	});

	it("starts nothing where there is no window", async () => {
		const calls: unknown[] = [];
		const exports = await run(browserClientModule(CONFIG), {
			window: undefined,
			createPostHog: (options: unknown) => calls.push(options),
		});
		expect(exports.plovent).toBeUndefined();
		expect(calls).toEqual([]);
	});
});

describe("the page-view beacon's module", () => {
	it("starts the beacon once per page, at the site's own path, and gives no client", async () => {
		const started: unknown[] = [];
		const window: Record<string, unknown> = {};
		const code = beaconClientModule("/stats/v", false);
		expect(code).toContain('from "@plovent/browser/beacon"');
		expect(code).not.toMatch(/@plovent\/browser["/](?!beacon)/u);
		const globals = {
			window,
			pageviewBeacon: (options: unknown) => {
				started.push(options);
				return () => {};
			},
		};
		const exports = await run(code, globals);
		await run(code, globals);
		expect(exports.plovent).toBeUndefined();
		expect(started).toEqual([{ path: "/stats/v" }]);
		expect(typeof window[BEACON_GLOBAL]).toBe("function");
	});

	it("names the project where its token is known, for the deployment to record a static site's views by", async () => {
		const started: unknown[] = [];
		await run(beaconClientModule("/_p/v", false, "phc_site"), {
			window: {},
			pageviewBeacon: (options: unknown) => {
				started.push(options);
				return () => {};
			},
		});
		expect(started).toEqual([{ path: "/_p/v", token: "phc_site" }]);
	});

	it("gives the beacon's capture for the site's own events; one that sends nothing in `vite dev`", async () => {
		expect(beaconClientModule("/_p/v", false)).toContain(
			'export { capture } from "@plovent/browser/beacon";',
		);
		const quiet = await run(beaconClientModule("/_p/v", true), {});
		expect(typeof quiet.capture).toBe("function");
		expect(() => (quiet.capture as (event: string) => void)("signup")).not.toThrow();
	});

	it("starts nothing in `vite dev`, or where there is no window", async () => {
		expect(beaconClientModule("/_p/v", true)).not.toContain("pageviewBeacon");
		const started: unknown[] = [];
		await run(beaconClientModule("/_p/v", false), {
			window: undefined,
			pageviewBeacon: (options: unknown) => started.push(options),
		});
		expect(started).toEqual([]);
	});
});

describe("the server's modules", () => {
	it("import nothing of the browser library", () => {
		expect(serverClientModule()).not.toContain("@plovent/browser");
		expect(serverClientModule()).toContain("export const plovent = undefined;");
		// The site's own events go nowhere on a server, its calls harmless.
		expect(serverClientModule()).toContain("export function capture() {}");
	});

	it("give the release as JSON, or null", () => {
		expect(releaseModule({ name: "site", version: "1.0", commit: "abc" })).toBe(
			'export const release = {"name":"site","version":"1.0","commit":"abc"};\n',
		);
		expect(releaseModule(undefined)).toBe("export const release = null;\n");
	});
});

describe("the bootstrap a server writes into a page", () => {
	it("is a script that leaves the value for the client, safe to inline", async () => {
		const { bootstrapScript } = (await run(bootstrapModule(), {})) as {
			bootstrapScript: (value: unknown) => string;
		};
		const script = bootstrapScript({
			flags: { beta: true },
			note: "</script><script>alert(1)</script> ",
		});
		expect(script).not.toContain("</script>");
		expect(script).not.toContain(" ");
		const window: Record<string, unknown> = {};
		runInNewContext(script, { window });
		expect(window.__PLOVENT_BOOTSTRAP__).toEqual({
			flags: { beta: true },
			note: "</script><script>alert(1)</script> ",
		});
	});
});

describe("the server's configuration", () => {
	it("is what @plovent/worker takes, or null where the server does nothing", async () => {
		const config = {
			projectToken: "phc_x",
			host: "https://plovent.example.com",
			release: { name: "site", version: "1.0" },
			bootstrap: { timeoutMs: 300 },
		};
		const asScript = (code: string) =>
			code
				.replace("export default", "exports.default =")
				.replace(/export const (\w+) =/gu, "exports.$1 =");
		const {
			default: read,
			prerenderSlots,
			slotData,
		} = (await run(asScript(serverModule(config)), {})) as {
			default: unknown;
			prerenderSlots: unknown;
			slotData: () => Promise<unknown>;
		};
		expect(read).toEqual(config);
		// No slots unless the build has them.
		expect(prerenderSlots).toBeNull();
		expect(await slotData()).toBeNull();
		expect(serverModule(null)).toContain("export default null;\n");
	});
});

describe("the consent and privacy modules", () => {
	it("give a page the banner and its options in the browser, and nothing to define on a server", () => {
		const browser = consentModule(CONFIG, true);
		expect(browser).toContain('from "@plovent/browser/consent"');
		expect(browser).toContain(`export const options = {"privacyUrl":"${NOTICE}"};`);
		const server = consentModule(CONFIG, false);
		expect(server).not.toContain("@plovent/browser");
		expect(server).toContain("export function defineConsentElement() { return undefined; }");
		expect(consentModule(null, true)).toContain("export const options = {};");
	});

	it("fetch the project's privacy notice from the deployment, and say why not without one", async () => {
		const known = privacyModule({ host: "https://plovent.example.com", projectToken: "phc_x" });
		expect(known).toContain('from "@plovent/browser/privacy"');
		expect(known).toContain('{"host":"https://plovent.example.com","projectToken":"phc_x"}');
		const warned: unknown[] = [];
		const unknown = await run(privacyModule({}), {
			Promise,
			Error,
			String,
			console: { warn: (message: unknown) => warned.push(message) },
		});
		expect(unknown.privacyUrl).toBeUndefined();
		const ask = unknown.privacyNotice as (asked?: unknown) => Promise<unknown>;
		// Required unless said: a page never ships without its notice.
		await expect(ask()).rejects.toThrow(
			/Plovent: the privacy notice could not be had: no privacy notice to fetch/,
		);
		// Or none, said, for a page that shows its own fallback.
		await expect(ask({ required: false })).resolves.toBeNull();
		expect(String(warned[0])).toMatch(/no privacy notice to fetch/);
		// The format alone, as before.
		await expect(ask("markdown")).rejects.toThrow(/no privacy notice to fetch/);
	});

	it("asks through the site's service binding on its server, and only there", () => {
		const server = privacyModule({
			host: "https://plovent.example.com",
			projectToken: "phc_x",
			binding: "PLOVENT",
		});
		expect(server).toContain('const binding = "PLOVENT";');
		// Through `@plovent/worker`'s binding fetch, which asks over the internet where, in local
		// development, the deployment is not running beside the site.
		expect(server).toContain('(await import("@plovent/worker")).bindingFetch(binding)');
		const browser = privacyModule({ host: "https://plovent.example.com", projectToken: "phc_x" });
		expect(browser).not.toContain("@plovent/worker");
		expect(browser).not.toContain("binding");
	});
});
