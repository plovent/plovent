import { afterEach, describe, expect, it, vi } from "vitest";
import {
	DestinationsDO,
	DestinationsState,
	LOG_LIMITS,
	LOG_ROW_BYTES,
	type LogLimits,
	type LogRow,
	oldestLogs,
	RETENTION_MS,
	type Sql,
} from "./object.ts";
import { nodeSql } from "./sql.fixture.ts";
import { DEFAULT_WATCHER_CONFIG, WatcherState } from "./watcher.ts";

const NOW = Date.UTC(2026, 9, 2, 12, 30);

function tables(now = () => NOW) {
	return new DestinationsState(nodeSql(), now);
}

/** Tables whose logs are held to `limits`, on a database of their own or the one given. */
function held(limits: Partial<LogLimits>, sql = nodeSql()) {
	return {
		sql,
		state: new DestinationsState(sql, () => NOW, DEFAULT_WATCHER_CONFIG, limits),
	};
}

const line = (
	functionId: string,
	n: number,
	level: LogRow["level"] = "info",
	message = `line ${n}`,
): LogRow => ({ functionId, instanceId: `i${n}`, timestamp: NOW + n, level, message });

const wrote = (state: DestinationsState, logs: LogRow[]) =>
	state.report({ results: [], logs, metrics: [] });

/** A function's lines as kept, oldest first: each one's level and number. */
const kept = (state: DestinationsState, functionId: string) =>
	state
		.logs(functionId, { limit: 100_000, after: 0 })
		.map((entry) => `${entry.level.toLowerCase()} ${entry.instance_id}`)
		.toReversed();

const sizes = (state: DestinationsState) =>
	Object.fromEntries(
		state.sql
			.exec<{ function_id: string; routine: number; bytes: number }>(
				"SELECT function_id, routine, bytes FROM log_sizes",
			)
			.toArray()
			.map((row) => [row.function_id, { routine: row.routine, bytes: row.bytes }]),
	);

/** The bytes kept of each function that has any. */
const bytes = (state: DestinationsState) =>
	Object.fromEntries(
		Object.entries(sizes(state))
			.filter(([, size]) => size.bytes > 0)
			.map(([id, size]) => [id, size.bytes]),
	);

/** The bytes each function's lines take, read from the lines. */
const actual = (sql: Sql) =>
	Object.fromEntries(
		sql
			.exec<{ function_id: string; bytes: number }>(
				`SELECT function_id, SUM(length(CAST(message AS BLOB)) + ${LOG_ROW_BYTES}) AS bytes
				 FROM logs GROUP BY function_id`,
			)
			.toArray()
			.map((row) => [row.function_id, row.bytes]),
	);

/** Lines written as a version that keeps no sizes writes them: into the table and nowhere else. */
function wroteUncounted(sql: Sql, logs: LogRow[]) {
	for (const log of logs)
		sql.exec(
			"INSERT INTO logs (function_id, instance_id, timestamp, level, message) VALUES (?, ?, ?, ?, ?)",
			log.functionId,
			log.instanceId,
			log.timestamp,
			log.level,
			log.message,
		);
}

/** A database as an object made before the logs were held left it: its lines, and nothing counted. */
function before(logs: LogRow[]) {
	const { sql } = tables();
	wroteUncounted(sql, logs);
	return sql as ReturnType<typeof nodeSql>;
}

/** Where the count of the table's lines is. */
const count = (sql: Sql) =>
	sql
		.exec<{ through: number; upto: number; last: number }>(
			"SELECT through, upto, last FROM log_count",
		)
		.toArray()[0];

/** A metric of an hour past its 90 days, and whether it is still kept. */
const OLD_HOUR = NOW - RETENTION_MS - 2 * 3_600_000;
const oldMetric = (state: DestinationsState) =>
	state.report({
		results: [],
		logs: [],
		metrics: [
			{ functionId: "f", kind: "success", name: "succeeded", count: 1, timestamp: OLD_HOUR },
		],
	});
const oldMetrics = (sql: Sql) =>
	sql
		.exec<{ n: number }>("SELECT COUNT(*) AS n FROM metrics WHERE hour < ?", NOW - RETENTION_MS)
		.toArray()[0]?.n;

/** Savepoints for the object's `transactionSync`, which `node:sqlite` has none of. */
const transact =
	(sql: Sql) =>
	<T>(write: () => T): T => {
		sql.exec("SAVEPOINT whole");
		try {
			const done = write();
			sql.exec("RELEASE whole");
			return done;
		} catch (error) {
			sql.exec("ROLLBACK TO whole");
			sql.exec("RELEASE whole");
			throw error;
		}
	};

