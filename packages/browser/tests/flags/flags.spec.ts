/*
 * Ported from PostHog (MIT, (c) PostHog Inc.), commit
 * 524cc47fa90e521e9c3fa65d09bba87c1b5c7e2a:
 * posthog-js packages/browser-next/tests/flags.spec.ts.
 *
 * Changed for Plovent: flags are an extension the page installs, never
 * installed for it, so upstream's tests of the automatic flags module are not
 * ported; answers are `/flags` v3's, read as typed values; and the
 * extension's own cases follow: the request keeps the deployment's PostHog
 * prefix, and a server-rendered page's bootstrap feeds both the client and its
 * flags.
 */

import type { FlagsBootstrap, FlagsOptions } from "../../src/flags/index.ts";
import { FeatureFlagsExtension, flags } from "../../src/flags/index.ts";
import { MemoryStorage } from "../helpers.ts";
import { type CorePostHogOptions, createPostHog, type PostHog } from "../support/core.ts";
import { answer, record } from "./helpers.ts";

const base = {
	projectToken: "ph_flags_test",
	capturePageview: false,
	storage: false,
	navigator: false,
} as const;
const clients: PostHog[] = [];
const create = async (options: Partial<CorePostHogOptions> & { flags?: FlagsOptions } = {}) => {
	const { flags: flagsOptions, extensions, ...rest } = options;
	const client = await createPostHog({
		...base,
		fetch: false,
		...rest,
		extensions: extensions ?? [flags(flagsOptions)],
	});
	clients.push(client);
	return client;
};
const json = (body: unknown, status = 200) =>
	new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } });
const bodyOf = (fetch: ReturnType<typeof vi.fn>, index = 0) => {
	const init = (fetch.mock.calls as unknown as Array<[unknown, RequestInit]>).at(index)?.[1];
	return JSON.parse(String(init?.body)) as Record<string, any>;
};
const urlOf = (fetch: ReturnType<typeof vi.fn>, index = 0) =>
	new URL(String((fetch.mock.calls as unknown as Array<[unknown]>).at(index)?.[0]));
const extensionOf = (client: PostHog) => client.getExtension(FeatureFlagsExtension)!;

afterEach(async () => {
	await Promise.all(clients.splice(0).map((client) => client.dispose()));
	vi.useRealTimers();
	delete (globalThis as { __PLOVENT_BOOTSTRAP__?: unknown }).__PLOVENT_BOOTSTRAP__;
});

