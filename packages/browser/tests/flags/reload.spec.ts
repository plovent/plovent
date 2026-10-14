/*
 * Ported from PostHog (MIT, (c) PostHog Inc.), commit
 * 524cc47fa90e521e9c3fa65d09bba87c1b5c7e2a:
 * posthog-js packages/browser-common/tests/feature-flags-reload.spec.ts and
 * feature-flags.spec.ts. Both run without a DOM, as upstream's do.
 *
 * Changed for plovent: answers are `/flags` v3's, so a legacy v1 answer
 * (`featureFlags`) is an error here rather than a load, and a bootstrap's
 * payload is its record's.
 */

import type { ApiResponse } from "../../src/common/index.ts";
import {
	ENABLED_FEATURE_FLAGS,
	type FeatureFlagsConfig,
	FeatureFlagsCore,
	PERSISTENCE_FEATURE_FLAG_DETAILS,
} from "../../src/flags/feature-flags.ts";
import { createTestClient } from "../support/test-client.ts";
import { answer, createConfig, type MutableConfig, record } from "./helpers.ts";

const instances: FeatureFlagsCore[] = [];
async function setup(overrides: Partial<FeatureFlagsConfig> = {}) {
	const config: MutableConfig = createConfig(overrides);
	const client = createTestClient();
	const flags = new FeatureFlagsCore({ get: () => config });
	instances.push(flags);
	await flags.setup(client);
	return { flags, client, config };
}

beforeEach(() => vi.useFakeTimers());
afterEach(() => {
	instances.splice(0).forEach((flags) => flags.dispose());
	vi.useRealTimers();
	vi.restoreAllMocks();
	vi.unstubAllGlobals();
});

