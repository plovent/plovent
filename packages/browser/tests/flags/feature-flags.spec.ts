// @vitest-environment jsdom
/*
 * Ported from PostHog (MIT, (c) PostHog Inc.), commit
 * 524cc47fa90e521e9c3fa65d09bba87c1b5c7e2a:
 * posthog-js packages/browser-common/tests/feature-flags-behavior.spec.ts,
 * feature-flags-reload.spec.ts and feature-flags-evaluation-contexts.spec.ts.
 *
 * Changed for Plovent: the answers are `/flags` v3's, one typed value per flag
 * with its reason and metadata, asked at `/flags/?v=3`; the tests of v1 and v2
 * parsing, client-side overrides, early access features, survey-only answers
 * and remote config payloads are not ported, as none of those is in this
 * client. Each case keeps its upstream title where its behaviour is the same;
 * where v3 changes what it holds (a value in place of `variant ?? enabled`,
 * a payload a Rules v1 record's own or a number's or object's value), the
 * title says so.
 */

import {
	FeatureFlagError,
	type FeatureFlagsCore,
	filterActiveFeatureFlags,
	parseFlagsResponse,
	resultOf,
} from "../../src/flags/feature-flags.ts";
import { reportFlagCall } from "../../src/flags/index.ts";
import type { FlagRecord, FlagValue } from "../../src/flags/types.ts";
import type { TestClient } from "../support/test-client.ts";
import {
	answer,
	createConfig,
	createFlagsClient,
	disposeFlags,
	type MutableConfig,
	record,
	remoteOf,
	setupFlags,
} from "./helpers.ts";

/** Exposures as `$flag_call_reported` keeps them: today's (UTC), with no feed version. */
const dated = (...values: string[]): string[] =>
	values.map((value) => `${new Date().toISOString().slice(0, 10)}||${value}`);

beforeEach(() => {
	vi.useFakeTimers();
});
afterEach(() => {
	disposeFlags();
	vi.useRealTimers();
	vi.restoreAllMocks();
});

/** The fixture upstream's tests keep, as v3 holds it. */
const FIXTURE_DETAILS: Record<string, FlagRecord> = {
	// A Rules v1 record's own payload, which the v3 schema still carries.
	"beta-feature": record("beta-feature", true, {
		metadata: { id: 2, version: 1, config_version: 1, payload: { some: "payload" } },
	}),
	// A number: what `/flags` v2 renders as a payload.
	"alpha-feature-2": record("alpha-feature-2", 200),
	"multivariate-flag": record("multivariate-flag", "variant-1"),
	"disabled-flag": record("disabled-flag", false),
};

function seed(client: TestClient): void {
	client.kv.set({
		$active_feature_flags: ["beta-feature", "alpha-feature-2", "multivariate-flag"],
		$enabled_feature_flags: {
			"beta-feature": true,
			"alpha-feature-2": 200,
			"multivariate-flag": "variant-1",
			"disabled-flag": false,
		},
		$feature_flag_details: FIXTURE_DETAILS,
	});
	client.kv.remove("$flag_call_reported");
}

const calls = (client: TestClient) => (client.capture as unknown as ReturnType<typeof vi.fn>).mock;
const requests = (client: TestClient) =>
	(client.sendRequest as unknown as ReturnType<typeof vi.fn>).mock;
const respondWith = (client: TestClient, json: unknown, statusCode = 200) => {
	client.sendRequest = vi.fn().mockImplementation(async () => ({ statusCode, json }));
};

