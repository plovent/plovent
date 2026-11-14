/**
 * A returning visitor's page, rendered with their flags, end to end against
 * Plovent's own router: the first visit's `@plovent/browser` keeps the
 * visitor in its identity cookie; on the next page, the site's server
 * (`@plovent/worker`) reads the cookie from the request, asks `/flags` for
 * that visitor, and writes them into the page; and the page's client starts
 * with them, asking `/flags` nothing: no flicker. Writing the script into a
 * streamed page is `HTMLRewriter`'s, in workerd: packages/worker/test.
 */

import { runInNewContext } from "node:vm";
import { describe, expect, it } from "vitest";
import { MemorySink, NoopMeter } from "../packages/adapters/src/index.ts";
import { handleRequest } from "../packages/edge/src/index.ts";
import { type FlagsPort, MemoryFlagStore } from "../packages/flags/src/index.ts";
import type { IngestDeps } from "../packages/ingest/src/index.ts";
import { MemoryPersonObjects, PersonLayer } from "../packages/person/src/portable.ts";
import {
	bootstrapFor,
	firstVisitCookie,
	firstVisitor,
	visitorOf,
} from "../packages/worker/src/index.ts";

const TOKEN = "phc_plovent_worker_bootstrap";
const PROJECT = "test";
const HOST = "https://plovent.example.test";
const SITE = "https://shop.example.test";
const BROWSER_AGENT =
	"Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/141.0.0.0 Safari/537.36";

/** The browser library, imported where the page runs, by a path this directory's typecheck does not follow. */
interface FeatureFlags {
	readonly hasLoadedFlags: boolean;
	getFeatureFlagValue(key: string, options?: { sendEvent?: boolean }): unknown;
}
interface IdentityCookie {
	read(): { distinctId: string; isIdentified: boolean } | undefined;
}
interface BrowserClient {
	readonly distinctId: string;
	getExtension(name: string): (FeatureFlags & IdentityCookie) | undefined;
	shutdown(timeoutMs?: number): Promise<void>;
}
const BROWSER = "../packages/browser/src";
const library = async () => {
	const core = (await import(/* @vite-ignore */ `${BROWSER}/core.ts`)) as {
		createPostHog: (options: Record<string, unknown>) => Promise<BrowserClient>;
	};
	const { flags } = (await import(/* @vite-ignore */ `${BROWSER}/flags/index.ts`)) as {
		flags: (options?: Record<string, unknown>) => unknown;
	};
	const { identityCookie } = (await import(/* @vite-ignore */ `${BROWSER}/cookie/index.ts`)) as {
		identityCookie: (options?: Record<string, unknown>) => unknown;
	};
	return { ...core, flags, identityCookie };
};

/** A browser's storage and cookie jar for the site, kept from one page to the next. */
class Browser {
	readonly storage = new Map<string, string>();
	private readonly _cookies = new Map<string, string>();
	readonly localStorage = {
		getItem: (key: string) => this.storage.get(key) ?? null,
		setItem: (key: string, value: string) => void this.storage.set(key, value),
		removeItem: (key: string) => void this.storage.delete(key),
	};
	readonly jar = {
		get cookie(): string {
			return [...browser()._cookies].map(([name, value]) => `${name}=${value}`).join("; ");
		},
		set cookie(line: string) {
			const [pair = ""] = line.split(";");
			const index = pair.indexOf("=");
			const expired = /expires=Thu, 01 Jan 1970/.test(line);
			if (expired) browser()._cookies.delete(pair.slice(0, index));
			else browser()._cookies.set(pair.slice(0, index), pair.slice(index + 1));
		},
	};
}
let current: Browser;
const browser = () => current;

async function deployment() {
	const store = new MemoryFlagStore();
	await store.create(
		"new-checkout",
		{
			filters: {
				version: 2,
				return_type: "string",
				default_value: null,
				rules: [
					{ rule_type: "targeted_release", targeting: { properties: [] }, value: "one-page" },
				],
			},
		},
		"admin",
		Date.now(),
	);
	const port: FlagsPort = {
		definitions: async (at) => {
			const listed = await store.list();
			return {
				flags: listed.flags,
				cohorts: listed.cohorts,
				groupTypes: listed.groupTypes,
				tallies: listed.tallies,
				tallyZone: listed.tallyZone,
				surveys: [],
				surveysOptIn: false,
				revision: listed.revision,
				read_at: at,
			};
		},
		person: async () => null,
		timezone: "UTC",
		geoip: {},
	};
	const objects = new MemoryPersonObjects({ overrides: () => {}, persons: () => {} });
	const deps: IngestDeps = {
		tenants: {
			byToken: async (asked) =>
				asked === TOKEN ? { project_id: PROJECT, enabled: true, quota: null } : null,
		},
		people: new PersonLayer({ objects: objects.get }),
		sink: new MemorySink(),
		meter: new NoopMeter(),
		clock: { now: () => Date.now() },
	};
	const asked: string[] = [];
	const fetch = async (input: RequestInfo | URL, init: RequestInit = {}) => {
		const request = new Request(String(input), init);
		if (!request.headers.has("user-agent")) request.headers.set("user-agent", BROWSER_AGENT);
		asked.push(`${request.method} ${new URL(request.url).pathname}`);
		return handleRequest(request, { deps, flags: () => port });
	};
	return { fetch, asked };
}

