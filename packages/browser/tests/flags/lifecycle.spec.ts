// @vitest-environment jsdom
/*
 * Ported from PostHog (MIT, (c) PostHog Inc.), commit
 * 524cc47fa90e521e9c3fa65d09bba87c1b5c7e2a:
 * posthog-js packages/browser-common/tests/feature-flags-lifecycle.spec.ts.
 *
 * Changed for Plovent: answers are `/flags` v3's, and a bootstrap's payload
 * is its record's. Not ported, as their features are not in this client: the
 * legacy `initialize`/`destroy` facade, reloading callbacks and early access
 * enrollment. Upstream's snapshot of a v2 answer's persistence is an explicit
 * expectation of a v3 answer's here.
 */

import type { ApiResponse, Logger } from "../../src/common/index.ts";
import {
	ENABLED_FEATURE_FLAGS,
	FeatureFlagError,
	FeatureFlagsCore,
	PERSISTENCE_ACTIVE_FEATURE_FLAGS,
	PERSISTENCE_FEATURE_FLAG_DETAILS,
	PERSISTENCE_FEATURE_FLAG_ERRORS,
	PERSISTENCE_FEATURE_FLAG_EVALUATED_AT,
	PERSISTENCE_FEATURE_FLAG_REQUEST_ID,
	PERSISTENCE_MINIMAL_FLAG_CALLED_EVENTS,
} from "../../src/flags/feature-flags.ts";
import { answer, createConfig, createFlagsClient, record, remoteOf } from "./helpers.ts";

const context = {
	event: "test",
	uuid: "test-uuid",
	timestamp: new Date(0),
	sessionId: "test-session-id",
	windowId: "test-window-id",
};

