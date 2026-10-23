// @vitest-environment jsdom

/*
 * The heatmaps extension: when it loads and starts its collector, and what it
 * keeps of the project's remote config.
 *
 * After PostHog's tests (MIT, (c) PostHog Inc.), commit
 * 524cc47fa90e521e9c3fa65d09bba87c1b5c7e2a: posthog-js
 * packages/browser/src/__tests__/heatmaps.test.ts, its `isEnabled()` and
 * `onRemoteConfig` cases, for Plovent's extension: `enabled` stands for
 * posthog-js's `capture_heatmaps`, and its deprecated `enable_heatmaps` is not
 * ported.
 */

import {
	HEATMAPS_ENABLED_SERVER_SIDE,
	heatmaps,
	HeatmapsExtension,
} from "../../src/heatmaps/index.ts";
import { createTestClient, type TestClient } from "../support/test-client.ts";

const REMOTE = { supportedCompression: [] };

async function installed(
	options: Parameters<typeof heatmaps>[0] = {},
	setUp: (client: TestClient) => void = () => {},
) {
	const client = createTestClient();
	setUp(client);
	const extension = heatmaps(options);
	await extension.setup(client);
	await extension.ready();
	return { client, extension };
}

describe("heatmaps()", () => {
	beforeEach(() => {
		vi.useFakeTimers();
	});
	afterEach(() => {
		vi.useRealTimers();
		document.body.innerHTML = "";
	});

	it("is named for getExtension", () => {
		expect(heatmaps().name).toBe(HeatmapsExtension);
	});

	describe("isEnabled", () => {
		it.each([
			[undefined, false],
			[true, true],
			[false, false],
		])("when the kept remote config is %p, heatmaps are on: %p", async (stored, expected) => {
			const { extension } = await installed({}, (client) => {
				if (stored !== undefined) client.kv.set(HEATMAPS_ENABLED_SERVER_SIDE, stored);
			});
			expect(extension.isEnabled).toBe(expected);
			extension.dispose?.();
		});

		it.each([
			[undefined, false, false],
			[undefined, true, true],
			[true, false, true],
			[false, true, false],
			[true, true, true],
			[false, false, false],
		])(
			"when the option is %p and the project says %p, heatmaps are on: %p",
			async (enabled, serverSideOptIn, expected) => {
				const { client, extension } = await installed(enabled === undefined ? {} : { enabled });
				client.setRemoteConfig({ ...REMOTE, heatmaps: serverSideOptIn });
				await extension.ready();
				expect(extension.isEnabled).toBe(expected);
				extension.dispose?.();
			},
		);
	});

	describe("onRemoteConfig", () => {
		it("does not overwrite the kept setting when the response has none", async () => {
			const { client } = await installed({}, (c) => c.kv.set(HEATMAPS_ENABLED_SERVER_SIDE, true));
			client.setRemoteConfig({ ...REMOTE });
			expect(client.kv.get(HEATMAPS_ENABLED_SERVER_SIDE)).toBe(true);
		});

		it("keeps the setting when the response carries heatmaps", async () => {
			const { client } = await installed({}, (c) => c.kv.set(HEATMAPS_ENABLED_SERVER_SIDE, true));
			client.setRemoteConfig({ ...REMOTE, heatmaps: false });
			expect(client.kv.get(HEATMAPS_ENABLED_SERVER_SIDE)).toBe(false);
		});

		it("takes Plovent's block, which says where points are kept, as on", async () => {
			const { client, extension } = await installed();
			client.setRemoteConfig({
				...REMOTE,
				heatmaps: { captureMode: "all", urlAllowlist: [], urlAllowlistEnforced: false },
			});
			expect(await extension.ready()).toBe(true);
			expect(extension.isEnabled).toBe(true);
			expect(client.kv.get(HEATMAPS_ENABLED_SERVER_SIDE)).toBe(true);
			extension.dispose?.();
		});

		it("stops, and sends nothing more, when the project turns heatmaps off", async () => {
			const { client, extension } = await installed({}, (c) =>
				c.kv.set(HEATMAPS_ENABLED_SERVER_SIDE, true),
			);
			document.body.dispatchEvent(
				new MouseEvent("click", { bubbles: true, clientX: 3, clientY: 4 }),
			);
			client.setRemoteConfig({ ...REMOTE, heatmaps: false });
			vi.advanceTimersByTime(10_000);
			expect(extension.isEnabled).toBe(false);
			expect(client.capturedEvents.filter((captured) => captured.event === "$$heatmap")).toEqual(
				[],
			);
		});
	});

	it("sends a page's clicks as $$heatmap points every five seconds", async () => {
		const { client, extension } = await installed({ enabled: true });
		document.body.dispatchEvent(
			new MouseEvent("click", { bubbles: true, clientX: 10, clientY: 20 }),
		);
		vi.advanceTimersByTime(5001);

		const sent = client.capturedEvents.filter((captured) => captured.event === "$$heatmap");
		expect(sent).toHaveLength(1);
		expect(sent[0]!.properties.$heatmap_data).toEqual({
			[window.location.href]: [{ x: 10, y: 20, target_fixed: false, type: "click" }],
		});
		extension.dispose?.();
	});

	it("loads no collector where heatmaps are off", async () => {
		const { extension } = await installed();
		expect(await extension.ready()).toBe(false);
		expect(extension.isEnabled).toBe(false);
	});
});
