/**
 * Session replay on a stand-in device: when the client has the native module
 * record, and what it sends to `/s/`.
 */

import { describe, expect, it, vi } from "vitest";
import { createPloventWith } from "./client.ts";
import * as replayPackage from "../../react-native-replay/src/index.ts";
import { RECORDER_PROTOCOL, recorderOf } from "./recorder.ts";
import {
	fakeAppState,
	fakeDeployment,
	fakeFrame,
	fakeHost,
	fakeRecorder,
	fakeReplayModule,
} from "./tests/device.ts";

const OPTIONS = {
	projectToken: "phc_test",
	apiHost: "https://plovent.example.com",
	captureAppLifecycleEvents: false,
};

/** A deployment whose project records, with these settings. */
const recording = (sessionRecording: Record<string, unknown> = { endpoint: "/s/" }) => {
	const deployment = fakeDeployment();
	deployment.state.config = { ...deployment.state.config, sessionRecording };
	return deployment;
};

const setup = async (
	deployment: ReturnType<typeof fakeDeployment>,
	options: Record<string, unknown> = {},
) => {
	const native = fakeReplayModule();
	const appState = fakeAppState();
	const client = createPloventWith(
		{ ...OPTIONS, ...options },
		fakeHost({ fetch: deployment.fetch, replay: fakeRecorder(native), appState }),
	);
	await client.ready();
	return { native, appState, client };
};

/** The app goes to the background, which sends what replay holds. */
const background = async (appState: ReturnType<typeof fakeAppState>) => {
	appState.set("background");
	appState.set("active");
};

const started = (native: ReturnType<typeof fakeReplayModule>) =>
	native.calls.filter(([name]) => name === "start");

