/**
 * Live alerts in the project's library object, in workerd (API.md §5.29,
 * "Live alerts"): a stored batch's matches counted and judged over the
 * object's own SQL as Workers RPC hands them, each event once however often
 * its batch comes, the notice handed back to send; and the object's alarm
 * sending to the destinations' queue what the Worker did not say it sent,
 * and nothing it did.
 */

import { runDurableObjectAlarm, runInDurableObject } from "cloudflare:test";
import { env } from "cloudflare:workers";
import { describe, expect, it, vi } from "vitest";
import type { LiveLibraryDO } from "./worker.ts";

const PROJECT = "test";
const COMPILED = { events: [{ id: "checkout", type: "events" }], bytecode: ["_H", 1, 29] };

const countAlert = (now: number) => ({
	by: "tok_1",
	now,
	name: "Checkouts",
	enabled: true,
	event: "checkout",
	filters: { properties: [] },
	compiled: COMPILED,
	condition: { kind: "count" as const, window_minutes: 5, above: 2, of: "events" as const },
	skip_weekend: false,
	schedule_restriction: null,
	snoozed_until: null,
	notify_resolve: true,
	renotify_minutes: 60,
});

const batch = (alertId: string, at: number, uuids: string[]) => [
	{
		alert_id: alertId,
		events: uuids.map((uuid) => ({ uuid, at, visitor: null, value: null })),
		more: 0,
	},
];

type Called =
	| "createLiveAlert"
	| "observeLive"
	| "liveReading"
	| "liveNoticesSent"
	| "queuedNotices";

/**
 * The object's stub, and its calls as the object types them: Workers RPC's
 * own types read its JSON-shaped answers as `never`.
 */
function libraryOf(name: string) {
	const stub = env.LIVE_LIBRARY.getByName(name);
	const calls = stub as unknown as {
		[K in Called]: (
			...args: Parameters<LiveLibraryDO[K]>
		) => Promise<Awaited<ReturnType<LiveLibraryDO[K]>>>;
	};
	return { stub, calls };
}

describe("a project's live alerts in its library object", () => {
	it("count each stored event once, fire at the threshold, and leave a notice said sent alone", async () => {
		const { stub, calls: library } = libraryOf(`library:${PROJECT}`);
		const at = Date.now();
		const made = await library.createLiveAlert(PROJECT, countAlert(at - 1_000));
		if (!("alert" in made)) throw new Error(JSON.stringify(made));
		const id = made.alert.alert.id;
		const notices = await library.observeLive(PROJECT, batch(id, at, ["a", "b"]), at);
		expect(notices.map((notice) => notice.event.event)).toEqual(["$live_alert_firing"]);
		// The queue's retry of the same batch counts nothing.
		expect(await library.observeLive(PROJECT, batch(id, at, ["a", "b"]), at)).toEqual([]);
		expect((await library.liveReading(PROJECT, id, at))?.buckets.map((b) => b.count)).toEqual([2]);
		await library.liveNoticesSent(
			PROJECT,
			notices.map((notice) => notice.id),
			at,
		);
		await runDurableObjectAlarm(stub);
		expect(await library.queuedNotices()).toEqual([]);
	});

	it("sends what the Worker did not say it sent through the alarm, once", async () => {
		const { stub, calls: library } = libraryOf(`library:${PROJECT}-alarm`);
		// Its minute's grace already past: the alarm, set for it, owes it at once.
		const at = Date.now() - 90_000;
		const made = await library.createLiveAlert(`${PROJECT}-alarm`, countAlert(at - 1_000));
		if (!("alert" in made)) throw new Error(JSON.stringify(made));
		const id = made.alert.alert.id;
		const [notice] = await library.observeLive(
			`${PROJECT}-alarm`,
			batch(id, at, ["c", "d", "e"]),
			at,
		);
		// The alarm runs as soon as it is set, or here.
		await runDurableObjectAlarm(stub);
		await vi.waitFor(async () => expect(await library.queuedNotices()).toHaveLength(1));
		expect(await library.queuedNotices()).toEqual([
			{ kind: "live_alert_notice", project: `${PROJECT}-alarm`, event: notice?.event },
		]);
		// Sent, it is the alert's record, and the alarm sends it no more.
		await runInDurableObject(stub, async (instance) => {
			await instance.alarm();
		});
		expect(await library.queuedNotices()).toHaveLength(1);
	});
});