describe("FeatureFlagsCore extension lifecycle", () => {
	beforeEach(() => {
		vi.useFakeTimers();
	});

	afterEach(() => {
		vi.useRealTimers();
		vi.restoreAllMocks();
	});

	it("has a side-effect-free constructor and disposes setup listeners idempotently", () => {
		const client = createFlagsClient();
		const addWindowListener = vi.spyOn(window, "addEventListener");
		const removeWindowListener = vi.spyOn(window, "removeEventListener");
		const addDocumentListener = vi.spyOn(document, "addEventListener");
		const removeDocumentListener = vi.spyOn(document, "removeEventListener");
		const featureFlags = new FeatureFlagsCore({
			get: () => createConfig({ refreshIntervalMs: 60_000 }),
		});

		expect(addWindowListener).not.toHaveBeenCalled();
		expect(addDocumentListener).not.toHaveBeenCalled();
		void featureFlags.setup(client);
		// Its remote half, which listens, starts with the first request.
		expect(addWindowListener).not.toHaveBeenCalled();
		featureFlags.ensureFlagsLoaded();
		expect(addWindowListener).toHaveBeenCalledWith("online", expect.any(Function), {
			passive: true,
		});
		expect(addDocumentListener).toHaveBeenCalledWith("visibilitychange", expect.any(Function), {
			passive: true,
		});
		expect(addDocumentListener).toHaveBeenCalledWith("click", expect.any(Function), {
			capture: true,
			passive: true,
		});

		featureFlags.dispose();
		featureFlags.dispose();
		expect(removeWindowListener).toHaveBeenCalledTimes(1);
		expect(removeWindowListener).toHaveBeenCalledWith("online", expect.any(Function));
		expect(removeDocumentListener).toHaveBeenCalledTimes(6);
		expect(removeDocumentListener).toHaveBeenCalledWith("visibilitychange", expect.any(Function));
		expect(removeDocumentListener).toHaveBeenCalledWith("click", expect.any(Function), {
			capture: true,
		});
	});

	describe("automatic refresh", () => {
		const refreshIntervalMs = 60_000;
		const defaultRefreshIntervalMs = 5 * 60_000;
		const maxIdleRefreshIntervalMs = 60 * 60_000;
		let featureFlags: FeatureFlagsCore | undefined;

		const setVisibilityState = (state: DocumentVisibilityState): void => {
			Object.defineProperty(document, "visibilityState", { value: state, configurable: true });
		};

		const setupFeatureFlags = async (interval?: number): Promise<FeatureFlagsCore> => {
			featureFlags = new FeatureFlagsCore({
				get: () =>
					createConfig({
						refreshIntervalMs: interval ?? defaultRefreshIntervalMs,
						idleRefreshBackoff: interval === undefined,
					}),
			});
			await featureFlags.setup(createFlagsClient());
			return featureFlags;
		};

		const setupFeatureFlagsWithInternalInterval = async (
			refreshIntervalMs?: number,
		): Promise<FeatureFlagsCore> => {
			const config = createConfig();
			featureFlags = new FeatureFlagsCore({
				get: () => ({
					...config,
					...(refreshIntervalMs === undefined ? {} : { refreshIntervalMs }),
				}),
			});
			await featureFlags.setup(createFlagsClient());
			return featureFlags;
		};

		beforeEach(() => {
			setVisibilityState("visible");
		});

		afterEach(() => {
			featureFlags?.dispose();
			featureFlags = undefined;
			setVisibilityState("visible");
		});

		it("does not start when the internal refresh interval is undefined", async () => {
			const featureFlags = await setupFeatureFlagsWithInternalInterval();
			const reloadFeatureFlags = vi
				.spyOn(featureFlags, "reloadFeatureFlags")
				.mockImplementation(() => {});

			vi.advanceTimersByTime(defaultRefreshIntervalMs);
			document.dispatchEvent(new Event("visibilitychange"));

			expect(reloadFeatureFlags).not.toHaveBeenCalled();
		});

		it.each([0, -1])("does not start when the public refresh interval is %s", async (interval) => {
			const featureFlags = await setupFeatureFlags(interval);
			const reloadFeatureFlags = vi
				.spyOn(featureFlags, "reloadFeatureFlags")
				.mockImplementation(() => {});

			vi.advanceTimersByTime(defaultRefreshIntervalMs);
			document.dispatchEvent(new Event("visibilitychange"));

			expect(reloadFeatureFlags).not.toHaveBeenCalled();
		});

		it.each([refreshIntervalMs, defaultRefreshIntervalMs, maxIdleRefreshIntervalMs * 2])(
			"keeps the explicit %s ms interval fixed on an idle page",
			async (interval) => {
				const featureFlags = await setupFeatureFlags(interval);
				const reloadFeatureFlags = vi
					.spyOn(featureFlags, "reloadFeatureFlags")
					.mockImplementation(() => {});

				for (let i = 1; i <= 5; i++) {
					vi.advanceTimersByTime(interval);
					expect(reloadFeatureFlags).toHaveBeenCalledTimes(i);
				}
			},
		);

		it("reloads flags on the configured interval while visible", async () => {
			const featureFlags = await setupFeatureFlags(refreshIntervalMs);
			const reloadFeatureFlags = vi
				.spyOn(featureFlags, "reloadFeatureFlags")
				.mockImplementation(() => {});

			vi.advanceTimersByTime(refreshIntervalMs - 1);
			expect(reloadFeatureFlags).not.toHaveBeenCalled();

			vi.advanceTimersByTime(1);
			expect(reloadFeatureFlags).toHaveBeenCalledTimes(1);
		});

		it("reloads due flags when a hidden page becomes visible", async () => {
			const featureFlags = await setupFeatureFlags(refreshIntervalMs);
			const reloadFeatureFlags = vi
				.spyOn(featureFlags, "reloadFeatureFlags")
				.mockImplementation(() => {});

			setVisibilityState("hidden");
			vi.advanceTimersByTime(refreshIntervalMs);
			expect(reloadFeatureFlags).not.toHaveBeenCalled();

			setVisibilityState("visible");
			document.dispatchEvent(new Event("visibilitychange"));
			expect(reloadFeatureFlags).toHaveBeenCalledTimes(1);
		});

		it("starts a full interval after a visibility refresh", async () => {
			const featureFlags = await setupFeatureFlags(refreshIntervalMs);
			const reloadFeatureFlags = vi
				.spyOn(featureFlags, "reloadFeatureFlags")
				.mockImplementation(() => {});

			setVisibilityState("hidden");
			vi.advanceTimersByTime(refreshIntervalMs + refreshIntervalMs / 2);
			setVisibilityState("visible");
			document.dispatchEvent(new Event("visibilitychange"));
			expect(reloadFeatureFlags).toHaveBeenCalledTimes(1);

			vi.advanceTimersByTime(refreshIntervalMs - 1);
			expect(reloadFeatureFlags).toHaveBeenCalledTimes(1);
			vi.advanceTimersByTime(1);
			expect(reloadFeatureFlags).toHaveBeenCalledTimes(2);
		});

		it("reloads due flags on return to visibility after an earlier interaction", async () => {
			const featureFlags = await setupFeatureFlags(refreshIntervalMs);
			const reloadFeatureFlags = vi
				.spyOn(featureFlags, "reloadFeatureFlags")
				.mockImplementation(() => {});

			vi.advanceTimersByTime(refreshIntervalMs / 2);
			document.dispatchEvent(new Event("click"));
			expect(reloadFeatureFlags).not.toHaveBeenCalled();

			setVisibilityState("hidden");
			vi.advanceTimersByTime(refreshIntervalMs);
			expect(reloadFeatureFlags).not.toHaveBeenCalled();

			setVisibilityState("visible");
			document.dispatchEvent(new Event("visibilitychange"));
			expect(reloadFeatureFlags).toHaveBeenCalledTimes(1);
		});

		it("does not reload flags when the page becomes visible before the interval elapses", async () => {
			const featureFlags = await setupFeatureFlags(refreshIntervalMs);
			const reloadFeatureFlags = vi
				.spyOn(featureFlags, "reloadFeatureFlags")
				.mockImplementation(() => {});

			setVisibilityState("hidden");
			vi.advanceTimersByTime(refreshIntervalMs - 1);
			setVisibilityState("visible");
			document.dispatchEvent(new Event("visibilitychange"));

			expect(reloadFeatureFlags).not.toHaveBeenCalled();
		});

		it("backs off the implicit default while the visible page has no user interaction", async () => {
			const refreshIntervalMs = defaultRefreshIntervalMs;
			const featureFlags = await setupFeatureFlags();
			const reloadFeatureFlags = vi
				.spyOn(featureFlags, "reloadFeatureFlags")
				.mockImplementation(() => {});

			vi.advanceTimersByTime(refreshIntervalMs);
			expect(reloadFeatureFlags).toHaveBeenCalledTimes(1);

			// The second refresh now needs two intervals, the third one four.
			vi.advanceTimersByTime(refreshIntervalMs);
			expect(reloadFeatureFlags).toHaveBeenCalledTimes(1);
			vi.advanceTimersByTime(refreshIntervalMs);
			expect(reloadFeatureFlags).toHaveBeenCalledTimes(2);

			vi.advanceTimersByTime(refreshIntervalMs * 3);
			expect(reloadFeatureFlags).toHaveBeenCalledTimes(2);
			vi.advanceTimersByTime(refreshIntervalMs);
			expect(reloadFeatureFlags).toHaveBeenCalledTimes(3);
		});

		it("continues refreshing at the maximum idle interval", async () => {
			const featureFlags = await setupFeatureFlags();
			const reloadFeatureFlags = vi
				.spyOn(featureFlags, "reloadFeatureFlags")
				.mockImplementation(() => {});

			for (let i = 0; i < 20; i++) {
				vi.advanceTimersByTime(maxIdleRefreshIntervalMs);
			}
			expect(remoteOf(featureFlags)._dueRefreshIntervalMs).toBe(maxIdleRefreshIntervalMs);

			const refreshCount = reloadFeatureFlags.mock.calls.length;
			vi.advanceTimersByTime(maxIdleRefreshIntervalMs);
			expect(reloadFeatureFlags).toHaveBeenCalledTimes(refreshCount + 1);
		});

		it("returns to the default interval after a user interaction", async () => {
			const refreshIntervalMs = defaultRefreshIntervalMs;
			const featureFlags = await setupFeatureFlags();
			const reloadFeatureFlags = vi
				.spyOn(featureFlags, "reloadFeatureFlags")
				.mockImplementation(() => {});

			vi.advanceTimersByTime(refreshIntervalMs * 3);
			expect(reloadFeatureFlags).toHaveBeenCalledTimes(2);

			document.dispatchEvent(new Event("click"));
			vi.advanceTimersByTime(refreshIntervalMs);
			expect(reloadFeatureFlags).toHaveBeenCalledTimes(3);

			document.dispatchEvent(new Event("keydown"));
			vi.advanceTimersByTime(refreshIntervalMs);
			expect(reloadFeatureFlags).toHaveBeenCalledTimes(4);
		});

		it("reloads due flags on a user interaction after a long idle period", async () => {
			const refreshIntervalMs = defaultRefreshIntervalMs;
			const featureFlags = await setupFeatureFlags();
			const reloadFeatureFlags = vi
				.spyOn(featureFlags, "reloadFeatureFlags")
				.mockImplementation(() => {});

			vi.advanceTimersByTime(refreshIntervalMs * 3);
			expect(reloadFeatureFlags).toHaveBeenCalledTimes(2);

			// The next scheduled refresh is four intervals away, the interaction brings it forward.
			vi.advanceTimersByTime(refreshIntervalMs);
			document.dispatchEvent(new Event("wheel"));
			expect(reloadFeatureFlags).toHaveBeenCalledTimes(3);
		});

		it("keeps backing off when only a scroll event fires", async () => {
			const refreshIntervalMs = defaultRefreshIntervalMs;
			const featureFlags = await setupFeatureFlags();
			const reloadFeatureFlags = vi
				.spyOn(featureFlags, "reloadFeatureFlags")
				.mockImplementation(() => {});

			vi.advanceTimersByTime(refreshIntervalMs);
			expect(reloadFeatureFlags).toHaveBeenCalledTimes(1);

			// A carousel scrolling itself is not a user interaction, so the next refresh still
			// needs two intervals.
			document.dispatchEvent(new Event("scroll"));
			vi.advanceTimersByTime(refreshIntervalMs);
			expect(reloadFeatureFlags).toHaveBeenCalledTimes(1);
			vi.advanceTimersByTime(refreshIntervalMs);
			expect(reloadFeatureFlags).toHaveBeenCalledTimes(2);
		});

		it("does not reload flags on a user interaction before the interval elapses", async () => {
			const featureFlags = await setupFeatureFlags(refreshIntervalMs);
			const reloadFeatureFlags = vi
				.spyOn(featureFlags, "reloadFeatureFlags")
				.mockImplementation(() => {});

			vi.advanceTimersByTime(refreshIntervalMs - 1);
			document.dispatchEvent(new Event("click"));

			expect(reloadFeatureFlags).not.toHaveBeenCalled();
		});

		it("keeps automatic refresh active after flag state resets", async () => {
			const featureFlags = await setupFeatureFlags(refreshIntervalMs);
			const reloadFeatureFlags = vi
				.spyOn(featureFlags, "reloadFeatureFlags")
				.mockImplementation(() => {});

			featureFlags.reset();
			vi.advanceTimersByTime(refreshIntervalMs);

			expect(reloadFeatureFlags).toHaveBeenCalledTimes(1);
		});

		it("stops automatic refresh on dispose", async () => {
			const featureFlags = await setupFeatureFlags(refreshIntervalMs);
			const reloadFeatureFlags = vi
				.spyOn(featureFlags, "reloadFeatureFlags")
				.mockImplementation(() => {});

			featureFlags.dispose();
			vi.advanceTimersByTime(refreshIntervalMs);
			document.dispatchEvent(new Event("visibilitychange"));

			expect(reloadFeatureFlags).not.toHaveBeenCalled();
		});

		it("does not start without a document", async () => {
			const client = createFlagsClient();
			const config = createConfig();
			const setRefreshInterval = vi.spyOn(globalThis, "setInterval");
			const addDocumentListener = vi.spyOn(document, "addEventListener");
			setRefreshInterval.mockClear();
			addDocumentListener.mockClear();
			const originalDocument = globalThis.document;
			vi.stubGlobal("document", undefined);

			try {
				const noDocumentFeatureFlags = new FeatureFlagsCore({
					get: () => ({ ...config, refreshIntervalMs }),
				});

				await noDocumentFeatureFlags.setup(client);
				noDocumentFeatureFlags.ensureFlagsLoaded();

				expect(remoteOf(noDocumentFeatureFlags)._refreshInterval).toBeUndefined();
				noDocumentFeatureFlags.dispose();
			} finally {
				vi.stubGlobal("document", originalDocument);
			}

			expect(setRefreshInterval).not.toHaveBeenCalled();
			expect(addDocumentListener).not.toHaveBeenCalledWith(
				"visibilitychange",
				expect.any(Function),
				expect.anything(),
			);
			client.dispose();
		});

		it("starts without a document event API", async () => {
			const addEventListener = document.addEventListener;
			Object.defineProperty(document, "addEventListener", { value: undefined, configurable: true });

			try {
				const featureFlags = await setupFeatureFlags(refreshIntervalMs);
				const reloadFeatureFlags = vi
					.spyOn(featureFlags, "reloadFeatureFlags")
					.mockImplementation(() => {});

				vi.advanceTimersByTime(refreshIntervalMs);

				expect(reloadFeatureFlags).toHaveBeenCalledTimes(1);
			} finally {
				Object.defineProperty(document, "addEventListener", {
					value: addEventListener,
					configurable: true,
				});
			}
		});
	});

	it("does not send a debounced request after reset", () => {
		const client = createFlagsClient();
		const featureFlags = new FeatureFlagsCore({ get: () => createConfig() });
		void featureFlags.setup(client);

		featureFlags.reloadFeatureFlags();
		featureFlags.reset();
		vi.advanceTimersByTime(10);

		expect(client.sendRequest).not.toHaveBeenCalled();
		featureFlags.dispose();
	});

	it("logs feature flag request failures through the scoped logger", async () => {
		const scopedError = vi.fn();
		const clientError = vi.fn();
		const scopedLogger: Logger = {
			info() {},
			warn() {},
			error: scopedError,
			debug() {},
			critical() {},
			createLogger: () => scopedLogger,
		};
		const logger: Logger = {
			...scopedLogger,
			error: clientError,
			createLogger: () => scopedLogger,
		};
		const client = createFlagsClient({ logger });
		const featureFlags = new FeatureFlagsCore({ get: () => createConfig() });
		void featureFlags.setup(client);
		const requestError = new Error("request failed");
		vi.mocked(client.sendRequest).mockRejectedValue(requestError);

		remoteOf(featureFlags).ask();

		await vi.waitFor(() => {
			expect(scopedError).toHaveBeenCalledWith("Feature flag request failed", requestError);
		});
		expect(clientError).not.toHaveBeenCalled();
		featureFlags.dispose();
	});

	it("keeps persisted flags as an offline fallback when bootstrap flags are provided", async () => {
		const client = createFlagsClient();
		const persisted = record("persisted-flag", true, {
			metadata: { id: 1, version: 1, config_version: 2, payload: { source: "persistence" } },
		});
		client.kv.set({
			[PERSISTENCE_ACTIVE_FEATURE_FLAGS]: ["persisted-flag"],
			[ENABLED_FEATURE_FLAGS]: { "persisted-flag": true },
			[PERSISTENCE_FEATURE_FLAG_DETAILS]: { "persisted-flag": persisted },
		});
		const config = createConfig();
		config.bootstrap = {
			response: {
				flags: {
					"bootstrap-flag": record("bootstrap-flag", true, {
						metadata: { id: 2, version: 1, config_version: 2, payload: { source: "bootstrap" } },
					}),
				},
				errorsWhileComputingFlags: false,
			},
		};
		vi.mocked(client.sendRequest).mockResolvedValueOnce({ statusCode: 0 });
		const featureFlags = new FeatureFlagsCore({ get: () => config });
		void featureFlags.setup(client);

		expect(featureFlags.getFeatureFlagValue("bootstrap-flag", { sendEvent: false })).toBe(true);
		expect(featureFlags.getFeatureFlagPayload("bootstrap-flag")).toEqual({ source: "bootstrap" });
		expect(
			featureFlags.getFeatureFlagValue("persisted-flag", { sendEvent: false }),
		).toBeUndefined();
		expect(client.kv.get(ENABLED_FEATURE_FLAGS)).toEqual({ "persisted-flag": true });

		remoteOf(featureFlags).ask();
		await vi.waitFor(() => {
			expect(
				featureFlags.getFeatureFlagValue("bootstrap-flag", { sendEvent: false }),
			).toBeUndefined();
		});
		expect(featureFlags.getFeatureFlagResult("persisted-flag", { sendEvent: false })).toMatchObject(
			{
				key: "persisted-flag",
				enabled: true,
				variant: undefined,
				payload: { source: "persistence" },
			},
		);
		expect(client.kv.get(ENABLED_FEATURE_FLAGS)).toEqual({ "persisted-flag": true });

		vi.mocked(client.sendRequest).mockResolvedValueOnce({
			statusCode: 200,
			json: answer({ "remote-flag": true }),
		});
		remoteOf(featureFlags).ask();
		await vi.waitFor(() => {
			expect(featureFlags.getFeatureFlagValue("remote-flag", { sendEvent: false })).toBe(true);
		});

		expect(
			featureFlags.getFeatureFlagValue("persisted-flag", { sendEvent: false }),
		).toBeUndefined();
		expect(client.kv.get(ENABLED_FEATURE_FLAGS)).toEqual({ "remote-flag": true });
		featureFlags.dispose();
	});

	it("keeps bootstrap flags after a request failure when there is no older persisted fallback", async () => {
		const client = createFlagsClient();
		const config = createConfig();
		config.bootstrap = { featureFlags: { "bootstrap-flag": true } };
		vi.mocked(client.sendRequest).mockResolvedValue({ statusCode: 0 });
		const featureFlags = new FeatureFlagsCore({ get: () => config });
		void featureFlags.setup(client);

		expect(client.kv.get(ENABLED_FEATURE_FLAGS)).toEqual({ "bootstrap-flag": true });
		remoteOf(featureFlags).ask();
		await vi.waitFor(() => {
			expect(client.kv.get(PERSISTENCE_FEATURE_FLAG_ERRORS)).toEqual([
				FeatureFlagError.apiError(0),
			]);
		});

		expect(featureFlags.getFeatureFlagValue("bootstrap-flag", { sendEvent: false })).toBe(true);
		featureFlags.dispose();
	});

	it("reuses cached dynamic event property snapshots until flag state changes", () => {
		const client = createFlagsClient();
		const registerProperties = vi.spyOn(client, "registerDynamicEventProperties");
		const featureFlags = new FeatureFlagsCore({ get: () => createConfig() });
		void featureFlags.setup(client);
		const producer = registerProperties.mock.calls[0]![0];

		const first = producer(context);
		expect(producer(context)).toBe(first);
		featureFlags.updateFlags({ changed: true });
		const updated = producer(context);

		expect(updated).not.toBe(first);
		expect(updated).toMatchObject({
			"$feature/changed": true,
			$active_feature_flags: ["changed"],
		});

		featureFlags.getFeatureFlagValue("changed");
		expect(producer(context)).toBe(updated);
		featureFlags.dispose();
	});

	it("snapshots feature flag persistence after loading a v3 response", () => {
		const client = createFlagsClient();
		const featureFlags = new FeatureFlagsCore({ get: () => createConfig() });
		void featureFlags.setup(client);
		const booleanFlag = record("boolean-flag", true, {
			reason: { code: "targeting_match", condition_index: 0, description: "Matched rule 1" },
			metadata: {
				id: 1,
				version: 2,
				config_version: 2,
				description: "Boolean flag",
				payload: null,
			},
		});
		const variantFlag = record("variant-flag", "compact", {
			reason: { code: "experiment_split", condition_index: 1, description: "Split by rule 2" },
			metadata: {
				id: 2,
				version: 3,
				config_version: 2,
				description: "Variant flag",
				payload: null,
				has_experiment: true,
				experiment_id: 4,
				variant_key: "test",
			},
		});
		const disabledFlag = record("disabled-flag", false, {
			metadata: { id: 3, version: 4, config_version: 2, description: "Disabled flag" },
		});

		featureFlags.receivedFeatureFlags({
			flags: {
				"boolean-flag": booleanFlag,
				"variant-flag": variantFlag,
				"disabled-flag": disabledFlag,
			},
			errorsWhileComputingFlags: false,
			requestId: "00000000-0000-4000-8000-0000000000dd",
			evaluatedAt: 1_700_000_000_000,
			minimalFlagCalledEvents: true,
		});

		const { key: _boolean, ...booleanStored } = booleanFlag;
		const { key: _variant, ...variantStored } = variantFlag;
		const { key: _disabled, ...disabledStored } = disabledFlag;
		expect({
			[PERSISTENCE_ACTIVE_FEATURE_FLAGS]: client.kv.get(PERSISTENCE_ACTIVE_FEATURE_FLAGS),
			[ENABLED_FEATURE_FLAGS]: client.kv.get(ENABLED_FEATURE_FLAGS),
			[PERSISTENCE_FEATURE_FLAG_DETAILS]: client.kv.get(PERSISTENCE_FEATURE_FLAG_DETAILS),
			[PERSISTENCE_FEATURE_FLAG_REQUEST_ID]: client.kv.get(PERSISTENCE_FEATURE_FLAG_REQUEST_ID),
			[PERSISTENCE_FEATURE_FLAG_EVALUATED_AT]: client.kv.get(PERSISTENCE_FEATURE_FLAG_EVALUATED_AT),
			[PERSISTENCE_MINIMAL_FLAG_CALLED_EVENTS]: client.kv.get(
				PERSISTENCE_MINIMAL_FLAG_CALLED_EVENTS,
			),
		}).toEqual({
			[PERSISTENCE_ACTIVE_FEATURE_FLAGS]: ["boolean-flag", "variant-flag"],
			[ENABLED_FEATURE_FLAGS]: {
				"boolean-flag": true,
				"variant-flag": "compact",
				"disabled-flag": false,
			},
			[PERSISTENCE_FEATURE_FLAG_DETAILS]: {
				"boolean-flag": expect.objectContaining(booleanStored),
				"variant-flag": expect.objectContaining(variantStored),
				"disabled-flag": expect.objectContaining(disabledStored),
			},
			[PERSISTENCE_FEATURE_FLAG_REQUEST_ID]: "00000000-0000-4000-8000-0000000000dd",
			[PERSISTENCE_FEATURE_FLAG_EVALUATED_AT]: 1_700_000_000_000,
			[PERSISTENCE_MINIMAL_FLAG_CALLED_EVENTS]: true,
		});
		featureFlags.dispose();
	});

	it.each([
		["fresh", () => Date.now() - 30 * 60 * 1000, true],
		["expired", () => Date.now() - 2 * 60 * 60 * 1000, false],
		["non-numeric", () => "2025-01-01T00:00:00Z", false],
	])(
		"uses %s persisted cache state for dynamic event properties",
		(_, evaluatedAt, includesFlag) => {
			const client = createFlagsClient();
			client.kv.set({
				[PERSISTENCE_ACTIVE_FEATURE_FLAGS]: ["cached-flag"],
				[ENABLED_FEATURE_FLAGS]: { "cached-flag": "control" },
				[PERSISTENCE_FEATURE_FLAG_REQUEST_ID]: "cached-request-id",
				[PERSISTENCE_FEATURE_FLAG_EVALUATED_AT]: evaluatedAt(),
			});
			const registerProperties = vi.spyOn(client, "registerDynamicEventProperties");
			const config = createConfig();
			config.featureFlagsDisabled = true;
			config.cacheTtlMs = 60 * 60 * 1000;
			const featureFlags = new FeatureFlagsCore({ get: () => config });
			void featureFlags.setup(client);

			const properties = registerProperties.mock.calls[0]![0](context);
			expect(properties).toMatchObject({
				[PERSISTENCE_ACTIVE_FEATURE_FLAGS]: ["cached-flag"],
				[PERSISTENCE_FEATURE_FLAG_REQUEST_ID]: "cached-request-id",
			});
			if (includesFlag) {
				expect(properties).toHaveProperty("$feature/cached-flag", "control");
			} else {
				expect(properties).not.toHaveProperty("$feature/cached-flag");
			}
			featureFlags.dispose();
		},
	);

	it("uses flags transport semantics and semantic request configuration", () => {
		const client = createFlagsClient();
		const config = createConfig();
		config.evaluationContexts = ["production"];
		config.flagKeys = ["checkout-flag"];
		config.requestTimeoutMs = 1234;
		const featureFlags = new FeatureFlagsCore({ get: () => config });
		void featureFlags.setup(client);

		expect(remoteOf(featureFlags).ask()).toBeUndefined();

		expect(client.sendRequest).toHaveBeenCalledWith(
			"/flags/?v=3",
			expect.objectContaining({
				target: "flags",
				method: "POST",
				sentAt: "body",
				timeoutMs: 1234,
				body: expect.objectContaining({
					evaluation_contexts: ["production"],
					flag_keys: ["checkout-flag"],
				}),
			}),
		);
		featureFlags.dispose();
	});

	const deferRequests = (client: ReturnType<typeof createFlagsClient>) => {
		const resolveRequests: Array<(response: ApiResponse) => void> = [];
		vi.mocked(client.sendRequest).mockImplementation(
			() =>
				new Promise<ApiResponse>((resolve) => {
					resolveRequests.push(resolve);
				}),
		);
		return resolveRequests;
	};

	it("preserves the anonymous id when a reload is queued before an in-flight response completes", async () => {
		const client = createFlagsClient();
		client.distinctId = "anonymous-id";
		const resolveRequests = deferRequests(client);
		const featureFlags = new FeatureFlagsCore({ get: () => createConfig() });
		void featureFlags.setup(client);

		remoteOf(featureFlags).ask();
		client.distinctId = "identified-id";
		featureFlags.setAnonymousDistinctId("anonymous-id");
		featureFlags.reloadFeatureFlags();

		resolveRequests[0]!({ statusCode: 200, json: answer({ initial: true }) });

		await vi.waitFor(() => {
			expect(client.sendRequest).toHaveBeenCalledTimes(2);
		});
		expect(vi.mocked(client.sendRequest).mock.calls[1]![1]?.body).toMatchObject({
			distinct_id: "identified-id",
			$anon_distinct_id: "anonymous-id",
		});

		resolveRequests[1]!({ statusCode: 200, json: answer({ current: true }) });
		await vi.waitFor(() => {
			expect(featureFlags.getFlagValues()).toEqual({ current: true });
		});
		expect(client.sendRequest).toHaveBeenCalledTimes(2);
		featureFlags.dispose();
		client.dispose();
	});

	it("coalesces reloads behind an in-flight request after a quota-limited response", async () => {
		const client = createFlagsClient();
		client.distinctId = "anonymous-id";
		const resolveRequests = deferRequests(client);
		const featureFlags = new FeatureFlagsCore({ get: () => createConfig() });
		void featureFlags.setup(client);

		remoteOf(featureFlags).ask();
		client.distinctId = "identified-id";
		featureFlags.setAnonymousDistinctId("anonymous-id");
		featureFlags.reloadFeatureFlags();
		vi.advanceTimersByTime(5);
		featureFlags.reloadFeatureFlags();
		vi.advanceTimersByTime(5);

		expect(client.sendRequest).toHaveBeenCalledTimes(1);

		resolveRequests[0]!({ statusCode: 200, json: { quotaLimited: ["feature_flags"] } });

		await vi.waitFor(() => {
			expect(client.sendRequest).toHaveBeenCalledTimes(2);
		});
		expect(vi.mocked(client.sendRequest).mock.calls[1]![1]?.body).toMatchObject({
			distinct_id: "identified-id",
			$anon_distinct_id: "anonymous-id",
		});

		resolveRequests[1]!({ statusCode: 200, json: answer({ current: true }) });
		await vi.waitFor(() => {
			expect(featureFlags.getFlagValues()).toEqual({ current: true });
		});
		featureFlags.dispose();
	});

	it("keeps an in-flight request single-flight through reset without applying its response", async () => {
		const client = createFlagsClient();
		client.distinctId = "identified-id";
		const resolveRequests = deferRequests(client);
		const featureFlags = new FeatureFlagsCore({ get: () => createConfig() });
		void featureFlags.setup(client);
		const callback = vi.fn();
		featureFlags.onFeatureFlags(callback);

		remoteOf(featureFlags).ask();
		client.distinctId = "reset-id";
		featureFlags.reset();
		featureFlags.reloadFeatureFlags();
		vi.advanceTimersByTime(5);

		expect(client.sendRequest).toHaveBeenCalledTimes(1);

		resolveRequests[0]!({ statusCode: 200, json: answer({ stale: true }) });

		await vi.waitFor(() => {
			expect(client.sendRequest).toHaveBeenCalledTimes(2);
		});
		expect(callback).not.toHaveBeenCalled();
		expect(featureFlags.getFlagValues()).toEqual({});
		expect(vi.mocked(client.sendRequest).mock.calls[1]![1]?.body).toMatchObject({
			distinct_id: "reset-id",
		});

		resolveRequests[1]!({ statusCode: 200, json: answer({ current: true }) });
		await vi.waitFor(() => {
			expect(callback).toHaveBeenCalledTimes(1);
			expect(featureFlags.getFlagValues()).toEqual({ current: true });
		});
		featureFlags.dispose();
	});

	it("drops queued work and status tracking from the generation before reset", async () => {
		const client = createFlagsClient();
		const resolveRequests = deferRequests(client);
		const featureFlags = new FeatureFlagsCore({ get: () => createConfig() });
		void featureFlags.setup(client);
		const callback = vi.fn();
		featureFlags.onFeatureFlags(callback);

		remoteOf(featureFlags).ask();
		featureFlags.reloadFeatureFlags();
		vi.advanceTimersByTime(5);
		featureFlags.reset();
		resolveRequests[0]!({ statusCode: 0 });
		await Promise.resolve();

		expect(client.sendRequest).toHaveBeenCalledTimes(1);
		expect(callback).not.toHaveBeenCalled();
		expect(remoteOf(featureFlags)._consecutiveStatusZeroFailures).toBe(0);
		featureFlags.dispose();
	});

	it("ignores an in-flight response and queued reload after disposal", async () => {
		const client = createFlagsClient();
		const resolveRequests = deferRequests(client);
		const featureFlags = new FeatureFlagsCore({ get: () => createConfig() });
		void featureFlags.setup(client);
		const callback = vi.fn();
		featureFlags.onFeatureFlags(callback);

		const remote = remoteOf(featureFlags);
		remote.ask();
		featureFlags.reloadFeatureFlags();
		vi.advanceTimersByTime(5);
		featureFlags.dispose();
		resolveRequests[0]!({ statusCode: 0, json: answer({ stale: true }) });
		await Promise.resolve();
		await Promise.resolve();

		expect(client.sendRequest).toHaveBeenCalledTimes(1);
		expect(callback).not.toHaveBeenCalled();
		expect(featureFlags.getFeatureFlagValue("stale", { sendEvent: false })).toBeUndefined();
		expect(remote._consecutiveStatusZeroFailures).toBe(0);
	});

	it("waits for asynchronous persistence initialization before hydrating state", async () => {
		const client = createFlagsClient();
		client.kv.set({ [ENABLED_FEATURE_FLAGS]: { initialized: true } });
		let resolveInitialization: (() => void) | undefined;
		vi.spyOn(client.kv, "initialize").mockReturnValue(
			new Promise<void>((resolve) => {
				resolveInitialization = resolve;
			}),
		);
		const getPersistence = vi.spyOn(client.kv, "get");
		const featureFlags = new FeatureFlagsCore({ get: () => createConfig() });

		const setup = featureFlags.setup(client);

		expect(getPersistence).not.toHaveBeenCalled();
		expect(featureFlags.getFlagValues()).toEqual({});
		resolveInitialization?.();
		await setup;

		expect(getPersistence).toHaveBeenCalledWith(ENABLED_FEATURE_FLAGS);
		expect(featureFlags.getFlagValues()).toEqual({ initialized: true });
		featureFlags.dispose();
	});

	it("does not finish setup after disposal during persistence initialization", async () => {
		const client = createFlagsClient();
		let resolveInitialization: (() => void) | undefined;
		vi.spyOn(client.kv, "initialize").mockReturnValue(
			new Promise<void>((resolve) => {
				resolveInitialization = resolve;
			}),
		);
		const registerProperties = vi.spyOn(client, "registerDynamicEventProperties");
		const featureFlags = new FeatureFlagsCore({ get: () => createConfig() });

		const setup = featureFlags.setup(client);
		featureFlags.dispose();
		resolveInitialization?.();
		await setup;

		expect(registerProperties).not.toHaveBeenCalled();
		expect(featureFlags.getFlagValues()).toEqual({});
	});
});