describe("session replay", () => {
	it("starts the native module where the project records, with PostHog's mobile defaults", async () => {
		const { native, client } = await setup(recording());
		expect(started(native)).toEqual([
			[
				"start",
				{
					maskAllTextInputs: true,
					maskAllImages: true,
					maskAllSandboxedViews: true,
					captureTouches: true,
					throttleDelayMs: 1000,
					debug: false,
				},
			],
		]);
		// Each start opens a session in the module, so its first frame carries a meta record.
		expect(native.calls[0]).toEqual(["newSession"]);
		expect(client.isSessionReplayActive()).toBe(true);
	});

	it("sends what the module records to `/s/`, as PostHog's mobile SDKs send it", async () => {
		const deployment = recording();
		const { native, appState, client } = await setup(deployment);
		const frames = [...fakeFrame(1_000, { meta: true }), ...fakeFrame(2_000)];
		native.emit(frames);
		await background(appState);
		await vi.waitFor(() => expect(deployment.snapshots).toHaveLength(1));
		const [snapshot] = deployment.snapshots;
		expect(snapshot?.event).toBe("$snapshot");
		expect(snapshot?.distinct_id).toBe(client.distinctId);
		expect(snapshot?.properties).toMatchObject({
			$snapshot_source: "mobile",
			$session_id: client.sessionId,
			$window_id: client.sessionId,
			$snapshot_data: frames,
			$lib: "plovent-react-native",
			token: "phc_test",
		});
	});

	it("drops what comes before a meta record, so a recording opens with one", async () => {
		const deployment = recording();
		const { native, appState } = await setup(deployment);
		native.emit(fakeFrame(1_000));
		const opening = fakeFrame(2_000, { meta: true });
		native.emit(opening);
		await background(appState);
		await vi.waitFor(() => expect(deployment.snapshots).toHaveLength(1));
		expect(deployment.snapshots[0]?.properties.$snapshot_data).toEqual(opening);
	});

	it("records nothing where the project does not, or the app says not to", async () => {
		const quiet = await setup(fakeDeployment());
		expect(started(quiet.native)).toEqual([]);
		expect(quiet.client.isSessionReplayActive()).toBe(false);
		const refused = await setup(recording(), { replay: false });
		expect(started(refused.native)).toEqual([]);
	});

	it("records nothing of a session its sample leaves out", async () => {
		const { native } = await setup(recording({ sampleRate: "0.00" }));
		expect(started(native)).toEqual([]);
	});

	it("waits for the person's yes where they must be asked, and stops and drops what it held on a no", async () => {
		const deployment = recording();
		const { native, appState, client } = await setup(deployment, { consent: "required" });
		expect(started(native)).toEqual([]);
		client.optIn();
		expect(started(native)).toHaveLength(1);
		native.emit(fakeFrame(1_000, { meta: true }));
		client.optOut();
		expect(native.calls.at(-1)).toEqual(["stop"]);
		expect(client.isSessionReplayActive()).toBe(false);
		await background(appState);
		await client.flush();
		expect(deployment.snapshots).toEqual([]);
	});

	it("passes the screen's name to the module, and pauses on a blocklisted screen", async () => {
		const deployment = recording({ urlBlocklist: [{ url: "/checkout", matching: "regex" }] });
		const { native, appState, client } = await setup(deployment);
		client.screen("/home");
		expect(native.calls).toContainEqual(["setScreenName", "/home"]);
		client.screen("/checkout");
		native.emit(fakeFrame(1_000, { meta: true, href: "/checkout" }));
		await background(appState);
		await client.flush();
		expect(deployment.snapshots).toEqual([]);
		client.screen("/home");
		// Back from the blocklisted screen, the next frame opens with a meta record again.
		expect(native.calls.at(-1)).toEqual(["newSession"]);
		native.emit(fakeFrame(2_000, { meta: true, href: "/home" }));
		await background(appState);
		await vi.waitFor(() => expect(deployment.snapshots).toHaveLength(1));
	});

	it("opens the next session in the module when the session changes", async () => {
		const deployment = recording();
		const { native, appState, client } = await setup(deployment);
		native.emit(fakeFrame(1_000, { meta: true }));
		const first = client.sessionId;
		client.reset();
		const before = native.calls.length;
		// What the module took before it heard of the new session has no meta record: dropped.
		native.emit(fakeFrame(2_000));
		expect(native.calls.slice(before)).toContainEqual(["newSession"]);
		native.emit(fakeFrame(3_000, { meta: true }));
		await background(appState);
		await vi.waitFor(() => expect(deployment.snapshots).toHaveLength(2));
		// Independent uploads can finish in either order. Each session must
		// contain only its own opening frame, never the frame between sessions.
		expect(client.sessionId).not.toBe(first);
		const frames = new Map(
			deployment.snapshots.map(({ properties }) => [
				properties.$session_id,
				properties.$snapshot_data,
			]),
		);
		expect(frames.get(first)).toEqual(fakeFrame(1_000, { meta: true }));
		expect(frames.get(client.sessionId)).toEqual(fakeFrame(3_000, { meta: true }));
	});

	it("holds a recording until it passes the project's minimum duration", async () => {
		const deployment = recording({ minimumDurationMilliseconds: 60_000 });
		const { native, appState, client } = await setup(deployment);
		const now = Date.now();
		native.emit(fakeFrame(now, { meta: true }));
		await background(appState);
		await client.flush();
		expect(deployment.snapshots).toEqual([]);
		native.emit(fakeFrame(now + 61_000));
		await background(appState);
		await vi.waitFor(() => expect(deployment.snapshots).toHaveLength(1));
		expect(deployment.snapshots[0]?.properties.$snapshot_data).toHaveLength(3);
	});

	it("stops and starts again as the app says", async () => {
		const { native, client } = await setup(recording());
		client.stopSessionRecording();
		expect(native.calls.at(-1)).toEqual(["stop"]);
		expect(client.isSessionReplayActive()).toBe(false);
		client.startSessionRecording();
		expect(started(native)).toHaveLength(2);
	});

	it("tags each event with the recording's status", async () => {
		const deployment = recording();
		const { client } = await setup(deployment);
		client.capture("Tapped");
		await client.flush();
		const tapped = deployment.events.find((event) => event.event === "Tapped");
		expect(tapped?.properties.$recording_status).toBe("active");
	});
});

/** A project whose recording these trigger groups decide (remote config's version 2). */
const grouped = (...triggerGroups: Record<string, unknown>[]) =>
	recording({ endpoint: "/s/", version: 2, triggerGroups });

/** The checkout group: its screens, on iOS. */
const CHECKOUT = {
	id: "checkout",
	name: "Checkout on iOS",
	sampleRate: 1,
	conditions: {
		matchType: "all",
		urls: [{ url: "^/checkout", matching: "regex" }],
		// The fake device is an iPhone: an event's `$os_name` is the app's own.
		properties: [{ key: "$os_name", type: "event", operator: "exact", value: "iOS" }],
	},
};

