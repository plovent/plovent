// The flags object's documents held to what one row of a Durable Object
// holds (`SQL_LIMITS.rowBytes`), each checked before it is written, its room
// (`ROW_ROOM`) kept: where a write would pass it, `limit_exceeded`, naming
// the document's largest field and both sizes, and nothing written. Held to
// one set of cases twice: the project's FlagsDO, on Durable Object SQLite in
// workerd, and the in-memory store the API's own tests stand on. In the
// object, the row kept at the edge is read back and weighed, so a check
// that left a column out of its count would show.

import { runInDurableObject } from "cloudflare:test";
import { env } from "cloudflare:workers";
import {
	type CohortFilters,
	type FlagStore,
	MemoryFlagStore,
	objectFlagStore,
	type Refusal,
} from "@plovent/flags";
import { rowBytes, SQL_LIMITS } from "@plovent/schema";
import { describe, expect, it } from "vitest";

let projects = 0;

/** A store, and in the object, a row of its tables as kept. */
interface Opened {
	store: FlagStore;
	stored?: (query: string, ...bindings: SqlStorageValue[]) => Promise<SqlStorageValue[]>;
}

const stores: [string, () => Opened][] = [
	[
		"FlagsDO",
		() => {
			const name = `rows${++projects}x${Math.random()}`;
			const stub = env.FLAGS.getByName(`flags:${name}`);
			return {
				store: objectFlagStore(env.FLAGS, name),
				stored: (query, ...bindings) =>
					runInDurableObject(stub, (_object, state) =>
						Object.values(state.storage.sql.exec(query, ...bindings).one()),
					),
			};
		},
	],
	["MemoryFlagStore", () => ({ store: new MemoryFlagStore() })],
];

/** The room a row keeps beside what it is checked with (`ROW_ROOM`). */
const ROOM = 16_000;

/**
 * How far the row kept at the edge is from the limit less its room, as
 * SQLite would record it: 0 where the check counted every column as it is
 * kept. Null in memory, where there is no row.
 */
async function besideTheRoom(opened: Opened, query: string, ...bindings: SqlStorageValue[]) {
	if (!opened.stored) return null;
	return rowBytes(...(await opened.stored(query, ...bindings))) - (SQL_LIMITS.rowBytes - ROOM);
}

/** A refusal's one problem, as a flags write refuses. */
function problemOf(written: unknown): { code: string; detail: string; attr: string } | null {
	if (typeof written !== "object" || written === null || !("refused" in written)) return null;
	const refused = (written as { refused: Refusal | { status: 400; detail: string; attr: string } })
		.refused;
	if ("problems" in refused) return refused.problems[0] ?? null;
	return refused.status === 400 ? { code: "limit_exceeded", ...refused } : null;
}

/** What a refusal says the row would hold. */
const heldIn = (detail: string) => Number(/this one would hold (\d+),/.exec(detail)?.[1]);

/**
 * A write at the edge of what one row holds: `write(n)` writes a field of
 * `n` one-byte characters, and `from` of them is past the edge. The edge is
 * where the refusal's own count says: `n` that makes the row the limit is
 * kept, and one more is refused, saying it would hold one byte over. Each
 * refused write leaves nothing behind, so the last, kept, is the only one.
 */
async function atTheEdge<T>(
	write: (n: number) => Promise<T>,
	from = 2_100_000,
): Promise<{ kept: T; refused: { code: string; detail: string; attr: string }; n: number }> {
	const past = problemOf(await write(from));
	if (!past) throw new Error(`${from} characters were not refused`);
	const n = from - (heldIn(past.detail) - SQL_LIMITS.rowBytes);
	const refused = problemOf(await write(n + 1));
	if (!refused) throw new Error(`${n + 1} characters were not refused`);
	expect(heldIn(refused.detail)).toBe(SQL_LIMITS.rowBytes + 1);
	const kept = await write(n);
	expect(problemOf(kept)).toBeNull();
	return { kept, refused, n };
}

const said = (what: string, field: string) =>
	new RegExp(
		`^${what} holds at most 2000000 bytes, what one row of its Durable Object holds; this one would hold 2000001, \\d+ of them in \`${field}\`\\.$`,
	);

