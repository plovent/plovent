/**
 * Feature flags from plovent's own browser library, end to end: a page's
 * `@plovent/browser/flags` asks plovent's own router for `/flags` v3 and
 * reads its typed values; a server rendering the page asks first
 * (`fetchFlags`), so the page starts with them; and the exposure the page
 * reports, delivered over Capture V1, is what the `experiment_exposures`
 * question counts, read through DuckDB (FLAGS.md §3, API.md §5.18).
 */

import { execFileSync } from "node:child_process";
import { afterAll, describe, expect, it } from "vitest";
import { MemorySink, NoopMeter } from "../packages/adapters/src/index.ts";
import { handleApi, MemoryTokenStore } from "../packages/api/src/index.ts";
import { handleRequest } from "../packages/edge/src/index.ts";
import { type FlagsPort, MemoryFlagStore } from "../packages/flags/src/index.ts";
import type { IngestDeps } from "../packages/ingest/src/index.ts";
import { MemoryPersonObjects, PersonLayer } from "../packages/person/src/portable.ts";
import { LOCAL_CATALOG } from "../packages/query/src/index.ts";
import { type Made, madeEngine } from "../packages/query/src/made.fixture.ts";

const ADMIN = "admin-secret-for-tests";
const TOKEN = "phc_plovent_browser_flags";
// The project `madeEngine` writes its events as.
const PROJECT = "test";
const HOST = "https://site.example.test";
const BROWSER_AGENT =
	"Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/141.0.0.0 Safari/537.36";

/**
 * The browser library, imported where the page runs, by a path this
 * directory's typecheck does not follow: the library is typed against the
 * DOM, and this directory against Workers. Typed here by what the test uses.
 */
interface FeatureFlags {
	readonly hasLoadedFlags: boolean;
	getFeatureFlagValue(key: string, options?: { sendEvent?: boolean }): unknown;
	isFeatureEnabled(key: string): boolean | undefined;
	reloadFeatureFlags(): Promise<{ status: string }>;
}
interface BrowserClient {
	readonly distinctId: string;
	getExtension(name: string): FeatureFlags | undefined;
	flush(): Promise<void>;
	shutdown(timeoutMs?: number): Promise<void>;
}
type FlagsResponse = { flags: Record<string, { value: unknown }> };
const BROWSER = "../packages/browser/src";
const library = async () => {
	const core = (await import(/* @vite-ignore */ `${BROWSER}/core.ts`)) as {
		createPostHog: (options: Record<string, unknown>) => Promise<BrowserClient>;
	};
	const { analytics } = (await import(/* @vite-ignore */ `${BROWSER}/analytics.ts`)) as {
		analytics: (options: Record<string, unknown>) => unknown;
	};
	const flagsModule = (await import(/* @vite-ignore */ `${BROWSER}/flags/index.ts`)) as {
		flags: (options?: Record<string, unknown>) => unknown;
		fetchFlags: (options: Record<string, unknown>) => Promise<FlagsResponse | undefined>;
	};
	return { ...core, analytics, ...flagsModule };
};

function hasDuckDb(): boolean {
	try {
		execFileSync("duckdb", ["--version"], { stdio: "ignore" });
		return true;
	} catch {
		return false;
	}
}

const release = (value: unknown, returnType: string, defaultValue: unknown) => ({
	version: 2,
	return_type: returnType,
	default_value: defaultValue,
	rules: [{ rule_type: "targeted_release", targeting: { properties: [] }, value }],
});

/** An experiment that puts everyone in `test`, whose value is not its key. */
const EXPERIMENT = {
	version: 2,
	return_type: "string",
	default_value: null,
	rules: [
		{
			rule_type: "experiment",
			experiment_id: 1,
			paused: false,
			targeting: { properties: [] },
			rollout_percentage: 100,
			on_rollout_miss: "return_default",
			assignment_algorithm: "sha1_60_v1",
			variants: [
				{ key: "control", weight: 0, value: "standard" },
				{ key: "test", weight: 100, value: "compact" },
			],
		},
	],
};

/** A deployment with flags, in memory: the router, ingest and the flags object. */
async function deployment() {
	const store = new MemoryFlagStore();
	const now = Date.now();
	await store.create("beta-search", { filters: release(true, "boolean", false) }, "admin", now);
	await store.create(
		"banner-copy",
		{ filters: release("Free shipping", "string", null) },
		"admin",
		now,
	);
	await store.create("max-items", { filters: release(12, "number", null) }, "admin", now);
	await store.create("layout", { filters: release({ columns: 3 }, "object", null) }, "admin", now);
	await store.create("checkout", { filters: EXPERIMENT }, "admin", now);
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
	const asked: string[] = [];
	/** Every request a page or its server makes, answered as the Worker answers it. */
	const fetch = async (input: RequestInfo | URL, init: RequestInit = {}) => {
		const request = new Request(String(input), init);
		// A browser always says who it is; Node's Request does not, and Capture V1 requires it.
		if (!request.headers.has("user-agent")) request.headers.set("user-agent", BROWSER_AGENT);
		asked.push(new URL(request.url).pathname);
		return handleRequest(request, { deps, flags: () => port });
	};
	return { store, sink, fetch, asked };
}

async function until(check: () => boolean, ms = 10_000) {
	const started = Date.now();
	while (!check()) {
		if (Date.now() - started > ms) throw new Error("timed out");
		await new Promise((resolve) => setTimeout(resolve, 25));
	}
}

