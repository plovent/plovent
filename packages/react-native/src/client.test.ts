/**
 * The client as an app uses it, on a stand-in device: what it sends, what
 * it keeps, and what outlives the app.
 */

import { describe, expect, it } from "vitest";
import { createPloventWith, type Plovent } from "./client.ts";
import { fakeAppState, fakeDeployment, fakeFileSystem, fakeHost } from "./tests/device.ts";

const OPTIONS = { projectToken: "phc_test", apiHost: "https://plovent.example.com" };

const application = {
	applicationName: "Probe",
	applicationId: "com.example.probe",
	nativeApplicationVersion: "1.4.0",
	nativeBuildVersion: "42",
};

const settle = async (client: Plovent) => {
	await client.ready();
	await client.flush();
};

describe("the client", () => {
	it("sends what was captured before it was ready, with the app, the device and its library", async () => {
		const deployment = fakeDeployment();
		const fileSystem = fakeFileSystem();
		const client = createPloventWith(
			{ ...OPTIONS, captureAppLifecycleEvents: false },
			fakeHost({ fetch: deployment.fetch, modules: { fileSystem, application } }),
		);
		const before = new Date();
		client.capture("Signed up", { plan: "pro" });
		expect(client.distinctId).toBeUndefined();
		await settle(client);
		expect(client.storage).toBe("file");
		const [event] = deployment.events;
		expect(event?.event).toBe("Signed up");
		expect(new Date(event?.timestamp ?? 0).getTime()).toBeGreaterThanOrEqual(before.getTime());
		expect(event?.distinct_id).toBe(client.distinctId);
		expect(event?.session_id).toBe(client.sessionId);
		expect(event?.sdk).toBe(`plovent-react-native/${client.library.version}`);
		expect(client.library.version).toMatch(/^\d+\.\d+\.\d+/u);
		expect(event?.properties).toMatchObject({
			plan: "pro",
			$app_name: "Probe",
			$app_namespace: "com.example.probe",
			$app_version: "1.4.0",
			$app_build: "42",
			$device_type: "Mobile",
			$os_name: "iOS",
			$os_version: "19.2",
			$screen_width: 402,
			$screen_height: 874,
			$timezone: expect.any(String),
		});
		expect(client.library.name).toBe("plovent-react-native");
	});

	it("names the screen on `$screen` and on the events after it, until reset", async () => {
		const deployment = fakeDeployment();
		const client = createPloventWith(
			{ ...OPTIONS, captureAppLifecycleEvents: false },
			fakeHost({ fetch: deployment.fetch }),
		);
		client.screen("/settings", { from: "menu" });
		client.capture("Saved");
		await settle(client);
		client.reset();
		client.capture("Left");
		await client.flush();
		expect(deployment.events.map((event) => [event.event, event.properties.$screen_name])).toEqual([
			["$screen", "/settings"],
			["Saved", "/settings"],
			["Left", undefined],
		]);
		expect(deployment.events[0]?.properties.from).toBe("menu");
	});

	it("keeps the person across launches, and identifies them", async () => {
		const deployment = fakeDeployment();
		const fileSystem = fakeFileSystem();
		const host = () => fakeHost({ fetch: deployment.fetch, modules: { fileSystem } });
		const first = createPloventWith({ ...OPTIONS, captureAppLifecycleEvents: false }, host());
		await first.ready();
		const anonymous = first.distinctId;
		await first.shutdown();
		const second = createPloventWith({ ...OPTIONS, captureAppLifecycleEvents: false }, host());
		await second.ready();
		expect(second.distinctId).toBe(anonymous);
		await second.identify("user-1", { email: "a@example.com" });
		await second.flush();
		expect(second.distinctId).toBe("user-1");
		const identify = deployment.events.find((event) => event.event === "$identify");
		expect(identify?.properties).toMatchObject({ $anon_distinct_id: anonymous });
	});

	it("sends what was queued while offline on the next launch", async () => {
		const deployment = fakeDeployment();
		const fileSystem = fakeFileSystem();
		const host = () => fakeHost({ fetch: deployment.fetch, modules: { fileSystem } });
		deployment.state.online = false;
		const first = createPloventWith({ ...OPTIONS, captureAppLifecycleEvents: false }, host());
		first.capture("Offline one");
		first.capture("Offline two");
		await first.shutdown(100);
		expect(deployment.events).toEqual([]);
		deployment.state.online = true;
		const second = createPloventWith({ ...OPTIONS, captureAppLifecycleEvents: false }, host());
		second.capture("Online");
		await settle(second);
		expect(deployment.events.map((event) => event.event)).toEqual([
			"Offline one",
			"Offline two",
			"Online",
		]);
	});

	it("captures nothing after an opt-out, which it keeps", async () => {
		const deployment = fakeDeployment();
		const fileSystem = fakeFileSystem();
		const host = () => fakeHost({ fetch: deployment.fetch, modules: { fileSystem } });
		const first = createPloventWith({ ...OPTIONS, captureAppLifecycleEvents: false }, host());
		first.optOut();
		first.capture("Hidden");
		await settle(first);
		expect(first.hasOptedOut()).toBe(true);
		await first.shutdown();
		const second = createPloventWith({ ...OPTIONS, captureAppLifecycleEvents: false }, host());
		await second.ready();
		expect(second.hasOptedOut()).toBe(true);
		second.optIn();
		second.capture("Shown");
		await second.flush();
		expect(deployment.events.map((event) => event.event)).toEqual(["Shown"]);
	});

	it("captures the app's life: installed, opened, backgrounded and back, then updated", async () => {
		const deployment = fakeDeployment();
		const fileSystem = fakeFileSystem();
		const appState = fakeAppState();
		const first = createPloventWith(
			OPTIONS,
			fakeHost({
				fetch: deployment.fetch,
				appState,
				initialUrl: async () => "probe://welcome",
				modules: { fileSystem, application },
			}),
		);
		await first.ready();
		appState.set("inactive");
		appState.set("background");
		appState.set("active");
		await first.shutdown();
		const second = createPloventWith(
			OPTIONS,
			fakeHost({
				fetch: deployment.fetch,
				modules: { fileSystem, application: { ...application, nativeBuildVersion: "43" } },
			}),
		);
		await settle(second);
		expect(
			deployment.events.map((event) => [event.event, event.properties.from_background]),
		).toEqual([
			["Application Installed", undefined],
			["Application Opened", false],
			["Application Backgrounded", undefined],
			["Application Opened", true],
			["Application Updated", undefined],
			["Application Opened", false],
		]);
		expect(deployment.events[1]?.properties.url).toBe("probe://welcome");
		expect(deployment.events[4]?.properties).toMatchObject({
			previous_version: "1.4.0",
			previous_build: "42",
			$app_build: "43",
		});
	});

	it("keeps nothing in memory alone, and says so of installs", async () => {
		const deployment = fakeDeployment();
		const client = createPloventWith(
			{ ...OPTIONS, storage: "memory" },
			fakeHost({ fetch: deployment.fetch, modules: { fileSystem: fakeFileSystem(), application } }),
		);
		await settle(client);
		expect(client.storage).toBe("memory");
		expect(deployment.events.map((event) => event.event)).toEqual(["Application Opened"]);
	});
});
