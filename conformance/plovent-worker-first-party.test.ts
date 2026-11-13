/**
 * Capture served from a site's own address, end to end against Plovent's own
 * router and ingest: `@plovent/browser`, told the site serves its capture
 * (`apiHost` the site's `/_p`, as `@plovent/vite` starts it where the site's
 * server is bound to the deployment), sends its events as PostHog's Capture
 * V1 has them sent, the project's token in `Authorization` and nowhere
 * else; the site's Worker (`@plovent/worker`'s `handle`) passes each on as
 * the deployment's `/posthog/…`; and the deployment stores the event as the
 * visitor's. The site's own `Authorization` and its cookies never reach the
 * deployment.
 */

import { describe, expect, it } from "vitest";
import { MemorySink, NoopMeter } from "../packages/adapters/src/index.ts";
import { handleRequest } from "../packages/edge/src/index.ts";
import type { IngestDeps } from "../packages/ingest/src/index.ts";
import { MemoryPersonObjects, PersonLayer } from "../packages/person/src/portable.ts";
import { handle, type WorkerOptions } from "../packages/worker/src/index.ts";

const TOKEN = "phc_plovent_worker_first_party";
const PROJECT = "test";
const HOST = "https://plovent.example.test";
const SITE = "https://shop.example.test";
const VISITOR_ADDRESS = "203.0.113.42";
const AGENT =
	"Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/141.0.0.0 Safari/537.36";

/** The browser library, imported where the page runs, by a path this directory's typecheck does not follow. */
interface CaptureSummary {
	readonly submitted: number;
	readonly allPersisted: boolean;
	readonly error?: Error;
}
interface BrowserClient {
	readonly distinctId: string;
	capture(event: string, properties?: Record<string, unknown>): void;
	captureImmediate(event: string, properties?: Record<string, unknown>): Promise<CaptureSummary>;
	flush(): Promise<void>;
	shutdown(timeoutMs?: number): Promise<void>;
}
const BROWSER = "../packages/browser/src";
const library = async () => {
	const { createPostHog } = (await import(/* @vite-ignore */ `${BROWSER}/core.ts`)) as {
		createPostHog: (options: Record<string, unknown>) => Promise<BrowserClient>;
	};
	const { analytics } = (await import(/* @vite-ignore */ `${BROWSER}/analytics.ts`)) as {
		analytics: (options?: Record<string, unknown>) => unknown;
	};
	return { createPostHog, analytics };
};

/** An event as ingest stores it. */
type Stored = { event: string; distinct_id: string; properties: string; lib: string | null };

/** What the deployment was sent, and how it answered. */
type Taken = { path: string; status: number; authorization: string | null; cookie: string | null };

/** A deployment in memory: the router and ingest, reached as the site's service binding reaches it. */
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
	};
	const taken: Taken[] = [];
	const fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
		const request = new Request(input, init);
		const path = new URL(request.url).pathname;
		const authorization = request.headers.get("authorization");
		const cookie = request.headers.get("cookie");
		// Through the binding, as edge-self marks it: a visitor's request their site passed on.
		const response = await handleRequest(request, { deps, passedOn: true });
		taken.push({ path, status: response.status, authorization, cookie });
		return response;
	}) as typeof globalThis.fetch;
	return { fetch, taken, events: () => sink.events as unknown as Stored[] };
}

/** The site's own Worker: capture at `/_p` passed on through its binding, every other request the site's. */
const siteOptions = (bound: typeof globalThis.fetch) =>
	({
		projectToken: TOKEN,
		host: HOST,
		firstParty: true,
		fetch: bound,
		bootstrap: false,
		serverTiming: false,
		servedPages: false,
		tracing: null,
		consent: false,
	}) satisfies WorkerOptions;

/** What the visitor's browser reaches at the site's address: Cloudflare, then the site's Worker. */
function site(bound: typeof globalThis.fetch) {
	const options = siteOptions(bound);
	return (async (input: RequestInfo | URL, init?: RequestInit) => {
		const request = new Request(input, init);
		request.headers.set("cf-connecting-ip", VISITOR_ADDRESS);
		if (!request.headers.has("user-agent")) request.headers.set("user-agent", AGENT);
		return handle(request, () => new Response("the site's own", { status: 404 }), options);
	}) as typeof globalThis.fetch;
}

describe("the browser library's capture, served from the site's own address", () => {
	it("is taken by the deployment: the project's token goes on with each batch", async () => {
		const deployed = deployment();
		const { createPostHog, analytics } = await library();
		const client = await createPostHog({
			projectToken: TOKEN,
			// As `@plovent/vite` starts it where the site serves capture: the page's own origin, and the path.
			apiHost: `${SITE}/_p`,
			fetch: site(deployed.fetch),
			navigator: { userAgent: AGENT, onLine: true },
			storage: false,
			capturePageview: false,
			extensions: [analytics({ flushAt: 1 })],
		});
		try {
			// Sent at once, and answered for: the deployment took it.
			const summary = await client.captureImmediate("signed_up", { plan: "pro" });
			expect(summary.error).toBeUndefined();
			expect(summary).toMatchObject({ submitted: 1, allPersisted: true });
			// And one from the queue, as every other event goes.
			client.capture("checkout_started", { cart: 3 });
			await client.flush();
			const batches = deployed.taken.filter((one) => one.path === "/posthog/i/v1/analytics/events");
			expect(batches.length).toBeGreaterThanOrEqual(2);
			for (const batch of batches) {
				expect(batch).toMatchObject({
					status: 200,
					authorization: `Bearer ${TOKEN}`,
					cookie: null,
				});
			}
			const stored = deployed.events();
			expect(stored.map((event) => event.event).sort()).toEqual(["checkout_started", "signed_up"]);
			const signedUp = stored.find((event) => event.event === "signed_up");
			expect(signedUp?.distinct_id).toBe(client.distinctId);
			expect(signedUp?.lib).toBe("plovent-browser");
			expect(JSON.parse(String(signedUp?.properties))).toMatchObject({ plan: "pro" });
		} finally {
			await client.shutdown(1000);
		}
	});

	it("leaves the site's own Authorization and cookies at the site", async () => {
		const deployed = deployment();
		const reach = site(deployed.fetch);
		// A site behind a password: the browser's Basic credentials, on a path that names its project itself.
		const config = await reach(`${SITE}/_p/array/${TOKEN}/config?token=${TOKEN}`, {
			headers: { authorization: "Basic c2l0ZTpwYXNzd29yZA==", cookie: "session=secret" },
		});
		expect(config.status).toBe(200);
		// And in place of a batch's own token: left behind, so the deployment has none to take it by.
		const batch = await reach(`${SITE}/_p/i/v1/analytics/events`, {
			method: "POST",
			headers: {
				authorization: "Basic c2l0ZTpwYXNzd29yZA==",
				cookie: "session=secret",
				"content-type": "application/json",
			},
			body: JSON.stringify({ created_at: new Date().toISOString(), batch: [] }),
		});
		expect(batch.status).toBe(401);
		expect(deployed.taken).toEqual([
			{ path: `/posthog/array/${TOKEN}/config`, status: 200, authorization: null, cookie: null },
			{ path: "/posthog/i/v1/analytics/events", status: 401, authorization: null, cookie: null },
		]);
		expect(deployed.events()).toHaveLength(0);
	});
});
