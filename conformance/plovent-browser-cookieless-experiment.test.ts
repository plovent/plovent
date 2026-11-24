/**
 * @vitest-environment jsdom
 *
 * A running experiment and a cookieless visitor, end to end (API.md §5.46):
 * a page with `@plovent/browser`, `consent: "auto"`, flags and the identity
 * cookie, every request through Plovent's own router as a deployment with
 * `COOKIELESS` and the experiment's flag answers it, from a visitor in a
 * country that asks. The visitor is shown a variant while cookieless; their
 * yes moves nothing — in their browser at once, after the deployment answers
 * the new identity, and on the next page the site's server renders
 * (`@plovent/worker`). Where the experiment held them in its control, they
 * stay there, and their calls say so, which its results count as no one's.
 */

import { runInNewContext } from "node:vm";
import { afterEach, describe, expect, it } from "vitest";
import { MemorySink, NoopMeter } from "../packages/adapters/src/index.ts";
import {
	carryKeyFor,
	consentRuleOf,
	encodeCarryKey,
	MemoryCookielessStore,
} from "../packages/cookieless/src/portable.ts";
import { handleRequest } from "../packages/edge/src/index.ts";
import {
	type Definitions,
	type FlagsPort,
	localFeed,
	type StoredFlag,
} from "../packages/flags/src/portable.ts";
import type { IngestDeps } from "../packages/ingest/src/index.ts";
import { MemoryPersonObjects, PersonLayer } from "../packages/person/src/portable.ts";
import type { Event } from "../packages/schema/src/index.ts";
import {
	bootstrapFor,
	forgetConsentRequirements,
	settle,
	visitorOf,
} from "../packages/worker/src/index.ts";

const TOKEN = "phc_cookieless_experiment";
const PROJECT = "experiment";
const HOST = "https://ingest.example.test";
const SENTINEL = "$posthog_cookieless";

/** The experiment's flag: rule experiment 9, half control, half test. */
const CHECKOUT: StoredFlag = {
	id: 1,
	key: "checkout",
	name: "",
	active: true,
	deleted: false,
	version: 1,
	evaluation_runtime: "all",
	evaluation_contexts: [],
	created_at: 0,
	updated_at: 0,
	created_by: "admin",
	filters: {
		version: 2,
		return_type: "string",
		default_value: null,
		rules: [
			{
				id: "00000000-0000-4000-8000-000000000009",
				rule_type: "experiment",
				targeting: { properties: [] },
				experiment_id: 9,
				paused: false,
				rollout_percentage: 100,
				on_rollout_miss: "return_default",
				assignment_algorithm: "sha1_60_v1",
				seed: "checkout-e2e",
				variants: [
					{ key: "control", weight: 50, value: "standard" },
					{ key: "test", weight: 50, value: "compact" },
				],
			},
		],
	},
} as StoredFlag;

/** A deployment counting cookieless visitors, its experiment treating them as `mode` says. */
function deployment(mode: "control" | "visits", address: string) {
	const sink = new MemorySink();
	const objects = new MemoryPersonObjects({ overrides: () => {}, persons: () => {} });
	const deps: IngestDeps = {
		tenants: {
			byToken: async (asked) =>
				asked === TOKEN ? { project_id: PROJECT, enabled: true, quota: null } : null,
		},
		people: new PersonLayer({ objects: objects.get }),
		sink,
		meter: new NoopMeter(),
		clock: { now: () => Date.now() },
		// Where Cloudflare places the visitor: France, whose law asks, and where they are counted by
		// the day's hash of their address cut (API.md §5.46).
		geo: { country: "FR", region: null, city: null },
	};
	const cookieless = {
		store: new MemoryCookielessStore(),
		mode: async () => 2 as const,
		timezone: () => "UTC",
	};
	const port: FlagsPort = {
		definitions: async (now): Promise<Definitions> => ({
			flags: [CHECKOUT],
			cohorts: [],
			tallies: [],
			tallyZone: "UTC",
			surveys: [],
			surveysOptIn: false,
			groupTypes: {},
			cookielessExperiments: { "9": { mode, control: "control" } },
			revision: 1,
			read_at: now,
		}),
		person: async () => null,
		timezone: "UTC",
		// France, as Cloudflare places the visitor: its law asks, and keeps a visit's variant.
		geoip: { $geoip_country_code: "FR" },
	};
	const route = (request: Request) =>
		handleRequest(request, { deps, cookieless, flags: () => port });
	/** The page's requests, from a visitor in France at `address`. */
	const fetch = async (input: RequestInfo | URL, init: RequestInit = {}) => {
		const body = init.body as Blob | string | undefined | null;
		const bytes =
			body === undefined || body === null
				? undefined
				: typeof body === "string"
					? new TextEncoder().encode(body)
					: new Uint8Array(await body.arrayBuffer());
		const request = new Request(String(input), {
			method: init.method ?? "GET",
			headers: init.headers as Record<string, string>,
			...(bytes ? { body: bytes } : {}),
		});
		request.headers.set("cf-connecting-ip", address);
		request.headers.set("cf-ipcountry", "FR");
		request.headers.set("origin", "https://shop.example");
		// A person's browser: jsdom names itself in its own user agent, which `/flags` reads as
		// an automated browser's, and shows only the control.
		if (!request.headers.has("user-agent")) request.headers.set("user-agent", BROWSER_AGENT);
		return route(request);
	};
	/** The site's server's own requests: from its address, never the visitor's. */
	const server = async (input: RequestInfo | URL, init: RequestInit = {}) => {
		const request = new Request(input as string, init);
		request.headers.set("cf-connecting-ip", "2a06:98c0:3600::103");
		return route(request);
	};
	/**
	 * The site's server asking the project's local flags feed (`GET /v0/flags/local`,
	 * API.md §5.46), as the API gives it: the definitions `/flags` reads, and the
	 * project's carry key.
	 */
	const feed = async (input: RequestInfo | URL) => {
		const url = new URL(String(input));
		if (url.pathname !== "/v0/flags/local") return server(input);
		const body = localFeed(await port.definitions(Date.now()), {
			id: PROJECT,
			timezone: "UTC",
			weekStart: "sunday",
			carryKey: encodeCarryKey(await carryKeyFor(await cookieless.store.carryKey(), PROJECT)),
			consent: consentRuleOf(null, true),
		});
		return Response.json(JSON.parse(JSON.stringify(body)));
	};
	return { sink, fetch, server, feed };
}

