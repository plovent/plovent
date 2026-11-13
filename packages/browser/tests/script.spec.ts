/**
 * The one-script build (`plovent-browser.min.js`, src/script.ts): the client
 * up front, and errors, flags, session replay, autocapture, heatmaps and dead
 * clicks as stand-ins that import
 * their modules from beside the script as the client sets them up. Built as
 * `scripts/build.mjs` builds it, every dynamic import left to load beside it;
 * and driven here from source, where those imports load the modules.
 */

import * as esbuild from "esbuild";
import { BESIDE_WAIT_MS, beside } from "../src/beside.ts";
import type { BrowserClient } from "../src/browser-client.ts";
import type { CaptureV1Event } from "../src/capture-v1.ts";
import type { Client, Extension } from "../src/common/index.ts";
import { autocapture, deadClicks, errors, flags, heatmaps, sessionReplay } from "../src/script.ts";
import type { BrowserFetch, PostHog } from "../src/types.ts";
import { createPostHog } from "./support/index.ts";
import { createTestClient } from "./support/test-client.ts";

describe("the one script", () => {
	it("holds none of the extensions, which it imports from beside itself", async () => {
		const result = await esbuild.build({
			absWorkingDir: new URL("..", import.meta.url).pathname,
			entryPoints: ["src/script.ts"],
			bundle: true,
			format: "iife",
			globalName: "plovent",
			platform: "browser",
			target: "es2022",
			write: false,
			outfile: "out/plovent-browser.min.js",
			metafile: true,
			define: { __PLOVENT_BROWSER_VERSION__: JSON.stringify("0.0.0") },
			logLevel: "silent",
			plugins: [
				{
					name: "beside",
					setup(build) {
						build.onResolve(
							{ filter: /^\.\/(errors|flags|replay|autocapture|heatmaps|dead-clicks)\/index\.ts$/ },
							(args) =>
								args.kind === "dynamic-import"
									? { path: `./beside-${args.path.split("/")[1]}.mjs`, external: true }
									: undefined,
						);
					},
				},
			],
		});
		const inputs = Object.keys(result.metafile.inputs);
		expect(inputs).toContain("src/script.ts");
		expect(inputs).toContain("src/posthog.ts");
		expect(
			inputs.filter((input) =>
				/src\/(errors|flags|replay|autocapture|heatmaps|dead-clicks|dom)\//.test(input),
			),
		).toEqual([]);
		const code = result.outputFiles[0]!.text;
		for (const beside of [
			"./beside-errors.mjs",
			"./beside-flags.mjs",
			"./beside-replay.mjs",
			"./beside-autocapture.mjs",
			"./beside-heatmaps.mjs",
			"./beside-dead-clicks.mjs",
		]) {
			expect(code).toContain(beside);
		}
	});
});

describe("an extension from beside the script", () => {
	it("answers before it has loaded, and is the extension once the client has set it up", async () => {
		const client = createTestClient();
		const flagsExtension = flags({ featureFlagEvaluation: false });
		expect(flagsExtension.name).toBe("featureFlags");
		expect(flagsExtension.hasLoadedFlags).toBe(false);
		expect(flagsExtension.getFeatureFlag("beta")).toBeUndefined();
		expect(flagsExtension.isFeatureEnabled("beta", { defaultValue: true })).toBe(true);
		const told = vi.fn();
		const subscription = flagsExtension.onFeatureFlags(told);

		await flagsExtension.setup(client as unknown as BrowserClient);
		flagsExtension.updateFlags({ beta: true });
		expect(flagsExtension.hasLoadedFlags).toBe(true);
		expect(flagsExtension.isFeatureEnabled("beta", { sendEvent: false })).toBe(true);
		expect(told).toHaveBeenCalled();
		subscription.dispose();
		flagsExtension.dispose?.();
	});

	it("keeps an exception reported before errors loaded, and sends it once they have", async () => {
		const client = createTestClient();
		const errorsExtension = errors();
		expect(errorsExtension.isCapturing).toBe(false);
		expect(() => errorsExtension.captureException(new Error("early"))).not.toThrow();
		expect(client.capturedEvents).toHaveLength(0);

		await errorsExtension.setup(client);
		expect(await errorsExtension.ready()).toBe(true);
		expect(client.capturedEvents.map((captured) => captured.event)).toEqual(["$exception"]);
		errorsExtension.dispose?.();
	});

	it("reads replay as waiting until it has loaded", () => {
		const replay = sessionReplay({ enabled: false });
		expect(replay.name).toBe("session-replay");
		expect(replay.status).toBe("awaiting_config");
		expect(replay.started).toBe(false);
		expect(replay.addCustomEvent("tag", {})).toBe(false);
		replay.dispose?.();
	});
});