describe("flags", () => {
	it("begins evaluation at the deployment's /flags v3 without waiting for its response", async () => {
		vi.useFakeTimers();
		const fetch = vi.fn(() => new Promise<Response>(() => {}));
		const client = await create({ fetch, apiHost: "https://site.example/posthog" });
		expect(client.getExtension("featureFlags")).toBeDefined();
		expect(extensionOf(client).getFeatureFlag("pending")).toBeUndefined();
		await vi.advanceTimersByTimeAsync(5);
		expect(fetch).toHaveBeenCalledTimes(1);
		const url = urlOf(fetch);
		expect(`${url.origin}${url.pathname}`).toBe("https://site.example/posthog/flags/");
		expect(url.searchParams.get("v")).toBe("3");
		expect(bodyOf(fetch)).toMatchObject({
			token: "ph_flags_test",
			distinct_id: client.distinctId,
			person_properties: { $lib: client.library.name, $lib_version: client.library.version },
		});
	});

	it("keeps the core free of flags it was not given", async () => {
		const client = await create({ extensions: [] });
		expect(client.getExtension("featureFlags")).toBeUndefined();
	});

	it("uses the configuration and result/subscription API", async () => {
		vi.useFakeTimers();
		const fetch = vi.fn();
		const client = await create({
			fetch,
			flags: {
				featureFlagEvaluation: false,
				bootstrap: { featureFlags: { off: false, test: "a", settings: { text: "payload" } } },
			},
		});
		const captured = vi.fn();
		client.onEvent(captured);
		const callback = vi.fn();
		const subscription = extensionOf(client).onFeatureFlags(callback);
		expect(callback).toHaveBeenCalledWith(
			[
				expect.objectContaining({ key: "off", enabled: false }),
				expect.objectContaining({ key: "test", value: "a", variant: "a" }),
				expect.objectContaining({ key: "settings", payload: { text: "payload" } }),
			],
			false,
		);
		expect(captured).not.toHaveBeenCalled();
		expect(extensionOf(client).getFeatureFlag("off")).toMatchObject({ enabled: false });
		extensionOf(client).updateFlags({ test: "b", settings: 42 }, { merge: true });
		expect(extensionOf(client).getFeatureFlag("test")).toMatchObject({ variant: "b" });
		expect(extensionOf(client).getFeatureFlagPayload("settings")).toBe(42);
		expect(extensionOf(client).isFeatureEnabled("off")).toBe(false);
		expect(extensionOf(client).isFeatureEnabled("missing", { defaultValue: true })).toBe(true);
		expect(callback).toHaveBeenCalledTimes(2);
		subscription.dispose();
		extensionOf(client).updateFlags({ after: true });
		expect(callback).toHaveBeenCalledTimes(2);
		await vi.advanceTimersByTimeAsync(20);
		expect(fetch).not.toHaveBeenCalled();
	});

	it("maps camelCase configuration to stable request fields and produces result metadata", async () => {
		vi.useFakeTimers();
		const fetch = vi.fn(async () =>
			json({
				flags: {
					test: record("test", "blue", {
						reason: { code: "experiment_split", condition_index: 0, description: "Split" },
						metadata: {
							id: 7,
							version: 1,
							config_version: 2,
							payload: null,
							experiment_id: 3,
							variant_key: "test",
						},
					}),
				},
				errorsWhileComputingFlags: false,
			}),
		);
		const client = await create({
			fetch,
			flags: {
				evaluationContexts: ["web"],
				flagKeys: ["test"],
				refreshIntervalMs: 0,
				requestTimeoutMs: 100,
			},
		});
		await vi.advanceTimersByTimeAsync(5);
		expect(bodyOf(fetch)).toMatchObject({
			evaluation_contexts: ["web"],
			flag_keys: ["test"],
			distinct_id: client.distinctId,
		});
		expect(extensionOf(client).getFeatureFlag("test")).toMatchObject({
			key: "test",
			value: "blue",
			variant: "blue",
			variantKey: "test",
			reason: { code: "experiment_split" },
			metadata: { id: 7, experiment_id: 3 },
		});
	});

	it("awaits explicit reloads before returning fresh synchronous reads", async () => {
		vi.useFakeTimers();
		const fetch = vi.fn(async () => json(answer({ test: "remote" })));
		const client = await create({
			fetch,
			flags: { bootstrap: { featureFlags: { test: "bootstrap" } } },
		});
		const extension = extensionOf(client);
		expect(extension.getFeatureFlag("test")?.variant).toBe("bootstrap");
		const reload = extension.reloadFeatureFlags();
		await vi.advanceTimersByTimeAsync(5);
		expect(await reload).toEqual({ status: "loaded" });
		expect(extension.getFeatureFlag("test")?.variant).toBe("remote");
		expect(fetch).toHaveBeenCalledTimes(1);
	});

	it.each(["<html>proxy error</html>", "{}", JSON.stringify({ featureFlags: { test: true } })])(
		"reports a response without a v3 evaluation as an error: %s",
		async (body) => {
			vi.useFakeTimers();
			const client = await create({
				fetch: async () => new Response(body),
				flags: { bootstrap: { featureFlags: { test: "bootstrap" } } },
			});
			const extension = extensionOf(client);
			const reload = extension.reloadFeatureFlags();
			await vi.advanceTimersByTimeAsync(5);
			expect(await reload).toEqual({ status: "error" });
			expect(extension.getFeatureFlag("test")?.variant).toBe("bootstrap");
		},
	);

	it("reports disabled evaluation and reloads after disposal without waiting", async () => {
		const client = await create({ flags: { featureFlagEvaluation: false } });
		const extension = extensionOf(client);
		expect(await extension.reloadFeatureFlags()).toEqual({ status: "skipped" });
		await client.dispose();
		expect(await extension.reloadFeatureFlags()).toEqual({ status: "cancelled" });
	});

	it("settles failed and timed-out reloads", async () => {
		vi.useFakeTimers();
		const fetch = vi.fn(
			async (_input: RequestInfo | URL, _init?: RequestInit) => new Response("{}", { status: 500 }),
		);
		const client = await create({ fetch, flags: { requestTimeoutMs: 25 } });
		const extension = extensionOf(client);
		const failed = extension.reloadFeatureFlags();
		await vi.advanceTimersByTimeAsync(5);
		expect(await failed).toEqual({ status: "error" });
		fetch.mockImplementation(
			(_input, init) =>
				new Promise((_resolve, reject) => {
					if (init?.signal) init.signal.onabort = () => reject(new Error("aborted"));
				}),
		);
		const timeout = extension.reloadFeatureFlags();
		await vi.advanceTimersByTimeAsync(30);
		expect(await timeout).toEqual({ status: "error" });
	});

	it("cancels in-flight explicit reloads on reset and disposal", async () => {
		vi.useFakeTimers();
		const client = await create({ fetch: () => new Promise(() => {}) });
		const extension = extensionOf(client);
		const reset = extension.reloadFeatureFlags();
		await vi.advanceTimersByTimeAsync(5);
		client.reset();
		expect(await reset).toEqual({ status: "cancelled" });
		const disposed = extension.reloadFeatureFlags();
		await client.dispose();
		expect(await disposed).toEqual({ status: "cancelled" });
	});

	it("snapshots extension configuration before setup", async () => {
		const options = {
			bootstrap: { featureFlags: { test: "original" } },
			featureFlagEvaluation: false,
		};
		const extension = flags(options);
		options.bootstrap.featureFlags.test = "changed";
		const client = await create({ extensions: [extension] });
		expect(extensionOf(client).getFeatureFlag("test")?.variant).toBe("original");
	});

	it("tracks identity, group and reset independently of capture consent", async () => {
		vi.useFakeTimers();
		const fetch = vi.fn(async () => new Response("{}"));
		const client = await create({ fetch, optOutByDefault: true });
		await client.identify("person", { plan: "pro" });
		await client.group("organization", "team", { size: 5 });
		client.optIn();
		await vi.advanceTimersByTimeAsync(5);
		expect(bodyOf(fetch)).toMatchObject({
			distinct_id: "person",
			groups: { organization: "team" },
			person_properties: { plan: "pro" },
			group_properties: { organization: { size: 5 } },
		});
		extensionOf(client).updateFlags({ old: true });
		client.reset();
		expect(extensionOf(client).getFeatureFlag("old")).toBeUndefined();
		await vi.advanceTimersByTimeAsync(5);
		expect(fetch).toHaveBeenCalledTimes(2);
		expect(bodyOf(fetch, 1).distinct_id).toBe(client.distinctId);
		expect(client.distinctId).not.toBe("person");
	});

	it("evaluates with identify's set_once properties without overwriting kept ones", async () => {
		vi.useFakeTimers();
		const fetch = vi.fn(async () => new Response("{}"));
		const client = await create({ fetch });
		await client.identify("person", { plan: "pro" }, { first_seen: "2026-10-01" });
		await vi.advanceTimersByTimeAsync(5);
		await client.identify("person", undefined, { first_seen: "2026-10-08" });
		await vi.advanceTimersByTimeAsync(5);
		expect(bodyOf(fetch, -1).person_properties).toMatchObject({
			plan: "pro",
			first_seen: "2026-10-01",
		});
	});

	it("reports flag exposure again after changing identity", async () => {
		const client = await create({ flags: { featureFlagEvaluation: false } });
		const captured = vi.fn();
		client.onEvent(captured);
		extensionOf(client).updateFlags({ test: true });
		extensionOf(client).getFeatureFlag("test");
		extensionOf(client).getFeatureFlag("test");
		await client.identify("next-person");
		extensionOf(client).getFeatureFlag("test");
		const exposures = captured.mock.calls.filter(
			([event]) => event.event === "$feature_flag_called",
		);
		expect(exposures).toHaveLength(2);
		expect(exposures[0]![0].properties).toMatchObject({
			$feature_flag: "test",
			$feature_flag_response: true,
		});
	});

	it("clears evaluation properties when the group key changes", async () => {
		vi.useFakeTimers();
		const fetch = vi.fn(async () => new Response("{}"));
		const client = await create({ fetch });
		await client.group("org", "A", { plan: "paid" });
		await client.group("org", "B");
		await vi.advanceTimersByTimeAsync(5);
		expect(bodyOf(fetch).groups).toEqual({ org: "B" });
		expect(bodyOf(fetch).group_properties.org).toEqual({});
	});

	it("does not hand off an identified user as an anonymous identity", async () => {
		vi.useFakeTimers();
		const fetch = vi.fn(async () => new Response("{}"));
		const client = await create({ fetch });
		const anonymousId = client.distinctId;
		await client.identify("A");
		await vi.advanceTimersByTimeAsync(5);
		expect(bodyOf(fetch).$anon_distinct_id).toBe(anonymousId);
		await client.identify("B");
		await vi.advanceTimersByTimeAsync(5);
		expect(bodyOf(fetch, -1)).toMatchObject({ distinct_id: "B" });
		expect(bodyOf(fetch, -1).$anon_distinct_id).not.toBe("A");
	});

	it("uses bootstrap ahead of previously persisted evaluations", async () => {
		const storage = new MemoryStorage();
		const sibling = await create({ storage, flags: { featureFlagEvaluation: false } });
		extensionOf(sibling).updateFlags({ test: "old" });
		const bootstrapped = await create({
			storage,
			flags: { featureFlagEvaluation: false, bootstrap: { featureFlags: { test: "new" } } },
		});
		expect(extensionOf(bootstrapped).getFeatureFlag("test")?.variant).toBe("new");
	});

	it("contains failing flags setup while keeping core capture usable", async () => {
		const client = await create({
			extensions: [
				{
					name: "featureFlags",
					setup() {
						throw new Error("setup");
					},
				},
			],
		});
		expect(client.getExtension("featureFlags")).toBeUndefined();
		const captured = vi.fn();
		client.onEvent(captured);
		client.capture("still works");
		expect(captured).toHaveBeenCalledOnce();
	});

	it("disposal prevents pending requests and extension callbacks", async () => {
		vi.useFakeTimers();
		const fetch = vi.fn();
		const client = await create({ fetch });
		const extension = extensionOf(client);
		const callback = vi.fn();
		extension.onFeatureFlags(callback);
		await client.dispose();
		extension.updateFlags({ late: true });
		await vi.advanceTimersByTimeAsync(10);
		expect(fetch).not.toHaveBeenCalled();
		expect(callback).not.toHaveBeenCalled();
		expect(extension.getFeatureFlag("late")).toBeUndefined();
	});

	it("retains flags across core writes and reloads through client persistence", async () => {
		const storage = new MemoryStorage();
		const first = await create({ storage, flags: { featureFlagEvaluation: false } });
		extensionOf(first).updateFlags({ saved: "blue", settings: { enabled: true } });
		first.kv.set("unrelated", 1);
		await first.group("organization", "team");
		await first.dispose();

		const reloaded = await create({ storage, flags: { featureFlagEvaluation: false } });
		expect(extensionOf(reloaded).getFeatureFlag("saved")).toMatchObject({ variant: "blue" });
		expect(extensionOf(reloaded).getFeatureFlagPayload("settings")).toEqual({ enabled: true });
		expect(reloaded.kv.get("unrelated")).toBe(1);
		reloaded.reset();
		expect(extensionOf(reloaded).getFeatureFlag("saved")).toBeUndefined();
		await reloaded.dispose();

		const reset = await create({ storage, flags: { featureFlagEvaluation: false } });
		expect(extensionOf(reset).getFeatureFlag("saved")).toBeUndefined();
	});

	it("honors custom persistence keys and storage:false", async () => {
		const storage = new MemoryStorage();
		const client = await create({
			storage,
			persistenceKey: "custom",
			flags: { featureFlagEvaluation: false },
		});
		extensionOf(client).updateFlags({ durable: true });
		expect(storage.getItem("custom")).toContain("durable");
		const memory = await create({ flags: { featureFlagEvaluation: false } });
		extensionOf(memory).updateFlags({ local: true });
		expect(extensionOf(memory).getFeatureFlag("local")?.enabled).toBe(true);
		expect(storage.getItem("custom")).not.toContain("local");
	});
});

