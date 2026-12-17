/**
 * Consent on a device, where the app asks first: a launch before an answer
 * counted under an id of its own with nothing written, a yes that keeps it,
 * a no that leaves the answer alone on the device, and `"auto"` asking the
 * deployment whether to ask.
 */

import { describe, expect, it } from "vitest";
import { createPloventWith, type Plovent } from "./client.ts";
import type { PloventConsent } from "./consent.ts";
import { DEVICE_PROPERTIES } from "./device-consent.ts";
import { storeName } from "./storage.ts";
import { fakeAppState, fakeDeployment, fakeFileSystem, fakeHost } from "./tests/device.ts";

const OPTIONS = { projectToken: "phc_test", apiHost: "https://plovent.example.com" };
const STATE = storeName("phc_test", "state");
const QUEUE = storeName("phc_test", "queue");
const ANSWER = "__ph_opt_in_out_phc_test";
const VERDICTS = storeName("phc_test", "consent");

const modules = {
	application: {
		applicationName: "Probe",
		applicationId: "com.example.probe",
		nativeApplicationVersion: "1.4.0",
		nativeBuildVersion: "42",
	},
	device: {
		manufacturer: "Apple",
		modelName: "iPhone 17",
		osName: "iOS",
		osVersion: "19.2",
		isDevice: true,
	},
	localization: {
		getLocales: () => [{ languageTag: "en-GB" }],
		getCalendars: () => [{ timeZone: "Europe/Berlin" }],
	},
};

const settle = async (client: Plovent) => {
	await client.ready();
	await client.flush();
};

/** A deployment, which places the person in Germany, and a device's files, and a launch of the app on them. */
const device = () => {
	const deployment = fakeDeployment();
	deployment.state.config = { consent: { required: true, country: "DE" } };
	const fileSystem = fakeFileSystem();
	const host = () => fakeHost({ fetch: deployment.fetch, modules: { ...modules, fileSystem } });
	const launch = (options: Partial<Parameters<typeof createPloventWith>[0]> = {}) =>
		createPloventWith({ ...OPTIONS, consent: "required", ...options }, host());
	return { deployment, files: fileSystem.files, launch, host };
};

const named = (deployment: ReturnType<typeof fakeDeployment>) =>
	deployment.events.map((event) => event.event);

