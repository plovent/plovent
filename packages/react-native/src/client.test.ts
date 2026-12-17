/**
 * The client as an app uses it, on a stand-in device: what it sends, what
 * it keeps, and what outlives the app.
 */

import { describe, expect, it, vi } from "vitest";
import { createPloventWith, type Plovent, withoutDotSegments } from "./client.ts";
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
		// Heard once that no one need be asked, which a launch offline goes by.
		const heard = createPloventWith({ ...OPTIONS, captureAppLifecycleEvents: false }, host());
		await settle(heard);
		await heard.shutdown();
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
		// The yes recorded, as with consent it is.
		expect(deployment.events.map((event) => event.event)).toEqual(["$opt_in", "Shown"]);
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

	it("reads flags from `/flags`, as a client, and keeps them for the next launch", async () => {
		const deployment = fakeDeployment();
		deployment.state.flags = {
			"new-checkout": { value: "test", payload: { colour: "orange" } },
			"dark-mode": { value: true },
		};
		const fileSystem = fakeFileSystem();
		const host = fakeHost({ fetch: deployment.fetch, modules: { fileSystem } });
		const first = createPloventWith({ ...OPTIONS, captureAppLifecycleEvents: false }, host);
		const heard: Array<Record<string, unknown>> = [];
		first.onFeatureFlags((flags) => heard.push(flags));
		expect(first.getFeatureFlag("dark-mode")).toBeUndefined();
		await first.ready();
		await expect.poll(() => heard.length).toBeGreaterThan(0);
		expect(heard.at(-1)).toEqual({ "new-checkout": "test", "dark-mode": true });
		expect(first.getFeatureFlags()).toEqual({ "new-checkout": "test", "dark-mode": true });
		expect(first.isFeatureEnabled("dark-mode")).toBe(true);
		expect(first.getFeatureFlagPayload("new-checkout")).toEqual({ colour: "orange" });
		expect(first.getFeatureFlag("new-checkout")).toBe("test");
		expect(first.getFeatureFlag("missing")).toBeUndefined();
		await first.flush();

		// Asked as the app it is, which `/flags` reads as a client (`plovent-react-native/<version>`).
		const [request] = deployment.flagRequests;
		expect(request?.userAgent).toBe(`plovent-react-native/${first.library.version}`);
		expect(request?.body).toMatchObject({ token: "phc_test", distinct_id: first.distinctId });
		expect([...deployment.state.userAgents]).toEqual([request?.userAgent]);
		const called = deployment.events.filter((event) => event.event === "$feature_flag_called");
		// Each flag read once, a missing one too, as posthog-js reports it.
		expect(called.map((event) => event.properties.$feature_flag)).toEqual([
			"dark-mode",
			"new-checkout",
			"missing",
		]);
		expect(called[1]?.properties.$feature_flag_response).toBe("test");
		await first.shutdown();

		// Offline at the next launch, the flags it kept answer.
		deployment.state.online = false;
		const second = createPloventWith({ ...OPTIONS, captureAppLifecycleEvents: false }, host);
		await second.ready();
		expect(second.getFeatureFlag("new-checkout")).toBe("test");
		expect(second.isFeatureEnabled("dark-mode")).toBe(true);
		await second.shutdown(50);
	});

	it("asks for no flags when told not to", async () => {
		const deployment = fakeDeployment();
		deployment.state.flags = { "dark-mode": { value: true } };
		const client = createPloventWith(
			{ ...OPTIONS, captureAppLifecycleEvents: false, flags: false },
			fakeHost({ fetch: deployment.fetch }),
		);
		await settle(client);
		expect(deployment.flagRequests).toEqual([]);
		expect(client.getFeatureFlag("dark-mode")).toBeUndefined();
		expect(client.getFeatureFlags()).toEqual({});
		await client.reloadFeatureFlags();
	});

	it("starts from bootstrapped flags until `/flags` answers", async () => {
		const deployment = fakeDeployment();
		deployment.state.online = false;
		const client = createPloventWith(
			{
				...OPTIONS,
				captureAppLifecycleEvents: false,
				flags: { bootstrap: { featureFlags: { "dark-mode": true } } },
			},
			fakeHost({ fetch: deployment.fetch }),
		);
		await client.ready();
		expect(client.isFeatureEnabled("dark-mode")).toBe(true);
		await client.shutdown(50);
	});

	it("asks for flags with the app's properties, and again when the app comes back to old ones", async () => {
		const deployment = fakeDeployment();
		deployment.state.flags = { "dark-mode": { value: true } };
		const appState = fakeAppState("active");
		const client = createPloventWith(
			{ ...OPTIONS, captureAppLifecycleEvents: false, flags: { refreshIntervalMs: 60_000 } },
			fakeHost({ fetch: deployment.fetch, appState, modules: { application } }),
		);
		await client.ready();
		await expect.poll(() => client.getFeatureFlags()).toEqual({ "dark-mode": true });
		expect(deployment.flagRequests[0]?.body.person_properties).toMatchObject({
			$app_version: "1.4.0",
			$app_build: "42",
			$app_namespace: "com.example.probe",
			$os_name: "iOS",
			$os_version: "19.2",
			$device_type: "Mobile",
			$lib: "plovent-react-native",
		});
		const asked = deployment.flagRequests.length;
		appState.set("background");
		appState.set("active");
		expect(deployment.flagRequests.length).toBe(asked);
		const now = Date.now();
		const clock = vi.spyOn(Date, "now").mockReturnValue(now + 61_000);
		try {
			deployment.state.flags = { "dark-mode": { value: false } };
			appState.set("background");
			appState.set("active");
			await expect.poll(() => client.getFeatureFlags()).toEqual({ "dark-mode": false });
		} finally {
			clock.mockRestore();
		}
		await client.shutdown(50);
	});

	it("sends no `./` in a path, which React Native's own URL leaves there", () => {
		expect(withoutDotSegments("https://h.example/./i/v1/b?token=a./b")).toBe(
			"https://h.example/i/v1/b?token=a./b",
		);
		expect(withoutDotSegments("https://h.example/ingest/./flags/?v=3")).toBe(
			"https://h.example/ingest/flags/?v=3",
		);
		expect(withoutDotSegments("https://h.example/a/.well-known/./x")).toBe(
			"https://h.example/a/.well-known/x",
		);
		expect(withoutDotSegments("https://h.example/.")).toBe("https://h.example");
		expect(withoutDotSegments("https://h.example/i/v1/b")).toBe("https://h.example/i/v1/b");
	});
});