/** The object itself over `node:sqlite`, its logs held to `limits`, and the alarm it has set. */
function object(limits: Partial<LogLimits>, sql = nodeSql()) {
	const set: { at: number | null } = { at: null };
	const ctx = {
		storage: {
			sql,
			transactionSync: transact(sql),
			getAlarm: async () => set.at,
			setAlarm: async (at: number) => {
				set.at = at;
			},
		},
	};
	const made = new DestinationsDO(ctx as never, {} as never);
	// Its own tables, with limits a test can reach.
	const state = new DestinationsState(sql, Date.now, DEFAULT_WATCHER_CONFIG, limits);
	(made as unknown as { state: DestinationsState }).state = state;
	return { sql, object: made, state, set };
}

describe("the destinations object", () => {
	it("counts each mask for its window from its first count", () => {
		const state = tables();
		const mask = { functionId: "f", hash: "h", ttl: 60, increment: 2 };
		expect(state.admit({ states: [], masks: [mask] }, NOW).counts).toEqual([2]);
		expect(
			state.admit({ states: [], masks: [mask, { ...mask, hash: "other" }] }, NOW + 1000).counts,
		).toEqual([4, 2]);
		// The window does not slide: it ends 60 s after the first count.
		expect(state.admit({ states: [], masks: [mask] }, NOW + 60_000).counts).toEqual([2]);
	});

	it("counts a mask's invocation once, and answers it the same when its batch is delivered again", () => {
		const state = tables();
		const mask = { functionId: "f", hash: "h", ttl: 60, increment: 2, threshold: null };
		const first = { ...mask, invocations: ["a", "b"] };
		expect(state.admit({ states: [], masks: [first] }, NOW)).toMatchObject({
			counts: [2],
			allowed: [[true, false]],
		});
		// Delivered again, one more with them: the two counted are answered as they were.
		const again = { ...mask, increment: 3, invocations: ["a", "b", "c"] };
		expect(state.admit({ states: [], masks: [again] }, NOW + 1000)).toMatchObject({
			counts: [3],
			allowed: [[true, false, false]],
		});
		// With a threshold, as many of a batch as cross it, its first ones: the same again.
		const every = { functionId: "g", hash: "h", ttl: 60, increment: 5, threshold: 2 };
		const batch = { ...every, invocations: ["a", "b", "c", "d", "e"] };
		expect(state.admit({ states: [], masks: [batch] }, NOW).allowed).toEqual([
			[true, true, true, false, false],
		]);
		expect(state.admit({ states: [], masks: [batch] }, NOW + 1000)).toMatchObject({
			counts: [5],
			allowed: [[true, true, true, false, false]],
		});
		// Past its window a counter starts again, and what it answered is forgotten with it.
		expect(
			state.admit(
				{ states: [], masks: [{ ...first, increment: 1, invocations: ["b"] }] },
				NOW + 60_000,
			),
		).toMatchObject({ counts: [1], allowed: [[true]] });
		// A mask that names no invocations is counted as it always was.
		expect(state.admit({ states: [], masks: [{ ...mask, hash: "plain" }] }, NOW)).toMatchObject({
			counts: [2],
			allowed: [[]],
		});
	});

	it("reads states as effective, healthy where nothing is kept", () => {
		const state = tables();
		state.setStatus("forced", WatcherState.forcefully_disabled);
		expect(state.admit({ states: ["forced", "new"], masks: [] }, NOW).states).toEqual({
			forced: { state: WatcherState.disabled, tokens: 10_000 },
			new: { state: WatcherState.healthy, tokens: 10_000 },
		});
		// The status endpoint shows what was set.
		expect(state.statuses(["forced"]).forced?.state).toBe(WatcherState.forcefully_disabled);
	});

	it("spends runs' costs and moves states", () => {
		const state = tables();
		const slow = {
			functionId: "f",
			finished: true,
			timings: [{ kind: "hog" as const, duration_ms: 1000 }],
		};
		expect(
			state.report({ results: Array.from({ length: 10 }, () => slow), logs: [], metrics: [] }),
		).toEqual([]);
		expect(state.statuses(["f"]).f).toEqual({ state: WatcherState.healthy, tokens: 8100 });
		expect(
			state.report({ results: Array.from({ length: 10 }, () => slow), logs: [], metrics: [] }),
		).toEqual([{ id: "f", state: WatcherState.degraded, previousState: WatcherState.healthy }]);
	});

	it("keeps logs, newest first, filtered as PostHog filters them", () => {
		const state = tables();
		const log = (
			timestamp: number,
			level: "debug" | "info" | "warn" | "error",
			message: string,
			instanceId = "i1",
		) => ({
			functionId: "f",
			instanceId,
			timestamp,
			level,
			message,
		});
		state.report({
			results: [],
			logs: [
				log(NOW - 3000, "info", "Executing function"),
				log(NOW - 2000, "warn", "Fetch failed: 500 Server error", "i2"),
				log(NOW - 1000, "debug", "Function completed in 12ms."),
				log(NOW - 1000, "error", "Same millisecond, logged after"),
				{ ...log(NOW, "info", "another function's"), functionId: "g" },
			],
			metrics: [],
		});
		const all = state.logs("f", { limit: 50, after: NOW - 7 * 86_400_000 });
		expect(all.map((entry) => entry.message)).toEqual([
			"Same millisecond, logged after",
			"Function completed in 12ms.",
			"Fetch failed: 500 Server error",
			"Executing function",
		]);
		expect(all[0]).toEqual({
			log_source_id: "f",
			instance_id: "i1",
			timestamp: new Date(NOW - 1000).toISOString(),
			level: "ERROR",
			message: "Same millisecond, logged after",
		});
		const after = NOW - 7 * 86_400_000;
		expect(
			state.logs("f", { limit: 50, after, levels: ["warn", "ERROR"] }).map((e) => e.level),
		).toEqual(["ERROR", "WARN"]);
		expect(
			state.logs("f", { limit: 50, after, search: "FETCH" }).map((e) => e.instance_id),
		).toEqual(["i2"]);
		expect(state.logs("f", { limit: 50, after, instanceId: "i2" })).toHaveLength(1);
		expect(state.logs("f", { limit: 2, after })).toHaveLength(2);
		expect(state.logs("f", { limit: 50, after: NOW - 2000 })).toHaveLength(2);
		expect(state.logs("f", { limit: 50, after, before: NOW - 2000 })).toHaveLength(1);
	});

	it("adds metrics up by hour, broken down by kind or by name", () => {
		const state = tables();
		const hour = Math.floor(NOW / 3_600_000) * 3_600_000;
		state.report({
			results: [],
			logs: [],
			metrics: [
				{ functionId: "f", kind: "success", name: "succeeded", count: 2, timestamp: NOW },
				{ functionId: "f", kind: "success", name: "succeeded", count: 1, timestamp: NOW + 60_000 },
				{ functionId: "f", kind: "failure", name: "failed", count: 1, timestamp: NOW - 3_600_000 },
				{ functionId: "f", kind: "other", name: "filtered", count: 0, timestamp: NOW },
				{ functionId: "g", kind: "success", name: "succeeded", count: 9, timestamp: NOW },
			],
		});
		expect(state.metrics("f", { breakdownBy: "kind" })).toEqual([
			{ hour: hour - 3_600_000, breakdown: "failure", count: 1 },
			{ hour, breakdown: "success", count: 3 },
		]);
		expect(state.metrics("f", { breakdownBy: "name", kinds: ["success"] })).toEqual([
			{ hour, breakdown: "succeeded", count: 3 },
		]);
		expect(state.metrics("f", { breakdownBy: "kind", after: NOW })).toEqual([
			{ hour, breakdown: "success", count: 3 },
		]);
	});

	it("drops logs and metrics after 90 days, and masks past their window", () => {
		let now = NOW;
		const state = tables(() => now);
		state.report({
			results: [],
			logs: [{ functionId: "f", instanceId: "i", timestamp: NOW, level: "info", message: "old" }],
			metrics: [{ functionId: "f", kind: "success", name: "succeeded", count: 1, timestamp: NOW }],
		});
		state.admit(
			{ states: [], masks: [{ functionId: "f", hash: "h", ttl: 60, increment: 1 }] },
			NOW,
		);
		now = NOW + RETENTION_MS + 3_600_000;
		state.prune(now);
		expect(state.logs("f", { limit: 50, after: 0 })).toEqual([]);
		expect(state.metrics("f", { breakdownBy: "kind" })).toEqual([]);
		expect(
			state.admit(
				{ states: [], masks: [{ functionId: "f", hash: "h", ttl: 60, increment: 1 }] },
				now,
			).counts,
		).toEqual([1]);
	});

	it("keeps a function's newest routine lines, and every warning and error, whatever it logs", () => {
		const { sql, state } = held({ routine: 5, slack: 2, chunk: 3 });
		// A run a report: an info line each, and a warning or an error now and then.
		for (let n = 0; n < 40; n++) {
			wrote(state, [
				line("f", n),
				...(n % 10 === 3 ? [line("f", n, "warn")] : []),
				...(n % 10 === 7 ? [line("f", n, "error")] : []),
			]);
			state.report({
				results: [],
				logs: [],
				metrics: [
					{ functionId: "f", kind: "success", name: "succeeded", count: 1, timestamp: NOW },
				],
			});
		}
		// Five to seven of its routine lines, its newest; all eight of the others, from its first run on.
		const lines = kept(state, "f");
		const routine = lines.filter((one) => one.startsWith("info"));
		expect(routine.length).toBeGreaterThanOrEqual(5);
		expect(routine.length).toBeLessThanOrEqual(7);
		expect(routine.at(-1)).toBe("info i39");
		expect(routine[0]).toBe(`info i${40 - routine.length}`);
		expect(lines.filter((one) => !one.startsWith("info"))).toEqual([
			"warn i3",
			"error i7",
			"warn i13",
			"error i17",
			"warn i23",
			"error i27",
			"warn i33",
			"error i37",
		]);
		// Another function's lines are its own to keep; and debug lines are routine as info ones are.
		wrote(
			state,
			Array.from({ length: 9 }, (_, n) => line("g", n, n % 2 === 0 ? "debug" : "info")),
		);
		expect(kept(state, "g")).toEqual(["debug i4", "info i5", "debug i6", "info i7", "debug i8"]);
		expect(kept(state, "f")).toEqual(lines);
		// What is kept of each one's bytes is what its lines take, and nothing is left to an alarm.
		expect(bytes(state)).toEqual(actual(sql));
		expect(state.logsBehind()).toBe(false);
		// The hours' counts are of every run, whatever is kept of its lines.
		expect(state.metrics("f", { breakdownBy: "name" })).toMatchObject([
			{ breakdown: "succeeded", count: 40 },
		]);
	});

	it("cuts a function's routine lines by counting them, never on a number it kept", () => {
		const { sql, state } = held({ routine: 10, slack: 2, chunk: 4 });
		wrote(
			state,
			Array.from({ length: 12 }, (_, n) => line("f", n)),
		);
		expect(kept(state, "f")).toHaveLength(10);
		// Six of them deleted by a version that keeps no sizes, as its own prune would: four are left.
		sql.exec(
			"DELETE FROM logs WHERE rowid IN (SELECT rowid FROM logs WHERE function_id = 'f' ORDER BY timestamp LIMIT 6)",
		);
		// Three more, a report each: seven of the ten it may keep, and none of them cut.
		for (let n = 12; n < 15; n++) wrote(state, [line("f", n)]);
		expect(kept(state, "f")).toEqual([
			"info i8",
			"info i9",
			"info i10",
			"info i11",
			"info i12",
			"info i13",
			"info i14",
		]);
		expect(state.prune(NOW)).toBe(true);
		expect(kept(state, "f")).toHaveLength(7);
	});

	it("holds the table to its bytes: the function that holds the most gives up its oldest, routine lines first", () => {
		const text = "x".repeat(800);
		const row = 800 + LOG_ROW_BYTES;
		// Room for twenty such lines; cut back to nineteen once past it.
		const { sql, state } = held({ bytes: 20 * row, chunk: 2, routine: 1_000 });
		wrote(state, [line("quiet", 0, "error", text), line("quiet", 1, "info", text)]);
		// A function that fails on every run, at length: two routine lines among its errors.
		wrote(state, [line("loud", 0, "info", text), line("loud", 1, "debug", text)]);
		for (let n = 2; n < 60; n++) wrote(state, [line("loud", n, "error", text)]);
		const all = bytes(state);
		expect((all.quiet ?? 0) + (all.loud ?? 0)).toBeLessThanOrEqual(20 * row);
		// The other function keeps everything: what the loud one logs costs it its own history alone.
		expect(kept(state, "quiet")).toEqual(["error i0", "info i1"]);
		// Its routine lines went first, then its oldest errors: its newest are kept.
		const loud = kept(state, "loud");
		expect(loud.every((one) => one.startsWith("error"))).toBe(true);
		expect(loud.at(-1)).toBe("error i59");
		expect(loud.length).toBeGreaterThanOrEqual(16);
		expect(loud.length).toBeLessThanOrEqual(18);
		expect(loud[0]).toBe(`error i${60 - loud.length}`);
		expect(all).toEqual({ quiet: 2 * row, loud: loud.length * row });
		expect(all).toEqual(actual(sql));
		expect(state.logsBehind()).toBe(false);
		// Bytes, not characters: a line of text that is two bytes a character counts as such.
		const { state: wide } = held({});
		wrote(wide, [line("f", 0, "info", "é".repeat(10))]);
		expect(bytes(wide)).toEqual({ f: 20 + LOG_ROW_BYTES });
		// A gigabyte, and ten thousand routine lines a function, unless told.
		expect(LOG_LIMITS).toMatchObject({ routine: 10_000, bytes: 1024 ** 3 });
	});

	it("deletes so much a report and leaves the rest to its alarm, which goes on until the logs are within", () => {
		const text = "y".repeat(300);
		const row = 300 + LOG_ROW_BYTES;
		// One statement of two rows a report; ten times that a prune.
		const { state } = held({ bytes: 10 * row, chunk: 2, chunks: 1 });
		wrote(
			state,
			Array.from({ length: 80 }, (_, n) => line("f", n, "error", text)),
		);
		expect(kept(state, "f")).toHaveLength(78);
		expect(state.logsBehind()).toBe(true);
		// Each run of the alarm deletes twenty, and says whether there is more.
		expect(state.prune(NOW, true)).toBe(false);
		expect(kept(state, "f")).toHaveLength(58);
		expect([state.prune(NOW, true), state.prune(NOW, true)]).toEqual([false, false]);
		expect(state.prune(NOW, true)).toBe(true);
		// Two at a time, to a twentieth under what the table may hold: eight of its ten lines' room.
		const left = kept(state, "f");
		expect(left).toHaveLength(8);
		expect(left.at(-1)).toBe("error i79");
		expect(state.logsBehind()).toBe(false);
		expect(state.prune(NOW)).toBe(true);
		expect(kept(state, "f")).toHaveLength(8);
		// And so many bytes: three lines' worth a report, which the second statement of two passes.
		const { state: byBytes } = held({ bytes: 10 * row, chunk: 2, work: 3 * row });
		wrote(
			byBytes,
			Array.from({ length: 80 }, (_, n) => line("f", n, "error", text)),
		);
		expect(kept(byBytes, "f")).toHaveLength(76);
		expect(byBytes.logsBehind()).toBe(true);
		// Thirty lines' worth a run of the alarm.
		expect(byBytes.prune(NOW, true)).toBe(false);
		expect(kept(byBytes, "f")).toHaveLength(46);
	});

	it("leaves the routine lines a report cannot cut to its alarm, which goes on with the logs alone", () => {
		const { sql, state } = held({ routine: 5, slack: 0, chunk: 1, chunks: 2 });
		wrote(
			state,
			Array.from({ length: 101 }, (_, n) => line("f", n)),
		);
		// Two statements of a line each, of the ninety-six over: the rest is behind.
		expect(kept(state, "f")).toHaveLength(99);
		expect(state.logsBehind()).toBe(true);
		oldMetric(state);
		expect(state.logsBehind()).toBe(true);
		// Twenty a run, and the other tables left as they are: a metric past its days is still there.
		expect(state.prune(NOW, true)).toBe(false);
		expect(kept(state, "f")).toHaveLength(79);
		expect([1, 2, 3, 4].map(() => state.prune(NOW, true))).toEqual([false, false, false, true]);
		expect(kept(state, "f")).toEqual(["info i96", "info i97", "info i98", "info i99", "info i100"]);
		expect(state.logsBehind()).toBe(false);
		expect(oldMetrics(sql)).toBe(1);
		// A day's run goes through them all.
		expect(state.prune(NOW)).toBe(true);
		expect(oldMetrics(sql)).toBe(0);
		expect(bytes(state)).toEqual(actual(sql));
		// And it counts each function's routine lines whatever is kept of what it wrote: where that
		// says none, the lines over are found by the day's run, and the runs after go on with them.
		wrote(
			state,
			Array.from({ length: 60 }, (_, n) => line("f", 200 + n)),
		);
		sql.exec("UPDATE log_sizes SET routine = 0");
		expect(state.prune(NOW, true)).toBe(true);
		expect(kept(state, "f")).toHaveLength(63);
		expect(state.prune(NOW)).toBe(false);
		expect(kept(state, "f")).toHaveLength(43);
		expect([1, 2].map(() => state.prune(NOW, true))).toEqual([false, true]);
		expect(kept(state, "f")).toEqual([
			"info i255",
			"info i256",
			"info i257",
			"info i258",
			"info i259",
		]);
	});

	it("drops lines past their 90 days a function at a time, and forgets a function with none left", () => {
		const { state } = held({ chunk: 3 });
		const old = NOW - RETENTION_MS - 10_000;
		wrote(state, [
			...Array.from({ length: 8 }, (_, n) => ({
				...line("f", n, n % 2 ? "error" : "info"),
				timestamp: old + n,
			})),
			line("f", 100, "error"),
			line("f", 101),
			...Array.from({ length: 4 }, (_, n) => ({ ...line("gone", n), timestamp: old + n })),
		]);
		expect(state.prune(NOW)).toBe(true);
		expect(kept(state, "f")).toEqual(["error i100", "info i101"]);
		expect(kept(state, "gone")).toEqual([]);
		expect(sizes(state)).toEqual({
			f: { routine: 0, bytes: 2 * LOG_ROW_BYTES + "line 100".length + "line 101".length },
		});
		// More past their days than one run deletes: it says so, and the next goes on with them.
		const { state: many } = held({ chunk: 3, chunks: 1 });
		wrote(
			many,
			Array.from({ length: 70 }, (_, n) => ({ ...line(n % 2 ? "f" : "g", n), timestamp: old + n })),
		);
		expect(many.prune(NOW)).toBe(false);
		expect(kept(many, "f").length + kept(many, "g").length).toBe(40);
		expect(many.prune(NOW, true)).toBe(false);
		expect(many.prune(NOW, true)).toBe(true);
		expect(kept(many, "f").length + kept(many, "g").length).toBe(0);
		expect(many.prune(NOW)).toBe(true);
		expect(sizes(many)).toEqual({});
	});

	it("counts the lines an object kept before they were held a piece a call, and holds them too", () => {
		// 520 lines, forty of them another function's.
		const sql = before(
			Array.from({ length: 520 }, (_, n) =>
				line(n % 13 === 0 ? "g" : "f", n, n % 4 === 0 ? "warn" : "info"),
			),
		);
		// A byte of them a report, which is one statement's two hundred lines; ten times that a run.
		const limits = { routine: 50, slack: 10, chunk: 100, count: 1, bytes: 30_000 };
		const { state } = held(limits, sql);
		wrote(state, [line("h", 5000, "error")]);
		expect(count(sql)).toEqual({ through: 200, upto: 520, last: 521 });
		expect(state.logsBehind()).toBe(true);
		// Nothing is cut for the table's bytes until every line is counted.
		expect(kept(state, "f")).toHaveLength(480);
		// A run of the alarm reads on, and cuts the routine lines of the functions it has read: each
		// one's newest fifty are kept, and every warning.
		expect(state.prune(NOW, true)).toBe(false);
		expect(count(sql)).toMatchObject({ through: 400, upto: 520 });
		const levels = (functionId: string) => {
			const lines = kept(state, functionId);
			return [lines.filter((one) => one.startsWith("warn")).length, lines.length];
		};
		expect(levels("f")).toEqual([120, 170]);
		expect(levels("g")).toEqual([10, 40]);
		expect(kept(state, "f").at(-1)).toBe("info i519");
		// The report that reads the last of them holds the table to its bytes too: the function that
		// holds the most gives up its routine lines, then its oldest warnings. And each line is
		// counted once, those deleted before they were read and those written meanwhile with them.
		wrote(state, [line("h", 5001, "error")]);
		expect(count(sql)).toMatchObject({ through: 520, upto: 520 });
		expect(bytes(state)).toEqual(actual(sql));
		expect(Object.values(actual(sql)).reduce((sum, one) => sum + one, 0)).toBeLessThanOrEqual(
			30_000,
		);
		expect(levels("f")).toEqual([20, 20]);
		expect(kept(state, "f")[0]).toBe("warn i436");
		expect(levels("g")).toEqual([10, 40]);
		expect(kept(state, "h")).toHaveLength(2);
		// It read lines of other functions than its own, which are the alarm's to hold: nothing here.
		expect(state.logsBehind()).toBe(true);
		expect(state.prune(NOW, true)).toBe(true);
		expect(state.logsBehind()).toBe(false);
		// Counted once: another instance over the same tables reads where the count is, not the lines.
		sql.exec("UPDATE log_sizes SET bytes = bytes + 1 WHERE function_id = 'g'");
		const { state: again } = held(limits, sql);
		wrote(again, [line("h", 5002, "error")]);
		expect(bytes(again).g).toBe((actual(sql).g ?? 0) + 1);
		// With room to, one report reads them all: two hundred, then as many as what is left takes.
		// The functions it read are the alarm's, a second on: one that held more routine lines than
		// it may keep, and is written to no more, is cut back by it.
		const whole = before(Array.from({ length: 1300 }, (_, n) => line("f", n)));
		const { state: roomy } = held({ routine: 100, slack: 10 }, whole);
		wrote(roomy, [line("g", 1300, "error")]);
		expect(count(whole)).toEqual({ through: 1300, upto: 1300, last: 1301 });
		expect(bytes(roomy)).toEqual(actual(whole));
		expect([kept(roomy, "f").length, roomy.logsBehind()]).toEqual([1300, true]);
		expect(roomy.prune(NOW, true)).toBe(true);
		expect(kept(roomy, "f")).toHaveLength(100);
		expect(kept(roomy, "f")[0]).toBe("info i1200");
		expect(bytes(roomy)).toEqual(actual(whole));
	});

	it("counts a line once though it takes the number of one deleted before it was read", () => {
		const old = NOW - RETENTION_MS - 10_000;
		// Three hundred lines, then another function's four hundred, written after them and dated
		// before: past their days.
		const sql = before([
			...Array.from({ length: 300 }, (_, n) => line("f", n, "error")),
			...Array.from({ length: 400 }, (_, n) => ({ ...line("old", n), timestamp: old + n })),
		]);
		const { state } = held({ count: 1 }, sql);
		// The first two hundred read; and the last four hundred deleted unread, found by the logs'
		// index, their function listed nowhere yet.
		expect(state.prune(NOW)).toBe(false);
		expect(sizes(state).old).toBeUndefined();
		expect(kept(state, "old")).toEqual([]);
		expect(count(sql)).toEqual({ through: 200, upto: 300, last: 300 });
		// Three more take the numbers after the last there is, which three of those deleted had.
		wrote(state, [line("f", 2000, "error"), line("f", 2001, "error"), line("f", 2002, "error")]);
		expect(count(sql)).toEqual({ through: 300, upto: 300, last: 303 });
		expect(bytes(state)).toEqual(actual(sql));
		expect(kept(state, "f")).toHaveLength(303);
	});

	it("counts every line again where a version that keeps no sizes wrote some, and prunes them as any", () => {
		const { sql, state } = held({ routine: 10, slack: 2, chunk: 4 });
		const old = NOW - RETENTION_MS - 10_000;
		wrote(state, [line("f", 0), line("f", 1, "error"), line("g", 2, "error")]);
		expect(state.prune(NOW)).toBe(true);
		// That version put back: lines of a function listed and of one that is not, some past their days.
		wroteUncounted(sql, [
			...Array.from({ length: 5 }, (_, n) => ({ ...line("f", 10 + n), timestamp: old + n })),
			line("f", 20, "error", "long ".repeat(100)),
			...Array.from({ length: 6 }, (_, n) => ({ ...line("unlisted", n), timestamp: old + n })),
			line("unlisted", 30, "warn"),
		]);
		// This one again, a new instance: it finds lines after the last it left.
		const { state: back } = held({ routine: 10, slack: 2, chunk: 4 }, sql);
		expect(back.prune(NOW)).toBe(true);
		expect(kept(back, "f")).toEqual(["info i0", "error i1", "error i20"]);
		expect(kept(back, "unlisted")).toEqual(["warn i30"]);
		expect(bytes(back)).toEqual(actual(sql));
		expect(Object.keys(bytes(back))).toEqual(["f", "g", "unlisted"]);
		// The same within an instance's life, at its next report.
		wroteUncounted(sql, [line("unlisted", 31, "warn"), line("more", 32, "error")]);
		wrote(back, [line("g", 33, "error")]);
		expect(bytes(back)).toEqual(actual(sql));
		// A function listed is forgotten once it has no line, and only then.
		sql.exec("INSERT INTO log_sizes (function_id, routine, bytes) VALUES ('none', 0, 500)");
		expect(back.prune(NOW)).toBe(true);
		expect(Object.keys(sizes(back))).toEqual(["f", "g", "more", "unlisted"]);
		// One that has lines and not a line's bytes, or is not listed, has every line counted again:
		// by the run after, the logs alone.
		sql.exec("UPDATE log_sizes SET bytes = 0 WHERE function_id = 'f'");
		expect(back.prune(NOW)).toBe(false);
		expect(back.prune(NOW, true)).toBe(true);
		expect(bytes(back)).toEqual(actual(sql));
		sql.exec("DELETE FROM log_sizes WHERE function_id = 'more'");
		expect(back.prune(NOW)).toBe(false);
		expect(back.prune(NOW, true)).toBe(true);
		expect(bytes(back)).toEqual(actual(sql));
		expect(kept(back, "f")).toEqual(["info i0", "error i1", "error i20"]);
	});

	it("finds a function's oldest lines by an index, never by reading the table through", () => {
		const { sql, state } = held({});
		wrote(state, [line("f", 0), line("f", 1, "error"), line("g", 2)]);
		const plan = (query: string, ...bindings: Array<string | number>) =>
			(sql.db.prepare(`EXPLAIN QUERY PLAN ${query}`).all(...bindings) as Array<{ detail: string }>)
				.map((step) => step.detail)
				.join("; ");
		const routine = plan(oldestLogs(true, false), "f", 10);
		expect(routine).toContain("USING INDEX logs_routine (function_id=?)");
		const any = plan(oldestLogs(false, false), "f", 10);
		expect(any).toContain("USING INDEX logs_by_function (function_id=?)");
		const old = plan(oldestLogs(false, true), "f", NOW, 10);
		expect(old).toContain("USING INDEX logs_by_function (function_id=? AND timestamp<?)");
		for (const steps of [routine, any, old]) {
			expect(steps).not.toContain("SCAN");
			expect(steps).not.toContain("TEMP B-TREE");
		}
	});
});

