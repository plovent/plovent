import { describe, expect, it } from "vitest";
import {
	DEFINITIONS_STALE_MS,
	DEFINITIONS_TTL_MS,
	definitionsOf,
	keptDefinitionsOf,
} from "./definitions.ts";
import { indexNowKeyOf, localFeed, readLocalFeed } from "./local.ts";
import { MemoryFlagStore } from "./store.ts";

/** A store whose reads are counted, and held or refused where asked. */
function watched() {
	const store = new MemoryFlagStore();
	const list = store.list.bind(store);
	const state = { reads: 0, refuse: false, hold: null as Promise<void> | null };
	store.list = async () => {
		state.reads++;
		if (state.hold) await state.hold;
		if (state.refuse) throw new Error("Durable Object is overloaded");
		return list();
	};
	return { store, state };
}

let projects = 0;
const projectOf = () => `definitions-${++projects}`;

describe("a project's definitions kept in the isolate", () => {
	it("answer the lapsed copy while one caller reads anew, not every caller", async () => {
		const { store, state } = watched();
		const project = projectOf();
		const first = await definitionsOf(store, project, 0);
		let release = () => {};
		state.hold = new Promise((done) => {
			release = done;
		});
		const later = DEFINITIONS_TTL_MS + 1;
		const reading = definitionsOf(store, project, later);
		const others = await Promise.all(
			Array.from({ length: 50 }, () => definitionsOf(store, project, later)),
		);
		expect(others.every((one) => one === first)).toBe(true);
		release();
		expect((await reading).read_at).toBe(later);
		expect(state.reads).toBe(2);
	});

	it("answer the lapsed copy where the object can't be read, for a while", async () => {
		const { store, state } = watched();
		const project = projectOf();
		const first = await definitionsOf(store, project, 0);
		state.refuse = true;
		expect(await definitionsOf(store, project, DEFINITIONS_TTL_MS + 1)).toBe(first);
		await expect(
			definitionsOf(store, project, DEFINITIONS_TTL_MS + DEFINITIONS_STALE_MS),
		).rejects.toThrow("overloaded");
	});

	it("read anew where a read under way was abandoned", async () => {
		const { store, state } = watched();
		const project = projectOf();
		await definitionsOf(store, project, 0);
		state.hold = new Promise(() => {});
		void definitionsOf(store, project, DEFINITIONS_TTL_MS + 1);
		state.hold = null;
		const anew = await definitionsOf(store, project, DEFINITIONS_TTL_MS + 20_000);
		expect(anew.read_at).toBe(DEFINITIONS_TTL_MS + 20_000);
	});

	it("are answered without a read where the isolate holds them, fresh or lapsed but answerable", async () => {
		const { store, state } = watched();
		const project = projectOf();
		expect(keptDefinitionsOf(project, 0)).toBeUndefined();
		const first = await definitionsOf(store, project, 0);
		expect(keptDefinitionsOf(project, 1)).toBe(first);
		expect(keptDefinitionsOf(project, DEFINITIONS_TTL_MS + 1)).toBe(first);
		expect(keptDefinitionsOf(project, DEFINITIONS_TTL_MS + DEFINITIONS_STALE_MS)).toBeUndefined();
		expect(state.reads).toBe(1);
	});
});

describe("a project's live alerts in its definitions (API.md §5.29)", () => {
	it("are carried as the library object published them, and left out where there are none", async () => {
		const store = new MemoryFlagStore();
		expect((await definitionsOf(store, projectOf(), 0)).liveAlerts).toBeUndefined();
		const alert = {
			id: "01a0",
			event: "checkout",
			filters: { bytecode: ["_H", 1, 29] },
			visitors: false,
			property: null,
		};
		await store.putLiveAlerts?.([alert], 0);
		expect((await definitionsOf(store, projectOf(), 0)).liveAlerts).toEqual([alert]);
		await store.putLiveAlerts?.([], 1);
		expect((await definitionsOf(store, projectOf(), 1)).liveAlerts).toBeUndefined();
	});
});

describe("a project's IndexNow key", () => {
	it("is carried by the local flags feed while the project sets `indexnow`, and never while it is off", async () => {
		const project = {
			id: "p",
			timezone: "UTC",
			weekStart: "sunday" as const,
			consent: { required: false, unknown_country: true },
		};
		const KEY = "0123456789abcdef0123456789abcdef";
		const store = new MemoryFlagStore();
		await store.changeProjectSettings({ indexnow: true, indexnow_key: KEY }, 0);
		const on = await definitionsOf(store, projectOf(), 0);
		expect(on.indexNowKey).toBe(KEY);
		const feed = readLocalFeed(JSON.parse(JSON.stringify(localFeed(on, project))));
		expect(feed?.indexnow).toEqual({ key: KEY });
		expect(indexNowKeyOf(feed ?? undefined)).toBe(KEY);

		await store.changeProjectSettings({ indexnow: false }, 0);
		const off = await definitionsOf(store, projectOf(), 0);
		expect(off.indexNowKey).toBeUndefined();
		expect(localFeed(off, project).indexnow).toBeUndefined();
		// A key not of the deployment's making is none.
		await store.changeProjectSettings({ indexnow: true, indexnow_key: "../x" }, 0);
		expect((await definitionsOf(store, projectOf(), 0)).indexNowKey).toBeUndefined();
		expect(indexNowKeyOf({ indexnow: { key: "ABC" } })).toBeNull();
	});
});