describe("a returning visitor's page, rendered with their flags", () => {
	it("starts with them, asking /flags nothing", async () => {
		const deployed = await deployment();
		const { createPostHog, flags, identityCookie } = await library();
		current = new Browser();
		const page = (more: Record<string, unknown> = {}) =>
			createPostHog({
				projectToken: TOKEN,
				apiHost: `${HOST}/posthog`,
				fetch: deployed.fetch,
				navigator: false,
				storage: current.localStorage,
				capturePageview: false,
				remoteConfigLoader: false,
				analytics: false,
				...more,
			});

		// The first visit: the client keeps the visitor in its identity cookie.
		const first = await page({
			extensions: [
				identityCookie({ jar: current.jar, hostname: "shop.example.test", secure: true }),
			],
		});
		const visitor = first.distinctId;
		expect(first.getExtension("identityCookie")?.read()).toMatchObject({
			distinctId: visitor,
			isIdentified: false,
		});
		await first.shutdown();

		// The next page's request carries the cookie: the site's server knows the visitor, and
		// asks for their flags as it renders.
		const request = new Request(`${SITE}/checkout`, {
			headers: { accept: "text/html", cookie: current.jar.cookie },
		});
		const known = visitorOf(request, TOKEN);
		expect(known).toMatchObject({ distinctId: visitor, source: "cookie" });
		const script = await bootstrapFor(known, {
			projectToken: TOKEN,
			host: HOST,
			fetch: deployed.fetch,
		});
		expect(deployed.asked).toContain("POST /posthog/flags/");

		// The page runs the script, then starts its client: the flags are there before it asks.
		const window: Record<string, unknown> = {};
		runInNewContext(script ?? "", { window });
		const bootstrap = window.__PLOVENT_BOOTSTRAP__ as Record<string, unknown>;
		deployed.asked.length = 0;
		const second = await page({ bootstrap, extensions: [flags({ bootstrap })] });
		expect(second.distinctId).toBe(visitor);
		const flagsExtension = second.getExtension("featureFlags");
		expect(flagsExtension?.hasLoadedFlags).toBe(true);
		expect(flagsExtension?.getFeatureFlagValue("new-checkout", { sendEvent: false })).toBe(
			"one-page",
		);
		expect(deployed.asked).not.toContain("POST /posthog/flags/");
		await second.shutdown();
	});

	it("is rendered with them for a first visit made at the edge, whose visitor the browser takes up", async () => {
		const deployed = await deployment();
		const { createPostHog, flags, identityCookie } = await library();
		current = new Browser();
		// The site's server makes the visitor, decides their flags, and sets the identity cookie
		// with the page (`handle`, where they may be kept).
		const made = firstVisitor();
		const script = await bootstrapFor(made, {
			projectToken: TOKEN,
			host: HOST,
			fetch: deployed.fetch,
		});
		current.jar.cookie = firstVisitCookie(made, TOKEN, `${SITE}/landing`);
		const window: Record<string, unknown> = {};
		runInNewContext(script ?? "", { window });
		const bootstrap = window.__PLOVENT_BOOTSTRAP__ as Record<string, unknown>;
		expect(bootstrap.distinctId).toBe(made.distinctId);
		deployed.asked.length = 0;
		// The page's client starts as that visitor, with the flags its page was written with.
		const page = await createPostHog({
			projectToken: TOKEN,
			apiHost: `${HOST}/posthog`,
			fetch: deployed.fetch,
			navigator: false,
			storage: current.localStorage,
			capturePageview: false,
			remoteConfigLoader: false,
			analytics: false,
			bootstrap,
			extensions: [
				flags({ bootstrap }),
				identityCookie({ jar: current.jar, hostname: "shop.example.test", secure: true }),
			],
		});
		expect(page.distinctId).toBe(made.distinctId);
		expect(
			page.getExtension("featureFlags")?.getFeatureFlagValue("new-checkout", { sendEvent: false }),
		).toBe("one-page");
		expect(deployed.asked).not.toContain("POST /posthog/flags/");
		await page.shutdown();
		// The next page's server knows them by the cookie the client now keeps.
		const next = new Request(`${SITE}/pricing`, {
			headers: { accept: "text/html", cookie: current.jar.cookie },
		});
		expect(visitorOf(next, TOKEN)).toMatchObject({ distinctId: made.distinctId, source: "cookie" });
	});

	it("is rendered without them for a first visit, which the browser then asks for", async () => {
		const deployed = await deployment();
		const request = new Request(`${SITE}/checkout`, { headers: { accept: "text/html" } });
		const known = visitorOf(request, TOKEN);
		expect(known).toBeUndefined();
		expect(
			await bootstrapFor(known, { projectToken: TOKEN, host: HOST, fetch: deployed.fetch }),
		).toBeUndefined();
		expect(deployed.asked).toEqual([]);
	});
});