describe("trigger groups", () => {
	it("records once a group's screen is named, its condition on the app answered by the app's own", async () => {
		const deployment = grouped(CHECKOUT);
		const { native, appState, client } = await setup(deployment);
		client.screen("/home");
		expect(started(native)).toHaveLength(1);
		native.emit(fakeFrame(1_000, { meta: true, href: "/home" }));
		await background(appState);
		await client.flush();
		// Held while no group has matched: the frames before a match go with it, as on a page.
		expect(deployment.snapshots).toEqual([]);
		client.screen("/checkout/pay");
		await vi.waitFor(() => expect(deployment.snapshots).toHaveLength(1));
		expect(deployment.snapshots[0]?.properties.$snapshot_data).toEqual(
			fakeFrame(1_000, { meta: true, href: "/home" }),
		);
	});

	it("matches a group's screen named before any event", async () => {
		const deployment = grouped(CHECKOUT);
		const { native, appState, client } = await setup(deployment);
		// What the client gave its flags at launch stands for the app until an event names it.
		client.screen("/checkout");
		native.emit(fakeFrame(1_000, { meta: true, href: "/checkout" }));
		await background(appState);
		await vi.waitFor(() => expect(deployment.snapshots).toHaveLength(1));
	});

	it("records nothing of a session the matched group's sample leaves out, or a group no condition matches", async () => {
		const sampledOut = grouped({ ...CHECKOUT, sampleRate: 0 });
		const out = await setup(sampledOut);
		out.client.screen("/checkout");
		out.native.emit(fakeFrame(1_000, { meta: true, href: "/checkout" }));
		await background(out.appState);
		await out.client.flush();
		expect(sampledOut.snapshots).toEqual([]);

		const android = grouped({
			...CHECKOUT,
			conditions: {
				...CHECKOUT.conditions,
				properties: [{ key: "$os_name", type: "event", operator: "exact", value: "Android" }],
			},
		});
		const other = await setup(android);
		other.client.screen("/checkout");
		other.native.emit(fakeFrame(1_000, { meta: true, href: "/checkout" }));
		await background(other.appState);
		await other.client.flush();
		expect(android.snapshots).toEqual([]);
	});

	it("records on a group's event, as its conditions on the event and the person say", async () => {
		const deployment = grouped({
			id: "pro-buyers",
			name: "Pro purchases by staff",
			sampleRate: 1,
			conditions: {
				matchType: "all",
				events: [
					{
						name: "purchase",
						properties: [{ key: "plan", type: "event", operator: "exact", value: "pro" }],
					},
				],
				properties: [
					{ key: "email", type: "person", operator: "icontains", value: "@example.com" },
				],
			},
		});
		const { native, appState, client } = await setup(deployment);
		native.emit(fakeFrame(1_000, { meta: true }));
		client.capture("purchase", { plan: "pro" });
		await background(appState);
		await client.flush();
		// Not yet anyone at example.com.
		expect(deployment.snapshots).toEqual([]);
		await client.identify("ada", { email: "ada@example.com" });
		client.capture("purchase", { plan: "free" });
		await background(appState);
		await client.flush();
		expect(deployment.snapshots).toEqual([]);
		client.capture("purchase", { plan: "pro" });
		await vi.waitFor(() => expect(deployment.snapshots).toHaveLength(1));
	});

	it("records where a group's linked flag is on", async () => {
		const deployment = grouped({
			id: "flagged",
			name: "Beta testers",
			sampleRate: 1,
			conditions: { matchType: "all", flag: "beta" },
		});
		deployment.state.flags.beta = { value: true };
		const { native, appState } = await setup(deployment);
		native.emit(fakeFrame(1_000, { meta: true }));
		await background(appState);
		await vi.waitFor(() => expect(deployment.snapshots).toHaveLength(1));
	});
});

describe("recorderOf", () => {
	const scope = (module: unknown) => ({ expo: { modules: { PloventReplay: module } } });

	it("records with the package's JavaScript and its native module, where both speak this client's protocol", () => {
		const native = fakeReplayModule();
		expect(replayPackage.protocol).toBe(RECORDER_PROTOCOL);
		expect(recorderOf(replayPackage, scope(native))).toBeTypeOf("function");
		// The native module's own protocol, which the package's JavaScript checks.
		expect(
			recorderOf(replayPackage, scope({ ...native, protocol: replayPackage.REPLAY_PROTOCOL + 1 })),
		).toBeUndefined();
		expect(recorderOf(replayPackage, { expo: { modules: {} } })).toBeUndefined();
		expect(recorderOf(replayPackage, undefined)).toBeUndefined();
	});

	it("records nothing without the package's JavaScript, or with one that speaks another protocol", () => {
		const native = fakeReplayModule();
		expect(recorderOf(undefined, scope(native))).toBeUndefined();
		expect(
			recorderOf({ ...replayPackage, protocol: RECORDER_PROTOCOL + 1 }, scope(native)),
		).toBeUndefined();
		expect(
			recorderOf(
				{
					protocol: RECORDER_PROTOCOL,
					recorderFor: () => {
						throw new Error("broken");
					},
				},
				scope(native),
			),
		).toBeUndefined();
	});
});
