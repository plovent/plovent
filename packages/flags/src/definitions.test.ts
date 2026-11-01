import { describe, expect, it } from "vitest";
import { DEFINITIONS_STALE_MS, DEFINITIONS_TTL_MS, definitionsOf } from "./definitions.ts";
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
});