const BROWSER_AGENT =
	"Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/141.0.0.0 Safari/537.36";

const page = globalThis as unknown as {
	document: { cookie: string };
	localStorage: { clear(): void };
	sessionStorage: { clear(): void };
};

interface Flags {
	getFeatureFlagValue(key: string): unknown;
}
interface Client {
	readonly distinctId: string;
	getConsent(): { mode: string };
	getRemoteConfig(): Promise<unknown>;
	getExtension(name: unknown): Flags | undefined;
	optIn(options?: Record<string, unknown>): void;
	capture(event: string): void;
	flush(): Promise<void>;
	shutdown(timeoutMs?: number): Promise<void>;
}
type Factory = (options?: Record<string, unknown>) => unknown;
const BROWSER = "../packages/browser/src";

async function visit(deployed: ReturnType<typeof deployment>) {
	const { createPostHog } = (await import(/* @vite-ignore */ `${BROWSER}/core.ts`)) as {
		createPostHog: (options: Record<string, unknown>) => Promise<Client>;
	};
	const { analytics } = (await import(/* @vite-ignore */ `${BROWSER}/analytics.ts`)) as {
		analytics: Factory;
	};
	const { flags, FeatureFlagsExtension } = (await import(
		/* @vite-ignore */ `${BROWSER}/flags/index.ts`
	)) as { flags: Factory; FeatureFlagsExtension: unknown };
	const { identityCookie } = (await import(/* @vite-ignore */ `${BROWSER}/cookie/index.ts`)) as {
		identityCookie: Factory;
	};
	const client = await createPostHog({
		projectToken: TOKEN,
		apiHost: `${HOST}/posthog`,
		fetch: deployed.fetch,
		consent: "auto",
		disableBotDetection: true,
		capturePageview: false,
		extensions: [
			analytics({ flushAt: 1, flushInterval: 0 }),
			flags(),
			identityCookie({ secure: false }),
		],
	});
	clients.push(client);
	const checkout = () =>
		client.getExtension(FeatureFlagsExtension)?.getFeatureFlagValue("checkout");
	return { client, checkout };
}

async function until(check: () => boolean, ms = 10_000) {
	const started = Date.now();
	while (!check()) {
		if (Date.now() - started > ms) throw new Error("timed out");
		await new Promise((resolve) => setTimeout(resolve, 20));
	}
}

/** What the site's server renders into the next page for the visitor its request is from. */
async function nextPage(deployed: ReturnType<typeof deployment>): Promise<unknown> {
	const request = new Request("https://shop.example/pricing", {
		headers: { cookie: page.document.cookie },
	});
	const visitor = visitorOf(request, TOKEN);
	const script = await bootstrapFor(visitor, {
		projectToken: TOKEN,
		host: HOST,
		fetch: deployed.server as typeof globalThis.fetch,
	});
	const window: Record<string, unknown> = {};
	runInNewContext(script ?? "", { window });
	const bootstrap = window.__PLOVENT_BOOTSTRAP__ as {
		response?: { flags?: Record<string, { value: unknown }> };
	};
	return bootstrap?.response?.flags?.checkout?.value;
}

/**
 * The visitor's next page as the site's server renders it from the project's
 * local flags feed: its flags decided there, by `/flags`' own code, with no
 * call (the first page of an isolate goes without, while the feed is had).
 */
