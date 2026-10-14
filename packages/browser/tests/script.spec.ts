/**
 * The one-script build (`plovent-browser.min.js`, src/script.ts): the client
 * up front, and errors, flags, session replay, autocapture, heatmaps and dead
 * clicks as stand-ins that import
 * their modules from beside the script as the client sets them up. Built as
 * `scripts/build.mjs` builds it, every dynamic import left to load beside it;
 * and driven here from source, where those imports load the modules.
 */

import * as esbuild from "esbuild";
import type { BrowserClient } from "../src/browser-client.ts";
import { autocapture, deadClicks, errors, flags, heatmaps, sessionReplay } from "../src/script.ts";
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
