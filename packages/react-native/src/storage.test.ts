/**
 * The device's stores: read whole at the start, served from memory, written
 * back whole and safely, in Expo's document directory, AsyncStorage or
 * memory.
 */

import { describe, expect, it } from "vitest";
import { appProperties } from "./app.ts";
import { chooseBackend, DeviceStore, fileBackend, memoryBackend, storeName } from "./storage.ts";
import { fakeFileSystem } from "./tests/device.ts";

describe("a store", () => {
	it("serves from memory and writes once per interval, and at once when asked", async () => {
		const fs = fakeFileSystem();
		const store = await DeviceStore.open(fileBackend(fs), "state.json", { interval: 20 });
		store.setItem("a", "1");
		store.setItem("b", "2");
		store.removeItem("b");
		expect(store.getItem("a")).toBe("1");
		expect(fs.files.get("state.json")).toBeUndefined();
		await new Promise((resolve) => setTimeout(resolve, 40));
		expect(JSON.parse(fs.files.get("state.json") ?? "null")).toEqual({ a: "1" });
		let reads = 0;
		store.setLater("queue", () => {
			reads++;
			return "[]";
		});
		await store.persist();
		expect(reads).toBe(1);
		expect(JSON.parse(fs.files.get("state.json") ?? "null")).toEqual({ a: "1", queue: "[]" });
		expect(fs.files.has("state.json.tmp")).toBe(false);
		const again = await DeviceStore.open(fileBackend(fs), "state.json");
		expect(again.getItem("queue")).toBe("[]");
	});

	it("while held, writes only the keys it is held to, and all of it once let go", async () => {
		const fs = fakeFileSystem(new Map([["state.json", '{"id":"old","answer":"1"}']]));
		const store = await DeviceStore.open(fileBackend(fs), "state.json", { interval: 5 });
		store.hold(["answer"], { forget: true });
		expect(store.held).toBe(true);
		expect(store.getItem("id")).toBeNull();
		expect(store.getItem("answer")).toBe("1");
		store.setItem("id", "new");
		await store.persist();
		// Nothing it may write changed: the file is as it was.
		expect(fs.files.get("state.json")).toBe('{"id":"old","answer":"1"}');
		store.setItem("answer", "0");
		await new Promise((resolve) => setTimeout(resolve, 20));
		expect(JSON.parse(fs.files.get("state.json") ?? "null")).toEqual({ answer: "0" });
		await store.release();
		expect(store.held).toBe(false);
		expect(JSON.parse(fs.files.get("state.json") ?? "null")).toEqual({ id: "new", answer: "0" });
	});

	it("takes all but the keys it is held to off the device when told to erase", async () => {
		const fs = fakeFileSystem();
		const store = await DeviceStore.open(fileBackend(fs), "queue.json");
		store.setItem("queue", "[1]");
		await store.persist();
		store.hold([], { erase: true });
		await store.persist();
		expect(JSON.parse(fs.files.get("queue.json") ?? "null")).toEqual({});
		expect(store.getItem("queue")).toBe("[1]");
	});

	it("starts empty without reading where told not to read", async () => {
		const fs = fakeFileSystem(new Map([["queue.json", '{"queue":"[1]"}']]));
		const store = await DeviceStore.open(fileBackend(fs), "queue.json", { read: false });
		expect(store.getItem("queue")).toBeNull();
	});

	it("reads the copy beside a file cut off between writing it and moving it over", async () => {
		const fs = fakeFileSystem(
			new Map([
				["state.json", '{"a":"o'],
				["state.json.tmp", '{"a":"new"}'],
			]),
		);
		expect((await DeviceStore.open(fileBackend(fs), "state.json")).getItem("a")).toBe("new");
		fs.files.delete("state.json");
		expect((await DeviceStore.open(fileBackend(fs), "state.json")).getItem("a")).toBe("new");
	});

	it("starts empty from what cannot be read, and says why", async () => {
		const errors: unknown[] = [];
		const fs = fakeFileSystem(new Map([["state.json", "not json"]]));
		const store = await DeviceStore.open(fileBackend(fs), "state.json", {
			onError: (error) => errors.push(error),
		});
		expect(store.getItem("a")).toBeNull();
		expect(errors).toHaveLength(1);
	});

	it("keeps nothing in memory alone", async () => {
		const store = await DeviceStore.open(memoryBackend(), "state.json");
		store.setItem("a", "1");
		await store.persist();
		expect(store.kind).toBe("memory");
		expect(store.getItem("a")).toBe("1");
	});

	it("is kept in Expo's document directory, else AsyncStorage, else memory, unless told", async () => {
		const fileSystem = fakeFileSystem();
		const kept = new Map<string, string>();
		const asyncStorage = {
			getItem: async (key: string) => kept.get(key) ?? null,
			setItem: async (key: string, value: string) => void kept.set(key, value),
		};
		expect(chooseBackend(undefined, { fileSystem, asyncStorage }).kind).toBe("file");
		expect(chooseBackend(undefined, { asyncStorage }).kind).toBe("async-storage");
		expect(chooseBackend(undefined, {}).kind).toBe("memory");
		expect(chooseBackend("async-storage", { fileSystem, asyncStorage }).kind).toBe("async-storage");
		expect(chooseBackend("memory", { fileSystem, asyncStorage }).kind).toBe("memory");
		const store = await DeviceStore.open(chooseBackend("async-storage", { asyncStorage }), "s");
		store.setItem("a", "1");
		await store.persist();
		expect(kept.get("s")).toBe('{"a":"1"}');
		expect(storeName("phc_a/b", "state")).toBe(".plovent-phc_a_b-state.json");
	});
});

describe("the app and device on each event", () => {
	it("are read from Expo's modules, as posthog-react-native names them", () => {
		expect(
			appProperties(
				{
					application: {
						applicationName: "Probe",
						applicationId: "com.example.probe",
						nativeApplicationVersion: "1.4.0",
						nativeBuildVersion: "42",
					},
					device: {
						manufacturer: "Google",
						modelName: "Pixel 10",
						osName: "Android",
						osVersion: "17",
						isDevice: true,
					},
					localization: {
						getLocales: () => [{ languageTag: "ar-JO" }],
						getCalendars: () => [{ timeZone: "Asia/Amman" }],
					},
				},
				{ OS: "android", Version: 36 },
			),
		).toEqual({
			$device_type: "Mobile",
			$app_name: "Probe",
			$app_namespace: "com.example.probe",
			$app_version: "1.4.0",
			$app_build: "42",
			$device_manufacturer: "Google",
			$device_name: "Pixel 10",
			$os_name: "Android",
			$os_version: "17",
			$is_emulator: false,
			$locale: "ar-JO",
			$timezone: "Asia/Amman",
		});
	});

	it("fall back to React Native's Platform and the runtime's time zone", () => {
		const ios = appProperties(
			{},
			{ OS: "ios", Version: "19.2", constants: { systemName: "iPadOS" } },
		);
		expect(ios).toMatchObject({ $os_name: "iPadOS", $os_version: "19.2" });
		expect(typeof ios.$timezone).toBe("string");
		expect(
			appProperties({}, { OS: "android", Version: 36, constants: { Release: "17" } }),
		).toMatchObject({ $os_name: "Android", $os_version: "17" });
	});
});
