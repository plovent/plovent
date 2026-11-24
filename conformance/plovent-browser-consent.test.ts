/**
 * @vitest-environment jsdom
 *
 * Consent end to end: a page with `@plovent/browser` and `consent: "auto"`,
 * every request it makes going through Plovent's own router as a deployment
 * with `COOKIELESS` answers it, the visitor in a country that asks (API.md
 * §5.46). Remote config says they must be asked; the page's events go out
 * cookieless and are kept under the day's hash, the same visitor all along,
 * with nothing kept on the device; their yes then keeps them on the device,
 * and their events are kept under the id it made. And the site's server and
 * the deployment agree on whom to ask, and render the notice alike.
 */

import { afterAll, describe, expect, it } from "vitest";
import { MemorySink, NoopMeter } from "../packages/adapters/src/index.ts";
import { type PrivacyNotice, noticeHtml as serverNoticeHtml } from "../packages/api/src/privacy.ts";
import { MemoryCookielessStore } from "../packages/cookieless/src/portable.ts";
import { CONSENT_COUNTRIES } from "../packages/cookieless/src/consent.ts";
import { handleRequest } from "../packages/edge/src/index.ts";
import type { IngestDeps } from "../packages/ingest/src/index.ts";
import { MemoryPersonObjects, PersonLayer } from "../packages/person/src/portable.ts";
import type { Event } from "../packages/schema/src/index.ts";

const TOKEN = "phc_plovent_browser_consent";
const PROJECT = "consent";
const HOST = "https://ingest.example.test";
const VISITOR_ADDRESS = "203.0.113.7";

/**
 * The browser library, imported where the page runs, by a path this
 * directory's typecheck does not follow: the library is typed against the
 * DOM, and this directory against Workers. Typed here by what the test uses.
 */
interface ConsentStatus {
	readonly choice: string;
	readonly required: boolean | undefined;
	readonly country: string | null | undefined;
	readonly mode: string;
	readonly ask: boolean;
}
interface BrowserClient {
	readonly distinctId: string;
	getConsent(): ConsentStatus;
	getRemoteConfig(): Promise<unknown>;
	capture(event: string, properties?: Record<string, unknown>): void;
	optIn(): void;
	flush(): Promise<void>;
	shutdown(timeoutMs?: number): Promise<void>;
}
type Factory = (options?: Record<string, unknown>) => unknown;
const BROWSER = "../packages/browser/src";
const library = async () => {
	const core = (await import(/* @vite-ignore */ `${BROWSER}/core.ts`)) as {
		createPostHog: (options: Record<string, unknown>) => Promise<BrowserClient>;
	};
	const { webAnalytics } = (await import(/* @vite-ignore */ `${BROWSER}/web/web.ts`)) as {
		webAnalytics: Factory;
	};
	const { analytics } = (await import(/* @vite-ignore */ `${BROWSER}/analytics.ts`)) as {
		analytics: Factory;
	};
	const { noticeHtml } = (await import(/* @vite-ignore */ `${BROWSER}/privacy/index.ts`)) as {
		noticeHtml: (notice: PrivacyNotice) => string;
	};
	return { ...core, webAnalytics, analytics, noticeHtml };
};

/** A deployment that counts cookieless visitors, in memory: the router, ingest, and the day's salts. */
function deployment() {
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
	// Stateful, PostHog's default and the deployment's.
	const cookieless = {
		store: new MemoryCookielessStore(),
		mode: async () => 2 as const,
		timezone: () => "UTC",
	};
	const asked: string[] = [];
	/** Every request the page makes, answered as the Worker answers it, from a visitor in France. */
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
		// What Cloudflare adds: the visitor's address and country.
		request.headers.set("cf-connecting-ip", VISITOR_ADDRESS);
		request.headers.set("cf-ipcountry", "FR");
		if (!request.headers.has("user-agent"))
			request.headers.set("user-agent", page.navigator.userAgent);
		const url = new URL(request.url);
		asked.push(`${url.pathname}${url.search}`);
		return handleRequest(request, { deps, cookieless });
	};
	return { sink, fetch, asked };
}

async function until(check: () => boolean, ms = 10_000) {
	const started = Date.now();
	while (!check()) {
		if (Date.now() - started > ms) throw new Error("timed out");
		await new Promise((resolve) => setTimeout(resolve, 20));
	}
}

/** The page jsdom gives the test, by what it uses: this directory is typed against Workers, not the DOM. */
const page = globalThis as unknown as {
	document: { cookie: string };
	localStorage: { length: number; key(index: number): string | null };
	sessionStorage: { length: number; key(index: number): string | null };
	navigator: { userAgent: string };
};
const keysOf = (storage: { length: number; key(index: number): string | null }): string[] =>
	Array.from({ length: storage.length }, (_, index) => storage.key(index) ?? "");

/** An event's properties as stored: JSON text. */
const propertiesOf = (event: Event | undefined): Record<string, unknown> =>
	JSON.parse(String(event?.properties ?? "{}")) as Record<string, unknown>;

const kept = () => ({
	cookies: page.document.cookie,
	local: keysOf(page.localStorage),
	session: keysOf(page.sessionStorage),
});