describe("featureflags", () => {
	let client: TestClient;
	let config: MutableConfig;
	let featureFlags: FeatureFlagsCore;
	let warn: ReturnType<typeof vi.fn<(...args: unknown[]) => void>>;

	beforeEach(() => {
		client = createFlagsClient();
		warn = vi.fn<(...args: unknown[]) => void>();
		const logger = client.logger;
		const recording = { ...logger, warn, createLogger: () => recording };
		(client as unknown as { logger: typeof logger }).logger = recording;
		config = createConfig();
		featureFlags = setupFlags(client, config);
		seed(client);
	});

	it("should return flags from persistence even if /flags endpoint was not hit", () => {
		featureFlags["_hasLoadedFlags"] = false;

		expect(featureFlags.getFlags()).toEqual([
			"beta-feature",
			"alpha-feature-2",
			"multivariate-flag",
			"disabled-flag",
		]);
		expect(featureFlags.isFeatureEnabled("beta-feature")).toEqual(true);
	});

	it("getAllFeatureFlags returns all flags as results, including disabled ones", () => {
		expect(
			featureFlags.getAllFeatureFlags().map(({ key, value, enabled, variant, payload }) => ({
				key,
				value,
				enabled,
				variant,
				payload,
			})),
		).toEqual([
			{
				key: "beta-feature",
				value: true,
				enabled: true,
				variant: undefined,
				payload: { some: "payload" },
			},
			{ key: "alpha-feature-2", value: 200, enabled: true, variant: undefined, payload: 200 },
			{
				key: "multivariate-flag",
				value: "variant-1",
				enabled: true,
				variant: "variant-1",
				payload: undefined,
			},
			{
				key: "disabled-flag",
				value: false,
				enabled: false,
				variant: undefined,
				payload: undefined,
			},
		]);
	});

	it("getAllFeatureFlags does not send a $feature_flag_called event or report a flag call", () => {
		featureFlags.getAllFeatureFlags();
		expect(client.capture).not.toHaveBeenCalledWith("$feature_flag_called", expect.anything());
		expect(client.kv.get("$flag_call_reported")).toEqual(undefined);
	});

	it("should return flag details from persistence even if /flags endpoint was not hit", () => {
		featureFlags["_hasLoadedFlags"] = false;
		expect(featureFlags.getFlagsWithDetails()["beta-feature"]).toEqual(
			FIXTURE_DETAILS["beta-feature"],
		);
	});

	it("should warn if /flags endpoint was not hit and no flags exist", () => {
		featureFlags["_hasLoadedFlags"] = false;
		client.kv.remove("$enabled_feature_flags");
		client.kv.remove("$feature_flag_details");
		client.kv.remove("$active_feature_flags");

		expect(featureFlags.getFlags()).toEqual([]);
		expect(featureFlags.isFeatureEnabled("beta-feature")).toEqual(undefined);
		expect(warn).toHaveBeenCalledWith('Feature flag "beta-feature" read before flags loaded');

		warn.mockClear();

		expect(featureFlags.getFeatureFlagValue("beta-feature")).toEqual(undefined);
		expect(warn).toHaveBeenCalledWith('Feature flag "beta-feature" read before flags loaded');
	});

	describe("fresh option", () => {
		it("should return undefined when fresh: true and flags have not been loaded from remote", () => {
			// Flags exist in persistence (from previous session)
			featureFlags["_hasLoadedFlags"] = true;
			// But they haven't been loaded from the server yet
			featureFlags["_flagsLoadedFromRemote"] = false;

			expect(featureFlags.getFeatureFlagValue("beta-feature")).toEqual(true);
			expect(featureFlags.getFeatureFlagValue("beta-feature", { fresh: true })).toEqual(undefined);

			expect(featureFlags.isFeatureEnabled("beta-feature")).toEqual(true);
			expect(featureFlags.isFeatureEnabled("beta-feature", { fresh: true })).toEqual(undefined);

			expect(featureFlags.getFeatureFlagResult("beta-feature")).toMatchObject({
				key: "beta-feature",
				enabled: true,
				payload: { some: "payload" },
			});
			expect(featureFlags.getFeatureFlagResult("beta-feature", { fresh: true })).toEqual(undefined);
		});

		it("should return flag value when fresh: true and flags have been loaded from remote", () => {
			featureFlags["_hasLoadedFlags"] = true;
			featureFlags["_flagsLoadedFromRemote"] = true;

			expect(featureFlags.getFeatureFlagValue("beta-feature", { fresh: true })).toEqual(true);
			expect(featureFlags.isFeatureEnabled("beta-feature", { fresh: true })).toEqual(true);
			expect(featureFlags.getFeatureFlagResult("beta-feature", { fresh: true })).toMatchObject({
				key: "beta-feature",
				enabled: true,
				payload: { some: "payload" },
			});
		});

		it("should return undefined for fresh: true when only localStorage cache exists", () => {
			featureFlags["_hasLoadedFlags"] = false;
			featureFlags["_flagsLoadedFromRemote"] = false;

			// Without fresh option, cached values are returned
			expect(featureFlags.getFeatureFlagValue("beta-feature")).toEqual(true);

			// With fresh option, undefined is returned
			expect(featureFlags.getFeatureFlagValue("beta-feature", { fresh: true })).toEqual(undefined);
		});
	});

	describe("defaultValue option", () => {
		it("should return defaultValue for a missing flag", () => {
			expect(featureFlags.isFeatureEnabled("random", { defaultValue: true })).toEqual(true);
			expect(featureFlags.isFeatureEnabled("random", { defaultValue: false })).toEqual(false);
		});

		it("should be ignored when the flag has a value", () => {
			expect(featureFlags.isFeatureEnabled("disabled-flag", { defaultValue: true })).toEqual(false);
			expect(featureFlags.isFeatureEnabled("multivariate-flag", { defaultValue: false })).toEqual(
				true,
			);
		});

		it("should return defaultValue when flags have not loaded", () => {
			featureFlags["_hasLoadedFlags"] = false;
			client.kv.remove("$enabled_feature_flags");
			client.kv.remove("$active_feature_flags");

			expect(featureFlags.isFeatureEnabled("beta-feature", { defaultValue: true })).toEqual(true);
		});

		it("should return defaultValue when fresh: true and flags have not been loaded from remote", () => {
			featureFlags["_hasLoadedFlags"] = true;
			featureFlags["_flagsLoadedFromRemote"] = false;

			expect(
				featureFlags.isFeatureEnabled("beta-feature", { fresh: true, defaultValue: false }),
			).toEqual(false);
		});
	});

	it("should return the right feature flag and call capture", () => {
		featureFlags["_hasLoadedFlags"] = false;

		expect(featureFlags.getFlags()).toEqual([
			"beta-feature",
			"alpha-feature-2",
			"multivariate-flag",
			"disabled-flag",
		]);
		expect(featureFlags.getFlagValues()).toEqual({
			"alpha-feature-2": 200,
			"beta-feature": true,
			"multivariate-flag": "variant-1",
			"disabled-flag": false,
		});
		expect(featureFlags.isFeatureEnabled("beta-feature")).toEqual(true);
		expect(featureFlags.isFeatureEnabled("random")).toEqual(undefined);
		expect(featureFlags.isFeatureEnabled("multivariate-flag")).toEqual(true);

		expect(client.capture).toHaveBeenCalledTimes(3);

		// It should not call `capture` on subsequent calls
		expect(featureFlags.isFeatureEnabled("beta-feature")).toEqual(true);
		expect(client.capture).toHaveBeenCalledTimes(3);
		expect(client.kv.get("$flag_call_reported")).toEqual({
			"beta-feature": dated("true"),
			"multivariate-flag": dated("variant-1"),
			random: dated("undefined"),
		});
	});

	it("should call capture for every different flag response", () => {
		featureFlags["_hasLoadedFlags"] = true;

		client.kv.set({
			$enabled_feature_flags: { "beta-feature": true },
			$feature_flag_details: undefined,
		});
		expect(featureFlags.getFlags()).toEqual(["beta-feature"]);
		expect(featureFlags.isFeatureEnabled("beta-feature")).toEqual(true);

		expect(client.kv.get("$flag_call_reported")).toEqual({ "beta-feature": dated("true") });

		expect(client.capture).toHaveBeenCalledTimes(1);

		// It should not call `capture` on subsequent calls
		expect(featureFlags.isFeatureEnabled("beta-feature")).toEqual(true);
		expect(client.capture).toHaveBeenCalledTimes(1);

		client.kv.set({ $enabled_feature_flags: {} });
		featureFlags["_hasLoadedFlags"] = false;
		expect(featureFlags.getFlagValues()).toEqual({});
		expect(featureFlags.isFeatureEnabled("beta-feature")).toEqual(undefined);
		// no extra capture call because flags haven't loaded yet.
		expect(client.capture).toHaveBeenCalledTimes(1);

		featureFlags["_hasLoadedFlags"] = true;
		client.kv.set({ $enabled_feature_flags: { x: "y" } });
		expect(featureFlags.getFlagValues()).toEqual({ x: "y" });
		expect(featureFlags.isFeatureEnabled("beta-feature")).toEqual(undefined);
		expect(client.capture).toHaveBeenCalledTimes(2);

		client.kv.set({ $enabled_feature_flags: { "beta-feature": "variant-1" } });
		expect(featureFlags.getFlagValues()).toEqual({ "beta-feature": "variant-1" });
		expect(featureFlags.isFeatureEnabled("beta-feature")).toEqual(true);
		expect(client.capture).toHaveBeenCalledTimes(3);

		expect(client.kv.get("$flag_call_reported")).toEqual({
			"beta-feature": dated("true", "undefined", "variant-1"),
		});
	});

	it("reports an object value once, by its JSON", () => {
		featureFlags["_hasLoadedFlags"] = true;
		client.kv.set({
			$enabled_feature_flags: { layout: { columns: 3 } },
			$feature_flag_details: undefined,
		});
		expect(featureFlags.getFeatureFlagValue("layout")).toEqual({ columns: 3 });
		expect(featureFlags.getFeatureFlagValue("layout")).toEqual({ columns: 3 });
		expect(client.capture).toHaveBeenCalledTimes(1);
		expect(client.kv.get("$flag_call_reported")).toEqual({ layout: dated('{"columns":3}') });
	});

	describe("a variant reported as shown, and the reads' own reports", () => {
		/** A variant a page's server rendered, as its snapshot holds it. */
		const shown = record("multivariate-flag", "variant-1", {
			reason: { code: "experiment_split", condition_index: 0, description: "Rule 1 split" },
			metadata: {
				id: 3,
				version: 2,
				config_version: 2,
				experiment_id: 41,
				variant_key: "variant-1",
			},
		});
		const feed = (version: string) => ({ $feature_flag_feed_version: version });

		beforeEach(() => {
			vi.setSystemTime(new Date("2026-11-14T10:00:00Z"));
			featureFlags["_hasLoadedFlags"] = true;
		});

		it("reports the record shown, with what the page adds, once a visitor, flag, value and feed version a day", () => {
			expect(featureFlags.reportShown("multivariate-flag", shown, feed("local-a"))).toBe(true);
			expect(calls(client).calls).toEqual([
				[
					"$feature_flag_called",
					{ ...reportFlagCall("multivariate-flag", shown), $feature_flag_feed_version: "local-a" },
				],
			]);
			expect(featureFlags.reportShown("multivariate-flag", shown, feed("local-a"))).toBe(false);
			// Another feed's decision of it is counted again.
			expect(featureFlags.reportShown("multivariate-flag", shown, feed("local-b"))).toBe(true);
			expect(client.kv.get("$flag_call_reported")).toEqual({
				"multivariate-flag": ["2026-11-14|local-a|variant-1", "2026-11-14|local-b|variant-1"],
			});
			expect(calls(client).calls).toHaveLength(2);
		});

		it("never counts one exposure twice across a page's report and a read of the flag, either first", () => {
			featureFlags.reportShown("multivariate-flag", shown, feed("local-a"));
			expect(featureFlags.getFeatureFlagValue("multivariate-flag")).toBe("variant-1");
			expect(calls(client).calls).toHaveLength(1);
			// A read first, which names no feed: the page's report of the same value is the same exposure.
			expect(featureFlags.isFeatureEnabled("beta-feature")).toBe(true);
			expect(calls(client).calls).toHaveLength(2);
			const beta = record("beta-feature", true);
			expect(featureFlags.reportShown("beta-feature", beta, feed("local-a"))).toBe(false);
			expect(calls(client).calls).toHaveLength(2);
			// Another value is another exposure, either way.
			expect(
				featureFlags.reportShown("beta-feature", record("beta-feature", "on"), feed("local-a")),
			).toBe(true);
		});

		it("counts each day's again, keeping that day's alone", () => {
			featureFlags.reportShown("multivariate-flag", shown, feed("local-a"));
			featureFlags.getFeatureFlagValue("beta-feature");
			expect(calls(client).calls).toHaveLength(2);
			vi.setSystemTime(new Date("2026-11-15T00:00:01Z"));
			expect(featureFlags.reportShown("multivariate-flag", shown, feed("local-a"))).toBe(true);
			expect(client.kv.get("$flag_call_reported")).toEqual({
				"multivariate-flag": ["2026-11-15|local-a|variant-1"],
			});
			featureFlags.getFeatureFlagValue("beta-feature");
			expect(calls(client).calls).toHaveLength(4);
		});

		it("never reports a preview link's flag as shown", () => {
			const previewed = record("multivariate-flag", "variant-2", {
				reason: { code: "preview", condition_index: 0 },
			});
			expect(featureFlags.reportShown("multivariate-flag", previewed, feed("local-a"))).toBe(false);
			expect(calls(client).calls).toEqual([]);
			expect(client.kv.get("$flag_call_reported")).toBeUndefined();
		});

		it("counts a value kept before exposures were dated again, once", () => {
			client.kv.set({ $flag_call_reported: { "beta-feature": ["true"] } });
			featureFlags.isFeatureEnabled("beta-feature");
			featureFlags.isFeatureEnabled("beta-feature");
			expect(calls(client).calls).toHaveLength(1);
			expect(client.kv.get("$flag_call_reported")).toEqual({
				"beta-feature": ["2026-11-14||true"],
			});
		});
	});

	describe("advanced_feature_flags_dedup_per_session", () => {
		let currentSessionId: string;

		beforeEach(() => {
			currentSessionId = "session-1";
			config.deduplicateCallsPerSession = true;
			Object.defineProperty(client, "session", { get: () => ({ sessionId: currentSessionId }) });
		});

		it("should re-emit $feature_flag_called when session changes", () => {
			featureFlags["_hasLoadedFlags"] = true;

			expect(featureFlags.isFeatureEnabled("beta-feature")).toEqual(true);
			expect(client.capture).toHaveBeenCalledTimes(1);
			expect(client.kv.get("$flag_call_reported")).toEqual({ "beta-feature": dated("true") });
			expect(client.kv.get("$flag_call_reported_session_id")).toEqual("session-1");

			// Same session: should NOT re-emit
			expect(featureFlags.isFeatureEnabled("beta-feature")).toEqual(true);
			expect(client.capture).toHaveBeenCalledTimes(1);

			// New session: should re-emit
			currentSessionId = "session-2";
			expect(featureFlags.isFeatureEnabled("beta-feature")).toEqual(true);
			expect(client.capture).toHaveBeenCalledTimes(2);
			expect(client.kv.get("$flag_call_reported")).toEqual({ "beta-feature": dated("true") });
			expect(client.kv.get("$flag_call_reported_session_id")).toEqual("session-2");
		});

		it("should not re-emit when option is off (default behavior)", () => {
			config.deduplicateCallsPerSession = false;
			featureFlags["_hasLoadedFlags"] = true;

			expect(featureFlags.isFeatureEnabled("beta-feature")).toEqual(true);
			expect(client.capture).toHaveBeenCalledTimes(1);

			// Simulate session change
			currentSessionId = "session-2";
			expect(featureFlags.isFeatureEnabled("beta-feature")).toEqual(true);
			expect(client.capture).toHaveBeenCalledTimes(1); // still deduped
		});

		it("should track different flag values within a session", () => {
			featureFlags["_hasLoadedFlags"] = true;

			expect(featureFlags.isFeatureEnabled("beta-feature")).toEqual(true);
			expect(client.capture).toHaveBeenCalledTimes(1);

			// Change flag value within same session
			client.kv.set({ $enabled_feature_flags: { "beta-feature": "variant-1" } });
			expect(featureFlags.isFeatureEnabled("beta-feature")).toEqual(true);
			expect(client.capture).toHaveBeenCalledTimes(2);
			expect(client.kv.get("$flag_call_reported")).toEqual({
				"beta-feature": dated("true", "variant-1"),
			});
		});

		it("should reset flag reports for all flags on session change", () => {
			featureFlags["_hasLoadedFlags"] = true;

			expect(featureFlags.isFeatureEnabled("beta-feature")).toEqual(true);
			expect(featureFlags.isFeatureEnabled("multivariate-flag")).toEqual(true);
			expect(client.capture).toHaveBeenCalledTimes(2);

			// New session: all flags should re-emit
			currentSessionId = "session-2";
			expect(featureFlags.isFeatureEnabled("beta-feature")).toEqual(true);
			expect(client.capture).toHaveBeenCalledTimes(3);
			// Previous session's multivariate-flag entry is gone
			expect(client.kv.get("$flag_call_reported")).toEqual({ "beta-feature": dated("true") });

			expect(featureFlags.isFeatureEnabled("multivariate-flag")).toEqual(true);
			expect(client.capture).toHaveBeenCalledTimes(4);
		});

		it("should not clear flag reports when session id is empty", () => {
			featureFlags["_hasLoadedFlags"] = true;
			currentSessionId = "";

			expect(featureFlags.isFeatureEnabled("beta-feature")).toEqual(true);
			expect(client.capture).toHaveBeenCalledTimes(1);

			// With empty session id, dedup should work normally (not reset)
			expect(featureFlags.isFeatureEnabled("beta-feature")).toEqual(true);
			expect(client.capture).toHaveBeenCalledTimes(1);
		});
	});

	it("should return the right feature flag and not call capture", () => {
		featureFlags["_hasLoadedFlags"] = true;

		expect(featureFlags.isFeatureEnabled("beta-feature", { sendEvent: false })).toEqual(true);
		expect(client.capture).not.toHaveBeenCalled();
	});

	it("takes posthog-js's `send_event` as `sendEvent`, which holds where both are given", () => {
		featureFlags["_hasLoadedFlags"] = true;

		// posthog-js's FeatureFlagOptions: { send_event?: boolean, fresh?: boolean }
		expect(featureFlags.isFeatureEnabled("beta-feature", { send_event: false })).toEqual(true);
		expect(featureFlags.getFeatureFlagResult("beta-feature", { send_event: false })).toMatchObject({
			enabled: true,
		});
		expect(featureFlags.getFeatureFlagValue("beta-feature", { send_event: false })).toEqual(true);
		expect(client.capture).not.toHaveBeenCalled();

		// `sendEvent: true` holds over `send_event: false`: one exposure, reported.
		expect(
			featureFlags.isFeatureEnabled("beta-feature", { sendEvent: true, send_event: false }),
		).toEqual(true);
		expect(client.capture).toHaveBeenCalledTimes(1);
	});

	it("should return the right payload: a Rules v1 record's own, else a number's or an object's value", () => {
		expect(featureFlags.getFeatureFlagPayload("beta-feature")).toEqual({ some: "payload" });
		expect(featureFlags.getFeatureFlagPayload("alpha-feature-2")).toEqual(200);
		expect(featureFlags.getFeatureFlagPayload("multivariate-flag")).toEqual(undefined);
		expect(client.capture).not.toHaveBeenCalled();
	});

	it("returns undefined for non-existent or disabled flags", () => {
		featureFlags["_hasLoadedFlags"] = true;

		expect(featureFlags.isFeatureEnabled("non-existent-flag")).toEqual(undefined);

		// Despite being non-existent, the event will still be captured
		expect(client.capture).toHaveBeenCalled();
	});

	describe("getFeatureFlagResult", () => {
		it("should return the result with flag value and payload for boolean flags", () => {
			featureFlags["_hasLoadedFlags"] = true;

			const result = featureFlags.getFeatureFlagResult("beta-feature");

			expect(result).toEqual(resultOf("beta-feature", FIXTURE_DETAILS["beta-feature"]!));
			expect(result).toMatchObject({
				key: "beta-feature",
				value: true,
				enabled: true,
				variant: undefined,
				payload: { some: "payload" },
			});
			expect(client.capture).toHaveBeenCalledWith("$feature_flag_called", expect.any(Object));
		});

		it("should return the result with variant for multivariate flags", () => {
			featureFlags["_hasLoadedFlags"] = true;

			expect(featureFlags.getFeatureFlagResult("multivariate-flag")).toMatchObject({
				key: "multivariate-flag",
				value: "variant-1",
				enabled: true,
				variant: "variant-1",
				payload: undefined,
			});
			expect(client.capture).toHaveBeenCalled();
		});

		it("should return undefined for non-existent flags", () => {
			featureFlags["_hasLoadedFlags"] = true;

			expect(featureFlags.getFeatureFlagResult("non-existent-flag")).toEqual(undefined);
		});

		it("should return result with enabled false for disabled flags", () => {
			featureFlags["_hasLoadedFlags"] = true;

			expect(featureFlags.getFeatureFlagResult("disabled-flag")).toMatchObject({
				key: "disabled-flag",
				value: false,
				enabled: false,
				variant: undefined,
				payload: undefined,
			});
		});

		it("should respect the sendEvent option", () => {
			featureFlags["_hasLoadedFlags"] = true;

			expect(featureFlags.getFeatureFlagResult("beta-feature", { sendEvent: false })).toMatchObject(
				{
					key: "beta-feature",
					enabled: true,
				},
			);
			expect(client.capture).not.toHaveBeenCalled();
		});

		it("gives a null value, a failed flag's, as off", () => {
			featureFlags.receivedFeatureFlags({
				flags: { broken: record("broken", null, { failed: true }) },
				errorsWhileComputingFlags: false,
			});
			expect(featureFlags.getFeatureFlagResult("broken", { sendEvent: false })).toMatchObject({
				value: null,
				enabled: false,
			});
		});

		it("gives an experiment's variant key beside its value", () => {
			featureFlags.receivedFeatureFlags({
				flags: {
					checkout: record("checkout", "compact", {
						reason: {
							code: "experiment_split",
							condition_index: 0,
							description: "Split by rule 1",
						},
						metadata: {
							id: 9,
							version: 3,
							config_version: 2,
							payload: null,
							has_experiment: true,
							rule_type: "experiment",
							rule_id: "00000000-0000-4000-8000-000000000009",
							experiment_id: 301,
							variant_key: "test",
						},
					}),
				},
				errorsWhileComputingFlags: false,
			});
			expect(featureFlags.getFeatureFlagResult("checkout", { sendEvent: false })).toMatchObject({
				value: "compact",
				variant: "compact",
				variantKey: "test",
			});
		});
	});

	describe("_callFlagsEndpoint via reloadFeatureFlags", () => {
		it("should call /flags via reloadFeatureFlags", async () => {
			featureFlags.reloadFeatureFlags();
			await vi.runOnlyPendingTimersAsync();

			expect(client.sendRequest).toHaveBeenCalledTimes(1);
			expect(requests(client).calls[0]![1]).toEqual(
				expect.objectContaining({ method: "POST", sentAt: "body", target: "flags" }),
			);
			expect(requests(client).calls[0]![1].body.disable_flags).toBe(undefined);
		});

		it("asks for v3, Plovent's forward version, and never v2", async () => {
			featureFlags.reloadFeatureFlags();
			await vi.runOnlyPendingTimersAsync();

			expect(requests(client).calls[0]![0]).toBe("/flags/?v=3");
		});

		it("builds a representative flags request", async () => {
			client.groups = { organization: "org-42", project: "project-7" };
			client.deviceId = "device-123";
			featureFlags.setAnonymousDistinctId("anonymous-456");
			featureFlags.setPersonPropertiesForFlags({ plan: "enterprise", seats: 25 }, false);
			featureFlags.setGroupPropertiesForFlags(
				{
					organization: { industry: "technology", employee_count: 120 },
					project: { region: "eu-west" },
				},
				false,
			);
			config.evaluationContexts = ["production", "web"];
			config.flagKeys = ["checkout-redesign", "new-dashboard"];

			featureFlags.reloadFeatureFlags();
			await vi.runOnlyPendingTimersAsync();

			expect(client.sendRequest).toHaveBeenCalledTimes(1);
			expect(requests(client).calls[0]).toEqual([
				"/flags/?v=3",
				{
					target: "flags",
					method: "POST",
					sentAt: "body",
					timeoutMs: 3000,
					body: {
						token: "random fake token",
						distinct_id: "blah id",
						groups: { organization: "org-42", project: "project-7" },
						$anon_distinct_id: "anonymous-456",
						$device_id: "device-123",
						person_properties: {
							plan: "enterprise",
							seats: 25,
							$lib: "plovent-test",
							$lib_version: "0.0.0",
						},
						group_properties: {
							organization: { industry: "technology", employee_count: 120 },
							project: { region: "eu-west" },
						},
						timezone: expect.any(String),
						page: { url: "http://localhost:3000/", referrer: "" },
						evaluation_contexts: ["production", "web"],
						flag_keys: ["checkout-redesign", "new-dashboard"],
					},
				},
			]);
		});

		it("sends with the page whether the visitor was here before, where known (`$request.returning`)", async () => {
			const sent: unknown[] = [];
			for (const returning of [true, false, undefined]) {
				client.returning = returning;
				featureFlags.reloadFeatureFlags();
				await vi.runOnlyPendingTimersAsync();
				sent.push(requests(client).calls.at(-1)![1].body.page);
			}
			expect(sent).toEqual([
				{ url: "http://localhost:3000/", referrer: "", returning: true },
				{ url: "http://localhost:3000/", referrer: "", returning: false },
				{ url: "http://localhost:3000/", referrer: "" },
			]);
		});

		it("sends the page, its query's values but its tags' left out, its referrer by its host (Plovent's `$request.*`)", async () => {
			window.history.replaceState(
				null,
				"",
				"/pricing?utm_source=Google&utm_campaign=Spring%20Sale&gclid=Cj0KCQ-secret&email=ada%40example.com&plv_ag=123&gad_source=1&empty=#plans",
			);
			vi.spyOn(document, "referrer", "get").mockReturnValue(
				"https://www.google.com/search?q=private+words",
			);
			try {
				featureFlags.reloadFeatureFlags();
				await vi.runOnlyPendingTimersAsync();
				const page = requests(client).calls[0]![1].body.page as { url: string; referrer: string };
				const url = new URL(page.url);
				expect(`${url.origin}${url.pathname}`).toBe("http://localhost:3000/pricing");
				expect(url.hash).toBe("");
				expect(Object.fromEntries(url.searchParams)).toEqual({
					utm_source: "Google",
					utm_campaign: "Spring Sale",
					gclid: "1",
					email: "1",
					plv_ag: "123",
					gad_source: "1",
					empty: "",
				});
				expect(page.referrer).toBe("https://www.google.com");
			} finally {
				window.history.replaceState(null, "", "/");
			}
		});

		it("should always include timezone in request data", async () => {
			featureFlags.reloadFeatureFlags();
			await vi.runOnlyPendingTimersAsync();

			expect(client.sendRequest).toHaveBeenCalledTimes(1);
			expect(requests(client).calls[0]![1].body.timezone).toBeDefined();
		});

		it("leaves the time zone out for a cookieless visitor whose events name nothing the page reads of the device", async () => {
			// Counted before a yes where one is asked: their events carry no `$timezone`, so the
			// deployment hashes their day by the project's; their flags are asked the same way.
			Object.assign(client, { cookieless: true, cookielessStrict: true });
			featureFlags.reloadFeatureFlags();
			await vi.runOnlyPendingTimersAsync();
			expect(client.sendRequest).toHaveBeenCalledTimes(1);
			expect(requests(client).calls[0]![1].body).not.toHaveProperty("timezone");

			// posthog-js's own cookieless mode sends what it hashes by, its time zone among it.
			Object.assign(client, { cookielessStrict: false });
			featureFlags.reloadFeatureFlags();
			await vi.runOnlyPendingTimersAsync();
			expect(requests(client).calls[1]![1].body.timezone).toBeDefined();
		});

		it("should call /flags with evaluation_contexts when configured", async () => {
			config.evaluationContexts = ["production", "web"];
			featureFlags.reloadFeatureFlags();
			await vi.runOnlyPendingTimersAsync();

			expect(requests(client).calls[0]![1].body.evaluation_contexts).toEqual(["production", "web"]);
		});

		it("filters out invalid evaluation contexts", async () => {
			config.evaluationContexts = ["production", "", null as any, "  ", "web"];
			featureFlags.reloadFeatureFlags();
			await vi.runOnlyPendingTimersAsync();

			expect(requests(client).calls[0]![1].body.evaluation_contexts).toEqual(["production", "web"]);
		});

		it.each([
			[
				"configured with flag keys",
				["beta-feature", "checkout-redesign"],
				["beta-feature", "checkout-redesign"],
			],
			["configured as an empty array", [], []],
			[
				"configured with invalid entries",
				["beta-feature", "", null as any, "checkout-redesign", "   "],
				["beta-feature", "checkout-redesign"],
			],
			["not configured", undefined, undefined],
		])(
			"should handle flag_keys when %s",
			async (_description, configuredFlagKeys, expectedFlagKeys) => {
				if (configuredFlagKeys !== undefined) {
					config.flagKeys = configuredFlagKeys as string[];
				}

				featureFlags.reloadFeatureFlags();
				await vi.runOnlyPendingTimersAsync();

				expect(client.sendRequest).toHaveBeenCalledTimes(1);
				if (expectedFlagKeys === undefined) {
					expect(requests(client).calls[0]![1].body).not.toHaveProperty("flag_keys");
				} else {
					expect(requests(client).calls[0]![1].body.flag_keys).toEqual(expectedFlagKeys);
				}
			},
		);

		it("should replace existing flags with the flag_keys response", async () => {
			featureFlags.receivedFeatureFlags(answer({ "checkout-redesign": true, "other-flag": true }));
			expect(client.kv.get("$enabled_feature_flags")).toEqual({
				"checkout-redesign": true,
				"other-flag": true,
			});

			config.flagKeys = ["checkout-redesign"];
			respondWith(client, answer({ "checkout-redesign": true }));

			featureFlags.reloadFeatureFlags();
			await vi.runOnlyPendingTimersAsync();

			expect(client.kv.get("$enabled_feature_flags")).toEqual({ "checkout-redesign": true });
		});

		it("should not include evaluation_contexts when not configured", async () => {
			featureFlags.reloadFeatureFlags();
			await vi.runOnlyPendingTimersAsync();

			expect(requests(client).calls[0]![1].body.evaluation_contexts).toBe(undefined);
		});

		it("should not include evaluation_contexts when configured as empty array", async () => {
			config.evaluationContexts = [];
			featureFlags.reloadFeatureFlags();
			await vi.runOnlyPendingTimersAsync();

			expect(requests(client).calls[0]![1].body.evaluation_contexts).toBe(undefined);
		});

		describe("status 0 circuit breaker", () => {
			const setOnline = (value: boolean) => {
				Object.defineProperty(window.navigator, "onLine", { value, configurable: true });
			};

			const reloadWith = async (statusCode: number) => {
				(client.sendRequest as any).mockImplementationOnce(async () => ({
					statusCode,
					json: statusCode === 200 ? {} : null,
				}));

				featureFlags.reloadFeatureFlags();
				await vi.advanceTimersByTimeAsync(10);
			};

			afterEach(() => {
				delete (window.navigator as any).onLine;
			});

			it("stops refreshing feature flags after 3 consecutive online status-0 failures", async () => {
				config.requestMaxRetries = 0;
				for (let i = 0; i < 3; i++) {
					await reloadWith(0);
				}
				expect(client.sendRequest).toHaveBeenCalledTimes(3);

				await reloadWith(0);

				expect(client.sendRequest).toHaveBeenCalledTimes(3);
			});

			it("resets the status-0 budget after any HTTP response", async () => {
				config.requestMaxRetries = 0;
				await reloadWith(0);
				await reloadWith(0);
				await reloadWith(500);
				await reloadWith(0);
				await reloadWith(0);

				await reloadWith(0);

				expect(client.sendRequest).toHaveBeenCalledTimes(6);
			});

			it("does not count status-0 failures while the browser reports itself offline", async () => {
				config.requestMaxRetries = 0;
				setOnline(false);
				for (let i = 0; i < 3; i++) {
					await reloadWith(0);
				}
				setOnline(true);

				await reloadWith(0);

				expect(client.sendRequest).toHaveBeenCalledTimes(4);
			});

			it("retries on the online event", async () => {
				config.requestMaxRetries = 0;
				for (let i = 0; i < 3; i++) {
					await reloadWith(0);
				}
				await reloadWith(0);
				expect(client.sendRequest).toHaveBeenCalledTimes(3);

				(client.sendRequest as any).mockImplementationOnce(async () => ({
					statusCode: 0,
					json: null,
				}));
				window.dispatchEvent(new Event("online"));
				await vi.advanceTimersByTimeAsync(10);

				expect(client.sendRequest).toHaveBeenCalledTimes(4);
			});

			it("removes the online event listener on dispose", () => {
				const removeEventListenerSpy = vi.spyOn(window, "removeEventListener");
				const remote = remoteOf(featureFlags);

				featureFlags.dispose();

				expect(removeEventListenerSpy).toHaveBeenCalledWith("online", remote._onOnline);
				removeEventListenerSpy.mockRestore();
			});
		});

		describe("retries", () => {
			it.each([502, 504])("retries a %i once, after half a second", async (status) => {
				(client.sendRequest as any)
					.mockImplementationOnce(async () => ({ statusCode: status }))
					.mockImplementationOnce(async () => ({
						statusCode: 200,
						json: answer({ retried: true }),
					}));
				featureFlags.reloadFeatureFlags();
				await vi.advanceTimersByTimeAsync(10);
				expect(client.sendRequest).toHaveBeenCalledTimes(1);
				await vi.advanceTimersByTimeAsync(500);
				expect(client.sendRequest).toHaveBeenCalledTimes(2);
				expect(featureFlags.getFlagValues()).toEqual({ retried: true });
			});

			it("retries a timeout", async () => {
				const abortError = Object.assign(new Error("Aborted"), { name: "AbortError" });
				(client.sendRequest as any)
					.mockImplementationOnce(async () => ({ statusCode: 0, error: abortError }))
					.mockImplementationOnce(async () => ({ statusCode: 200, json: answer({ late: true }) }));
				featureFlags.reloadFeatureFlags();
				await vi.advanceTimersByTimeAsync(1000);
				expect(client.sendRequest).toHaveBeenCalledTimes(2);
				expect(featureFlags.getFlagValues()).toEqual({ late: true });
			});

			it.each([500, 401, 0])("does not retry a %i", async (status) => {
				(client.sendRequest as any).mockImplementation(async () => ({ statusCode: status }));
				featureFlags.reloadFeatureFlags();
				await vi.advanceTimersByTimeAsync(2000);
				expect(client.sendRequest).toHaveBeenCalledTimes(1);
			});
		});
	});

	describe("onFeatureFlags", () => {
		beforeEach(() => {
			respondWith(client, answer({ first: "variant-1", second: true, third: false }));
		});

		it("onFeatureFlags should not be called immediately if feature flags not loaded", async () => {
			let called = false;
			let results: Array<{ key: string; value: unknown }> = [];
			let errorsLoading: boolean | undefined;

			featureFlags.onFeatureFlags((flags, context) => {
				called = true;
				results = flags;
				errorsLoading = context.errorsLoading;
			});
			expect(called).toEqual(false);

			featureFlags.setAnonymousDistinctId("rando_id");
			featureFlags.reloadFeatureFlags();

			await vi.runAllTimersAsync();
			expect(called).toEqual(true);
			expect(errorsLoading).toEqual(false);
			expect(results.map(({ key, value }) => [key, value])).toEqual([
				["first", "variant-1"],
				["second", true],
				["third", false],
			]);
		});

		it("onFeatureFlags callback should be called immediately if feature flags were loaded", () => {
			featureFlags["_hasLoadedFlags"] = true;
			let called = false;
			featureFlags.onFeatureFlags(() => (called = true));
			expect(called).toEqual(true);
		});

		it("onFeatureFlags is told every flag, the off ones as off", () => {
			featureFlags["_hasLoadedFlags"] = true;
			let results: Array<{ key: string; enabled: boolean }> = [];
			featureFlags.onFeatureFlags((flags) => {
				results = flags;
			});

			expect(results.filter((one) => one.enabled).map((one) => one.key)).toEqual([
				"beta-feature",
				"alpha-feature-2",
				"multivariate-flag",
			]);
			expect(results.find((one) => one.key === "disabled-flag")).toMatchObject({ enabled: false });
		});

		it("onFeatureFlags should return function to unsubscribe the function from onFeatureFlags", async () => {
			let called = false;

			const unsubscribe = featureFlags.onFeatureFlags(() => {
				called = true;
			});

			featureFlags.setAnonymousDistinctId("rando_id");
			featureFlags.reloadFeatureFlags();
			await vi.runAllTimersAsync();

			expect(called).toEqual(true);

			called = false;

			unsubscribe();

			featureFlags.setAnonymousDistinctId("rando_id");
			featureFlags.reloadFeatureFlags();
			await vi.runAllTimersAsync();

			expect(called).toEqual(false);
		});

		it("should isolate a throwing callback so later callbacks still fire", () => {
			featureFlags["_hasLoadedFlags"] = true;

			const throwingCallback = vi.fn(() => {
				throw new Error("user callback blew up");
			});
			const laterCallback = vi.fn();

			featureFlags.onFeatureFlags(throwingCallback);
			featureFlags.onFeatureFlags(laterCallback);

			throwingCallback.mockClear();
			laterCallback.mockClear();

			expect(() => featureFlags._fireFeatureFlagsCallbacks()).not.toThrow();

			expect(throwingCallback).toHaveBeenCalledTimes(1);
			expect(laterCallback).toHaveBeenCalledTimes(1);
		});
	});

	describe("device_id in flags requests", () => {
		beforeEach(() => {
			client.deviceId = undefined;
			client.kv.remove("$stored_person_properties");
			client.kv.remove("$stored_group_properties");
			respondWith(client, answer({ first: "variant-1", second: true }));
		});

		it("should include device_id in flags request when available", async () => {
			client.deviceId = "test-device-uuid-123";

			featureFlags.reloadFeatureFlags();
			await vi.runAllTimersAsync();

			expect(client.sendRequest).toHaveBeenCalledTimes(1);
			expect(requests(client).calls[0]![1].body).toEqual({
				token: "random fake token",
				distinct_id: "blah id",
				$anon_distinct_id: undefined,
				$device_id: "test-device-uuid-123",
				groups: {},
				group_properties: undefined,
				person_properties: {
					$lib: "plovent-test",
					$lib_version: expect.any(String),
				},
				timezone: expect.any(String),
				page: { url: "http://localhost:3000/", referrer: "" },
			});
		});

		it("should omit device_id when it is undefined", async () => {
			featureFlags.reloadFeatureFlags();
			await vi.runAllTimersAsync();

			expect(requests(client).calls[0]![1].body).not.toHaveProperty("$device_id");
		});

		it("should include device_id along with $anon_distinct_id on identify", async () => {
			client.deviceId = "device-uuid-456";

			featureFlags.setAnonymousDistinctId("anon_id_789");
			featureFlags.reloadFeatureFlags();
			await vi.runAllTimersAsync();

			expect(requests(client).calls[0]![1].body).toMatchObject({
				$device_id: "device-uuid-456",
				$anon_distinct_id: "anon_id_789",
			});
		});

		it("should include device_id with person_properties", async () => {
			client.deviceId = "device-uuid-999";

			featureFlags.setPersonPropertiesForFlags({ plan: "pro", beta_tester: true });
			await vi.runAllTimersAsync();

			expect(requests(client).calls[0]![1].body).toMatchObject({
				$device_id: "device-uuid-999",
				person_properties: {
					plan: "pro",
					beta_tester: true,
					$lib: "plovent-test",
					$lib_version: expect.any(String),
				},
			});
		});

		it("should include device_id with group_properties", async () => {
			client.deviceId = "device-uuid-888";

			featureFlags.setGroupPropertiesForFlags({ company: { name: "Acme", seats: 50 } });
			await vi.runAllTimersAsync();

			expect(requests(client).calls[0]![1].body).toMatchObject({
				$device_id: "device-uuid-888",
				group_properties: { company: { name: "Acme", seats: 50 } },
			});
		});
	});

	describe("reloadFeatureFlags", () => {
		beforeEach(() => {
			respondWith(client, answer({ first: "variant-1", second: true }));
		});

		it("on providing anonDistinctId", async () => {
			featureFlags.setAnonymousDistinctId("rando_id");
			featureFlags.reloadFeatureFlags();

			await vi.runAllTimersAsync();

			expect(featureFlags.getFlagValues()).toEqual({ first: "variant-1", second: true });
			expect(requests(client).calls[0]![1].body.$anon_distinct_id).toEqual("rando_id");
		});

		it("on providing anonDistinctId and calling reload multiple times", async () => {
			featureFlags.setAnonymousDistinctId("rando_id");
			featureFlags.reloadFeatureFlags();
			featureFlags.reloadFeatureFlags();

			await vi.runAllTimersAsync();

			expect(featureFlags.getFlagValues()).toEqual({ first: "variant-1", second: true });
			expect(requests(client).calls[0]![1].body.$anon_distinct_id).toEqual("rando_id");

			featureFlags.reloadFeatureFlags();
			featureFlags.reloadFeatureFlags();
			await vi.runAllTimersAsync();

			// check the request didn't send $anon_distinct_id the second time around
			expect(requests(client).calls[1]![1].body.$anon_distinct_id).toEqual(undefined);

			featureFlags.reloadFeatureFlags();
			await vi.runAllTimersAsync();

			expect(requests(client).calls[2]![1].body.$anon_distinct_id).toEqual(undefined);
		});

		it("on providing personProperties runs reload automatically", async () => {
			featureFlags.setPersonPropertiesForFlags({ a: "b", c: "d" });

			await vi.runAllTimersAsync();

			expect(featureFlags.getFlagValues()).toEqual({ first: "variant-1", second: true });
			expect(requests(client).calls[0]![1].body.person_properties).toEqual({
				a: "b",
				c: "d",
				$lib: "plovent-test",
				$lib_version: expect.any(String),
			});
		});

		it("on providing config advanced_disable_feature_flags", async () => {
			config.featureFlagsDisabled = true;
			client.kv.set({
				$enabled_feature_flags: { "beta-feature": true, "random-feature": "xatu" },
				$feature_flag_details: undefined,
			});

			featureFlags.reloadFeatureFlags();
			await vi.runAllTimersAsync();

			expect(featureFlags.getFlagValues()).toEqual({
				"beta-feature": true,
				"random-feature": "xatu",
			});
			expect(client.sendRequest).not.toHaveBeenCalled();

			featureFlags.setPersonPropertiesForFlags({ a: "b", c: "d" });
			await vi.runAllTimersAsync();

			expect(client.sendRequest).not.toHaveBeenCalled();
		});

		it("reloadFeatureFlagsAsync resolves with the outcome of the next evaluation", async () => {
			const outcome = featureFlags.reloadFeatureFlagsAsync();
			await vi.runAllTimersAsync();
			await expect(outcome).resolves.toEqual({ status: "loaded" });

			respondWith(client, {}, 500);
			const failed = featureFlags.reloadFeatureFlagsAsync();
			await vi.runAllTimersAsync();
			await expect(failed).resolves.toEqual({ status: "error" });
		});

		it("reloadFeatureFlagsAsync is cancelled by a reset", async () => {
			const outcome = featureFlags.reloadFeatureFlagsAsync();
			featureFlags.reset();
			await vi.runAllTimersAsync();
			await expect(outcome).resolves.toEqual({ status: "cancelled" });
		});

		it("asks once more when a reload comes in while one is in flight", async () => {
			let resolveFirst: ((value: unknown) => void) | undefined;
			(client.sendRequest as any)
				.mockImplementationOnce(
					() =>
						new Promise((resolve) => {
							resolveFirst = resolve;
						}),
				)
				.mockImplementationOnce(async () => ({ statusCode: 200, json: answer({ second: true }) }));
			featureFlags.reloadFeatureFlags();
			await vi.advanceTimersByTimeAsync(10);
			featureFlags.reloadFeatureFlags();
			await vi.advanceTimersByTimeAsync(10);
			expect(client.sendRequest).toHaveBeenCalledTimes(1);
			resolveFirst?.({ statusCode: 200, json: answer({ first: true }) });
			await vi.advanceTimersByTimeAsync(10);
			expect(client.sendRequest).toHaveBeenCalledTimes(2);
			expect(featureFlags.getFlagValues()).toEqual({ second: true });
		});
	});

	describe("override person and group properties", () => {
		beforeEach(() => {
			respondWith(client, answer({ first: "variant-1", second: true }));
		});

		it("on providing personProperties updates properties successively", async () => {
			featureFlags.setPersonPropertiesForFlags({ a: "b", c: "d" });
			featureFlags.setPersonPropertiesForFlags({ x: "y", c: "e" });

			await vi.runAllTimersAsync();

			expect(client.sendRequest).toHaveBeenCalledTimes(1);
			expect(requests(client).calls[0]![1].body.person_properties).toEqual({
				a: "b",
				c: "e",
				x: "y",
				$lib: "plovent-test",
				$lib_version: expect.any(String),
			});
		});

		it("doesnt reload flags if explicitly asked not to", async () => {
			featureFlags.setPersonPropertiesForFlags({ a: "b", c: "d" }, false);

			await vi.runAllTimersAsync();

			// still old flags
			expect(featureFlags.getFlagValues()).toEqual({
				"alpha-feature-2": 200,
				"beta-feature": true,
				"disabled-flag": false,
				"multivariate-flag": "variant-1",
			});
			expect(client.sendRequest).not.toHaveBeenCalled();
		});

		it("resetPersonProperties resets all properties and reloads flags by default", async () => {
			featureFlags.setPersonPropertiesForFlags({ a: "b", c: "d" }, false);
			featureFlags.setPersonPropertiesForFlags({ x: "y", c: "e" }, false);
			await vi.runAllTimersAsync();

			expect(client.kv.get("$stored_person_properties")).toEqual({ a: "b", c: "e", x: "y" });

			featureFlags.resetPersonPropertiesForFlags();
			await vi.runAllTimersAsync();

			expect(client.kv.get("$stored_person_properties")).toEqual(undefined);
			expect(requests(client).calls[0]![1].body.person_properties).toEqual({
				$lib: "plovent-test",
				$lib_version: expect.any(String),
			});
		});

		it("doesnt reload flags when resetting person properties if explicitly asked not to", async () => {
			featureFlags.setPersonPropertiesForFlags({ a: "b", c: "d" }, false);
			await vi.runAllTimersAsync();

			featureFlags.resetPersonPropertiesForFlags(false);
			await vi.runAllTimersAsync();

			expect(client.kv.get("$stored_person_properties")).toEqual(undefined);
			expect(client.sendRequest).not.toHaveBeenCalled();
		});

		it("coalesces the default reset reload with an explicit reloadFeatureFlags call", async () => {
			featureFlags.setPersonPropertiesForFlags({ a: "b", c: "d" }, false);
			await vi.runAllTimersAsync();

			featureFlags.resetPersonPropertiesForFlags();
			featureFlags.reloadFeatureFlags();
			await vi.runAllTimersAsync();

			expect(client.sendRequest).toHaveBeenCalledTimes(1);
		});

		it("set_once properties skip keys that already exist in the cache", () => {
			featureFlags.resetPersonPropertiesForFlags(false);
			featureFlags.setPersonPropertiesForFlags(
				{ $set_once: { first_date: "2025-01-01", plan: "free" } },
				false,
			);
			expect(client.kv.get("$stored_person_properties")).toEqual({
				first_date: "2025-01-01",
				plan: "free",
			});

			featureFlags.setPersonPropertiesForFlags(
				{ $set_once: { first_date: "2026-03-30", new_key: "hello" } },
				false,
			);
			expect(client.kv.get("$stored_person_properties")).toEqual({
				first_date: "2025-01-01",
				plan: "free",
				new_key: "hello",
			});
		});

		it("set properties overwrite existing keys even when set_once does not", () => {
			featureFlags.resetPersonPropertiesForFlags(false);
			featureFlags.setPersonPropertiesForFlags({ $set_once: { first_date: "2025-01-01" } }, false);

			featureFlags.setPersonPropertiesForFlags(
				{ $set: { first_date: "overwritten" }, $set_once: { first_date: "ignored-by-set-once" } },
				false,
			);
			expect(client.kv.get("$stored_person_properties")).toEqual({ first_date: "overwritten" });
		});

		it("on providing groupProperties updates properties successively", async () => {
			featureFlags.setGroupPropertiesForFlags({
				orgs: { a: "b", c: "d" },
				projects: { x: "y", c: "e" },
			});

			expect(client.kv.get("$stored_group_properties")).toEqual({
				orgs: { a: "b", c: "d" },
				projects: { x: "y", c: "e" },
			});

			await vi.runAllTimersAsync();

			expect(requests(client).calls[0]![1].body.group_properties).toEqual({
				orgs: { a: "b", c: "d" },
				projects: { x: "y", c: "e" },
			});
		});

		it("handles groupProperties updates", async () => {
			featureFlags.setGroupPropertiesForFlags({
				orgs: { a: "b", c: "d" },
				projects: { x: "y", c: "e" },
			});

			featureFlags.setGroupPropertiesForFlags({ orgs: { w: "1" }, other: { z: "2" } });

			expect(client.kv.get("$stored_group_properties")).toEqual({
				orgs: { a: "b", c: "d", w: "1" },
				projects: { x: "y", c: "e" },
				other: { z: "2" },
			});

			featureFlags.resetGroupPropertiesForFlags("orgs");

			expect(client.kv.get("$stored_group_properties")).toEqual({
				orgs: {},
				projects: { x: "y", c: "e" },
				other: { z: "2" },
			});

			featureFlags.resetGroupPropertiesForFlags();

			expect(client.kv.get("$stored_group_properties")).toEqual(undefined);

			await vi.runAllTimersAsync();
		});

		it("doesnt reload group flags if explicitly asked not to", async () => {
			featureFlags.setGroupPropertiesForFlags({ orgs: { a: "b", c: "d" } }, false);

			await vi.runAllTimersAsync();

			expect(client.sendRequest).not.toHaveBeenCalled();
		});
	});

	describe("when subsequent /flags calls return failed flags with errorsWhileComputingFlags", () => {
		beforeEach(() => {
			respondWith(client, {
				flags: {
					"x-flag": record("x-flag", "x-value", {
						metadata: { id: 10, version: 1, config_version: 2, payload: null },
					}),
					"beta-feature": record("beta-feature", null, {
						failed: true,
						reason: { code: "error", condition_index: null, description: "Evaluation failed" },
						metadata: { id: 2, version: 1, config_version: 2 },
					}),
				},
				errorsWhileComputingFlags: true,
			});
		});

		it("should filter out failed flags and preserve their cached values", async () => {
			featureFlags.reloadFeatureFlags();
			await vi.runAllTimersAsync();

			expect(featureFlags.getFlagValues()).toEqual({
				"alpha-feature-2": 200,
				"beta-feature": true, // preserved from cache, not overwritten by failed evaluation
				"disabled-flag": false,
				"multivariate-flag": "variant-1",
				"x-flag": "x-value", // new successful flag merged in
			});
			expect(featureFlags.getFeatureFlagPayload("beta-feature")).toEqual({ some: "payload" });
		});
	});

	describe("when subsequent /flags calls return results without errors", () => {
		beforeEach(() => {
			respondWith(client, answer({ "x-flag": "x-value", "feature-1": false }));
		});

		it("should replace the flags with the answer", async () => {
			featureFlags.reloadFeatureFlags();
			await vi.runAllTimersAsync();

			expect(featureFlags.getFlagValues()).toEqual({ "x-flag": "x-value", "feature-1": false });
		});
	});

	describe("when /flags times out or errors out", () => {
		beforeEach(() => {
			client.sendRequest = vi.fn().mockImplementation(async () => ({
				statusCode: 500,
				text: "Internal Server Error",
			}));
		});

		it("should not change the existing flags", async () => {
			client.kv.set({
				$enabled_feature_flags: { "beta-feature": true, "random-feature": "xatu" },
				$feature_flag_details: undefined,
			});

			featureFlags.reloadFeatureFlags();
			await vi.runAllTimersAsync();

			expect(featureFlags.getFlagValues()).toEqual({
				"beta-feature": true,
				"random-feature": "xatu",
			});
		});

		it("keeps the existing flags when /flags is over its rate limit, and asks once", async () => {
			// What a deployment's rate limit answers (API.md §3.10): PostHog's flags service's 429.
			client.sendRequest = vi.fn().mockImplementation(async () => ({
				statusCode: 429,
				text: '{"type":"validation_error","code":"rate_limit_exceeded","detail":"Rate limit exceeded","attr":null}',
				json: {
					type: "validation_error",
					code: "rate_limit_exceeded",
					detail: "Rate limit exceeded",
					attr: null,
				},
			}));
			client.kv.set({
				$enabled_feature_flags: { "beta-feature": true, "random-feature": "xatu" },
				$feature_flag_details: undefined,
			});

			expect(() => featureFlags.reloadFeatureFlags()).not.toThrow();
			await vi.runAllTimersAsync();

			expect(featureFlags.getFlagValues()).toEqual({
				"beta-feature": true,
				"random-feature": "xatu",
			});
			expect(client.sendRequest).toHaveBeenCalledTimes(1);
			expect(client.kv.get("$feature_flag_errors")).toEqual(["api_error_429"]);
		});

		it("should call onFeatureFlags even when /flags errors out", async () => {
			let called = false;
			let errorsLoading: boolean | undefined;
			client.kv.set({ $enabled_feature_flags: {}, $feature_flag_details: undefined });

			featureFlags.onFeatureFlags((_flags, context) => {
				called = true;
				errorsLoading = context.errorsLoading;
			});
			expect(called).toEqual(false);

			featureFlags.reloadFeatureFlags();
			await vi.runAllTimersAsync();

			expect(called).toEqual(true);
			expect(errorsLoading).toEqual(true);
		});

		it.each(["network", "timeout"])(
			"calls onFeatureFlags with existing flags after %s failure",
			async (failure) => {
				config.requestMaxRetries = 1;
				client.sendRequest = vi.fn().mockImplementation(async () => ({
					statusCode: 0,
					text: "",
					error:
						failure === "timeout"
							? Object.assign(new Error("timed out"), { name: "AbortError" })
							: undefined,
				}));
				const callback = vi.fn();
				featureFlags.onFeatureFlags(callback);
				expect(callback).not.toHaveBeenCalled();

				featureFlags.reloadFeatureFlags();
				await vi.runAllTimersAsync();

				expect(callback).toHaveBeenCalledTimes(1);
				expect(client.sendRequest).toHaveBeenCalledTimes(failure === "timeout" ? 2 : 1);
				expect(client.kv.get("$feature_flag_errors")).toEqual([
					failure === "timeout" ? FeatureFlagError.TIMEOUT : FeatureFlagError.apiError(0),
				]);
				expect(callback.mock.calls[0]![0].map((one: { key: string }) => one.key)).toEqual([
					"beta-feature",
					"alpha-feature-2",
					"multivariate-flag",
					"disabled-flag",
				]);
				expect(callback.mock.calls[0]![1]).toEqual({ errorsLoading: true });
			},
		);
	});

	describe("Feature Flag Request ID and Evaluated At", () => {
		const TEST_REQUEST_ID = "00000000-0000-4000-8000-0000000000aa";
		const TEST_EVALUATED_AT = 1234567890;

		it("saves requestId from /flags response", () => {
			featureFlags.receivedFeatureFlags(
				answer({ "test-flag": true }, { requestId: TEST_REQUEST_ID }),
			);
			expect(client.kv.get("$feature_flag_request_id")).toEqual(TEST_REQUEST_ID);
		});

		it("saves evaluatedAt from /flags response", () => {
			featureFlags.receivedFeatureFlags(
				answer({ "test-flag": true }, { evaluatedAt: TEST_EVALUATED_AT }),
			);
			expect(client.kv.get("$feature_flag_evaluated_at")).toEqual(TEST_EVALUATED_AT);
		});

		it("includes requestId and evaluatedAt in feature flag called event", () => {
			featureFlags.receivedFeatureFlags(
				answer(
					{ "test-flag": true },
					{ requestId: TEST_REQUEST_ID, evaluatedAt: TEST_EVALUATED_AT },
				),
			);
			featureFlags.getFeatureFlagValue("test-flag");

			expect(client.capture).toHaveBeenCalledWith(
				"$feature_flag_called",
				expect.objectContaining({
					$feature_flag: "test-flag",
					$feature_flag_response: true,
					$feature_flag_request_id: TEST_REQUEST_ID,
					$feature_flag_evaluated_at: TEST_EVALUATED_AT,
				}),
			);
		});

		it("captures rich feature flag called event properties, the contract's reason code among them", () => {
			featureFlags.receivedFeatureFlags({
				flags: {
					"test-flag": record("test-flag", "variant-1", {
						reason: {
							code: "experiment_split",
							condition_index: 1,
							description: "Split by rule 2",
						},
						metadata: {
							id: 23,
							version: 42,
							config_version: 2,
							description: "Compact dashboard experiment",
							payload: null,
							has_experiment: true,
							rule_type: "experiment",
							rule_id: "00000000-0000-4000-8000-000000000023",
							experiment_id: 7,
							variant_key: "variant-1",
						},
					}),
				},
				errorsWhileComputingFlags: false,
				requestId: TEST_REQUEST_ID,
				evaluatedAt: TEST_EVALUATED_AT,
			});
			featureFlags["_flagsLoadedFromRemote"] = true;
			client.kv.remove("$feature_flag_errors");

			featureFlags.getFeatureFlagValue("test-flag");

			expect(client.capture).toHaveBeenCalledTimes(1);
			expect(calls(client).calls[0]).toEqual([
				"$feature_flag_called",
				{
					$feature_flag: "test-flag",
					$feature_flag_response: "variant-1",
					$feature_flag_payload: null,
					$feature_flag_request_id: TEST_REQUEST_ID,
					$feature_flag_evaluated_at: TEST_EVALUATED_AT,
					$feature_flag_bootstrapped_response: null,
					$used_bootstrap_value: false,
					$feature_flag_has_experiment: true,
					$feature_flag_version: 42,
					$feature_flag_reason: "Split by rule 2",
					$feature_flag_reason_code: "experiment_split",
					$feature_flag_id: 23,
					$feature_flag_config_version: 2,
					$feature_flag_rule_id: "00000000-0000-4000-8000-000000000023",
					$feature_flag_rule_type: "experiment",
					$feature_flag_experiment_id: 7,
					$feature_flag_variant: "variant-1",
				},
			]);
		});

		it("reports through `reportFlagCall`, which `@plovent/browser/flags` gives a page reporting what its server rendered", () => {
			const shown = record(
				"test-flag",
				{ layout: "compact" },
				{
					reason: { code: "holdout", condition_index: 0, description: "Held out by rule 1" },
					metadata: {
						id: 23,
						version: 42,
						config_version: 2,
						payload: null,
						has_experiment: true,
						rule_type: "experiment",
						rule_id: "00000000-0000-4000-8000-000000000023",
						experiment_id: 7,
						// As the wire may carry it, where the type says a number.
						holdout_id: null as unknown as number,
					},
				},
			);
			featureFlags.receivedFeatureFlags({
				flags: { "test-flag": shown },
				errorsWhileComputingFlags: false,
				requestId: TEST_REQUEST_ID,
			});
			featureFlags.getFeatureFlagValue("test-flag");
			const [, properties] = calls(client).calls[0] as [string, Record<string, unknown>];
			const {
				$feature_flag_request_id: _id,
				$feature_flag_evaluated_at: _at,
				$feature_flag_bootstrapped_response: _bootstrapped,
				$used_bootstrap_value: _used,
				...flagOwn
			} = properties;
			expect(reportFlagCall("test-flag", shown)).toEqual(flagOwn);
			expect(flagOwn).toMatchObject({
				$feature_flag_payload: { layout: "compact" },
				$feature_flag_holdout_id: null,
			});
			// Nothing read, nothing of a flag.
			expect(reportFlagCall("test-flag", undefined)).toEqual({
				$feature_flag: "test-flag",
				$feature_flag_response: undefined,
				$feature_flag_payload: null,
			});
		});

		it("reports a bandit's weights version, which its results read before the id's own time", () => {
			featureFlags.receivedFeatureFlags({
				flags: {
					"test-flag": record("test-flag", "b", {
						reason: {
							code: "experiment_split",
							condition_index: 0,
							description: "Split by rule 1",
						},
						metadata: {
							id: 23,
							version: 42,
							config_version: 2,
							payload: null,
							has_experiment: true,
							rule_type: "experiment",
							rule_id: "00000000-0000-4000-8000-000000000023",
							experiment_id: 7,
							variant_key: "b",
							weights_version: 3,
						},
					}),
				},
				errorsWhileComputingFlags: false,
				requestId: TEST_REQUEST_ID,
			});
			featureFlags.getFeatureFlagValue("test-flag");
			const [, properties] = calls(client).calls[0] as [string, Record<string, unknown>];
			expect(properties).toMatchObject({
				$feature_flag_variant: "b",
				$feature_flag_weights_version: 3,
			});
		});

		it("names a holdout's rule, experiment and holdout, and no variant, as the contract's matrix has it", () => {
			featureFlags.receivedFeatureFlags({
				flags: {
					"test-flag": record("test-flag", "control", {
						reason: { code: "holdout", condition_index: 0, description: "Held out by rule 1" },
						metadata: {
							id: 23,
							version: 42,
							config_version: 2,
							payload: null,
							has_experiment: true,
							rule_type: "experiment",
							rule_id: "00000000-0000-4000-8000-000000000023",
							experiment_id: 7,
							holdout_id: 3,
						},
					}),
				},
				errorsWhileComputingFlags: false,
				requestId: TEST_REQUEST_ID,
			});
			featureFlags.getFeatureFlagValue("test-flag");
			const [, properties] = calls(client).calls[0] as [string, Record<string, unknown>];
			expect(properties).toMatchObject({
				$feature_flag_response: "control",
				$feature_flag_reason_code: "holdout",
				$feature_flag_config_version: 2,
				$feature_flag_rule_type: "experiment",
				$feature_flag_rule_id: "00000000-0000-4000-8000-000000000023",
				$feature_flag_experiment_id: 7,
				$feature_flag_holdout_id: 3,
			});
			expect(properties).not.toHaveProperty("$feature_flag_variant");
			expect(properties).not.toHaveProperty("$feature_flag_variant_key");
		});

		it("reports a response only as a boolean or a non-empty string, as the contract's first event release has it", () => {
			const experiment = (key: string, value: unknown, variant: string) =>
				record(key, value as FlagValue, {
					reason: { code: "experiment_split", condition_index: 0, description: "Split by rule 1" },
					metadata: {
						id: 1,
						version: 1,
						config_version: 2,
						payload: null,
						has_experiment: true,
						rule_type: "experiment",
						rule_id: "00000000-0000-4000-8000-000000000001",
						experiment_id: 7,
						variant_key: variant,
					},
				});
			featureFlags.receivedFeatureFlags({
				flags: {
					limit: experiment("limit", 50, "fifty"),
					layout: experiment("layout", { columns: 2 }, "two-columns"),
					plain: record("plain", null, {
						reason: {
							code: "no_rule_match",
							condition_index: null,
							description: "No rule matched",
						},
						metadata: { id: 2, version: 1, config_version: 2, payload: null },
					}),
				},
				errorsWhileComputingFlags: false,
				requestId: TEST_REQUEST_ID,
			});
			for (const key of ["limit", "layout", "plain", "missing"])
				featureFlags.getFeatureFlagValue(key);
			const sent = Object.fromEntries(
				(calls(client).calls as Array<[string, Record<string, unknown>]>).map(([, properties]) => [
					properties.$feature_flag,
					{
						response: properties.$feature_flag_response,
						variant: properties.$feature_flag_variant,
					},
				]),
			);
			expect(sent).toEqual({
				// a number's and an object's variants told apart by their keys alone
				limit: { response: true, variant: "fifty" },
				layout: { response: true, variant: "two-columns" },
				// no value, the default left to the caller: off
				plain: { response: false, variant: undefined },
				// no such flag: no response at all, as posthog-js sends
				missing: { response: undefined, variant: undefined },
			});
			// what the page reads is the value itself
			expect(featureFlags.getFeatureFlagValue("limit", { sendEvent: false })).toBe(50);
		});

		it("updates requestId when new /flags response is received", () => {
			featureFlags.receivedFeatureFlags(
				answer({ "test-flag": true }, { requestId: TEST_REQUEST_ID }),
			);
			const NEW_REQUEST_ID = "00000000-0000-4000-8000-0000000000bb";
			featureFlags.receivedFeatureFlags(
				answer({ "test-flag": true }, { requestId: NEW_REQUEST_ID }),
			);
			expect(client.kv.get("$feature_flag_request_id")).toEqual(NEW_REQUEST_ID);

			featureFlags.getFeatureFlagValue("test-flag");
			expect(client.capture).toHaveBeenCalledWith(
				"$feature_flag_called",
				expect.objectContaining({ $feature_flag_request_id: NEW_REQUEST_ID }),
			);
		});

		it("updates evaluatedAt when new /flags response is received", () => {
			featureFlags.receivedFeatureFlags(
				answer({ "test-flag": true }, { evaluatedAt: TEST_EVALUATED_AT }),
			);
			featureFlags.receivedFeatureFlags(
				answer({ "test-flag": true }, { evaluatedAt: TEST_EVALUATED_AT + 1 }),
			);
			expect(client.kv.get("$feature_flag_evaluated_at")).toEqual(TEST_EVALUATED_AT + 1);
		});
	});

	describe("Feature Flag Has Experiment", () => {
		it.each([true, false])(
			"includes $feature_flag_has_experiment %s when the server reports it",
			(hasExperiment) => {
				featureFlags.receivedFeatureFlags({
					flags: {
						"exp-flag": record("exp-flag", true, {
							metadata: { id: 1, version: 1, config_version: 2, has_experiment: hasExperiment },
						}),
					},
					errorsWhileComputingFlags: false,
				});
				featureFlags.getFeatureFlagValue("exp-flag");
				expect(client.capture).toHaveBeenCalledWith(
					"$feature_flag_called",
					expect.objectContaining({ $feature_flag_has_experiment: hasExperiment }),
				);
			},
		);

		it("omits $feature_flag_has_experiment when server omits has_experiment", () => {
			featureFlags.receivedFeatureFlags({
				flags: {
					"exp-flag": record("exp-flag", true, {
						metadata: { id: 1, version: 1, config_version: 2 },
					}),
				},
				errorsWhileComputingFlags: false,
			});
			featureFlags.getFeatureFlagValue("exp-flag");
			expect(calls(client).calls[0]![1]).not.toHaveProperty("$feature_flag_has_experiment");
		});
	});

	describe("minimal flag called events gate persistence", () => {
		it("persists the gate from a response that sets it, and flips it off when one omits it", () => {
			featureFlags.receivedFeatureFlags(answer({ a: true }, { minimalFlagCalledEvents: true }));
			expect(client.kv.get("$minimal_flag_called_events")).toBe(true);
			featureFlags.receivedFeatureFlags(answer({ a: true }));
			expect(client.kv.get("$minimal_flag_called_events")).toBe(false);
		});
	});

	describe("event properties", () => {
		it("adds every flag's value and the active flags to each event", () => {
			featureFlags.receivedFeatureFlags(answer({ on: true, off: false, layout: { columns: 3 } }));
			vi.mocked(client.capture).mockRestore();
			client.capture("$pageview", {});
			const pageview = client.capturedEvents.find((one) => one.event === "$pageview");
			expect(pageview?.properties).toMatchObject({
				$active_feature_flags: ["on", "layout"],
				"$feature/on": true,
				"$feature/off": false,
				"$feature/layout": { columns: 3 },
				$feature_flag_request_id: "00000000-0000-4000-8000-000000000001",
			});
		});

		it("names each experiment arm the visitor was split into by its variant's key, and no other flag", () => {
			featureFlags.receivedFeatureFlags({
				flags: {
					hero: record(
						"hero",
						{ slot: "hero", props: { headline: "Ship" } },
						{
							metadata: { id: 1, version: 1, config_version: 2, variant_key: "b" },
						},
					),
					pricing: record("pricing", "Big blue", {
						metadata: { id: 2, version: 1, config_version: 2, variant_key: "blue" },
					}),
					theme: record("theme", "dark"),
				},
				errorsWhileComputingFlags: false,
			});
			vi.mocked(client.capture).mockRestore();
			client.capture("$pageview", {});
			const pageview = client.capturedEvents.find((one) => one.event === "$pageview");
			expect(pageview?.properties?.$feature_variants).toEqual({ hero: "b", pricing: "blue" });
			expect(featureFlags.variantKeys()).toEqual({ hero: "b", pricing: "blue" });
		});
	});
});