describe("a server-rendered page's bootstrap", () => {
	// What a server writes as `window.__PLOVENT_BOOTSTRAP__`: the visitor it
	// chose, and the `/flags` v3 answer `fetchFlags` got for them.
	const pageBootstrap = (): FlagsBootstrap =>
		JSON.parse(
			JSON.stringify({
				distinctId: "visitor-1",
				isIdentified: false,
				response: {
					flags: {
						hero: record("hero", "b", {
							reason: { code: "experiment_split", condition_index: 0, description: "Split" },
							metadata: {
								id: 4,
								version: 2,
								config_version: 2,
								payload: null,
								has_experiment: true,
								experiment_id: 9,
								variant_key: "test",
							},
						}),
					},
					errorsWhileComputingFlags: false,
					requestId: "00000000-0000-4000-8000-0000000000ee",
					evaluatedAt: 1_700_000_000_000,
				},
			}),
		) as FlagsBootstrap;

	it("feeds the client and its flags from __PLOVENT_BOOTSTRAP__ on a first visit", async () => {
		vi.useFakeTimers();
		const scope = globalThis as { __PLOVENT_BOOTSTRAP__?: FlagsBootstrap };
		scope.__PLOVENT_BOOTSTRAP__ = pageBootstrap();
		const fetch = vi.fn(() => new Promise<Response>(() => {}));
		const client = await create({
			fetch,
			bootstrap: scope.__PLOVENT_BOOTSTRAP__,
			extensions: [flags({ bootstrap: scope.__PLOVENT_BOOTSTRAP__ })],
		});
		const captured = vi.fn();
		client.onEvent(captured);

		expect(client.distinctId).toBe("visitor-1");
		expect(extensionOf(client).hasLoadedFlags).toBe(true);
		expect(extensionOf(client).getFeatureFlagValue("hero")).toBe("b");
		expect(captured.mock.calls[0]![0]).toMatchObject({
			event: "$feature_flag_called",
			properties: {
				$feature_flag: "hero",
				$feature_flag_response: "b",
				$feature_flag_reason_code: "experiment_split",
				$feature_flag_variant: "test",
				$feature_flag_experiment_id: 9,
				$feature_flag_bootstrapped_response: "b",
				$used_bootstrap_value: true,
				$feature_flag_request_id: "00000000-0000-4000-8000-0000000000ee",
			},
		});
		// Bootstrapped, so the page does not ask again until it refreshes.
		await vi.advanceTimersByTimeAsync(10);
		expect(fetch).not.toHaveBeenCalled();
	});

	it("asks /flags behind a bootstrap its server could not finish, and lays the answer over", async () => {
		vi.useFakeTimers();
		// As `@plovent/worker` writes it where it decides a page's flags itself: `partial`, the
		// flags that need the stored person left out.
		const bootstrap = { ...pageBootstrap(), partial: true };
		const asked: string[] = [];
		const fetch = vi.fn(async (input: RequestInfo | URL) => {
			const url = new URL(String(input));
			asked.push(url.pathname);
			return Response.json(
				url.pathname.endsWith("/flags/")
					? {
							flags: { hero: record("hero", "b"), "by-email": record("by-email", true) },
							errorsWhileComputingFlags: false,
							requestId: "00000000-0000-4000-8000-0000000000ff",
						}
					: {},
			);
		});
		const client = await create({ fetch, bootstrap, extensions: [flags({ bootstrap })] });
		const extension = extensionOf(client);
		// The page starts with what its server decided, waiting for nothing.
		expect(extension.hasLoadedFlags).toBe(true);
		expect(extension.getFeatureFlagValue("hero", { sendEvent: false })).toBe("b");
		expect(extension.getFeatureFlagValue("by-email", { sendEvent: false })).toBeUndefined();
		await vi.advanceTimersByTimeAsync(10);
		expect(asked.filter((path) => path.endsWith("/flags/"))).toHaveLength(1);
		expect(extension.getFeatureFlagValue("by-email", { sendEvent: false })).toBe(true);
		expect(extension.getFeatureFlagValue("hero", { sendEvent: false, fresh: true })).toBe("b");
	});

	it("leaves a returning visitor's identity and flags to them", async () => {
		const storage = new MemoryStorage();
		const returning = await create({ storage, flags: { featureFlagEvaluation: false } });
		const visitor = returning.distinctId;
		await returning.dispose();

		const bootstrap = pageBootstrap();
		const client = await create({
			storage,
			bootstrap,
			extensions: [flags({ featureFlagEvaluation: false, bootstrap })],
		});
		expect(client.distinctId).toBe(visitor);
		expect(extensionOf(client).getFeatureFlagValue("hero")).toBeUndefined();
	});

	it("is nothing where the page wrote none", async () => {
		const scope = globalThis as { __PLOVENT_BOOTSTRAP__?: FlagsBootstrap };
		const client = await create({
			bootstrap: scope.__PLOVENT_BOOTSTRAP__,
			extensions: [flags({ featureFlagEvaluation: false, bootstrap: scope.__PLOVENT_BOOTSTRAP__ })],
		});
		expect(client.distinctId).not.toBe("visitor-1");
		expect(extensionOf(client).hasLoadedFlags).toBe(false);
	});
});
