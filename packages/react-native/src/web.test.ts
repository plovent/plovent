// @vitest-environment jsdom
/**
 * The client on the web, as Expo web runs an app: the browser client,
 * answering as the device's does; and, with no window, one that sends nothing.
 */

import { afterEach, describe, expect, it, vi } from "vitest";
import { fakeDeployment } from "./tests/device.ts";
import { createPloventWeb } from "./web.ts";

const OPTIONS = { projectToken: "phc_test", apiHost: "https://plovent.example.com" };

afterEach(() => {
	vi.unstubAllGlobals();
	localStorage.clear();
	document.cookie.split(";").forEach((cookie) => {
		document.cookie = `${cookie.split("=")[0]}=; expires=Thu, 01 Jan 1970 00:00:00 GMT; path=/`;
	});
});

describe("the web client", () => {
	it("is the browser client, capturing the page itself, answering as the device's does", async () => {
		const deployment = fakeDeployment();
		deployment.state.flags = { "dark-mode": { value: true } };
		vi.stubGlobal("fetch", deployment.fetch);
		const client = createPloventWeb({ ...OPTIONS, errors: { capture: false } });
		expect(client.capturesPages).toBe(true);
		expect(client.library.name).toBe("plovent-browser");
		client.capture("Signed up", { plan: "pro" });
		client.screen("Checkout");
		client.capture("Paid");
		await client.ready();
		expect(client.storage).toBe("browser");
		await expect.poll(() => client.isFeatureEnabled("dark-mode")).toBe(true);
		await client.identify("user-1", { email: "a@example.com" });
		client.captureException(new Error("Payment declined"));
		// The browser loads what makes an exception when it first needs it.
		await expect
			.poll(async () => {
				await client.flush();
				return deployment.events.some((event) => event.event === "$exception");
			})
			.toBe(true);
		const names = deployment.events.map((event) => event.event);
		expect(names).toEqual(
			expect.arrayContaining([
				"$pageview",
				"Signed up",
				"$screen",
				"Paid",
				"$identify",
				"$exception",
			]),
		);
		const paid = deployment.events.find((event) => event.event === "Paid");
		expect(paid?.properties.$screen_name).toBe("Checkout");
		expect(paid?.properties.$current_url).toBe(location.href);
		expect(client.distinctId).toBe("user-1");
		await client.shutdown(50);
	});

	it("sends nothing where there is no window, as when Expo renders pages ahead of time", async () => {
		const deployment = fakeDeployment();
		vi.stubGlobal("fetch", deployment.fetch);
		const client = createPloventWeb(OPTIONS, {});
		client.capture("Rendered");
		await client.identify("user-1");
		client.captureException(new Error("not sent"));
		await client.ready();
		await client.flush();
		expect(client.getFeatureFlags()).toEqual({});
		expect(client.distinctId).toBeUndefined();
		expect(deployment.state.userAgents.size).toBe(0);
		expect(deployment.events).toEqual([]);
	});
});