const clients: BrowserClient[] = [];
afterAll(async () => {
	await Promise.all(clients.map((client) => client.shutdown(0)));
});

describe("@plovent/browser's consent, through Plovent", () => {
	it("counts a visitor who must be asked under the day's hash, keeping nothing, then keeps them on a yes", async () => {
		const deployed = deployment();
		const { createPostHog, analytics, webAnalytics } = await library();
		const client = await createPostHog({
			projectToken: TOKEN,
			apiHost: `${HOST}/posthog`,
			fetch: deployed.fetch,
			consent: "auto",
			// jsdom names itself in its user agent, which the client's bot filter drops
			disableBotDetection: true,
			extensions: [
				analytics({ flushAt: 1, flushInterval: 0 }),
				webAnalytics({ capturePageview: false, capturePageleave: false }),
			],
		});
		clients.push(client);
		// The page's own pageview, held until the client hears whether to ask.
		await client.getRemoteConfig();
		await until(() => client.getConsent().mode !== "waiting");
		expect(client.getConsent()).toMatchObject({
			choice: "pending",
			required: true,
			country: "FR",
			mode: "cookieless",
			ask: true,
		});
		expect(deployed.asked.some((path) => path.startsWith(`/posthog/array/${TOKEN}/config`))).toBe(
			true,
		);

		client.capture("read_pricing");
		await client.flush();
		await until(() => deployed.sink.events.length >= 2);
		const cookieless = deployed.sink.events.slice(0, 2) as Event[];
		expect(cookieless.map(({ event }) => event)).toEqual(["$pageview", "read_pricing"]);
		// The day's hash in place of the sentinel, the same visitor for both, with a session.
		const [first, second] = cookieless;
		expect(first?.distinct_id).toMatch(/^cookieless_/);
		expect(second?.distinct_id).toBe(first?.distinct_id);
		const properties = propertiesOf(first);
		expect(String(properties.$device_id)).toMatch(/^cookielessd_/);
		expect(properties.$cookieless_mode).toBe(true);
		expect(first?.session_id).toMatch(/^[0-9a-f-]{36}$/);
		expect(second?.session_id).toBe(first?.session_id);
		// What would identify the visitor past the hash is not kept.
		expect(properties.$raw_user_agent).toBeUndefined();
		expect(properties.$ip).toBeUndefined();
		// Nothing on the device.
		expect(kept()).toEqual({ cookies: "", local: [], session: [] });

		client.optIn();
		client.capture("signed_up");
		await client.flush();
		await until(() => deployed.sink.events.some(({ event }) => event === "signed_up"));
		const after = deployed.sink.events.filter(({ event }) =>
			["$opt_in", "signed_up"].includes(event),
		) as Event[];
		expect(after.map(({ event }) => event)).toEqual(["$opt_in", "signed_up"]);
		for (const event of after) {
			expect(event.distinct_id).toBe(client.distinctId);
			expect(event.distinct_id).not.toMatch(/^cookieless/);
			expect(propertiesOf(event).$cookieless_mode).toBeUndefined();
		}
		// The answer, and the visitor, now kept.
		expect(page.document.cookie).toContain(`__ph_opt_in_out_${TOKEN}=1`);
		expect(keysOf(page.localStorage)).toContain(`ph_${TOKEN}_posthog_browser_v2`);
	});

	it("gives the site's server the answer a visitor's own browser gets, for their country", async () => {
		const deployed = deployment();
		const { consentRequirement, forgetConsentRequirements, projectConfig, settle } =
			await import("../packages/worker/src/index.ts");
		forgetConsentRequirements();
		const options = { host: HOST, projectToken: TOKEN, fetch: deployed.fetch as typeof fetch };
		// The project's rule, had once behind a page, never waited for: before it, nothing is said.
		expect(consentRequirement("US", options)).toBeUndefined();
		projectConfig(options);
		await settle();
		const ask = (country: string | null) => consentRequirement(country, options);
		// The server's subrequest comes from Germany here, as the page's own would: the rule decides for any country.
		expect(ask("US")).toBe(false);
		expect(ask("FR")).toBe(true);
		expect(ask(null)).toBe(true);
		for (const country of CONSENT_COUNTRIES) expect(ask(country)).toBe(true);
		// One ask for the rule, of no country.
		expect(deployed.asked.filter((path) => path.includes("/config"))).toEqual([
			`/posthog/array/${TOKEN}/config`,
		]);
	});

	it("renders the notice's sections as the deployment's own page does", async () => {
		const { noticeHtml } = await library();
		const notice: PrivacyNotice = {
			title: "Privacy notice",
			project: { id: "p", name: "Site" },
			sections: [
				{
					id: "collected",
					heading: "What is collected & why",
					paragraphs: [
						"Pages viewed, **without a cookie** until you agree, as `cookieless_<hash>`.",
						"- Your browser's `User-Agent`\n- The page's <address>",
					],
				},
			],
			facts: {} as PrivacyNotice["facts"],
		};
		const page = serverNoticeHtml(notice);
		const sections = page.slice(page.indexOf("</h1>") + 5, page.indexOf("</main>"));
		expect(noticeHtml(notice)).toBe(sections);
	});
});