describe("awaitable feature flag reloads", () => {
	it("coalesces debounced callers and resolves after flags are applied", async () => {
		const { flags, client } = await setup();
		const request = vi
			.spyOn(client, "sendRequest")
			.mockResolvedValue({ statusCode: 200, json: answer({ test: "fresh" }) });
		const first = flags.reloadFeatureFlagsAsync();
		const second = flags.reloadFeatureFlagsAsync();
		await vi.advanceTimersByTimeAsync(5);
		expect(await first).toEqual({ status: "loaded" });
		expect(await second).toEqual({ status: "loaded" });
		expect(request).toHaveBeenCalledTimes(1);
		expect(flags.getFeatureFlagValue("test")).toBe("fresh");
	});

	it("does not resolve from bootstrap, injected values or an earlier in-flight request", async () => {
		const { flags, client } = await setup({ bootstrap: { featureFlags: { test: "bootstrap" } } });
		const responses: Array<(response: ApiResponse) => void> = [];
		const request = vi
			.spyOn(client, "sendRequest")
			.mockImplementation(() => new Promise((resolve) => responses.push(resolve)));
		const first = flags.reloadFeatureFlagsAsync();
		await vi.advanceTimersByTimeAsync(5);
		const settled = vi.fn();
		const second = flags.reloadFeatureFlagsAsync().then(settled);
		flags.updateFlags({ test: "local" });
		await vi.advanceTimersByTimeAsync(5);
		expect(settled).not.toHaveBeenCalled();
		responses[0]!({ statusCode: 200, json: answer({ test: "first" }) });
		await vi.advanceTimersByTimeAsync(0);
		expect(await first).toEqual({ status: "loaded" });
		expect(request).toHaveBeenCalledTimes(2);
		expect(settled).not.toHaveBeenCalled();
		responses[1]!({ statusCode: 200, json: answer({ test: "second" }) });
		await second;
		expect(settled).toHaveBeenCalledWith({ status: "loaded" });
		expect(flags.getFeatureFlagValue("test")).toBe("second");
	});

	it.each<ApiResponse>([
		{ statusCode: 200 },
		{ statusCode: 200, json: {} },
		{ statusCode: 500, json: {} },
		{ statusCode: 0, error: new Error("network") },
		{ statusCode: 200, json: { errorsWhileComputingFlags: true, flags: {} } },
		{ statusCode: 200, json: { quotaLimited: ["feature_flags"] } },
		// PostHog's legacy v1 answer: not v3, so nothing loaded.
		{ statusCode: 200, json: { featureFlags: { legacy: true } } },
	])("reports request and evaluation failures: %j", async (response) => {
		const { flags, client } = await setup();
		vi.spyOn(client, "sendRequest").mockResolvedValue(response);
		const reload = flags.reloadFeatureFlagsAsync();
		await vi.advanceTimersByTimeAsync(5);
		expect(await reload).toEqual({ status: "error" });
	});

	it.each(["throw", "reject"])(
		"settles a transport %s without a persisted fallback",
		async (mode) => {
			const { flags, client } = await setup();
			vi.spyOn(client, "sendRequest").mockImplementation(() => {
				if (mode === "throw") throw new Error("network");
				return Promise.reject(new Error("network"));
			});
			const reload = flags.reloadFeatureFlagsAsync();
			await vi.advanceTimersByTimeAsync(5);
			expect(await reload).toEqual({ status: "error" });
		},
	);

	it.each([{ flags: {} }, { flags: {}, errorsWhileComputingFlags: false }])(
		"treats an empty successful evaluation as loaded: %j",
		async (json) => {
			const { flags, client } = await setup();
			vi.spyOn(client, "sendRequest").mockResolvedValue({ statusCode: 200, json });
			const reload = flags.reloadFeatureFlagsAsync();
			await vi.advanceTimersByTimeAsync(5);
			expect(await reload).toEqual({ status: "loaded" });
		},
	);

	it.each([{ featureFlagsDisabled: true }, { remoteRequestsDisabled: true }])(
		"skips disabled evaluation: %j",
		async (config) => {
			const { flags, client } = await setup(config);
			expect(await flags.reloadFeatureFlagsAsync()).toEqual({ status: "skipped" });
			expect(client.sentRequests).toEqual([]);
		},
	);

	it("skips paused evaluation and requests disabled during debounce", async () => {
		const { flags, client, config } = await setup();
		flags.setReloadingPaused(true);
		expect(await flags.reloadFeatureFlagsAsync()).toEqual({ status: "skipped" });
		flags.setReloadingPaused(false);
		const reload = flags.reloadFeatureFlagsAsync();
		config.remoteRequestsDisabled = true;
		await vi.advanceTimersByTimeAsync(5);
		expect(await reload).toEqual({ status: "skipped" });
		expect(client.sentRequests).toEqual([]);
	});

	it("settles reloads when requests are disabled during retry backoff", async () => {
		const { flags, client, config } = await setup();
		const request = vi.spyOn(client, "sendRequest").mockResolvedValue({ statusCode: 502 });
		const settled = vi.fn();
		const reload = flags.reloadFeatureFlagsAsync().then(settled);
		await vi.advanceTimersByTimeAsync(5);
		expect(request).toHaveBeenCalledTimes(1);
		config.remoteRequestsDisabled = true;
		await vi.advanceTimersByTimeAsync(500);
		expect(settled).toHaveBeenCalledWith({ status: "skipped" });
		await reload;
		expect(request).toHaveBeenCalledTimes(1);
		config.remoteRequestsDisabled = false;
		request.mockResolvedValue({ statusCode: 200, json: { flags: {} } });
		const next = flags.reloadFeatureFlagsAsync();
		await vi.advanceTimersByTimeAsync(5);
		expect(await next).toEqual({ status: "loaded" });
	});

	it("skips new callers after the reachability circuit breaker trips", async () => {
		const { flags, client } = await setup();
		vi.stubGlobal("window", { navigator: { onLine: true } });
		vi.spyOn(client, "sendRequest").mockResolvedValue({ statusCode: 0 });
		for (let i = 0; i < 3; i++) {
			const reload = flags.reloadFeatureFlagsAsync();
			await vi.advanceTimersByTimeAsync(5);
			expect(await reload).toEqual({ status: "error" });
		}
		expect(await flags.reloadFeatureFlagsAsync()).toEqual({ status: "skipped" });
	});

	it.each(["reset", "dispose"] as const)(
		"cancels pending and in-flight reloads on %s",
		async (operation) => {
			const { flags, client } = await setup();
			vi.spyOn(client, "sendRequest").mockImplementation(() => new Promise(() => {}));
			const active = flags.reloadFeatureFlagsAsync();
			await vi.advanceTimersByTimeAsync(5);
			const pending = flags.reloadFeatureFlagsAsync();
			flags[operation]();
			expect(await active).toEqual({ status: "cancelled" });
			expect(await pending).toEqual({ status: "cancelled" });
		},
	);

	it("does not settle a post-reset reload from the obsolete response", async () => {
		const { flags, client } = await setup();
		const responses: Array<(response: ApiResponse) => void> = [];
		vi.spyOn(client, "sendRequest").mockImplementation(
			() => new Promise((resolve) => responses.push(resolve)),
		);
		const old = flags.reloadFeatureFlagsAsync();
		await vi.advanceTimersByTimeAsync(5);
		flags.reset();
		expect(await old).toEqual({ status: "cancelled" });
		const settled = vi.fn();
		const fresh = flags.reloadFeatureFlagsAsync().then(settled);
		responses[0]!({ statusCode: 200, json: answer({ old: true }) });
		await vi.advanceTimersByTimeAsync(5);
		expect(settled).not.toHaveBeenCalled();
		responses[1]!({ statusCode: 200, json: answer({ fresh: true }) });
		await fresh;
		expect(settled).toHaveBeenCalledWith({ status: "loaded" });
		expect(flags.getFeatureFlagValue("old")).toBeUndefined();
		expect(flags.getFeatureFlagValue("fresh")).toBe(true);
	});
});