describe("parseFlagsResponse", () => {
	it("keeps each v3 record, its value and whether it is on", () => {
		const patch = parseFlagsResponse(
			answer({ a: true, b: "blue", c: 3, d: { x: 1 }, e: false, f: null }),
		);
		expect(patch?.$enabled_feature_flags).toEqual({
			a: true,
			b: "blue",
			c: 3,
			d: { x: 1 },
			e: false,
			f: null,
		});
		expect(patch?.$active_feature_flags).toEqual(["a", "b", "c", "d"]);
		expect(patch?.$feature_flag_details?.b).toEqual(record("b", "blue"));
		expect(patch?.$feature_flag_request_id).toEqual("00000000-0000-4000-8000-000000000001");
	});

	it("is nothing for an answer without v3's records", () => {
		expect(parseFlagsResponse({ errorsWhileComputingFlags: false } as any)).toBeUndefined();
		// PostHog's legacy v1 shape is not read.
		expect(parseFlagsResponse({ featureFlags: ["a"] } as any)).toBeUndefined();
	});

	it("leaves out records that are not records", () => {
		const patch = parseFlagsResponse({
			flags: { good: record("good", true), bad: "true" as any, worse: { key: "worse" } as any },
			errorsWhileComputingFlags: false,
		});
		expect(Object.keys(patch?.$enabled_feature_flags ?? {})).toEqual(["good"]);
	});

	it("doesnt remove existing feature flags when some fail to compute", () => {
		const patch = parseFlagsResponse(
			{
				flags: { fresh: record("fresh", true), broken: record("broken", null, { failed: true }) },
				errorsWhileComputingFlags: true,
			},
			{ broken: record("broken", "kept"), other: record("other", true) },
		);
		expect(patch?.$enabled_feature_flags).toEqual({ broken: "kept", other: true, fresh: true });
	});
});