describe("consent on a device", () => {
	it("counts a launch before an answer under an id of its own, and writes nothing", async () => {
		const { deployment, files, launch } = device();
		const appState = fakeAppState();
		const first = createPloventWith(
			{ ...OPTIONS, consent: "required" },
			fakeHost({
				fetch: deployment.fetch,
				appState,
				modules: {
					...modules,
					fileSystem: { File: fakeFileSystem(files).File, Paths: { document: "document" } },
				},
			}),
		);
		first.capture("Browsed", { shelf: "new" });
		await settle(first);
		await expect.poll(() => first.getConsent().country).toBe("DE");
		expect(first.getConsent()).toEqual({
			choice: "pending",
			required: true,
			country: "DE",
			ask: true,
			mode: "launch",
		});
		await expect.poll(() => deployment.flagRequests.length).toBeGreaterThan(0);
		appState.set("background");
		appState.set("active");
		await first.shutdown();
		expect([...files.keys()]).toEqual([]);

		// Not an install: nothing is known of the builds before.
		expect(named(deployment)).toEqual([
			"Application Opened",
			"Browsed",
			"Application Backgrounded",
			"Application Opened",
		]);
		for (const event of deployment.events) {
			expect(event.distinct_id).toBe(first.distinctId);
			expect(event.properties).toMatchObject({
				$app_version: "1.4.0",
				$app_build: "42",
				$os_name: "iOS",
				$device_type: "Mobile",
			});
			for (const key of DEVICE_PROPERTIES) expect(event.properties).not.toHaveProperty(key);
		}
		const [asked] = deployment.flagRequests;
		expect(asked?.body.person_properties).toMatchObject({ $app_version: "1.4.0", $os_name: "iOS" });
		expect(asked?.body.person_properties).not.toHaveProperty("$os_version");

		const second = launch();
		await second.ready();
		expect(second.distinctId).toEqual(expect.any(String));
		expect(second.distinctId).not.toBe(first.distinctId);
		await second.shutdown();
		expect([...files.keys()]).toEqual([]);
	});

	it("keeps the launch on a yes: its id from then on, the install, and the device's properties", async () => {
		const { deployment, files, launch } = device();
		const first = launch();
		const heard: PloventConsent[] = [];
		first.onConsent((consent) => heard.push(consent));
		first.capture("Before");
		await first.ready();
		await expect.poll(() => first.getConsent().country).toBe("DE");
		const id = first.distinctId;
		first.optIn();
		first.capture("After");
		await first.flush();
		expect(heard).toEqual([
			{ choice: "pending", required: true, country: "DE", ask: true, mode: "launch" },
			{ choice: "granted", required: true, country: "DE", ask: false, mode: "full" },
		]);
		expect(first.getConsent().mode).toBe("full");
		expect(named(deployment)).toEqual([
			"Application Opened",
			"Before",
			"$opt_in",
			"Application Installed",
			"After",
		]);
		expect(new Set(deployment.events.map((event) => event.distinct_id))).toEqual(new Set([id]));
		const after = deployment.events.at(-1);
		expect(after?.properties).toMatchObject({
			$device_name: "iPhone 17",
			$os_version: "19.2",
			$locale: "en-GB",
			$timezone: "Europe/Berlin",
			$screen_width: 402,
		});
		expect(deployment.events[1]?.properties).not.toHaveProperty("$device_name");
		// Flags asked with what they may target of the device, once it is kept.
		await expect
			.poll(() => deployment.flagRequests.at(-1)?.body.person_properties)
			.toMatchObject({ $os_version: "19.2", $device_type: "Mobile" });
		await first.shutdown();
		expect(JSON.parse(files.get(STATE) ?? "{}")).toMatchObject({ [ANSWER]: "1" });

		const second = launch();
		await settle(second);
		expect(second.distinctId).toBe(id);
		expect(second.getConsent()).toMatchObject({ choice: "granted", ask: false, mode: "full" });
		// The same build again: neither installed nor updated.
		expect(named(deployment).slice(5)).toEqual(["Application Opened"]);
		expect(deployment.events.at(-1)?.properties).toHaveProperty("$device_name", "iPhone 17");
		await second.shutdown();
	});

	it("captures nothing more on a no, and leaves the device the answer alone", async () => {
		const { deployment, files, launch } = device();
		const first = launch({ captureAppLifecycleEvents: false });
		await first.ready();
		first.optIn();
		const kept = first.distinctId;
		await first.shutdown();
		deployment.state.online = false;
		const second = launch({ captureAppLifecycleEvents: false });
		await second.ready();
		expect(second.distinctId).toBe(kept);
		second.capture("Queued offline");
		second.optOut();
		second.capture("Hidden");
		await second.shutdown(50);
		expect(second.hasOptedOut()).toBe(true);
		expect(second.getConsent()).toMatchObject({ choice: "denied", ask: false, mode: "off" });
		expect(JSON.parse(files.get(STATE) ?? "null")).toEqual({ [ANSWER]: "0" });
		expect(JSON.parse(files.get(QUEUE) ?? "null")).toEqual({});

		deployment.state.online = true;
		const third = launch({ captureAppLifecycleEvents: false });
		third.capture("Still hidden");
		await settle(third);
		expect(third.hasOptedOut()).toBe(true);
		expect(third.getConsent()).toMatchObject({ choice: "denied", mode: "off" });
		expect(named(deployment)).toEqual(["$opt_in"]);
		// A yes after it starts someone new, kept from then on.
		third.optIn();
		third.capture("Shown");
		await third.flush();
		expect(third.distinctId).not.toBe(kept);
		expect(named(deployment)).toEqual(["$opt_in", "$opt_in", "Shown"]);
		await third.shutdown();
		expect(JSON.parse(files.get(STATE) ?? "{}")).toMatchObject({ [ANSWER]: "1" });
	});

	it("reads nothing kept before the app asked, and leaves it be", async () => {
		const { deployment, files, launch } = device();
		// An earlier version of the app, which left consent to itself.
		const before = createPloventWith(
			{ ...OPTIONS, consent: false, captureAppLifecycleEvents: false },
			fakeHost({
				fetch: deployment.fetch,
				modules: {
					...modules,
					fileSystem: { File: fakeFileSystem(files).File, Paths: { document: "document" } },
				},
			}),
		);
		await before.ready();
		const old = before.distinctId;
		await before.shutdown();
		const kept = files.get(STATE);
		expect(kept).toContain(String(old));

		const asking = launch({ captureAppLifecycleEvents: false });
		await settle(asking);
		expect(asking.distinctId).not.toBe(old);
		await asking.shutdown();
		expect(files.get(STATE)).toBe(kept);
	});

	it("with `auto`, asks the deployment whether to ask, and counts in full where no one need be", async () => {
		const free = device();
		free.deployment.state.config = { consent: { required: false, country: "US" } };
		const client = free.launch({ consent: "auto" });
		expect(client.getConsent()).toMatchObject({ mode: "waiting", ask: false });
		client.capture("Browsed");
		await settle(client);
		expect(client.getConsent()).toEqual({
			choice: "pending",
			required: false,
			country: "US",
			ask: false,
			mode: "full",
		});
		await client.shutdown();
		expect(named(free.deployment)).toEqual([
			"Application Installed",
			"Application Opened",
			"Browsed",
		]);
		expect(free.deployment.events.at(-1)?.properties).toHaveProperty("$os_version", "19.2");
		expect(free.files.get(STATE)).toContain(String(client.distinctId));
		// Asked once at the launch: the core took what the launch heard.
		expect(free.deployment.state.configRequests).toBe(1);

		const strict = device();
		strict.deployment.state.config = { consent: { required: true, country: "DE" } };
		const asked = strict.launch({ consent: "auto" });
		await settle(asked);
		expect(asked.getConsent()).toEqual({
			choice: "pending",
			required: true,
			country: "DE",
			ask: true,
			mode: "launch",
		});
		await asked.shutdown();
		expect([...strict.files.keys()]).toEqual([]);
	});

	it("with `auto`, counts the launch alone where the deployment cannot be reached", async () => {
		const { deployment, files, launch } = device();
		deployment.state.online = false;
		const client = launch({ consent: "auto", consentTimeoutMs: 50 });
		await client.ready();
		expect(client.getConsent()).toEqual({
			choice: "pending",
			required: undefined,
			country: undefined,
			ask: false,
			mode: "launch",
		});
		await client.shutdown(50);
		expect([...files.keys()]).toEqual([]);
	});

	it("asks as `auto` unless set, and leaves consent to the app beside `optOutByDefault`", async () => {
		const strict = device();
		const unset = createPloventWith(
			{ ...OPTIONS, captureAppLifecycleEvents: false },
			strict.host(),
		);
		await settle(unset);
		expect(unset.getConsent()).toMatchObject({ required: true, country: "DE", mode: "launch" });
		await unset.shutdown();
		expect([...strict.files.keys()]).toEqual([]);

		const own = device();
		const optedOut = createPloventWith(
			{ ...OPTIONS, optOutByDefault: true, captureAppLifecycleEvents: false },
			own.host(),
		);
		optedOut.capture("Hidden");
		await settle(optedOut);
		expect(optedOut.getConsent()).toMatchObject({ choice: "denied", required: false, mode: "off" });
		optedOut.optIn();
		optedOut.capture("Shown");
		await optedOut.shutdown();
		expect(named(own.deployment)).toEqual(["Shown"]);
	});

	it("with `auto`, counts a launch that cannot reach the deployment as it said last", async () => {
		const { deployment, files, launch } = device();
		deployment.state.config = { consent: { required: false, country: "US" } };
		const heard = launch({ consent: "auto", captureAppLifecycleEvents: false });
		await settle(heard);
		const id = heard.distinctId;
		await heard.shutdown();
		expect(JSON.parse(files.get(VERDICTS) ?? "{}")).toEqual({ required: "0" });

		deployment.state.online = false;
		const offline = launch({
			consent: "auto",
			consentTimeoutMs: 50,
			captureAppLifecycleEvents: false,
		});
		offline.capture("Offline");
		await offline.ready();
		expect(offline.getConsent()).toMatchObject({ required: false, ask: false, mode: "full" });
		expect(offline.distinctId).toBe(id);
		await offline.shutdown(50);

		// Placed where they must be asked now: the next launch counts alone, until a yes.
		deployment.state.online = true;
		deployment.state.config = { consent: { required: true, country: "DE" } };
		const strict = launch({ consent: "auto", captureAppLifecycleEvents: false });
		await settle(strict);
		expect(strict.getConsent()).toMatchObject({ required: true, ask: true, mode: "launch" });
		// What the offline launch kept is neither read nor sent, nor taken away.
		expect(named(deployment)).toEqual([]);
		const kept = files.get(STATE);
		await strict.shutdown();
		expect(JSON.parse(files.get(VERDICTS) ?? "{}")).toEqual({});
		expect(files.get(STATE)).toBe(kept);
	});

	it("with `none`, counts in full and keeps the answer to a no", async () => {
		const { deployment, files, launch } = device();
		const client = launch({ consent: "none", captureAppLifecycleEvents: false });
		client.capture("Browsed");
		await settle(client);
		expect(client.getConsent()).toMatchObject({ required: false, ask: false, mode: "full" });
		expect(files.get(STATE)).toContain(String(client.distinctId));
		client.optOut();
		await client.shutdown();
		expect(JSON.parse(files.get(STATE) ?? "null")).toEqual({ [ANSWER]: "0" });
		expect(named(deployment)).toEqual(["Browsed"]);
	});

	it("says nothing of consent with it off, but the answer", async () => {
		const client = createPloventWith(
			{ ...OPTIONS, consent: false, captureAppLifecycleEvents: false },
			fakeHost({ fetch: fakeDeployment().fetch, modules: { fileSystem: fakeFileSystem() } }),
		);
		expect(client.getConsent()).toMatchObject({ choice: "pending", mode: "waiting" });
		await client.ready();
		expect(client.getConsent()).toEqual({
			choice: "pending",
			required: false,
			country: undefined,
			ask: false,
			mode: "full",
		});
		client.optOut();
		expect(client.getConsent()).toMatchObject({ choice: "denied", mode: "off" });
		await client.shutdown();
	});
});