describe("the destinations object's alarm", () => {
	afterEach(() => {
		vi.useRealTimers();
	});

	const DAY = 24 * 3_600_000;

	it("is set a day on by a report, and a second on by one that left logs to count or delete", async () => {
		vi.useFakeTimers();
		vi.setSystemTime(NOW);
		const { sql, object: made, state, set } = object({ routine: 5, slack: 0, chunk: 1, chunks: 2 });
		await made.report({ results: [], logs: [line("f", 0)], metrics: [] });
		expect(set.at).toBe(NOW + DAY);
		// Ninety-five routine lines over what it keeps, and two statements of a line each a report.
		await made.report({
			results: [],
			logs: Array.from({ length: 100 }, (_, n) => line("f", 1 + n)),
			metrics: [],
		});
		expect(kept(state, "f")).toHaveLength(99);
		expect(set.at).toBe(NOW + 1_000);
		// A report that leaves nothing sets it no later.
		await made.report({ results: [], logs: [line("g", 0, "error")], metrics: [] });
		expect(set.at).toBe(NOW + 1_000);
		// Its first run in an instance goes through every table, a metric past its days with them.
		oldMetric(state);
		vi.setSystemTime(NOW + 1_000);
		await made.alarm();
		expect(oldMetrics(sql)).toBe(0);
		expect(kept(state, "f")).toHaveLength(79);
		expect(set.at).toBe(NOW + 2_000);
		// The runs after go on with the logs alone, a second apart, until they are within.
		oldMetric(state);
		for (let run = 2; run <= 5; run++) {
			vi.setSystemTime(NOW + run * 1_000);
			await made.alarm();
			expect(set.at).toBe(run < 5 ? NOW + (run + 1) * 1_000 : NOW + 1_000 + DAY);
		}
		expect(kept(state, "f")).toEqual(["info i96", "info i97", "info i98", "info i99", "info i100"]);
		expect(oldMetrics(sql)).toBe(1);
		// Then a day after the run that went through everything, which the next one does again.
		vi.setSystemTime(NOW + 1_000 + DAY);
		await made.alarm();
		expect(oldMetrics(sql)).toBe(0);
		expect(set.at).toBe(NOW + 1_000 + 2 * DAY);
	});

	it("undoes a report that fails, with what it counted, and counts on from where it was", async () => {
		vi.useFakeTimers();
		vi.setSystemTime(NOW);
		const sql = before(Array.from({ length: 500 }, (_, n) => line("f", n, "error")));
		const { object: made, state, set } = object({ count: 1 }, sql);
		const bad = { functionId: null as unknown as string, kind: "success" as const };
		await expect(
			made.report({
				results: [],
				logs: [line("g", 0, "error")],
				metrics: [{ ...bad, name: "succeeded", count: 1, timestamp: NOW }],
			}),
		).rejects.toThrow(/NOT NULL/);
		// None of it: not its line, nor the piece of the count it read, nor an alarm.
		expect(kept(state, "g")).toEqual([]);
		expect(count(sql)).toBeUndefined();
		expect(sizes(state)).toEqual({});
		expect(set.at).toBeNull();
		// Sent again, it counts a piece and leaves the rest to the alarm, a piece a second.
		await made.report({ results: [], logs: [line("g", 0, "error")], metrics: [] });
		expect(count(sql)).toEqual({ through: 200, upto: 500, last: 501 });
		expect(set.at).toBe(NOW + 1_000);
		await made.alarm();
		expect(count(sql)).toMatchObject({ through: 400 });
		expect(set.at).toBe(NOW + 1_000);
		// A run that fails is undone the same, and the next reads where the count is again.
		sql.exec(
			"CREATE TRIGGER refuse BEFORE INSERT ON log_count BEGIN SELECT RAISE(ABORT, 'refused'); END",
		);
		await expect(made.alarm()).rejects.toThrow(/refused/);
		sql.exec("DROP TRIGGER refuse");
		expect(count(sql)).toMatchObject({ through: 400 });
		await made.alarm();
		expect(count(sql)).toEqual({ through: 500, upto: 500, last: 501 });
		expect(bytes(state)).toEqual(actual(sql));
		expect(set.at).toBe(NOW + DAY);
	});
});
