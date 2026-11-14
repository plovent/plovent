/*
 * Ported from PostHog (MIT, (c) PostHog Inc.), commit
 * 524cc47fa90e521e9c3fa65d09bba87c1b5c7e2a:
 * posthog-js packages/browser-next/tests/identity-listeners.spec.ts.
 *
 * Plovent's own, below it: activity that is not an event touching the
 * session (the replay records by it), and the visitor a server-rendered
 * page's bootstrap names.
 */

import { MemoryStorage } from "./helpers.ts";
import {
	type BrowserClient,
	type CorePostHogOptions,
	createPostHog,
	type GroupInfo,
	type IdentifyInfo,
	type NewSessionInfo,
	type PostHog,
} from "./support/core.ts";

const clients: PostHog[] = [];
const create = async (
	setup: (client: BrowserClient) => void,
	options: Partial<CorePostHogOptions> = {},
) => {
	const client = await createPostHog({
		projectToken: "ph_identity_listeners",
		storage: false,
		fetch: false,
		navigator: false,
		capturePageview: false,
		optOutByDefault: true,
		extensions: [{ name: "observer", setup }],
		...options,
	});
	clients.push(client);
	return client;
};

afterEach(async () => {
	await Promise.all(clients.splice(0).map((client) => client.dispose()));
	vi.useRealTimers();
});

describe("browser client identity listeners", () => {
	it("notifies extensions after state updates even when capture is denied", async () => {
		const identified = vi.fn();
		const grouped = vi.fn();
		const reset = vi.fn();
		let extensionClient!: BrowserClient;
		const client = await create((value) => {
			extensionClient = value;
			value.onIdentify((info) => identified(info, value.distinctId));
			value.onGroup((info) => grouped(info, value.groups));
			value.onReset(() => reset(value.distinctId, value.kv.get("local")));
		});
		const captured = vi.fn();
		client.onEvent(captured);
		const previousDistinctId = client.distinctId;
		await client.identify("person", { plan: "pro" }, { first: true });
		expect(identified).toHaveBeenCalledWith(
			{
				distinctId: "person",
				previousDistinctId,
				wasIdentified: false,
				set: { plan: "pro" },
				setOnce: { first: true },
			},
			"person",
		);
		await client.group("organization", "team", { size: 5 });
		expect(grouped).toHaveBeenCalledWith(
			{ type: "organization", key: "team", changed: true, properties: { size: 5 } },
			{ organization: "team" },
		);
		extensionClient.kv.set("local", true);
		client.reset();
		expect(client.distinctId).not.toBe("person");
		expect(reset).toHaveBeenCalledWith(client.distinctId, undefined);
		expect(captured).not.toHaveBeenCalled();
	});

	it("reports property-only updates but skips unchanged or invalid operations", async () => {
		const identify = vi.fn<(info: IdentifyInfo) => void>();
		const group = vi.fn<(info: GroupInfo) => void>();
		const client = await create((value) => {
			value.onIdentify(identify);
			value.onGroup(group);
		});
		await client.identify("person");
		await client.identify("person");
		await client.identify("");
		expect(identify).toHaveBeenCalledTimes(1);
		await client.identify("person", { plan: "pro" });
		expect(identify).toHaveBeenLastCalledWith({
			distinctId: "person",
			previousDistinctId: "person",
			wasIdentified: true,
			set: { plan: "pro" },
			setOnce: undefined,
		});
		await client.group("organization", "team");
		await client.group("organization", "team");
		await client.group("", "team");
		expect(group).toHaveBeenCalledTimes(1);
		await client.group("organization", "team", { size: 5 });
		expect(group).toHaveBeenLastCalledWith({
			type: "organization",
			key: "team",
			changed: false,
			properties: { size: 5 },
		});
	});

	it("isolates listener failures and supports subscription disposal", async () => {
		const identify = vi.fn();
		const group = vi.fn();
		const reset = vi.fn();
		const removed = vi.fn();
		const fail = () => {
			throw new Error("listener failed");
		};
		const client = await create((value) => {
			value.onIdentify(fail);
			value.onGroup(fail);
			value.onReset(fail);
			value.onIdentify(identify);
			value.onGroup(group);
			value.onReset(reset);
			value.onIdentify(removed).dispose();
			value.onGroup(removed).dispose();
			value.onReset(removed).dispose();
		});
		await expect(client.identify("person")).resolves.toBeUndefined();
		await expect(client.group("organization", "team")).resolves.toBeUndefined();
		expect(() => client.reset()).not.toThrow();
		expect(identify).toHaveBeenCalledTimes(1);
		expect(group).toHaveBeenCalledTimes(1);
		expect(reset).toHaveBeenCalledTimes(1);
		expect(removed).not.toHaveBeenCalled();
	});

	it("does not replay events and stops publishing after disposal", async () => {
		const client = await create(() => {});
		await client.identify("person");
		await client.group("organization", "team");
		client.reset();
		const identify = vi.fn();
		const group = vi.fn();
		const reset = vi.fn();
		client.onIdentify(identify);
		client.onGroup(group);
		client.onReset(reset);
		expect(identify).not.toHaveBeenCalled();
		expect(group).not.toHaveBeenCalled();
		expect(reset).not.toHaveBeenCalled();
		await client.dispose();
		await client.identify("later");
		await client.group("organization", "later");
		client.reset();
		expect(identify).not.toHaveBeenCalled();
		expect(group).not.toHaveBeenCalled();
		expect(reset).not.toHaveBeenCalled();
	});
});