describe("filterActiveFeatureFlags", () => {
	it("should return empty if no flags are passed", () => {
		expect(filterActiveFeatureFlags({})).toEqual({});
	});

	it("should return empty if nothing is passed", () => {
		expect(filterActiveFeatureFlags()).toEqual({});
	});

	it("should filter flags", () => {
		expect(
			filterActiveFeatureFlags({
				x: false,
				y: "1",
				z: "2",
				zero: 0,
				nothing: null,
			}),
		).toEqual({ y: "1", z: "2", zero: 0 });
	});
});

describe("updateFlags", () => {
	let client: TestClient;
	let featureFlags: FeatureFlagsCore;

	beforeEach(() => {
		client = createFlagsClient();
		featureFlags = setupFlags(client, createConfig());
	});

	it("should update feature flags without making a network request", async () => {
		featureFlags.updateFlags({ "test-flag": true, "variant-flag": "control" });
		await vi.runAllTimersAsync();
		expect(featureFlags.getFlagValues()).toEqual({ "test-flag": true, "variant-flag": "control" });
		expect(client.sendRequest).not.toHaveBeenCalled();
	});

	it("should return flag result with value and payload via getFeatureFlagResult", () => {
		featureFlags.updateFlags({ settings: { theme: "dark" } });
		expect(featureFlags.getFeatureFlagResult("settings", { sendEvent: false })).toMatchObject({
			value: { theme: "dark" },
			enabled: true,
			payload: { theme: "dark" },
		});
	});

	it("should fire onFeatureFlags callbacks when flags are updated", () => {
		const callback = vi.fn();
		featureFlags.onFeatureFlags(callback);
		featureFlags.updateFlags({ a: true });
		expect(callback).toHaveBeenCalledTimes(1);
	});

	it("should replace existing flags by default", () => {
		featureFlags.updateFlags({ a: true, b: true });
		featureFlags.updateFlags({ c: true });
		expect(featureFlags.getFlagValues()).toEqual({ c: true });
	});

	it("should merge flags when merge option is true", () => {
		featureFlags.updateFlags({ a: true, b: "x" });
		featureFlags.updateFlags({ c: true }, { merge: true });
		expect(featureFlags.getFlagValues()).toEqual({ a: true, b: "x", c: true });
	});

	it("should override existing flag values when merging", () => {
		featureFlags.updateFlags({ a: true, b: "x" });
		featureFlags.updateFlags({ b: "y" }, { merge: true });
		expect(featureFlags.getFlagValues()).toEqual({ a: true, b: "y" });
	});

	it("should mark flags as loaded after update", () => {
		expect(featureFlags.hasLoadedFlags).toBe(false);
		featureFlags.updateFlags({ a: true });
		expect(featureFlags.hasLoadedFlags).toBe(true);
	});

	it("should handle empty flags object", () => {
		featureFlags.updateFlags({ a: true });
		featureFlags.updateFlags({});
		expect(featureFlags.getFlagValues()).toEqual({});
	});

	it("should persist flags to storage", () => {
		featureFlags.updateFlags({ persisted: "yes" });
		expect(client.kv.get("$enabled_feature_flags")).toEqual({ persisted: "yes" });
		expect(client.kv.get("$active_feature_flags")).toEqual(["persisted"]);
	});
});

