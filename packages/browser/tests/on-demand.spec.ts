/**
 * `@plovent/browser/on-demand`: replay's entry loaded only where the project
 * records sessions, or once the page asks it to record; until then, its
 * status on every event, as replay's own would say it.
 */

import type { Client, RemoteConfigResult } from "../src/common/index.ts";
import { onDemandReplay } from "../src/on-demand.ts";
import type { SessionReplayExtension } from "../src/replay/index.ts";

/** A client with remote config to hand out, and the properties its events would carry. */
function client() {
	let latest: RemoteConfigResult | undefined;
	const handlers = new Set<(result: RemoteConfigResult) => void>();
	const producers = new Set<() => Record<string, unknown>>();
	const fake = {
		onRemoteConfig: (handler: (result: RemoteConfigResult) => void) => {
			handlers.add(handler);
			if (latest) handler(latest);
			return { dispose: () => void handlers.delete(handler) };
		},
		registerDynamicEventProperties: (producer: () => Record<string, unknown>) => {
			producers.add(producer);
			return { dispose: () => void producers.delete(producer) };
		},
		logger: { error: vi.fn(), warn: vi.fn(), info: vi.fn(), debug: vi.fn() },
	};
	return {
		client: fake as unknown as Client,
		config(result: RemoteConfigResult) {
			latest = result;
			for (const handler of [...handlers]) handler(result);
		},
		properties: () => Object.assign({}, ...[...producers].map((producer) => producer())),
		listening: () => handlers.size,
	};
}

/** Replay as it loads: what it was asked, and that it was set up. */
function replay() {
	const asked: string[] = [];
	const extension = {
		name: "session-replay",
		status: "active",
		started: true,
		setup: vi.fn(async () => undefined),
		startRecording: () => void asked.push("start"),
		stopRecording: () => void asked.push("stop"),
		addCustomEvent: () => true,
	} as unknown as SessionReplayExtension;
	const load = vi.fn(async () => extension);
	return { extension, load, asked };
}

const settle = () => new Promise((resolve) => setTimeout(resolve, 0));

describe("replay, loaded on demand", () => {
	it("waits for the project's config, and loads where it records sessions", async () => {
		const page = client();
		const loaded = replay();
		const standIn = onDemandReplay({}, loaded.load);
		await standIn.setup(page.client as never);
		expect(loaded.load).not.toHaveBeenCalled();
		expect(standIn.status).toBe("awaiting_config");
		expect(page.properties()).toEqual({ $recording_status: "awaiting_config" });
		page.config({
			ok: true,
			config: { supportedCompression: [], sessionRecording: { endpoint: "/s/" } },
		});
		await settle();
		expect(loaded.load).toHaveBeenCalledTimes(1);
		expect(loaded.extension.setup).toHaveBeenCalledWith(page.client);
		// The extension says its own from here on, and nothing listens for the config any longer.
		expect(standIn.status).toBe("active");
		expect(page.properties()).toEqual({});
		expect(page.listening()).toBe(0);
	});

	it("loads nothing where the project records no sessions, and says it is disabled", async () => {
		const page = client();
		const loaded = replay();
		const standIn = onDemandReplay({}, loaded.load);
		await standIn.setup(page.client as never);
		// a failed fetch, and a config without the key, say nothing new
		page.config({ ok: false });
		page.config({ ok: true, config: { supportedCompression: [] } });
		expect(standIn.status).toBe("awaiting_config");
		page.config({ ok: true, config: { supportedCompression: [], sessionRecording: false } });
		await settle();
		expect(loaded.load).not.toHaveBeenCalled();
		expect(standIn.status).toBe("disabled");
		expect(page.properties()).toEqual({ $recording_status: "disabled" });
	});

	it("loads at once where the config was already had", async () => {
		const page = client();
		page.config({ ok: true, config: { supportedCompression: [], sessionRecording: {} } });
		const loaded = replay();
		await onDemandReplay({}, loaded.load).setup(page.client as never);
		await settle();
		expect(loaded.load).toHaveBeenCalledTimes(1);
		expect(page.listening()).toBe(0);
	});

	it("loads to record when the page asks, and keeps a stop asked for until then", async () => {
		const page = client();
		const loaded = replay();
		const standIn = onDemandReplay({}, loaded.load);
		await standIn.setup(page.client as never);
		standIn.stopRecording();
		await settle();
		expect(loaded.load).not.toHaveBeenCalled();
		standIn.startRecording();
		await settle();
		expect(loaded.load).toHaveBeenCalledTimes(1);
		expect(loaded.asked).toEqual(["stop", "start"]);
	});

	it("loads to record when asked before the client set it up", async () => {
		const page = client();
		const loaded = replay();
		const standIn = onDemandReplay({}, loaded.load);
		standIn.startRecording();
		await standIn.setup(page.client as never);
		await settle();
		expect(loaded.load).toHaveBeenCalledTimes(1);
		expect(loaded.asked).toEqual(["start"]);
	});

	it("never loads for the project's config where the page turned it off", async () => {
		const page = client();
		const loaded = replay();
		const standIn = onDemandReplay({ enabled: false }, loaded.load);
		await standIn.setup(page.client as never);
		page.config({ ok: true, config: { supportedCompression: [], sessionRecording: {} } });
		await settle();
		expect(loaded.load).not.toHaveBeenCalled();
		expect(standIn.status).toBe("disabled");
	});

	it("loads nothing once disposed", async () => {
		const page = client();
		const loaded = replay();
		const standIn = onDemandReplay({}, loaded.load);
		await standIn.setup(page.client as never);
		standIn.dispose?.();
		page.config({ ok: true, config: { supportedCompression: [], sessionRecording: {} } });
		await settle();
		expect(loaded.load).not.toHaveBeenCalled();
	});
});