describe("touchSession", () => {
	const START = new Date("2026-10-08T00:00:00.000Z").getTime();
	const MINUTE = 60_000;

	const createTouching = async () => {
		vi.useFakeTimers({ now: START });
		let extensionClient!: BrowserClient;
		const client = await create(
			(value) => {
				extensionClient = value;
			},
			{ optOutByDefault: false },
		);
		const changes: NewSessionInfo[] = [];
		client.onNewSession((change) => changes.push(change));
		return { client, extensionClient, changes };
	};

	it("counts activity that is not an event towards the session, as an event is", async () => {
		const { client, extensionClient, changes } = await createTouching();
		client.capture("first");
		const first = client.session;

		vi.setSystemTime(START + 20 * MINUTE);
		expect(extensionClient.touchSession?.()).toEqual(first);
		vi.setSystemTime(START + 40 * MINUTE);
		client.capture("still active");

		expect(client.session.sessionId).toBe(first.sessionId);
		expect(changes).toEqual([]);
	});

	it("rotates an idle session, and says why", async () => {
		const { client, extensionClient, changes } = await createTouching();
		client.capture("first");
		const first = client.session;

		const touched = extensionClient.touchSession?.(START + 31 * MINUTE);

		expect(touched?.sessionId).not.toBe(first.sessionId);
		expect(client.session).toEqual(touched);
		expect(changes).toEqual([{ ...touched, reason: "idleTimeout" }]);
	});

	it("starts nothing once the client is disposed", async () => {
		const { client, extensionClient, changes } = await createTouching();
		client.capture("first");
		const first = client.session;
		await client.dispose();

		expect(extensionClient.touchSession?.(START + 31 * MINUTE)).toEqual(first);
		expect(changes).toEqual([]);
	});
});

describe("bootstrap", () => {
	const createBootstrapped = (options: Partial<CorePostHogOptions>) =>
		create(() => {}, { optOutByDefault: false, ...options });

	it("takes the anonymous visitor a server chose on a first visit", async () => {
		const client = await createBootstrapped({
			bootstrap: { distinctId: "server-chosen", isIdentified: false },
		});
		expect(client.distinctId).toBe("server-chosen");
		expect(client.anonymousId).toBe("server-chosen");
		expect(client.deviceId).toBe("server-chosen");
	});

	it("takes an identified visitor with a device of their own", async () => {
		const client = await createBootstrapped({
			bootstrap: { distinctId: "user-1", isIdentified: true },
		});
		expect(client.distinctId).toBe("user-1");
		expect(client.deviceId).not.toBe("user-1");
		const identify = vi.fn();
		client.onIdentify(identify);
		await client.identify("user-1");
		expect(identify).not.toHaveBeenCalled();
	});

	it("never replaces a returning visitor", async () => {
		const storage = new MemoryStorage();
		const first = await createBootstrapped({ storage });
		const visitor = first.distinctId;
		await first.dispose();

		const returning = await createBootstrapped({
			storage,
			bootstrap: { distinctId: "server-chosen" },
		});
		expect(returning.distinctId).toBe(visitor);
	});

	it("tells extensions whether the visitor was kept before this page: never for a server's choice on a first visit", async () => {
		const returning = async (options: Partial<CorePostHogOptions>) => {
			let extensionClient!: BrowserClient;
			const client = await create((value) => (extensionClient = value), {
				optOutByDefault: false,
				...options,
			});
			const answer = extensionClient.returning;
			await client.dispose();
			return answer;
		};
		const storage = new MemoryStorage();
		// A first visit, made here or taken from the page's server.
		expect(await returning({ storage })).toBe(false);
		expect(
			await returning({ storage: new MemoryStorage(), bootstrap: { distinctId: "made" } }),
		).toBe(false);
		// The next page, read back, whatever its server says.
		expect(await returning({ storage })).toBe(true);
		expect(await returning({ storage, bootstrap: { distinctId: "made" } })).toBe(true);
		// Cookieless, or kept nowhere: not known.
		expect(await returning({ storage, consent: "auto" })).toBeUndefined();
		expect(await returning({ storage: false })).toBeUndefined();
	});

	it.each([undefined, null, {}, { distinctId: "" }, { isIdentified: true }])(
		"ignores a bootstrap without a visitor: %j",
		async (bootstrap) => {
			const client = await createBootstrapped({ bootstrap });
			expect(client.distinctId).not.toBe("");
			expect(client.distinctId).toBe(client.anonymousId);
		},
	);
});