describe("$feature_flag_error tracking", () => {
	let client: TestClient;
	let config: MutableConfig;
	let featureFlags: FeatureFlagsCore;

	beforeEach(() => {
		client = createFlagsClient();
		config = createConfig({ requestMaxRetries: 0 });
		featureFlags = setupFlags(client, config);
		client.kv.remove("$flag_call_reported");
		client.kv.remove("$feature_flag_errors");
	});

	it("should set $feature_flag_error to api_error_{status} on server error", async () => {
		respondWith(client, {}, 500);
		featureFlags.reloadFeatureFlags();
		await vi.advanceTimersByTimeAsync(10);
		expect(client.kv.get("$feature_flag_errors")).toEqual(["api_error_500"]);
	});

	it("should set $feature_flag_error to connection_error on network failure", async () => {
		const networkError = new Error("Network request failed");
		networkError.name = "TypeError";
		client.sendRequest = vi.fn().mockImplementation(async () => ({
			statusCode: 0,
			error: networkError,
			json: null,
		}));
		featureFlags.reloadFeatureFlags();
		await vi.advanceTimersByTimeAsync(10);
		expect(client.kv.get("$feature_flag_errors")).toEqual([FeatureFlagError.CONNECTION_ERROR]);
	});

	it("should set $feature_flag_error to timeout when request times out (AbortError)", async () => {
		const abortError = new Error("Aborted");
		abortError.name = "AbortError";
		client.sendRequest = vi.fn().mockImplementation(async () => ({
			statusCode: 0,
			error: abortError,
			json: null,
		}));
		featureFlags.reloadFeatureFlags();
		await vi.advanceTimersByTimeAsync(1000);
		expect(client.kv.get("$feature_flag_errors")).toEqual([FeatureFlagError.TIMEOUT]);
	});

	it("should set $feature_flag_error to errors_while_computing_flags when errorsWhileComputingFlags is true", async () => {
		respondWith(client, answer({ "test-flag": true }, { errorsWhileComputingFlags: true }));
		featureFlags.reloadFeatureFlags();
		await vi.advanceTimersByTimeAsync(10);
		expect(client.kv.get("$feature_flag_errors")).toEqual([
			FeatureFlagError.ERRORS_WHILE_COMPUTING,
		]);
	});

	it("should set $feature_flag_error to quota_limited when quota limited", async () => {
		respondWith(client, {
			flags: {},
			errorsWhileComputingFlags: false,
			quotaLimited: ["feature_flags"],
		});
		featureFlags.reloadFeatureFlags();
		await vi.advanceTimersByTimeAsync(10);
		expect(client.kv.get("$feature_flag_errors")).toEqual([FeatureFlagError.QUOTA_LIMITED]);
	});

	it("should set $feature_flag_error to unknown_error when error is not an Error instance", async () => {
		client.sendRequest = vi.fn().mockImplementation(async () => ({
			statusCode: 0,
			error: "String error message",
			json: null,
		}));
		featureFlags.reloadFeatureFlags();
		await vi.advanceTimersByTimeAsync(10);
		expect(client.kv.get("$feature_flag_errors")).toEqual([FeatureFlagError.UNKNOWN_ERROR]);
	});

	it.each([401, 403, 404, 502, 503])(
		"should set $feature_flag_error to api_error_%i for status %i",
		async (status) => {
			respondWith(client, {}, status);
			featureFlags.reloadFeatureFlags();
			await vi.advanceTimersByTimeAsync(1000);
			expect(client.kv.get("$feature_flag_errors")).toEqual([`api_error_${status}`]);
		},
	);

	it("should include $feature_flag_error in $feature_flag_called event capture", async () => {
		respondWith(client, answer({ "test-flag": true }, { errorsWhileComputingFlags: true }));
		featureFlags.reloadFeatureFlags();
		await vi.advanceTimersByTimeAsync(10);

		featureFlags.getFeatureFlagValue("test-flag");

		expect(client.capture).toHaveBeenCalledWith(
			"$feature_flag_called",
			expect.objectContaining({
				$feature_flag: "test-flag",
				$feature_flag_response: true,
				$feature_flag_error: FeatureFlagError.ERRORS_WHILE_COMPUTING,
			}),
		);
	});

	it("should set $feature_flag_error to flag_missing when flag is not in response", async () => {
		respondWith(client, answer({ "other-flag": true }));
		featureFlags.reloadFeatureFlags();
		await vi.advanceTimersByTimeAsync(10);

		featureFlags.getFeatureFlagValue("non-existent-flag");

		expect(client.capture).toHaveBeenCalledWith(
			"$feature_flag_called",
			expect.objectContaining({
				$feature_flag: "non-existent-flag",
				$feature_flag_response: undefined,
				$feature_flag_error: FeatureFlagError.FLAG_MISSING,
			}),
		);
	});

	it("should join multiple errors with commas", async () => {
		respondWith(client, { flags: {}, errorsWhileComputingFlags: true });
		featureFlags.reloadFeatureFlags();
		await vi.advanceTimersByTimeAsync(10);

		featureFlags.getFeatureFlagValue("missing-flag");

		expect(client.capture).toHaveBeenCalledWith(
			"$feature_flag_called",
			expect.objectContaining({
				$feature_flag_error: `${FeatureFlagError.ERRORS_WHILE_COMPUTING},${FeatureFlagError.FLAG_MISSING}`,
			}),
		);
	});

	it("should not include $feature_flag_error when there are no errors", async () => {
		respondWith(client, answer({ "success-flag": true }));
		featureFlags.reloadFeatureFlags();
		await vi.advanceTimersByTimeAsync(10);

		featureFlags.getFeatureFlagValue("success-flag");

		expect(calls(client).calls[0]![1]).not.toHaveProperty("$feature_flag_error");
	});

	it("should clear errors on successful subsequent request", async () => {
		respondWith(client, {}, 500);
		featureFlags.reloadFeatureFlags();
		await vi.advanceTimersByTimeAsync(10);
		expect(client.kv.get("$feature_flag_errors")).toEqual(["api_error_500"]);

		respondWith(client, answer({ "success-flag": true }));
		featureFlags.reloadFeatureFlags();
		await vi.advanceTimersByTimeAsync(10);
		expect(client.kv.get("$feature_flag_errors")).toEqual([]);
	});

	it("should track quota_limited and flag_missing together", async () => {
		featureFlags.receivedFeatureFlags({ flags: {}, errorsWhileComputingFlags: false });
		respondWith(client, {
			flags: {},
			errorsWhileComputingFlags: false,
			quotaLimited: ["feature_flags"],
		});
		featureFlags.reloadFeatureFlags();
		await vi.advanceTimersByTimeAsync(10);

		featureFlags.getFeatureFlagValue("some-flag");

		expect(client.capture).toHaveBeenCalledWith(
			"$feature_flag_called",
			expect.objectContaining({
				$feature_flag_error: `${FeatureFlagError.QUOTA_LIMITED},${FeatureFlagError.FLAG_MISSING}`,
			}),
		);
	});

	it("should include persisted errors in $feature_flag_called event after reload", async () => {
		respondWith(client, answer({ "test-flag": true }, { errorsWhileComputingFlags: true }));
		featureFlags.reloadFeatureFlags();
		await vi.advanceTimersByTimeAsync(10);

		// Simulate reload - new FeatureFlags instance with same persistence
		const newFeatureFlags = setupFlags(client, config);
		featureFlags.dispose();

		newFeatureFlags.getFeatureFlagValue("test-flag");

		expect(client.capture).toHaveBeenCalledWith(
			"$feature_flag_called",
			expect.objectContaining({
				$feature_flag: "test-flag",
				$feature_flag_error: FeatureFlagError.ERRORS_WHILE_COMPUTING,
			}),
		);
	});

	describe("feature flag cache TTL", () => {
		beforeEach(() => {
			client.kv.set({
				$enabled_feature_flags: {
					"beta-feature": true,
					"alpha-feature-2": true,
					"multivariate-flag": "variant-1",
				},
			});
		});

		it("should return undefined when cache is stale and TTL is configured", () => {
			config.cacheTtlMs = 60 * 60 * 1000;
			client.kv.set({ $feature_flag_evaluated_at: Date.now() - 2 * 60 * 60 * 1000 });
			featureFlags["_hasLoadedFlags"] = true;

			expect(featureFlags.getFeatureFlagValue("beta-feature")).toBeUndefined();
		});

		it("should return flag value when cache is fresh", () => {
			config.cacheTtlMs = 60 * 60 * 1000;
			client.kv.set({ $feature_flag_evaluated_at: Date.now() - 30 * 60 * 1000 });
			featureFlags["_hasLoadedFlags"] = true;

			expect(featureFlags.getFeatureFlagValue("beta-feature")).toEqual(true);
		});

		it("should return flag value when TTL is not configured (default behavior)", () => {
			config.cacheTtlMs = undefined;
			client.kv.set({ $feature_flag_evaluated_at: Date.now() - 365 * 24 * 60 * 60 * 1000 });
			featureFlags["_hasLoadedFlags"] = true;

			expect(featureFlags.getFeatureFlagValue("beta-feature")).toEqual(true);
		});

		it("should return flag value when TTL is 0 (disabled)", () => {
			config.cacheTtlMs = 0;
			client.kv.set({ $feature_flag_evaluated_at: Date.now() - 365 * 24 * 60 * 60 * 1000 });
			featureFlags["_hasLoadedFlags"] = true;

			expect(featureFlags.getFeatureFlagValue("beta-feature")).toEqual(true);
		});

		it("should treat missing evaluated_at as stale when TTL is configured", () => {
			config.cacheTtlMs = 60 * 60 * 1000;
			client.kv.remove("$feature_flag_evaluated_at");
			featureFlags["_hasLoadedFlags"] = true;

			expect(featureFlags.getFeatureFlagValue("beta-feature")).toBeUndefined();
		});

		it("should return undefined for getFeatureFlagResult when cache is stale", () => {
			config.cacheTtlMs = 60 * 60 * 1000;
			client.kv.set({ $feature_flag_evaluated_at: Date.now() - 2 * 60 * 60 * 1000 });
			featureFlags["_hasLoadedFlags"] = true;

			expect(featureFlags.getFeatureFlagResult("beta-feature")).toBeUndefined();
		});

		it("should trigger reloadFeatureFlags when cache is stale", () => {
			const reloadSpy = vi.spyOn(featureFlags, "reloadFeatureFlags").mockImplementation(() => {});
			config.cacheTtlMs = 60 * 60 * 1000;
			client.kv.set({ $feature_flag_evaluated_at: Date.now() - 2 * 60 * 60 * 1000 });
			featureFlags["_hasLoadedFlags"] = true;

			featureFlags.getFeatureFlagValue("beta-feature");
			expect(reloadSpy).toHaveBeenCalledTimes(1);

			featureFlags.getFeatureFlagValue("beta-feature");
			expect(reloadSpy).toHaveBeenCalledTimes(1);
		});

		it("should reset staleCacheRefreshTriggered after successful flag load", () => {
			const reloadSpy = vi.spyOn(featureFlags, "reloadFeatureFlags").mockImplementation(() => {});
			config.cacheTtlMs = 60 * 60 * 1000;
			const twoHoursAgo = Date.now() - 2 * 60 * 60 * 1000;
			client.kv.set({ $feature_flag_evaluated_at: twoHoursAgo });
			featureFlags["_hasLoadedFlags"] = true;

			featureFlags.getFeatureFlagValue("beta-feature");
			expect(reloadSpy).toHaveBeenCalledTimes(1);

			featureFlags.receivedFeatureFlags(
				answer({ "beta-feature": true }, { evaluatedAt: Date.now() }),
				false,
			);

			client.kv.set({ $feature_flag_evaluated_at: twoHoursAgo });

			featureFlags.getFeatureFlagValue("beta-feature");
			expect(reloadSpy).toHaveBeenCalledTimes(2);
		});
	});
});

