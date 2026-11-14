/*
 * A preview link's flags (`FlagsBootstrap.preview`, API.md §5.46): what the
 * page's server wrote is laid over the visitor's own flags and over every
 * later `/flags` answer, read as shown, never reported as an exposure, never
 * kept, and never on an event's `$feature/…`.
 */

import type { TestClient } from "../support/test-client.ts";
import {
	answer,
	createConfig,
	createFlagsClient,
	disposeFlags,
	record,
	setupFlags,
} from "./helpers.ts";

beforeEach(() => {
	vi.useFakeTimers();
});
afterEach(() => {
	disposeFlags();
	vi.useRealTimers();
	vi.restoreAllMocks();
});

const respondWith = (client: TestClient, json: unknown) => {
	client.sendRequest = vi.fn().mockImplementation(async () => ({ statusCode: 200, json }));
};

const flagCalls = (client: TestClient) =>
	(client.capture as unknown as ReturnType<typeof vi.fn>).mock.calls.filter(
		([event]) => event === "$feature_flag_called",
	);

/** The record a preview link shows, as `@plovent/worker` writes it. */
const previewed = record("hero", "bold-value", {
	reason: { code: "preview", condition_index: 0, description: "Shown by a preview link" },
	metadata: { id: 1, version: 1, config_version: 2, experiment_id: 7, variant_key: "bold" },
});

describe("a preview link's flags", () => {
	it("are read as shown over the visitor's own, and never reported", () => {
		const client = createFlagsClient({ distinctId: "visitor-1" });
		const flags = setupFlags(
			client,
			createConfig({
				bootstrap: {
					distinctId: "visitor-1",
					response: answer({ hero: "control-value", other: true }),
					preview: { hero: previewed },
				},
			}),
		);
		const result = flags.getFeatureFlagResult("hero");
		expect(result?.value).toBe("bold-value");
		expect(result?.variantKey).toBe("bold");
		expect(result?.reason?.code).toBe("preview");
		expect(flags.isFeatureEnabled("hero")).toBe(true);
		expect(flags.getAllFeatureFlags().find((one) => one.key === "hero")?.value).toBe("bold-value");
		// Read twice, and asked to report: nothing is.
		flags.getFeatureFlagValue("hero", { sendEvent: true });
		expect(flagCalls(client)).toEqual([]);
		// Its other flags as they were, reported as ever.
		expect(flags.getFeatureFlagValue("other")).toBe(true);
		expect(flagCalls(client).map(([, properties]) => properties.$feature_flag)).toEqual(["other"]);
		// Not counted as reported either: once the preview is gone, the visitor's own exposure counts.
		expect(JSON.stringify(client.kv.get("$flag_call_reported") ?? {})).not.toContain("hero");
	});

	it("hold over every /flags answer after, and are never kept nor put on events", async () => {
		const client = createFlagsClient({ distinctId: "visitor-1" });
		respondWith(client, answer({ hero: "control-value" }));
		const flags = setupFlags(
			client,
			createConfig({ bootstrap: { distinctId: "visitor-1", preview: { hero: previewed } } }),
		);
		// Before /flags answers: the preview alone.
		expect(flags.getFeatureFlagValue("hero", { sendEvent: false })).toBe("bold-value");
		flags.reloadFeatureFlags();
		await vi.runAllTimersAsync();
		expect(flags.hasLoadedFlags).toBe(true);
		expect(flags.getFeatureFlagValue("hero", { sendEvent: false })).toBe("bold-value");
		// What is kept, and what events carry, is /flags' own.
		expect(client.kv.get("$enabled_feature_flags")).toEqual({ hero: "control-value" });
		expect(JSON.stringify(client.kv.get("$feature_flag_details"))).not.toContain("bold");
		const producers = (
			client as unknown as {
				_dynamicEventPropertyProducers: Array<(context: unknown) => Record<string, unknown>>;
			}
		)._dynamicEventPropertyProducers;
		const properties = Object.assign({}, ...producers.map((produce) => produce({})));
		expect(properties["$feature/hero"]).toBe("control-value");
		// A partial answer merged with what is kept never takes the preview in.
		flags.receivedFeatureFlags(answer({ other: true }, { errorsWhileComputingFlags: true }));
		expect(client.kv.get("$enabled_feature_flags")).toEqual({ hero: "control-value", other: true });
		expect(flagCalls(client)).toEqual([]);
	});

	it("leave a page with none as it was", () => {
		const client = createFlagsClient({ distinctId: "visitor-1" });
		const flags = setupFlags(
			client,
			createConfig({
				bootstrap: { distinctId: "visitor-1", response: answer({ hero: "control-value" }) },
			}),
		);
		expect(flags.getFeatureFlagValue("hero")).toBe("control-value");
		expect(flagCalls(client)).toHaveLength(1);
	});
});
