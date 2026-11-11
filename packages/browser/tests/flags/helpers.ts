/*
 * Ported from PostHog (MIT, (c) PostHog Inc.), commit
 * 524cc47fa90e521e9c3fa65d09bba87c1b5c7e2a:
 * posthog-js packages/browser-common/tests/helpers/feature-flags.ts.
 *
 * Changed for Plovent: answers are `/flags` v3's (`record`, `answer`).
 */

import {
	type FeatureFlagsConfig,
	FeatureFlagsCore,
	loadRemote,
} from "../../src/flags/feature-flags.ts";
import type { FlagsRemote } from "../../src/flags/remote.ts";
import type { FlagRecord, FlagsResponse, FlagValue } from "../../src/flags/types.ts";
import {
	createTestClient,
	type TestClient,
	type TestClientOptions,
} from "../support/test-client.ts";

export type MutableConfig = { -readonly [K in keyof FeatureFlagsConfig]: FeatureFlagsConfig[K] };

export function createConfig(overrides: Partial<FeatureFlagsConfig> = {}): MutableConfig {
	return {
		bootstrap: {},
		featureFlagsDisabled: false,
		deduplicateCallsPerSession: false,
		idleRefreshBackoff: false,
		requestTimeoutMs: 3000,
		evaluationContexts: [],
		...overrides,
	};
}

export function createFlagsClient(options: TestClientOptions = {}): TestClient {
	const client = createTestClient({
		projectToken: "random fake token",
		distinctId: "blah id",
		...options,
	});
	client.deviceId = undefined;
	vi.spyOn(client, "capture").mockImplementation(() => {});
	vi.spyOn(client, "sendRequest").mockResolvedValue({ statusCode: 200, json: {} });
	return client;
}

// The remote half loaded before any test runs, as a page that has asked once has it: from then on
// a reload is asked at once, as it was before the half was split off. `remote.spec.ts` tests a
// page before it loads.
await loadRemote();

/** The remote half's state some tests set up or read. */
export interface RemoteInternals {
	ask(): void;
	_consecutiveStatusZeroFailures: number;
	_onOnline: () => void;
	_dueRefreshIntervalMs: number | undefined;
	_refreshInterval: ReturnType<typeof setInterval> | undefined;
}

/** The remote half of `flags`, started where nothing has needed it yet. */
export function remoteOf(flags: FeatureFlagsCore): RemoteInternals {
	const internals = flags as unknown as {
		_remote: FlagsRemote | undefined;
		_withRemote(use: () => void): boolean;
	};
	if (!internals._remote && !internals._withRemote(() => {})) {
		throw new Error("The remote half cannot start before setup");
	}
	return internals._remote as unknown as RemoteInternals;
}

const extensions: FeatureFlagsCore[] = [];

export function setupFlags(client: TestClient, config: FeatureFlagsConfig): FeatureFlagsCore {
	const flags = new FeatureFlagsCore({ get: () => config });
	extensions.push(flags);
	void flags.setup(client);
	return flags;
}

export function disposeFlags(): void {
	extensions.splice(0).forEach((flags) => flags.dispose());
}

/** One flag of a `/flags` v3 answer: a targeted release's, unless `more` says otherwise. */
export function record(key: string, value: FlagValue, more: Partial<FlagRecord> = {}): FlagRecord {
	return {
		key,
		value,
		reason:
			value === false
				? { code: "no_rule_match", condition_index: null, description: "No rule matched" }
				: { code: "targeting_match", condition_index: 0, description: "Matched rule 1" },
		metadata: { id: 1, version: 1, config_version: 2, description: null, payload: null },
		...more,
	};
}

/** A `/flags` v3 answer with these values, each a record. */
export function answer(
	values: Record<string, FlagValue>,
	more: Partial<FlagsResponse> = {},
): FlagsResponse {
	return {
		flags: Object.fromEntries(
			Object.entries(values).map(([key, value]) => [key, record(key, value)]),
		),
		errorsWhileComputingFlags: false,
		requestId: "00000000-0000-4000-8000-000000000001",
		evaluatedAt: 1_700_000_000_000,
		...more,
	};
}