describe("autocapture, heatmaps and dead clicks from beside the script", () => {
	it("read as off until they have loaded, then are the extension", async () => {
		for (const [make, name] of [
			[() => autocapture({ waitForRemoteConfig: false }), "autocapture"],
			[() => heatmaps({ enabled: true }), "heatmaps"],
			[() => deadClicks({ enabled: true }), "deadClicks"],
		] as const) {
			const client = createTestClient();
			const extension = make();
			expect(extension.name).toBe(name);
			expect(extension.isEnabled).toBe(false);
			expect(await extension.ready()).toBe(false);
			await extension.setup(client as BrowserClient);
			expect(typeof extension.ready).toBe("function");
			extension.dispose?.();
		}
	});
});

describe("a module beside the script that is slow to come", () => {
	/** An extension with something to say, so a test can tell the stand-in from it. */
	type Named = Extension & { said(): string };
	let document: PropertyDescriptor | undefined;
	const clients: PostHog[] = [];

	beforeEach(() => {
		vi.useFakeTimers();
		// A page that is showing, so the client captures its view once it is ready.
		document = Object.getOwnPropertyDescriptor(globalThis, "document");
		Object.defineProperty(globalThis, "document", {
			configurable: true,
			value: { visibilityState: "visible" },
		});
	});

	afterEach(async () => {
		for (const client of clients.splice(0)) void client.shutdown(0);
		// A module arrives, so the next test's are waited for again.
		void beside<Extension>(
			"arrived",
			async () => ({ name: "arrived", setup: () => {} }),
			() => ({}),
		).setup(createTestClient() as unknown as BrowserClient);
		await vi.advanceTimersByTimeAsync(BESIDE_WAIT_MS);
		vi.useRealTimers();
		vi.restoreAllMocks();
		if (document) Object.defineProperty(globalThis, "document", document);
		else delete (globalThis as Record<string, unknown>).document;
	});

	/** A stand-in whose module comes when `arrive` is called, if it is. */
	function slow(name: string) {
		const setup = vi.fn<(client: Client) => void>();
		let arrive!: () => void;
		const module = new Promise<Named>((resolve) => {
			arrive = () => resolve({ name, setup, said: () => "here" });
		});
		const extension = beside<Named>(
			name,
			() => module,
			() => ({ said: () => "not yet" }),
		);
		return { extension, setup, arrive };
	}

	/**
	 * The default client with `extensions`, each event sent as it is captured unless `analytics`
	 * says otherwise: the page views a deployment got.
	 */
	function page(
		extensions: Extension[],
		answers: number[] = [],
		analytics: { flushAt?: number; flushInterval?: number } = { flushAt: 1, flushInterval: 0 },
	) {
		const pageviews: CaptureV1Event[] = [];
		const fetch: BrowserFetch = async (_input, init = {}) => {
			const batch = (JSON.parse(String(init.body)) as { batch: CaptureV1Event[] }).batch;
			pageviews.push(...batch.filter(({ event }) => event === "$pageview"));
			return new Response("{}", { status: answers.shift() ?? 200 });
		};
		let ready = false;
		const creating = createPostHog({
			projectToken: "ph_test",
			storage: false,
			navigator: false,
			fetch,
			debug: true,
			analytics,
			extensions,
		}).then((client) => {
			ready = true;
			clients.push(client);
			return client;
		});
		return { creating, pageviews, isReady: () => ready };
	}

	it("holds the client two seconds and no longer: its page view goes without the extension, once, under one id however often it is sent", async () => {
		const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
		const never = slow("never");
		// The deployment fails the first send, so the page view is sent again.
		const { creating, pageviews, isReady } = page([never.extension], [503]);

		await vi.advanceTimersByTimeAsync(BESIDE_WAIT_MS - 1);
		expect(isReady()).toBe(false);
		expect(pageviews).toEqual([]);
		await vi.advanceTimersByTimeAsync(1);
		const posthog = await creating;
		expect(isReady()).toBe(true);

		await vi.advanceTimersByTimeAsync(60_000);
		expect(pageviews.length).toBeGreaterThan(1);
		expect(new Set(pageviews.map(({ uuid }) => uuid)).size).toBe(1);
		// The stand-in answers for it still, and it is said once, where the page asks to hear.
		expect(posthog.getExtension<Named>("never")?.said()).toBe("not yet");
		expect(never.setup).not.toHaveBeenCalled();
		expect(warn).toHaveBeenCalledTimes(1);
		expect(warn.mock.calls[0]?.join(" ")).toContain(
			`The never extension has not loaded in ${BESIDE_WAIT_MS} ms`,
		);
	});

	it("sends the page view it was held from at once, not at the next flush three seconds on", async () => {
		vi.spyOn(console, "warn").mockImplementation(() => {});
		// As a page has it: twenty events or three seconds, whichever is first.
		const held = page([slow("never").extension], [], {});
		await vi.advanceTimersByTimeAsync(BESIDE_WAIT_MS);
		await held.creating;
		await vi.advanceTimersByTimeAsync(0);
		expect(held.pageviews).toHaveLength(1);
	});

	it("sets up an extension whose module comes late, once, and sends no second page view", async () => {
		vi.spyOn(console, "warn").mockImplementation(() => {});
		const late = slow("late");
		const { creating, pageviews } = page([late.extension]);
		await vi.advanceTimersByTimeAsync(BESIDE_WAIT_MS);
		const posthog = await creating;
		await vi.advanceTimersByTimeAsync(1_000);
		expect(pageviews).toHaveLength(1);
		expect(late.setup).not.toHaveBeenCalled();

		late.arrive();
		await vi.advanceTimersByTimeAsync(60_000);
		expect(late.setup).toHaveBeenCalledOnce();
		expect(posthog.getExtension<Named>("late")?.said()).toBe("here");
		expect(pageviews).toHaveLength(1);
	});

	it("waits for a module that comes in time, as it did: the extension set up before the client is ready and its page view captured", async () => {
		const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
		const order: string[] = [];
		const quick = slow("quick");
		quick.setup.mockImplementation((client) => {
			order.push("set up");
			client.onEvent(({ event }) => order.push(event));
		});
		const { creating, pageviews, isReady } = page([quick.extension]);
		await vi.advanceTimersByTimeAsync(BESIDE_WAIT_MS / 2);
		expect(isReady()).toBe(false);
		expect(pageviews).toEqual([]);

		quick.arrive();
		await vi.advanceTimersByTimeAsync(0);
		const posthog = await creating;
		expect(order).toEqual(["set up", "$pageview"]);
		expect(posthog.getExtension<Named>("quick")?.said()).toBe("here");
		await vi.advanceTimersByTimeAsync(60_000);
		expect(pageviews).toHaveLength(1);
		expect(warn).not.toHaveBeenCalled();
	});

	it("waits once for them all: behind one that did not come, the next is not waited for in its turn", async () => {
		const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
		const first = slow("first");
		const second = slow("second");
		const { creating, pageviews, isReady } = page([first.extension, second.extension]);
		await vi.advanceTimersByTimeAsync(BESIDE_WAIT_MS);
		await creating;
		expect(isReady()).toBe(true);
		await vi.advanceTimersByTimeAsync(0);
		expect(pageviews).toHaveLength(1);
		expect(warn).toHaveBeenCalledTimes(1);
		// Each joins as its module comes, in whatever order.
		second.arrive();
		await vi.advanceTimersByTimeAsync(0);
		expect(second.setup).toHaveBeenCalledOnce();
		expect(first.setup).not.toHaveBeenCalled();
	});

	it("says a module that fails after the wait, and fails the set-up for one that fails within it, as it did", async () => {
		const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
		const error = vi.spyOn(console, "error").mockImplementation(() => {});
		let fail!: (reason: Error) => void;
		const late = beside<Extension>(
			"late",
			() =>
				new Promise<Extension>((_resolve, reject) => {
					fail = reject;
				}),
			() => ({}),
		);
		const first = page([late]);
		await vi.advanceTimersByTimeAsync(BESIDE_WAIT_MS);
		const posthog = await first.creating;
		fail(new Error("refused"));
		await vi.advanceTimersByTimeAsync(0);
		expect(error.mock.calls.map((call) => call.join(" "))).toEqual([
			expect.stringContaining("The late extension could not load"),
		]);
		expect(posthog.getExtension("late")).toBeDefined();
		expect(warn).toHaveBeenCalledTimes(1);

		// Within the wait: not installed, and the client goes on at once.
		error.mockClear();
		const refused = beside<Extension>(
			"refused",
			() => Promise.reject(new Error("refused")),
			() => ({}),
		);
		// A module has come since, so this one is waited for.
		void beside<Extension>(
			"arrived",
			async () => ({ name: "arrived", setup: () => {} }),
			() => ({}),
		).setup(createTestClient() as unknown as BrowserClient);
		await vi.advanceTimersByTimeAsync(0);
		const second = page([refused]);
		await vi.advanceTimersByTimeAsync(0);
		const other = await second.creating;
		expect(other.getExtension("refused")).toBeUndefined();
		expect(error.mock.calls.map((call) => call.join(" "))).toEqual([
			expect.stringContaining('Failed to install configured extension "refused"'),
		]);
	});
});