const cleanups: Array<() => void> = [];
afterAll(() => {
	for (const done of cleanups) done();
});

describe("@plovent/browser's flags, through plovent", () => {
	const page = async (deployed: Awaited<ReturnType<typeof deployment>>, more = {}) => {
		const { createPostHog, analytics, flags } = await library();
		return createPostHog({
			projectToken: TOKEN,
			apiHost: `${HOST}/posthog`,
			fetch: deployed.fetch,
			navigator: false,
			storage: false,
			capturePageview: false,
			remoteConfigLoader: false,
			extensions: [analytics({ flushAt: 1, flushInterval: 0 }), flags()],
			...more,
		});
	};

	it("reads /flags v3's typed values", async () => {
		const deployed = await deployment();
		const client = await page(deployed);
		const flags = client.getExtension("featureFlags");
		await until(() => flags?.hasLoadedFlags === true);

		expect(deployed.asked).toContain("/posthog/flags/");
		expect(flags?.getFeatureFlagValue("beta-search", { sendEvent: false })).toBe(true);
		expect(flags?.getFeatureFlagValue("banner-copy", { sendEvent: false })).toBe("Free shipping");
		expect(flags?.getFeatureFlagValue("max-items", { sendEvent: false })).toBe(12);
		expect(flags?.getFeatureFlagValue("layout", { sendEvent: false })).toEqual({ columns: 3 });
		expect(flags?.getFeatureFlagValue("checkout", { sendEvent: false })).toBe("compact");
		expect(flags?.isFeatureEnabled("missing")).toBeUndefined();
		await client.shutdown();
	});

	it("starts a server-rendered page with the flags its server asked for, asking nothing", async () => {
		const deployed = await deployment();
		const { flags, fetchFlags } = await library();
		const visitor = "visitor-rendered-1";
		const response = await fetchFlags({
			apiHost: `${HOST}/posthog`,
			projectToken: TOKEN,
			distinctId: visitor,
			fetch: deployed.fetch,
		});
		expect(response?.flags.checkout?.value).toBe("compact");
		deployed.asked.length = 0;

		// What the server writes as `window.__PLOVENT_BOOTSTRAP__`, through JSON as a page carries it.
		const bootstrap = JSON.parse(JSON.stringify({ distinctId: visitor, response }));
		const client = await page(deployed, {
			bootstrap,
			extensions: [flags({ bootstrap })],
		});
		expect(client.distinctId).toBe(visitor);
		const extension = client.getExtension("featureFlags");
		expect(extension?.hasLoadedFlags).toBe(true);
		expect(extension?.getFeatureFlagValue("layout", { sendEvent: false })).toEqual({ columns: 3 });
		expect(deployed.asked).not.toContain("/posthog/flags/");
		await client.shutdown();
	});

	it.skipIf(!hasDuckDb())(
		"counts the page's exposure in the experiment_exposures question",
		async () => {
			const deployed = await deployment();
			const client = await page(deployed);
			const flags = client.getExtension("featureFlags");
			await until(() => flags?.hasLoadedFlags === true);

			expect(flags?.getFeatureFlagValue("checkout")).toBe("compact");
			await client.flush();
			await until(() =>
				deployed.sink.events.some((event) => event.event === "$feature_flag_called"),
			);
			await client.shutdown();

			const stored = deployed.sink.events.filter((event) => event.event === "$feature_flag_called");
			expect(stored).toHaveLength(1);
			expect(JSON.parse(stored[0]?.properties ?? "{}")).toMatchObject({
				$feature_flag: "checkout",
				$feature_flag_response: "compact",
				$feature_flag_reason_code: "experiment_split",
				// the Rules v2 contract's context: the experiment's rule, and the variant by its key
				$feature_flag_config_version: 2,
				$feature_flag_rule_type: "experiment",
				$feature_flag_rule_id: expect.any(String),
				$feature_flag_experiment_id: 1,
				$feature_flag_variant: "test",
			});

			// The events, as the events table keeps them.
			const made: Made[] = deployed.sink.events.map((event) => ({
				person: event.distinct_id,
				event: event.event,
				at: new Date(event.timestamp).toISOString(),
				session: event.session_id,
				properties: JSON.parse(event.properties) as Record<string, unknown>,
			}));
			const { engine, done } = madeEngine(made);
			cleanups.push(done);
			const now = Date.now();
			const day = 86_400_000;
			const from = new Date(Math.floor(now / day) * day).toISOString();
			const to = new Date(Math.floor(now / day) * day + day).toISOString();
			const answer = await handleApi(
				new Request(`${HOST}/v0/query`, {
					method: "POST",
					headers: { authorization: `Bearer ${ADMIN}`, "content-type": "application/json" },
					// No `variants`: the arms are the stored flag's, each value read as its key.
					body: JSON.stringify({
						kind: "experiment_exposures",
						flag: "checkout",
						window: { from, to },
					}),
				}),
				{ ADMIN_TOKEN: ADMIN, PROJECT_ID: PROJECT },
				{
					tokens: new MemoryTokenStore(),
					flags: deployed.store,
					now: () => now,
					engine,
					build: { catalog: LOCAL_CATALOG, dialect: "duckdb" },
				},
			);
			const body = (await answer?.json()) as {
				results: { total_exposures: Record<string, number> };
			};
			expect(answer?.status, JSON.stringify(body)).toBe(200);
			expect(body.results.total_exposures).toEqual({ control: 0, test: 1 });
		},
	);
});
