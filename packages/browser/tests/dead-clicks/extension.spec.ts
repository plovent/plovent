// @vitest-environment jsdom

/*
 * The dead-clicks extension: when it loads and starts its detector, and what
 * it keeps of the project's remote config.
 *
 * After PostHog's tests (MIT, (c) PostHog Inc.), commit
 * 524cc47fa90e521e9c3fa65d09bba87c1b5c7e2a: posthog-js
 * packages/browser/src/__tests__/extensions/dead-clicks-autocapture.test.ts,
 * whose cases are kept where they apply to plovent's extension, which loads
 * its detector with a dynamic import rather than as a script: the client and
 * project settings matrix, stopping when the project turns dead clicks off,
 * and the persisted setting. The heatmaps path, which takes the points and
 * never the swipes, is in ../heatmaps/extension.spec.ts.
 */

import {
	DEAD_CLICKS_ENABLED_SERVER_SIDE,
	deadClicks,
	DeadClicksExtension,
} from "../../src/dead-clicks/index.ts";
import { createTestClient, type TestClient } from "../support/test-client.ts";

const REMOTE = { supportedCompression: [] };

async function installed(
	options: Parameters<typeof deadClicks>[0] = {},
	setUp: (client: TestClient) => void = () => {},
) {
	const client = createTestClient();
	setUp(client);
	const extension = deadClicks(options);
	await extension.setup(client);
	await extension.ready();
	return { client, extension };
}