describe("bootstrap", () => {
	it("serves the page's flags before /flags answers, and reports them as bootstrapped", () => {
		const client = createFlagsClient({ distinctId: "visitor-1" });
		const featureFlags = setupFlags(
			client,
			createConfig({
				bootstrap: { distinctId: "visitor-1", featureFlags: { hero: "b", banner: false } },
			}),
		);
		expect(featureFlags.getFeatureFlagValue("hero")).toEqual("b");
		expect(client.capture).toHaveBeenCalledWith(
			"$feature_flag_called",
			expect.objectContaining({
				$feature_flag: "hero",
				$feature_flag_response: "b",
				$feature_flag_bootstrapped_response: "b",
				$used_bootstrap_value: true,
			}),
		);
		// A first visit keeps them.
		expect(client.kv.get("$enabled_feature_flags")).toEqual({ hero: "b", banner: false });
	});

	it("uses a whole v3 answer, so exposures carry its reasons", () => {
		const client = createFlagsClient({ distinctId: "visitor-1" });
		const response = {
			flags: {
				checkout: record("checkout", "compact", {
					reason: { code: "experiment_split", condition_index: 0, description: "Split by rule 1" },
					metadata: { id: 9, version: 2, config_version: 2, experiment_id: 5, variant_key: "test" },
				}),
			},
			errorsWhileComputingFlags: false,
			requestId: "00000000-0000-4000-8000-0000000000cc",
		};
		const featureFlags = setupFlags(
			client,
			createConfig({ bootstrap: { distinctId: "visitor-1", response } }),
		);
		expect(featureFlags.getFeatureFlagValue("checkout")).toEqual("compact");
		expect(client.capture).toHaveBeenCalledWith(
			"$feature_flag_called",
			expect.objectContaining({
				$feature_flag_reason_code: "experiment_split",
				$feature_flag_variant: "test",
				$feature_flag_bootstrapped_response: "compact",
				$feature_flag_request_id: "00000000-0000-4000-8000-0000000000cc",
			}),
		);
	});

	it("is left unused where it was evaluated for another visitor", () => {
		const client = createFlagsClient({ distinctId: "returning-visitor" });
		const featureFlags = setupFlags(
			client,
			createConfig({ bootstrap: { distinctId: "someone-else", featureFlags: { hero: "b" } } }),
		);
		expect(featureFlags.hasLoadedFlags).toBe(false);
		expect(featureFlags.getFlagValues()).toEqual({});
	});

	it("does not replace a returning visitor's kept answer, and gives way to /flags", async () => {
		const client = createFlagsClient({ distinctId: "visitor-1" });
		client.kv.set({ $enabled_feature_flags: { hero: "a" } });
		respondWith(client, answer({ hero: "c" }));
		const featureFlags = setupFlags(
			client,
			createConfig({ bootstrap: { distinctId: "visitor-1", featureFlags: { hero: "b" } } }),
		);
		expect(featureFlags.getFeatureFlagValue("hero", { sendEvent: false })).toEqual("b");
		expect(client.kv.get("$enabled_feature_flags")).toEqual({ hero: "a" });

		featureFlags.reloadFeatureFlags();
		await vi.runAllTimersAsync();
		expect(featureFlags.getFeatureFlagValue("hero", { sendEvent: false })).toEqual("c");
	});

	/** What the last page's `/flags` answered, kept: a flag by the visitor's stored person among it. */
	const keepLastAnswer = (client: TestClient) =>
		client.kv.set({
			$enabled_feature_flags: { hero: "a", "by-email": true },
			$feature_flag_details: { hero: record("hero", "a"), "by-email": record("by-email", true) },
		});

	it("asks /flags behind a partial answer, which stands over what was kept until it answers", async () => {
		const client = createFlagsClient({ distinctId: "visitor-1" });
		keepLastAnswer(client);
		respondWith(client, answer({ hero: "c", "by-email": false }));
		// As a server deciding flags itself writes it: the flag that needs the stored person left out.
		const featureFlags = setupFlags(
			client,
			createConfig({
				bootstrap: { distinctId: "visitor-1", partial: true, response: answer({ hero: "b" }) },
			}),
		);
		// At once, with no request: the server's answer, and the flag it left out as it was kept.
		expect(featureFlags.getFeatureFlagValue("hero", { sendEvent: false })).toEqual("b");
		expect(featureFlags.getFeatureFlagValue("by-email", { sendEvent: false })).toBe(true);
		expect(requests(client).calls).toHaveLength(0);
		// What was kept is not written over by it.
		expect(client.kv.get("$enabled_feature_flags")).toEqual({ hero: "a", "by-email": true });

		featureFlags.ensureFlagsLoaded();
		await vi.runAllTimersAsync();
		expect(requests(client).calls).toHaveLength(1);
		expect(requests(client).calls[0]?.[0]).toBe("/flags/?v=3");
		// The whole answer, laid over it.
		expect(featureFlags.getFeatureFlagValue("hero", { sendEvent: false })).toEqual("c");
		expect(featureFlags.getFeatureFlagValue("by-email", { sendEvent: false })).toBe(false);
		expect(client.kv.get("$enabled_feature_flags")).toEqual({ hero: "c", "by-email": false });
	});

	it("keeps a partial answer where /flags then fails, rather than fall back to what is older", async () => {
		const client = createFlagsClient({ distinctId: "visitor-1" });
		keepLastAnswer(client);
		client.sendRequest = vi.fn().mockResolvedValue({ statusCode: 0, error: new Error("blocked") });
		const featureFlags = setupFlags(
			client,
			createConfig({
				bootstrap: { distinctId: "visitor-1", partial: true, response: answer({ hero: "b" }) },
			}),
		);
		featureFlags.ensureFlagsLoaded();
		await vi.runAllTimersAsync();
		expect(requests(client).calls.length).toBeGreaterThanOrEqual(1);
		expect(featureFlags.getFeatureFlagValue("hero", { sendEvent: false })).toEqual("b");
		expect(featureFlags.getFeatureFlagValue("by-email", { sendEvent: false })).toBe(true);
	});

	it("asks nothing behind a whole answer", async () => {
		const client = createFlagsClient({ distinctId: "visitor-1" });
		const featureFlags = setupFlags(
			client,
			createConfig({ bootstrap: { distinctId: "visitor-1", response: answer({ hero: "b" }) } }),
		);
		featureFlags.ensureFlagsLoaded();
		await vi.runAllTimersAsync();
		expect(requests(client).calls).toHaveLength(0);
		expect(featureFlags.getFeatureFlagValue("hero", { sendEvent: false })).toEqual("b");
	});

	it("asks behind a whole answer for a visitor in groups, which the page's server did not know", async () => {
		const client = createFlagsClient({ distinctId: "visitor-1", groups: { company: "acme" } });
		respondWith(client, answer({ hero: "b", "for-acme": true }));
		const featureFlags = setupFlags(
			client,
			createConfig({
				bootstrap: {
					distinctId: "visitor-1",
					response: answer({ hero: "b", "for-acme": null }),
				},
			}),
		);
		expect(featureFlags.isFeatureEnabled("for-acme", { sendEvent: false })).toBe(false);
		featureFlags.ensureFlagsLoaded();
		await vi.runAllTimersAsync();
		expect(requests(client).calls).toHaveLength(1);
		expect(requests(client).calls[0]?.[1]).toMatchObject({ body: { groups: { company: "acme" } } });
		expect(featureFlags.isFeatureEnabled("for-acme", { sendEvent: false })).toBe(true);
	});
});