const valued = (value: string) => ({
	version: 2,
	return_type: "boolean",
	default_value: false,
	rules: [
		{
			rule_type: "targeted_release",
			targeting: { properties: [{ type: "person", key: "email", value }] },
			value: true,
		},
	],
});

const cohortOf = (value: string): CohortFilters => ({
	properties: { type: "AND", values: [{ type: "person", key: "email", value }] },
});

describe.each(stores)("%s", (name, open) => {
	/** In the object, what `besideTheRoom` finds; in memory, null. */
	const inTheObject = (bytes: number) => (name === "FlagsDO" ? bytes : null);

	it("keeps a flag up to what one row holds, and refuses one byte more", async () => {
		const opened = open();
		const { store } = opened;
		let keys = 0;
		const { refused } = await atTheEdge((n) =>
			store.create(`big-${++keys}`, { filters: valued("x".repeat(n)) }, "admin", 100),
		);
		expect(refused).toMatchObject({ code: "limit_exceeded", attr: "filters" });
		expect(refused.detail).toMatch(said("A flag", "filters"));
		// The kept one is the only one; an update past the row is refused, and changes nothing.
		const flags = (await store.list()).flags;
		expect(flags).toHaveLength(1);
		const key = flags[0]?.key as string;
		expect(
			problemOf(await store.update(key, { filters: valued("y".repeat(2_000_000)) }, 200)),
		).toMatchObject({ code: "limit_exceeded", attr: "filters" });
		// So is one that sends no filters, its row grown by its name alone.
		expect(problemOf(await store.update(key, { name: "Named" }, 300))).toMatchObject({
			code: "limit_exceeded",
			attr: "filters",
		});
		expect((await store.get(key))?.version).toBe(1);
		// Its maker's name is in its room: "admin", five bytes.
		expect(await besideTheRoom(opened, "SELECT * FROM flags WHERE key = ?", key)).toBe(
			inTheObject(5),
		);
	});

	it("keeps a cohort up to what one row holds, and refuses one byte more", async () => {
		const opened = open();
		const { store } = opened;
		const { refused } = await atTheEdge((n) =>
			store.createCohort(
				{ name: "Big", description: "d".repeat(20_000), filters: cohortOf("x".repeat(n)) },
				"admin",
				100,
			),
		);
		expect(refused).toMatchObject({ code: "limit_exceeded", attr: "filters" });
		expect(refused.detail).toMatch(said("A cohort", "filters"));
		expect((await store.list()).cohorts).toHaveLength(1);
		// Its maker's five bytes are in its room, and its count, unset, is eight less than a number.
		expect(await besideTheRoom(opened, "SELECT * FROM cohorts")).toBe(inTheObject(5 - 8));
	});

	it("checks a survey's whole, merged from many writes, before each", async () => {
		const opened = open();
		const { store } = opened;
		const made = await store.createSurvey(
			{ name: "Feedback", type: "popover", questions: [{ type: "open", question: "Why?" }] },
			"admin",
			100,
		);
		if (!("survey" in made)) throw new Error(JSON.stringify(made.refused));
		const id = made.survey.id;
		// A million bytes in one field, then the rest of the row in another.
		const first = await store.updateSurvey(
			id,
			{ description: "d".repeat(1_000_000) },
			"admin",
			200,
		);
		expect(problemOf(first)).toBeNull();
		const { refused, n } = await atTheEdge(
			(n) =>
				store.updateSurvey(
					id,
					{ questions: [{ type: "open", question: "q".repeat(n) }] },
					"admin",
					300,
				),
			1_100_000,
		);
		expect(n).toBeGreaterThan(900_000);
		expect(refused).toMatchObject({ code: "limit_exceeded", attr: "description" });
		expect(refused.detail).toMatch(said("A survey", "description"));
		const kept = await store.getSurvey(id);
		expect(kept?.description).toHaveLength(1_000_000);
		expect(JSON.stringify(kept?.questions)).toContain("q".repeat(n));
		expect(await besideTheRoom(opened, "SELECT * FROM surveys WHERE id = ?", id)).toBe(
			inTheObject(0),
		);
	});

	it("keeps an early access feature up to what one row holds, and refuses one byte more", async () => {
		const opened = open();
		const { store } = opened;
		const { refused } = await atTheEdge((n) =>
			store.createFeature({ name: "Big", description: "x".repeat(n), stage: "beta" }, "admin", 100),
		);
		expect(refused).toMatchObject({ code: "limit_exceeded", attr: "description" });
		expect(refused.detail).toMatch(said("An early access feature", "description"));
		expect(await store.listFeatures()).toHaveLength(1);
		// Checked with no flag, then given the flag it made: `1`, three bytes shorter than `null`.
		expect(await besideTheRoom(opened, "SELECT * FROM early_access_features")).toBe(
			inTheObject(-3),
		);
	});

	it("checks the project's settings, merged from many writes, before each", async () => {
		const opened = open();
		const { store } = opened;
		await store.changeProjectSettings({ test_account_filters: ["a".repeat(1_100_000)] }, 100);
		const { refused, n } = await atTheEdge(
			(n) => store.changeProjectSettings({ path_cleaning_filters: ["p".repeat(n)] }, 200),
			1_000_000,
		);
		expect(n).toBeGreaterThan(800_000);
		expect(refused).toMatchObject({ code: "limit_exceeded", attr: "test_account_filters" });
		expect(refused.detail).toMatch(said("The project's settings", "test_account_filters"));
		const settings = await store.projectSettings();
		expect(Object.keys(settings).sort()).toEqual(["path_cleaning_filters", "test_account_filters"]);
		// At the edge, the row keeps its room: 16,000 bytes for what the object adds after.
		expect(rowBytes(1, JSON.stringify(settings), 200)).toBe(SQL_LIMITS.rowBytes - 16_000);
		expect(JSON.stringify(settings.path_cleaning_filters)).toHaveLength(n + 4);
		expect(await besideTheRoom(opened, "SELECT * FROM project_settings")).toBe(inTheObject(0));
	});

	it("checks an experiment's whole, merged from many writes, before its flag is written", async () => {
		const opened = open();
		const { store } = opened;
		const made = await store.experiments({
			op: "create",
			fields: { name: "Checkout", feature_flag_key: "checkout" },
			by: "admin",
			now: 1000,
		});
		if (!("read" in made)) throw new Error(JSON.stringify(made.refused));
		const id = made.read.experiment.id;
		const described = await store.experiments({
			op: "update",
			id,
			fields: { description: "d".repeat(1_000_000) },
			now: 2000,
		});
		expect(problemOf(described)).toBeNull();
		const { refused, n } = await atTheEdge(
			(n) =>
				store.experiments({
					op: "update",
					id,
					fields: { stats: { note: "s".repeat(n) } },
					now: 3000,
				}),
			1_100_000,
		);
		expect(n).toBeGreaterThan(900_000);
		expect(refused).toMatchObject({ code: "limit_exceeded", attr: "description" });
		expect(refused.detail).toMatch(said("An experiment", "description"));
		expect(await besideTheRoom(opened, "SELECT * FROM experiments WHERE id = ?", id)).toBe(
			inTheObject(0),
		);
		// A new experiment past the row is refused with its flag: neither is kept.
		const flags = (await store.list()).flags.length;
		const big = await store.experiments({
			op: "create",
			fields: { name: "Big", feature_flag_key: "big", description: "b".repeat(2_000_000) },
			by: "admin",
			now: 4000,
		});
		expect(problemOf(big)).toMatchObject({ code: "limit_exceeded", attr: "description" });
		expect((await store.list()).flags).toHaveLength(flags);
		expect(await store.get("big")).toBeNull();
	});

	it("keeps an evaluation's document up to what one row holds, and refuses one byte more", async () => {
		const opened = open();
		const { store } = opened;
		let ids = 0;
		const { refused } = await atTheEdge((n) =>
			store.putEvaluationDoc("evaluation", {
				id: `e${++ids}`,
				updated_at: 100,
				prompt: "p".repeat(n),
			}),
		);
		expect(refused).toMatchObject({ code: "limit_exceeded", attr: "prompt" });
		expect(refused.detail).toMatch(said("An evaluation", "prompt"));
		expect(await store.evaluationDocs("evaluation")).toHaveLength(1);
		expect(await besideTheRoom(opened, "SELECT * FROM evaluation_docs")).toBe(inTheObject(0));
	});
});