describe("FeatureFlagsCore with a shared Client", () => {
	it("uses transient bootstrap values without replacing durable flags", async () => {
		const client = createTestClient();
		client.kv.set(ENABLED_FEATURE_FLAGS, { flag: "cached" });
		const config = createConfig({
			bootstrap: {
				response: {
					flags: {
						flag: record("flag", "bootstrap", {
							metadata: { id: 1, version: 1, config_version: 2, payload: { source: "bootstrap" } },
						}),
					},
					errorsWhileComputingFlags: false,
				},
			},
		});
		const flags = new FeatureFlagsCore({ get: () => config });

		expect(client.sentRequests).toEqual([]);
		expect(client.capturedEvents).toEqual([]);
		await flags.setup(client);

		expect(flags.getFeatureFlagValue("flag", { sendEvent: false })).toBe("bootstrap");
		expect(flags.getFeatureFlagPayload("flag")).toEqual({ source: "bootstrap" });
		expect(client.kv.get(ENABLED_FEATURE_FLAGS)).toEqual({ flag: "cached" });
		client.capture("test");
		expect(client.capturedEvents[0]?.properties["$feature/flag"]).toBe("bootstrap");

		flags.dispose();
		flags.dispose();
		client.capture("after disposal");
		expect(client.capturedEvents[1]?.properties).not.toHaveProperty("$feature/flag");
	});

	it("loads flags through the shared transport and persists the response before callbacks", async () => {
		const client = createTestClient({
			requestResponse: {
				statusCode: 200,
				json: {
					flags: {
						flag: record("flag", true, {
							metadata: { id: 1, version: 1, config_version: 2, payload: { value: 1 } },
						}),
					},
					errorsWhileComputingFlags: false,
				},
			},
		});
		const config = createConfig({
			evaluationContexts: ["production"],
			flagKeys: ["flag"],
			requestTimeoutMs: 1234,
		});
		const flags = new FeatureFlagsCore({ get: () => config });
		await flags.setup(client);
		const callback = vi.fn(() => ({
			flags: client.kv.get(ENABLED_FEATURE_FLAGS),
			details: client.kv.get(PERSISTENCE_FEATURE_FLAG_DETAILS),
		}));
		flags.onFeatureFlags(callback);
		flags.ensureFlagsLoaded();
		await vi.advanceTimersByTimeAsync(5);

		expect(client.sentRequests).toEqual([
			{
				path: "/flags/?v=3",
				init: expect.objectContaining({
					target: "flags",
					method: "POST",
					sentAt: "body",
					timeoutMs: 1234,
					body: expect.objectContaining({
						token: client.projectToken,
						distinct_id: client.distinctId,
						evaluation_contexts: ["production"],
						flag_keys: ["flag"],
					}),
				}),
			},
		]);
		expect(callback).toHaveBeenCalledWith(
			[expect.objectContaining({ key: "flag", value: true, payload: { value: 1 } })],
			{ errorsLoading: false },
		);
		expect(callback).toHaveReturnedWith({
			flags: { flag: true },
			details: { flag: expect.objectContaining({ value: true }) },
		});
		expect(flags.getFeatureFlagValue("flag")).toBe(true);
		expect(client.capturedEvents[0]).toMatchObject({ event: "$feature_flag_called" });
		flags.dispose();
	});

	it("reads configuration changes from the supplied source and disables requests", async () => {
		const client = createTestClient();
		let config = createConfig();
		const flags = new FeatureFlagsCore({ get: () => config });
		await flags.setup(client);
		config = createConfig({ featureFlagsDisabled: true });
		flags.reloadFeatureFlags();
		await vi.advanceTimersByTimeAsync(5);
		expect(client.sentRequests).toEqual([]);
		flags.dispose();
	});

	it("does not finish setup after disposal while KV initialization is pending", async () => {
		const client = createTestClient();
		let finishInitialization!: () => void;
		vi.spyOn(client.kv, "initialize").mockImplementation(
			() => new Promise<void>((resolve) => (finishInitialization = resolve)),
		);
		const registerProperties = vi.spyOn(client, "registerDynamicEventProperties");
		const flags = new FeatureFlagsCore({ get: () => createConfig() });
		const setup = flags.setup(client);
		flags.dispose();
		finishInitialization();
		await setup;
		expect(registerProperties).not.toHaveBeenCalled();
		expect(client.sentRequests).toEqual([]);
	});
});
