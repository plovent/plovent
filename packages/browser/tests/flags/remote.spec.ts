// @vitest-environment jsdom
/*
 * The flags' remote half (`src/flags/remote.ts`), which asks `/flags` and
 * refreshes. `@plovent/browser/flags` bundles it, so a page with nothing to
 * read asks at once; `FeatureFlagsCore` on its own, as
 * `@plovent/browser/on-demand`'s `flags` has it, loads it only once the page
 * must ask: never on a page whose server evaluated its flags for this visitor
 * until the visitor changes or a refresh falls due, and at once on a page
 * with nothing to read.
 */

import type { FlagsBootstrap } from "../../src/flags/types.ts";
import { answer, createConfig, createFlagsClient, record } from "./helpers.ts";

type Core = typeof import("../../src/flags/feature-flags.ts");

const loads = vi.fn();
let failLoad = false;

/** A page's own copy of the flags, the remote half not yet loaded: each load of it counted. */
async function freshPage(): Promise<Core> {
	vi.resetModules();
	vi.doMock("../../src/flags/remote.ts", async (importOriginal) => {
		loads();
		if (failLoad) {
			throw new Error("chunk failed to load");
		}
		return importOriginal();
	});
	return import("../../src/flags/feature-flags.ts");
}

/** A page that imports `entry` first, as a site does, then the core it shares. */
async function pageImporting(entry: string): Promise<Core> {
	const core = await freshPage();
	await import(/* @vite-ignore */ entry);
	return core;
}

/** What a server that rendered the page for `visitor` wrote for it. */
const rendered = (visitor: string): FlagsBootstrap => ({
	distinctId: visitor,
	response: {
		flags: { hero: record("hero", "b") },
		errorsWhileComputingFlags: false,
		evaluatedAt: Date.now(),
	},
});

beforeEach(() => {
	vi.useFakeTimers();
	loads.mockClear();
	failLoad = false;
});
afterEach(() => {
	vi.doUnmock("../../src/flags/remote.ts");
	vi.useRealTimers();
	vi.restoreAllMocks();
});