describe("deadClicks()", () => {
	afterEach(() => {
		document.body.innerHTML = "";
	});

	it("is named for getExtension", () => {
		expect(deadClicks().name).toBe(DeadClicksExtension);
	});

	it("starts its detector when the options turn dead clicks on", async () => {
		const { extension } = await installed({ enabled: true });
		expect(extension.isEnabled).toBe(true);
		extension.dispose?.();
	});

	it("loads nothing when the options turn dead clicks off, whatever the project says", async () => {
		const { client, extension } = await installed({ enabled: false });
		client.setRemoteConfig({ ...REMOTE, captureDeadClicks: true });
		await extension.ready();
		expect(extension.isEnabled).toBe(false);
		expect(await extension.ready()).toBe(false);
	});

	it("starts when the project's remote config turns dead clicks on", async () => {
		const { client, extension } = await installed();
		expect(extension.isEnabled).toBe(false);
		client.setRemoteConfig({ ...REMOTE, captureDeadClicks: true });
		expect(await extension.ready()).toBe(true);
		expect(extension.isEnabled).toBe(true);
		extension.dispose?.();
	});

	it("stops when remote config turns off a setting a past page turned on", async () => {
		const { client, extension } = await installed({}, (c) =>
			c.kv.set(DEAD_CLICKS_ENABLED_SERVER_SIDE, true),
		);
		expect(extension.isEnabled).toBe(true);

		client.setRemoteConfig({ ...REMOTE, captureDeadClicks: false });

		expect(extension.isEnabled).toBe(false);
		expect(client.kv.get(DEAD_CLICKS_ENABLED_SERVER_SIDE)).toBe(false);
	});

	describe("the client's and the project's settings", () => {
		it.each([
			["enabled when both enabled", true, true, true],
			["uses client side setting when set to false", true, false, false],
			["uses client side setting when set to true", false, true, true],
			["disabled when both disabled", false, false, false],
			[
				"uses client side setting (disabled) if server side setting is not set",
				undefined,
				false,
				false,
			],
			[
				"uses client side setting (enabled) if server side setting is not set",
				undefined,
				true,
				true,
			],
			["is disabled when nothing is set", undefined, undefined, false],
			[
				"uses server side setting (disabled) if client side setting is not set",
				false,
				undefined,
				false,
			],
			[
				"uses server side setting (enabled) if client side setting is not set",
				true,
				undefined,
				true,
			],
		])(
			"%s",
			async (_name, serverSide: boolean | undefined, clientSide: boolean | undefined, expected) => {
				const { extension } = await installed(
					clientSide === undefined ? {} : { enabled: clientSide },
					(c) => {
						if (serverSide !== undefined) c.kv.set(DEAD_CLICKS_ENABLED_SERVER_SIDE, serverSide);
					},
				);
				expect(extension.isEnabled).toBe(expected);
				extension.dispose?.();
			},
		);
	});

	describe("onRemoteConfig", () => {
		it("does not overwrite the kept setting when the response has none", async () => {
			const { client } = await installed({}, (c) =>
				c.kv.set(DEAD_CLICKS_ENABLED_SERVER_SIDE, true),
			);
			client.setRemoteConfig({ ...REMOTE });
			expect(client.kv.get(DEAD_CLICKS_ENABLED_SERVER_SIDE)).toBe(true);
		});

		it("keeps the setting when the response carries captureDeadClicks", async () => {
			const { client } = await installed({}, (c) =>
				c.kv.set(DEAD_CLICKS_ENABLED_SERVER_SIDE, true),
			);
			client.setRemoteConfig({ ...REMOTE, captureDeadClicks: false });
			expect(client.kv.get(DEAD_CLICKS_ENABLED_SERVER_SIDE)).toBe(false);
		});

		it("ignores a failed fetch", async () => {
			const { client, extension } = await installed({}, (c) =>
				c.kv.set(DEAD_CLICKS_ENABLED_SERVER_SIDE, true),
			);
			client.setRemoteConfigResult({ ok: false });
			expect(extension.isEnabled).toBe(true);
			expect(client.kv.get(DEAD_CLICKS_ENABLED_SERVER_SIDE)).toBe(true);
			extension.dispose?.();
		});
	});

	describe("what it captures", () => {
		beforeEach(() => {
			vi.useFakeTimers();
		});
		afterEach(() => {
			vi.useRealTimers();
		});

		it("a click on a button that changes nothing, as $dead_click with the element chain", async () => {
			const { client, extension } = await installed({ enabled: true });
			document.body.innerHTML = '<button id="buy">Buy now</button>';
			const button = document.getElementById("buy")!;

			button.dispatchEvent(new MouseEvent("click", { bubbles: true, cancelable: true }));
			// the detector looks again a second later, and calls it dead once nothing happened in 2.75s
			vi.advanceTimersByTime(4000);

			const dead = client.capturedEvents.filter((captured) => captured.event === "$dead_click");
			expect(dead).toHaveLength(1);
			expect(dead[0]!.properties.$elements_chain).toContain('attr__id="buy"');
			expect(dead[0]!.properties.$el_text).toBe("Buy now");
			expect(dead[0]!.properties).not.toHaveProperty("$elements");
			expect(dead[0]!.options?.timestamp).toBeInstanceOf(Date);
			extension.dispose?.();
		});

		it("nothing for a click that changes the page", async () => {
			const { client, extension } = await installed({ enabled: true });
			document.body.innerHTML = '<button id="more">More</button><ul id="list"></ul>';
			const button = document.getElementById("more")!;
			button.addEventListener("click", () => {
				document.getElementById("list")!.append(document.createElement("li"));
			});

			button.dispatchEvent(new MouseEvent("click", { bubbles: true, cancelable: true }));
			// let the mutation observer report the change
			await Promise.resolve();
			vi.advanceTimersByTime(4000);

			expect(client.capturedEvents.filter((captured) => captured.event === "$dead_click")).toEqual(
				[],
			);
			extension.dispose?.();
		});

		it("nothing on elements marked plovent-no-deadclick or plovent-no-capture", async () => {
			const { client, extension } = await installed({ enabled: true });
			document.body.innerHTML =
				'<button class="plovent-no-deadclick">A</button><div class="plovent-no-capture"><button>B</button></div>';
			for (const button of document.querySelectorAll("button")) {
				button.dispatchEvent(new MouseEvent("click", { bubbles: true, cancelable: true }));
			}
			vi.advanceTimersByTime(4000);

			expect(client.capturedEvents.filter((captured) => captured.event === "$dead_click")).toEqual(
				[],
			);
			extension.dispose?.();
		});
	});
});