async function nextPageLocally(deployed: ReturnType<typeof deployment>): Promise<unknown> {
	forgetConsentRequirements();
	const request = new Request("https://shop.example/pricing", {
		headers: { cookie: page.document.cookie, "cf-ipcountry": "FR" },
	});
	const visitor = visitorOf(request, TOKEN);
	const options = {
		projectToken: TOKEN,
		host: HOST,
		fetch: deployed.feed as typeof globalThis.fetch,
		flagsToken: "a token with feature_flag:read",
	};
	expect(await bootstrapFor(visitor, options)).toBeUndefined();
	await settle();
	const script = await bootstrapFor(visitor, options);
	const window: Record<string, unknown> = {};
	runInNewContext(script ?? "", { window });
	const bootstrap = window.__PLOVENT_BOOTSTRAP__ as {
		response?: { flags?: Record<string, { value: unknown }> };
	};
	return bootstrap?.response?.flags?.checkout?.value;
}

/** The `$feature_flag_called` events kept for the flag, in order. */
const calls = (deployed: ReturnType<typeof deployment>): Array<Record<string, unknown>> =>
	(deployed.sink.events as Event[])
		.filter(({ event }) => event === "$feature_flag_called")
		.map((event) => ({
			...(JSON.parse(String(event.properties ?? "{}")) as Record<string, unknown>),
			distinct_id: event.distinct_id,
		}));

const clients: Client[] = [];
afterEach(async () => {
	await Promise.all(clients.splice(0).map((client) => client.shutdown(0)));
	for (const cookie of page.document.cookie.split(";")) {
		const name = cookie.split("=")[0]?.trim();
		if (name) page.document.cookie = `${name}=; expires=Thu, 01 Jan 1970 00:00:00 GMT; path=/`;
	}
	page.localStorage.clear();
	page.sessionStorage.clear();
});

describe("a running experiment and a cookieless visitor, through Plovent", () => {
	it("keeping the visit: the variant they saw while cookieless stays theirs at a yes, in the browser and on the server", async () => {
		// Visitors from addresses until both variants have turned up: either may be anyone's.
		const seen = new Set<unknown>();
		for (let i = 1; i <= 12 && seen.size < 2; i++) {
			const deployed = deployment("visits", `203.0.113.${i}`);
			const { client, checkout } = await visit(deployed);
			await client.getRemoteConfig();
			await until(() => client.getConsent().mode === "cookieless" && checkout() !== undefined);
			const shown = checkout();
			seen.add(shown);

			client.optIn({ captureEventName: false });
			expect(checkout()).toBe(shown);
			client.capture("after_yes");
			await client.flush();
			await until(() => decodeURIComponent(page.document.cookie).includes('"k":"c2.'));
			expect(checkout()).toBe(shown);
			expect(await nextPage(deployed)).toBe(shown);
			expect(await nextPageLocally(deployed)).toBe(shown);

			await until(() => calls(deployed).length >= 2);
			const [before, after] = calls(deployed);
			expect(before?.$cookieless_mode).toBe(true);
			expect(after?.distinct_id).toBe(client.distinctId);
			expect(after?.$feature_flag_reason_code).toBe("experiment_split");
			expect(after?.$feature_flag_variant).toBe(before?.$feature_flag_variant);
			await client.shutdown(0);
			for (const cookie of page.document.cookie.split(";")) {
				const name = cookie.split("=")[0]?.trim();
				if (name) page.document.cookie = `${name}=; expires=Thu, 01 Jan 1970 00:00:00 GMT; path=/`;
			}
			page.localStorage.clear();
			page.sessionStorage.clear();
		}
		expect(seen).toEqual(new Set(["standard", "compact"]));
	});

	it("held in the control: they stay there at a yes, and every call says they were held, so none is counted", async () => {
		const deployed = deployment("control", "203.0.113.50");
		const { client, checkout } = await visit(deployed);
		await client.getRemoteConfig();
		await until(() => client.getConsent().mode === "cookieless" && checkout() !== undefined);
		expect(checkout()).toBe("standard");

		client.optIn({ captureEventName: false });
		expect(checkout()).toBe("standard");
		client.capture("after_yes");
		await client.flush();
		await until(() => decodeURIComponent(page.document.cookie).includes('"k":"c2.'));
		expect(checkout()).toBe("standard");
		expect(await nextPage(deployed)).toBe("standard");
		expect(await nextPageLocally(deployed)).toBe("standard");

		await until(() => calls(deployed).length >= 2);
		for (const call of calls(deployed)) {
			expect(call.$feature_flag_reason_code).toBe("cookieless_control");
			expect(call.$feature_flag_variant).toBe("control");
		}
		const [, after] = calls(deployed);
		expect(after?.distinct_id).toBe(client.distinctId);
		expect(after?.$cookieless_mode).toBeUndefined();
		// The visit said it was carried over, still under the day's hash.
		const carried = (deployed.sink.events as Event[]).find(
			({ event }) => event === "$cookieless_carried",
		);
		expect(carried?.distinct_id).toMatch(/^cookieless_/);
		expect(carried?.distinct_id).not.toBe(SENTINEL);
	});
});
