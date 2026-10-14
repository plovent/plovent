/** The modules the plugin serves, as code: what each environment gets. */

import { runInNewContext } from "node:vm";
import { describe, expect, it } from "vitest";
import {
	bootstrapModule,
	browserClientModule,
	type ClientConfig,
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
};

/** A module's code run as a classic script: its imports and exports taken out. */
async function run(code: string, globals: Record<string, unknown>) {
	const body = code
		.replace(/^import .*$/gmu, "")
		.replace(/^export \{[^}]*\} from .*$/gmu, "")
		.replace(/^export const (\w+) =/gmu, "exports.$1 =")
		.replace(/^export function (\w+)/gmu, "exports.$1 = function $1");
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
};

describe("the browser's client module", () => {
	it("starts @plovent/browser against the deployment's PostHog prefix, once per page", async () => {
		const code = browserClientModule(CONFIG);
		expect(code).toContain('import { createPostHog } from "@plovent/browser";');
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
				projectToken: "phc_x",
				apiHost: "https://plovent.example.com/posthog",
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

	it("installs errors, flags and replay from their own entries, each unless its setting is false", () => {
		const code = browserClientModule(CONFIG);
		expect(code).toContain('import { errors } from "@plovent/browser/errors";');
		expect(code).toContain('import { flags } from "@plovent/browser/flags";');
		expect(code).toContain('import { sessionReplay } from "@plovent/browser/replay";');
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
		expect(calls[0]).toMatchObject({
			bootstrap,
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
		expect(calls[0]?.bootstrap).toEqual({ distinctId: "from-cookie", isIdentified: true });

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
		expect(calls[0]?.bootstrap).toEqual({ distinctId: "rendered" });
		calls.length = 0;
		await run(browserClientModule({ ...CONFIG, cookie: false }), {
			window: { document: { cookie: "plovent_phc_x=%7B%7D" } },
			createPostHog: (options: Record<string, unknown>) => calls.push(options),
			...EXTENSIONS,
		});
		expect(calls[0]?.bootstrap).toBeUndefined();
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
		expect(calls[0]?.bootstrap).toEqual({ distinctId: "chosen" });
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

describe("the server's modules", () => {
	it("import nothing of the browser library", () => {
		expect(serverClientModule()).not.toContain("@plovent/browser");
		expect(serverClientModule()).toContain("export const plovent = undefined;");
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
		const { default: read } = (await run(
			serverModule(config).replace("export default", "exports.default ="),
			{},
		)) as {
			default: unknown;
		};
		expect(read).toEqual(config);
		expect(serverModule(null)).toBe("export default null;\n");
	});
});