describe("the flags' remote half", () => {
	it("comes with @plovent/browser/flags: loaded with the page, a page with nothing to read asks at once", async () => {
		const { FeatureFlagsCore } = await pageImporting("../../src/flags/index.ts");
		expect(loads).toHaveBeenCalledTimes(1);
		const client = createFlagsClient();
		vi.mocked(client.sendRequest).mockResolvedValue({
			statusCode: 200,
			json: answer({ hero: "a" }),
		});
		const flags = new FeatureFlagsCore({ get: () => createConfig() });
		await flags.setup(client);
		// Asked before the page could have fetched another file: no load is waited on.
		const reload = flags.reloadFeatureFlagsAsync();
		flags.ensureFlagsLoaded();
		await vi.advanceTimersByTimeAsync(10);
		expect(client.sendRequest).toHaveBeenCalledTimes(1);
		expect(await reload).toEqual({ status: "loaded" });
		expect(loads).toHaveBeenCalledTimes(1);
		flags.dispose();
	});

	it("is left to load once a page must ask by @plovent/browser/on-demand's flags", async () => {
		await pageImporting("../../src/on-demand.ts");
		const { flags } = await import("../../src/on-demand.ts");
		expect(flags().name).toBe("featureFlags");
		expect(loads).not.toHaveBeenCalled();
	});

	it("is not loaded where the page's server evaluated the flags for this visitor", async () => {
		const { FeatureFlagsCore } = await freshPage();
		const client = createFlagsClient({ distinctId: "visitor-1" });
		const flags = new FeatureFlagsCore({
			get: () => createConfig({ bootstrap: rendered("visitor-1"), refreshIntervalMs: 60_000 }),
		});
		await flags.setup(client);
		flags.ensureFlagsLoaded();

		expect(flags.getFeatureFlagValue("hero")).toBe("b");
		await vi.advanceTimersByTimeAsync(59_000);
		expect(loads).not.toHaveBeenCalled();
		expect(client.sendRequest).not.toHaveBeenCalled();
		flags.dispose();
	});

	it("loads when the first refresh falls due, and asks then", async () => {
		const { FeatureFlagsCore, loadRemote } = await freshPage();
		const client = createFlagsClient({ distinctId: "visitor-1" });
		const flags = new FeatureFlagsCore({
			get: () => createConfig({ bootstrap: rendered("visitor-1"), refreshIntervalMs: 60_000 }),
		});
		await flags.setup(client);
		flags.ensureFlagsLoaded();

		await vi.advanceTimersByTimeAsync(60_000);
		await loadRemote();
		await vi.advanceTimersByTimeAsync(10);
		expect(loads).toHaveBeenCalledTimes(1);
		expect(client.sendRequest).toHaveBeenCalledTimes(1);
		expect(vi.mocked(client.sendRequest).mock.calls[0]![0]).toBe("/flags/?v=3");

		// And keeps refreshing from there, as a page that asked at load does.
		await vi.advanceTimersByTimeAsync(60_000);
		expect(client.sendRequest).toHaveBeenCalledTimes(2);
		flags.dispose();
	});

	it("loads when the visitor changes, and asks for them with who they were", async () => {
		const { FeatureFlagsCore, loadRemote } = await freshPage();
		const client = createFlagsClient({ distinctId: "visitor-1" });
		const flags = new FeatureFlagsCore({
			get: () => createConfig({ bootstrap: rendered("visitor-1") }),
		});
		await flags.setup(client);
		flags.ensureFlagsLoaded();
		expect(loads).not.toHaveBeenCalled();

		// As the extension does on identify.
		client.distinctId = "user-1";
		flags.setAnonymousDistinctId("visitor-1");
		flags.reloadFeatureFlags();
		await loadRemote();
		await vi.advanceTimersByTimeAsync(10);

		expect(loads).toHaveBeenCalledTimes(1);
		expect(client.sendRequest).toHaveBeenCalledTimes(1);
		expect(vi.mocked(client.sendRequest).mock.calls[0]![1]?.body).toMatchObject({
			distinct_id: "user-1",
			$anon_distinct_id: "visitor-1",
		});
		flags.dispose();
	});

	it("loads at once where the page has nothing to read, and asks", async () => {
		const { FeatureFlagsCore, loadRemote } = await freshPage();
		const client = createFlagsClient();
		vi.mocked(client.sendRequest).mockResolvedValue({
			statusCode: 200,
			json: answer({ hero: "a" }),
		});
		const flags = new FeatureFlagsCore({ get: () => createConfig() });
		await flags.setup(client);
		const reload = flags.reloadFeatureFlagsAsync();
		flags.ensureFlagsLoaded();

		await loadRemote();
		await vi.advanceTimersByTimeAsync(10);
		expect(loads).toHaveBeenCalledTimes(1);
		expect(client.sendRequest).toHaveBeenCalledTimes(1);
		expect(await reload).toEqual({ status: "loaded" });
		expect(flags.getFeatureFlagValue("hero", { sendEvent: false })).toBe("a");
		flags.dispose();
	});

	it("asks nothing for a visitor reset before it loaded, and cancels what waited", async () => {
		const { FeatureFlagsCore } = await freshPage();
		const client = createFlagsClient();
		const flags = new FeatureFlagsCore({ get: () => createConfig() });
		await flags.setup(client);
		const reload = flags.reloadFeatureFlagsAsync();
		flags.reset();

		expect(await reload).toEqual({ status: "cancelled" });
		await vi.advanceTimersByTimeAsync(10);
		expect(client.sendRequest).not.toHaveBeenCalled();
		flags.dispose();
	});

	it("asks nothing once disposed while it loaded", async () => {
		const { FeatureFlagsCore } = await freshPage();
		const client = createFlagsClient();
		const flags = new FeatureFlagsCore({ get: () => createConfig() });
		await flags.setup(client);
		const reload = flags.reloadFeatureFlagsAsync();
		flags.dispose();

		expect(await reload).toEqual({ status: "cancelled" });
		await vi.advanceTimersByTimeAsync(10);
		expect(client.sendRequest).not.toHaveBeenCalled();
	});

	it("is never loaded where flags are not evaluated", async () => {
		const { FeatureFlagsCore } = await freshPage();
		const client = createFlagsClient();
		const flags = new FeatureFlagsCore({
			get: () => createConfig({ featureFlagsDisabled: true, refreshIntervalMs: 60_000 }),
		});
		await flags.setup(client);
		flags.ensureFlagsLoaded();

		expect(await flags.reloadFeatureFlagsAsync()).toEqual({ status: "skipped" });
		await vi.advanceTimersByTimeAsync(120_000);
		expect(loads).not.toHaveBeenCalled();
		flags.dispose();
	});

	it("settles what waited as an error where it could not load", async () => {
		// Real timers: nothing here waits on one, and the failed import is not held up by faked ones.
		vi.useRealTimers();
		failLoad = true;
		const { FeatureFlagsCore } = await freshPage();
		const error = vi.fn();
		const client = createFlagsClient();
		const logger = client.logger;
		const scoped = { ...logger, error, createLogger: () => scoped };
		(client as unknown as { logger: typeof logger }).logger = scoped;
		const flags = new FeatureFlagsCore({ get: () => createConfig() });
		await flags.setup(client);

		expect(await flags.reloadFeatureFlagsAsync()).toEqual({ status: "error" });
		expect(error).toHaveBeenCalledWith("Feature flags could not load", expect.any(Error));
		expect(client.sendRequest).not.toHaveBeenCalled();
		flags.dispose();
	});
});
