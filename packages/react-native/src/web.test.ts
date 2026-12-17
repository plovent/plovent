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

	it("handles consent as the browser client does: cookieless until a yes", async () => {
		const deployment = fakeDeployment();
		vi.stubGlobal("fetch", deployment.fetch);
		const client = createPloventWeb({
			...OPTIONS,
			consent: "required",
			flags: false,
			errors: false,
		});
		const heard: string[] = [];
		client.onConsent((consent) => heard.push(consent.mode));
		client.capture("Browsed");
		await client.ready();
		expect(client.getConsent()).toMatchObject({
			choice: "pending",
			required: true,
			ask: true,
			mode: "cookieless",
		});
		client.optIn();
		client.capture("Bought");
		await client.flush();
		expect(client.getConsent()).toMatchObject({ choice: "granted", ask: false, mode: "full" });
		expect(heard.at(-1)).toBe("full");
		// posthog-js's cookieless visitor, counted by the deployment's hash, until the yes.
		const browsed = deployment.events.find((event) => event.event === "Browsed");
		expect(browsed?.distinct_id).toBe("$posthog_cookieless");
		const bought = deployment.events.find((event) => event.event === "Bought");
		expect(bought?.distinct_id).toBe(client.distinctId);
		expect(bought?.distinct_id).not.toBe("$posthog_cookieless");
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
