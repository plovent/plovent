// The destinations object on Durable Object SQLite in workerd, held to what
// its Node tests hold it to on `node:sqlite` (`@plovent/destinations`), and
// the hog functions kept in the project's flags object; and Plovent's own
// delivery limits, reserved there by consumers at once and by retries.

import { objectDestinations, WatcherState } from "@plovent/destinations";
import { MemoryFlagStore, objectFlagStore } from "@plovent/flags";
import { runDurableObjectAlarm, runInDurableObject } from "cloudflare:test";
import { env } from "cloudflare:workers";
import { describe, expect, it } from "vitest";

const project = () => `destinations${Math.random()}`;

describe("DestinationsDO", () => {
	it("counts masks, keeps states, logs and metrics", async () => {
		const object = objectDestinations(env.DESTINATIONS, project());
		const now = Date.now();
		expect(
			(
				await object.admit({
					states: ["f"],
					masks: [{ functionId: "f", hash: "h", ttl: 60, increment: 2 }],
				})
			).counts,
		).toEqual([2]);
		expect(
			(
				await object.admit({
					states: [],
					masks: [{ functionId: "f", hash: "h", ttl: 60, increment: 1 }],
				})
			).counts,
		).toEqual([3]);
		await object.setStatus("f", WatcherState.forcefully_degraded);
		expect((await object.statuses(["f"])).f?.state).toBe(WatcherState.forcefully_degraded);
		expect((await object.admit({ states: ["f"], masks: [] })).states.f?.state).toBe(
			WatcherState.degraded,
		);
		const reportedAt = Math.floor(Date.now() / 1000);
		await object.report({
			results: [{ functionId: "g", finished: true, timings: [{ kind: "hog", duration_ms: 1000 }] }],
			logs: [
				{ functionId: "g", instanceId: "i", timestamp: now - 1, level: "info", message: "first" },
				{ functionId: "g", instanceId: "i", timestamp: now - 1, level: "warn", message: "second" },
			],
			metrics: [{ functionId: "g", kind: "success", name: "succeeded", count: 2, timestamp: now }],
		});
		const tokens = (await object.statuses(["g"])).g?.tokens;
		// The bucket refills by the whole second, 10 a second: a second that
		// turns between the report and the read adds its refill.
		const turned = Math.floor(Date.now() / 1000) - reportedAt;
		expect(tokens).toBeGreaterThanOrEqual(9810);
		expect(tokens).toBeLessThanOrEqual(9810 + turned * 10);
		expect((await object.logs("g", { limit: 10, after: 0 })).map((log) => log.message)).toEqual([
			"second",
			"first",
		]);
		expect(await object.metrics("g", { breakdownBy: "name" })).toEqual([
			{ hour: Math.floor(now / 3_600_000) * 3_600_000, breakdown: "succeeded", count: 2 },
		]);
	});

	it("is kept with the flags as hog functions, the running ones in the copy ingest reads", async () => {
		const store = objectFlagStore(env.FLAGS, project());
		const fn = { id: "a", enabled: true, deleted: false, updated_at: 1, type: "destination" };
		expect(await store.putHogFunction(fn)).toEqual({ fn });
		expect(
			await store.putHogFunction({ ...fn, id: "b", enabled: false, updated_at: 2 }),
		).toMatchObject({ fn: { id: "b" } });
		expect((await store.listHogFunctions()).map((one) => one.id)).toEqual(["b", "a"]);
		expect((await store.list()).hogFunctions.map((one) => one.id)).toEqual(["a"]);
		// Changed since the caller read it: refused.
		expect(await store.putHogFunction({ ...fn, updated_at: 5 }, 0)).toMatchObject({
			refused: { status: 409 },
		});
		expect(await store.putHogFunction({ ...fn, updated_at: 5 }, 1)).toMatchObject({
			fn: { updated_at: 5 },
		});
		expect(await store.getHogFunction("a")).toMatchObject({ updated_at: 5 });
	});

	it("filters by lists past a statement's 100 values, and searches past a LIKE pattern", async () => {
		const object = objectDestinations(env.DESTINATIONS, project());
		const now = Date.now();
		const long = `fetch https://hooks.example.com/${"a".repeat(40)} answered 503`;
		await object.report({
			results: [],
			logs: [
				{ functionId: "g", instanceId: "i", timestamp: now - 1, level: "error", message: long },
			],
			metrics: [{ functionId: "g", kind: "failure", name: "failed", count: 1, timestamp: now }],
		});
		const many = (first: string) => [
			first,
			...Array.from({ length: 149 }, (_, i) => `${first}${i}`),
		];
		const logs = await object.logs("g", {
			limit: 10,
			after: 0,
			levels: many("ERROR"),
			search: long,
		});
		expect(logs.map((log) => log.message)).toEqual([long]);
		const metrics = { breakdownBy: "kind" as const, kinds: many("failure"), names: many("failed") };
		expect(await object.metrics("g", metrics)).toHaveLength(1);
	});

	it("drops lines past their days in its alarm, and keeps what the rest take", async () => {
		const name = project();
		const object = objectDestinations(env.DESTINATIONS, name);
		const stub = env.DESTINATIONS.getByName(`destinations:${name}`);
		const now = Date.now();
		const old = now - 91 * 86_400_000;
		const line = (functionId: string, instanceId: string, timestamp: number) => ({
			functionId,
			instanceId,
			timestamp,
			level: "info" as const,
			message: "a line",
		});
		await object.report({
			results: [],
			logs: [line("f", "old", old), line("f", "new", now), line("g", "old", old)],
			metrics: [],
		});
		// A report sets it a day on; run now, it goes through every table and sets itself a day on again.
		const set = () => runInDurableObject(stub, (_, state) => state.storage.getAlarm());
		expect(await set()).toBeGreaterThan(now + 23 * 3_600_000);
		expect(await runDurableObjectAlarm(stub)).toBe(true);
		expect(await set()).toBeGreaterThan(now + 23 * 3_600_000);
		const kept = async (functionId: string) =>
			(await object.logs(functionId, { limit: 10, after: 0 })).map((log) => log.instance_id);
		expect([await kept("f"), await kept("g")]).toEqual([["new"], []]);
		// A function with no line left is forgotten; the other holds its one line's bytes, counted.
		const rows = (query: string) =>
			runInDurableObject(stub, (_, state) => state.storage.sql.exec(query).toArray());
		expect(await rows("SELECT function_id, bytes FROM log_sizes")).toEqual([
			{ function_id: "f", bytes: "a line".length + 200 },
		]);
		expect(await rows("SELECT through, upto, last FROM log_count")).toEqual([
			{ through: 0, upto: 0, last: 2 },
		]);
	});

	it("reserves a function's deliveries for consumers at once: never one past its limit", async () => {
		const object = objectDestinations(env.DESTINATIONS, project());
		const limits = { per_day: 5, per_subject: null };
		// Twenty consumers, each with an invocation, all at once.
		const answers = await Promise.all(
			Array.from({ length: 20 }, (_, n) =>
				object.reserve([
					{ functionId: "agent", invocationId: `i${n}`, subject: `issue-${n}`, limits },
				]),
			),
		);
		const let_through = answers.filter((answer) => answer.refusals[0] === null);
		expect(let_through).toHaveLength(5);
		expect(answers.filter((answer) => answer.refusals[0] === "per_day")).toHaveLength(15);
		// Another function's are its own.
		expect(
			(await object.reserve([{ functionId: "other", invocationId: "i0", subject: "s", limits }]))
				.refusals,
		).toEqual([null]);
	});

	it("counts an invocation once however often it is retried, at once or later", async () => {
		const object = objectDestinations(env.DESTINATIONS, project());
		const limits = { per_day: 2, per_subject: { count: 1, period_hours: 24 } };
		const ask = (invocationId: string, subject: string) => ({
			functionId: "agent",
			invocationId,
			subject,
			limits,
		});
		// The same invocation, retried by consumers at once: each runs, one counted.
		const retried = await Promise.all(
			Array.from({ length: 5 }, () => object.reserve([ask("i1", "issue-1")])),
		);
		expect(retried.map((answer) => answer.refusals[0])).toEqual([null, null, null, null, null]);
		// Its issue has had its one; another issue has room, and then the day has had its two.
		expect(
			(await object.reserve([ask("i2", "issue-1"), ask("i3", "issue-2"), ask("i4", "issue-3")]))
				.refusals,
		).toEqual(["per_subject", null, "per_day"]);
		expect((await object.reserve([ask("i1", "issue-1")])).refusals).toEqual([null]);
	});

	it("refuses a hog function past a Durable Object's 2 MB row, on the object and in memory alike", async () => {
		const fn = {
			id: "big",
			enabled: true,
			deleted: false,
			updated_at: 1,
			hog: "x".repeat(2_100_000),
		};
		for (const store of [objectFlagStore(env.FLAGS, project()), new MemoryFlagStore()]) {
			expect(await store.putHogFunction(fn)).toMatchObject({
				refused: { status: 400, problems: [{ code: "limit_exceeded", attr: "hog" }] },
			});
			expect(await store.getHogFunction("big")).toBeNull();
		}
	});
});
