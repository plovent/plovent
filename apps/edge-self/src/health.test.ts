/**
 * The deployment's health check (API.md §4.8): the heartbeats' object against
 * a stand-in storage, an alarm and the hourly cron watched, Cloudflare's
 * GraphQL Analytics API as the check asks it, and what the check calls a
 * problem.
 */

import { afterEach, describe, expect, it, vi } from "vitest";
import {
	ALARM_GRACE_MS,
	type Beat,
	budgetNotices,
	checkedHour,
	checkHealth,
	CRON,
	CRON_ALLOWANCE_MS,
	CronRun,
	DAILY_ALLOWANCE_MS,
	DAILY_END_GRACE_MS,
	DROPPED_ROWS_QUERY,
	droppedRows,
	expectDailyStart,
	GRAPHQL_URL,
	HealthDO,
	type HealthNamespace,
	healthOf,
	movedAlarm,
	lateProblems,
	nextWatch,
	stateOf,
	VERSION_HEADER,
	VERSION_PATH,
	versionAnswer,
	WATCH,
	watchedAlarm,
} from "./health.ts";
import { RUN_CAP_MS } from "./daily-job.ts";

const NOW = Date.parse("2026-10-16T10:15:00Z");
const MINUTE = 60_000;
const HOUR = 60 * MINUTE;

afterEach(() => vi.restoreAllMocks());

/** The object over a Map, as far as it uses its storage. */
function object() {
	const stored = new Map<string, unknown>();
	let alarm: number | null = null;
	const storage = {
		get: async (keys: string | string[]) =>
			Array.isArray(keys)
				? new Map(keys.filter((key) => stored.has(key)).map((key) => [key, stored.get(key)]))
				: stored.get(keys),
		put: async (entries: Record<string, unknown>) => {
			for (const [key, value] of Object.entries(entries)) stored.set(key, structuredClone(value));
		},
		list: async ({ prefix }: { prefix: string }) =>
			new Map([...stored].filter(([key]) => key.startsWith(prefix))),
		delete: async (key: string) => stored.delete(key),
		getAlarm: async () => alarm,
		setAlarm: async (at: number) => {
			alarm = at;
		},
	};
	// It reads no binding: an env with none.
	const health = new HealthDO({ storage } as unknown as DurableObjectState, {} as Cloudflare.Env);
	return { health, stored, alarm: () => alarm, setAlarm: (at: number | null) => (alarm = at) };
}

/** A namespace holding one object, as `HEALTH` is. */
const namespaceOf = (health: HealthDO) =>
	({ getByName: () => health }) as unknown as HealthNamespace;

const beat = (fields: Partial<Beat>): Beat => ({
	name: "cron",
	ok_at: null,
	failed_at: null,
	error: null,
	due_at: null,
	...fields,
});

describe("a heartbeat", () => {
	it("is late past its due time, failing where its last run failed, idle with nothing due", () => {
		expect(stateOf(beat({ ok_at: NOW, due_at: NOW + HOUR }), NOW)).toBe("ok");
		expect(stateOf(beat({ ok_at: NOW - 3 * HOUR, due_at: NOW - HOUR }), NOW)).toBe("late");
		expect(
			stateOf(
				beat({ ok_at: NOW - HOUR, failed_at: NOW, error: "TypeError", due_at: NOW + HOUR }),
				NOW,
			),
		).toBe("failing");
		expect(stateOf(beat({ failed_at: NOW, error: "TypeError" }), NOW)).toBe("failing");
		expect(stateOf(beat({ ok_at: NOW }), NOW)).toBe("idle");
	});

	it("is watched at three quarters past each hour", () => {
		expect(nextWatch(NOW)).toBe(Date.parse("2026-10-16T10:45:00Z"));
		expect(nextWatch(Date.parse("2026-10-16T10:45:00Z"))).toBe(Date.parse("2026-10-16T11:45:00Z"));
		expect(nextWatch(Date.parse("2026-10-16T10:50:00Z"))).toBe(Date.parse("2026-10-16T11:45:00Z"));
	});
});

describe("the heartbeats' object", () => {
	it("keeps when each went well and by when it is due, and a failure without moving that", async () => {
		const { health } = object();
		await health.beat("cron:reconcile", { ok: true, due_at: NOW + CRON_ALLOWANCE_MS }, NOW);
		await health.beat("cron:reconcile", { ok: false, error: "QueryError" }, NOW + HOUR);
		expect((await health.heartbeats()).find((b) => b.name === "cron:reconcile")).toEqual({
			name: "cron:reconcile",
			ok_at: NOW,
			failed_at: NOW + HOUR,
			error: "QueryError",
			due_at: NOW + CRON_ALLOWANCE_MS,
		});
		await health.beats(
			[
				{ name: "cron:reconcile", ok: true, due_at: NOW + 2 * HOUR + CRON_ALLOWANCE_MS },
				{ name: "cron:counts", ok: true, due_at: NOW + 2 * HOUR + CRON_ALLOWANCE_MS },
			],
			NOW + 2 * HOUR,
		);
		const kept = new Map((await health.heartbeats()).map((b) => [b.name, b]));
		expect(kept.get("cron:reconcile")).toMatchObject({
			ok_at: NOW + 2 * HOUR,
			failed_at: NOW + HOUR,
			due_at: NOW + 2 * HOUR + CRON_ALLOWANCE_MS,
		});
		expect(kept.get("cron:counts")).toMatchObject({ ok_at: NOW + 2 * HOUR, failed_at: null });
	});

	it("expects the cron from the first heartbeat on: one that never fires is late too", async () => {
		const { health } = object();
		expect(await health.heartbeats()).toEqual([]);
		await health.beat("alarm:late_index", { ok: true, due_at: NOW + HOUR }, NOW);
		const cron = (await health.heartbeats()).find((b) => b.name === CRON);
		expect(cron).toEqual({
			name: CRON,
			ok_at: null,
			failed_at: null,
			error: null,
			due_at: NOW + CRON_ALLOWANCE_MS,
		});
		expect(stateOf(cron as Beat, NOW + CRON_ALLOWANCE_MS + 1)).toBe("late");
		// Once it fires, its own heartbeat stands, and the moment it was first expected stays put.
		await health.beat(CRON, { ok: true, due_at: NOW + 3 * HOUR }, NOW + HOUR);
		expect((await health.heartbeats()).filter((b) => b.name === CRON)).toHaveLength(1);
	});

	it("keeps what a run did, however it went, and the last report where a beat brings none", async () => {
		const { health } = object();
		const report = { files_copied: 3, bytes_copied: 900, files_skipped: 40, errors: 0 };
		await health.beat("backup", { ok: true, due_at: NOW + 48 * HOUR, report }, NOW);
		const failed = { ...report, files_copied: 1, errors: 2 };
		await health.beat("backup", { ok: false, error: "TypeError", report: failed }, NOW + 24 * HOUR);
		const kept = async () => (await health.heartbeats()).find((b) => b.name === "backup");
		// The failed run's report, the deadline the last that went well set.
		expect(await kept()).toEqual({
			name: "backup",
			ok_at: NOW,
			failed_at: NOW + 24 * HOUR,
			error: "TypeError",
			due_at: NOW + 48 * HOUR,
			report: failed,
		});
		await health.beat("backup", { ok: true, due_at: NOW + 72 * HOUR }, NOW + 25 * HOUR);
		expect((await kept())?.report).toEqual(failed);
	});

	it("expects a first run by a time, where none is kept, and forgets one no longer run", async () => {
		const { health, alarm } = object();
		await health.expect("backup", NOW + 48 * HOUR, NOW);
		const kept = async () => (await health.heartbeats()).find((b) => b.name === "backup");
		expect(await kept()).toEqual({
			name: "backup",
			ok_at: null,
			failed_at: null,
			error: null,
			due_at: NOW + 48 * HOUR,
		});
		// Never gone well, and late at its time, as the check says (§4.8).
		expect(stateOf((await kept()) as Beat, NOW + 48 * HOUR + 1)).toBe("late");
		expect(lateProblems([(await kept()) as Beat], NOW + 49 * HOUR)[0]?.detail).toContain(
			"never went well",
		);
		// The watch on the cron is set by it as by a beat, and so is the cron's first expectation.
		expect(alarm()).toBe(nextWatch(NOW));
		expect((await health.heartbeats()).find((b) => b.name === CRON)?.due_at).toBe(
			NOW + CRON_ALLOWANCE_MS,
		);
		// One kept stands: its own deadline, not the new expectation's.
		await health.beat("backup", { ok: true, due_at: NOW + 50 * HOUR }, NOW + 2 * HOUR);
		await health.expect("backup", NOW + 99 * HOUR, NOW + 3 * HOUR);
		expect((await kept())?.due_at).toBe(NOW + 50 * HOUR);
		await health.forget("backup");
		expect(await kept()).toBeUndefined();
	});

	it("sets its watch on the cron when it has none, and leaves one that is set", async () => {
		const first = object();
		await first.health.beat("cron", { ok: true, due_at: NOW + CRON_ALLOWANCE_MS }, NOW);
		expect(first.alarm()).toBe(nextWatch(NOW));
		const second = object();
		second.setAlarm(NOW + 5 * MINUTE);
		await second.health.arm(NOW);
		expect(second.alarm()).toBe(NOW + 5 * MINUTE);
	});

	it("says nothing at its watch while the cron runs; with the cron late, says it and every other late one", async () => {
		const errors = vi.spyOn(console, "error").mockImplementation(() => {});
		const { health, alarm } = object();
		vi.spyOn(Date, "now").mockReturnValue(NOW + 30 * MINUTE);
		await health.beats(
			[
				{ name: CRON, ok: true, due_at: NOW + CRON_ALLOWANCE_MS },
				{ name: "alarm:library:shop", ok: true, due_at: NOW - MINUTE },
			],
			NOW,
		);
		await health.alarm();
		expect(errors).not.toHaveBeenCalled();
		expect(alarm()).toBe(nextWatch(NOW + 30 * MINUTE));
		expect((await health.heartbeats()).find((b) => b.name === WATCH)).toMatchObject({
			ok_at: NOW + 30 * MINUTE,
			due_at: nextWatch(NOW + 30 * MINUTE) + ALARM_GRACE_MS,
		});

		vi.spyOn(Date, "now").mockReturnValue(NOW + 3 * HOUR);
		await health.alarm();
		const said = errors.mock.calls.map((call) => call[0]);
		expect(said).toContain(`health: late ${CRON}`);
		expect(said).toContain("health: late alarm:library:shop");
	});
});

describe("an object's alarm, watched", () => {
	it("keeps how it went, due by the next alarm it set, and nothing due where it set none", async () => {
		const { health } = object();
		const namespace = namespaceOf(health);
		let next: number | null = NOW + 5 * MINUTE;
		const storage = { getAlarm: async () => next };
		let ran = 0;
		await watchedAlarm(namespace, storage, "alarm:late_index", async () => {
			ran++;
		});
		expect(ran).toBe(1);
		const [kept] = await health.heartbeats();
		expect(kept).toMatchObject({
			name: "alarm:late_index",
			due_at: NOW + 5 * MINUTE + ALARM_GRACE_MS,
		});
		next = null;
		await watchedAlarm(namespace, storage, "alarm:late_index", async () => {});
		expect((await health.heartbeats())[0]?.due_at).toBeNull();
	});

	it("keeps a failure and throws it on, so Cloudflare retries as before", async () => {
		const { health } = object();
		const storage = { getAlarm: async () => null };
		let thrown: unknown;
		try {
			await watchedAlarm(namespaceOf(health), storage, "alarm:flags:shop", async () => {
				throw new TypeError("a fold failed");
			});
		} catch (error) {
			thrown = error;
		}
		expect(thrown).toBeInstanceOf(TypeError);
		expect((await health.heartbeats())[0]).toMatchObject({
			name: "alarm:flags:shop",
			error: "TypeError",
			ok_at: null,
		});
	});

	it("runs as it was where nothing keeps heartbeats, and never fails for the heartbeat", async () => {
		let ran = 0;
		await watchedAlarm(undefined, { getAlarm: async () => null }, "alarm:x", async () => {
			ran++;
		});
		const errors = vi.spyOn(console, "error").mockImplementation(() => {});
		const broken = {
			getByName: () => ({
				beat: async () => {
					throw new Error("the object is down");
				},
			}),
		} as unknown as HealthNamespace;
		await watchedAlarm(broken, { getAlarm: async () => null }, "alarm:x", async () => {
			ran++;
		});
		expect(ran).toBe(2);
		expect(errors).toHaveBeenCalledWith("heartbeat not kept", "alarm:x", "Error");
	});

	// plovent-test, 11-01 to 11-03: the library's run started a check and left its
	// alarm on the check's hold, 19 minutes on; the check reported back seconds
	// later and moved it to the next one, at 16:41; late every hour until then.
	it("is due when it is set again outside its run, not by what the run left", async () => {
		const { health } = object();
		const namespace = namespaceOf(health);
		const hold = NOW + 19 * MINUTE;
		const next = NOW + 15 * HOUR;
		await watchedAlarm(
			namespace,
			{ getAlarm: async () => hold },
			"alarm:library:default",
			async () => {},
		);
		await movedAlarm(namespace, "alarm:library:default", next);
		const [kept] = await health.heartbeats();
		expect(kept).toMatchObject({ due_at: next + ALARM_GRACE_MS, failed_at: null });
		expect(kept?.ok_at).not.toBeNull();
		expect(stateOf(kept as Beat, hold + ALARM_GRACE_MS + HOUR)).toBe("ok");
		expect(stateOf(kept as Beat, next + ALARM_GRACE_MS + MINUTE)).toBe("late");
	});

	it("is due when it is set again while the run's heartbeat is kept", async () => {
		const { health } = object();
		const hold = NOW + 19 * MINUTE;
		const next = NOW + 15 * HOUR;
		const reads = [hold, next];
		const storage = { getAlarm: async () => reads.shift() ?? next };
		await watchedAlarm(namespaceOf(health), storage, "alarm:library:default", async () => {});
		expect((await health.heartbeats())[0]?.due_at).toBe(next + ALARM_GRACE_MS);
	});

	it("expects one never kept by the time it is set for, and says nothing of how it went", async () => {
		const { health } = object();
		await movedAlarm(namespaceOf(health), "alarm:library:shop", NOW + HOUR);
		expect((await health.heartbeats())[0]).toEqual({
			name: "alarm:library:shop",
			ok_at: null,
			failed_at: null,
			error: null,
			due_at: NOW + HOUR + ALARM_GRACE_MS,
		});
	});
});

describe("which version answers", () => {
	const version = { id: "22222222-2222-4222-8222-222222222222" };

	it("is said to anyone who asks, in the answer and its header, never cached", async () => {
		const answer = versionAnswer(new Request("https://w.example/_plovent/version"), version);
		expect(answer?.status).toBe(200);
		expect(answer?.headers.get(VERSION_HEADER)).toBe(version.id);
		expect(answer?.headers.get("cache-control")).toBe("no-store");
		expect(await answer?.json()).toEqual({ id: version.id });
		// Without the binding it says so, and names none.
		const unbound = versionAnswer(new Request(`https://w.example${VERSION_PATH}`), undefined);
		expect(unbound?.headers.has(VERSION_HEADER)).toBe(false);
		expect(await unbound?.json()).toEqual({ id: null });
	});

	it("is no other request's answer", () => {
		for (const [method, path] of [
			["POST", "/_plovent/version"],
			["GET", "/v0/health"],
			["GET", "/posthog/_plovent/version"],
			["GET", "/_plovent/version/"],
			["GET", "/v0?next=/_plovent/version"],
		] as const) {
			const request = new Request(`https://w.example${path}`, { method });
			expect(versionAnswer(request, version), `${method} ${path}`).toBeNull();
		}
	});
});

describe("a run of the hourly cron, watched", () => {
	it("keeps the cron's heartbeat, then each part's, however each went, named after it is started", async () => {
		const { health } = object();
		vi.spyOn(Date, "now").mockReturnValue(NOW + MINUTE);
		const run = new CronRun(namespaceOf(health), NOW);
		const kept = run.kept();
		let finish: () => void = () => {};
		void run.part("reconcile", new Promise<void>((resolve) => (finish = resolve)));
		void run.part("counts", Promise.reject(new RangeError("too many"))).catch(() => {});
		void run.part("daily_job", Promise.resolve(null), () => null);
		void run.part("exports", Promise.resolve(3), () => ({ ok: true, due_at: NOW + 26 * HOUR }));
		finish();
		await kept;
		const beats = new Map((await health.heartbeats()).map((b) => [b.name, b]));
		expect(beats.get(CRON)).toMatchObject({ ok_at: NOW + MINUTE, due_at: NOW + CRON_ALLOWANCE_MS });
		expect(beats.get("cron:reconcile")).toMatchObject({ due_at: NOW + CRON_ALLOWANCE_MS });
		expect(beats.get("cron:counts")).toMatchObject({ ok_at: null, error: "RangeError" });
		expect(beats.get("cron:exports")).toMatchObject({ due_at: NOW + 26 * HOUR });
		// Judged as nothing to keep: no daily job at this hour.
		expect(beats.has("cron:daily_job")).toBe(false);
	});

	it("holds the deadline of a part this run is not the hour of, and moves one kept too early", async () => {
		const { health } = object();
		vi.spyOn(Date, "now").mockReturnValue(NOW + MINUTE);
		// A weekly part, kept with an hour's deadline, as it was.
		const monday = new CronRun(namespaceOf(health), NOW);
		void monday.part("findings_digests", Promise.resolve());
		await monday.kept();
		// The hours after: nothing of it runs, and it is not late.
		const later = new CronRun(namespaceOf(health), NOW + 5 * HOUR);
		later.waits("findings_digests", NOW + 7 * 24 * HOUR);
		await later.kept();
		const beat = (await health.heartbeats()).find((b) => b.name === "cron:findings_digests");
		expect(beat).toMatchObject({ ok_at: NOW + MINUTE, due_at: NOW + 7 * 24 * HOUR });
	});

	it("hands each part's work back as it was", async () => {
		const run = new CronRun(undefined, NOW);
		expect(await run.part("rehide", Promise.resolve({ hidden: 2 }))).toEqual({ hidden: 2 });
		await run.kept();
	});
});

describe("the rows Pipelines dropped", () => {
	it("asks Cloudflare's GraphQL Analytics API by account, to the second, the window's end left out", async () => {
		const asked: Array<{ url: string; init: RequestInit }> = [];
		const fetcher = async (url: string, init: RequestInit) => {
			asked.push({ url, init });
			return Response.json({
				data: {
					viewer: {
						accounts: [
							{
								pipelinesUserErrorsAdaptiveGroups: [
									{
										count: 679,
										dimensions: {
											pipelineId: "p-events",
											errorFamily: "deserialization",
											errorType: "missing_field",
										},
									},
									{
										count: 44,
										dimensions: {
											pipelineId: "p-events",
											errorFamily: "deserialization",
											errorType: "null_value",
										},
									},
								],
							},
						],
					},
				},
				errors: null,
			});
		};
		const { from, to } = checkedHour(NOW);
		expect([from, to]).toEqual([
			Date.parse("2026-10-16T09:00:00Z"),
			Date.parse("2026-10-16T10:00:00Z"),
		]);
		const dropped = await droppedRows(fetcher, "account-1", "read-token", from, to);
		expect(asked[0]?.url).toBe(GRAPHQL_URL);
		expect(new Headers(asked[0]?.init.headers).get("authorization")).toBe("Bearer read-token");
		expect(JSON.parse(asked[0]?.init.body as string)).toEqual({
			query: DROPPED_ROWS_QUERY,
			variables: { account: "account-1", from: "2026-10-16T09:00:00Z", to: "2026-10-16T09:59:59Z" },
		});
		expect(DROPPED_ROWS_QUERY).toContain("pipelinesUserErrorsAdaptiveGroups");
		expect(dropped.rows).toEqual([
			{
				pipeline_id: "p-events",
				error_family: "deserialization",
				error_type: "missing_field",
				count: 679,
			},
			{
				pipeline_id: "p-events",
				error_family: "deserialization",
				error_type: "null_value",
				count: 44,
			},
		]);
		expect(dropped.error).toBeUndefined();
	});

	it("says why they could not be read: a refusal, GraphQL's errors, no answer", async () => {
		const read = (answer: () => Promise<Response>) =>
			droppedRows(answer, "account-1", "read-token", NOW - HOUR, NOW);
		expect(
			(
				await read(async () =>
					Response.json({ errors: [{ message: "not authorized" }] }, { status: 403 }),
				)
			).error,
		).toBe("Cloudflare's GraphQL Analytics API answered 403: not authorized");
		expect(
			(
				await read(async () =>
					Response.json({ data: null, errors: [{ message: "unknown field" }] }),
				)
			).error,
		).toContain("unknown field");
		expect(
			(
				await read(async () => {
					throw new TypeError("fetch failed");
				})
			).error,
		).toBe("Cloudflare's GraphQL Analytics API could not be reached (TypeError)");
		expect((await read(async () => new Response("<html>", { status: 502 }))).error).toContain(
			"502",
		);
	});
});

describe("the check", () => {
	const window = checkedHour(NOW);

	it("is ok with nothing late, failed, waiting or dropped", async () => {
		const health = await healthOf(
			{
				heartbeats: async () => [beat({ ok_at: NOW - HOUR, due_at: NOW + HOUR })],
				dailyJob: async () => ({
					started_at: NOW - 7 * HOUR,
					ended_at: NOW - 7 * HOUR + 4 * MINUTE,
					exit_code: 0,
					reason: null,
				}),
				erasures: async () => ({ pending: 1, oldest_pending_at: NOW - 47 * HOUR }),
				dropped: async (from, to) => ({ from, to, rows: [] }),
				version: { id: "v-2", tag: "", timestamp: "2026-10-16T09:00:00Z" },
			},
			NOW,
			window,
		);
		expect(health).toMatchObject({
			status: "ok",
			problems: [],
			version: { id: "v-2", tag: null },
			heartbeats: [{ name: "cron", state: "ok" }],
		});
	});

	it("names each problem: late, the daily job failed, an erasure over 48 hours, rows dropped", async () => {
		const health = await healthOf(
			{
				heartbeats: async () => [
					beat({ name: "cron", ok_at: NOW - 3 * HOUR, due_at: NOW - HOUR + 10 * MINUTE }),
					beat({ name: "alarm:late_index", ok_at: NOW - MINUTE, due_at: NOW + HOUR }),
				],
				dailyJob: async () => ({
					started_at: NOW - 7 * HOUR,
					ended_at: NOW - 7 * HOUR + 30 * MINUTE,
					exit_code: null,
					reason: "Error: ran past 30 minutes",
				}),
				erasures: async () => ({ pending: 2, oldest_pending_at: NOW - 49 * HOUR }),
				dropped: async (from, to) => ({
					from,
					to,
					rows: [
						{
							pipeline_id: "p-events",
							error_family: "deserialization",
							error_type: "type_mismatch",
							count: 3,
						},
						{
							pipeline_id: "p-events",
							error_family: "deserialization",
							error_type: "missing_field",
							count: 2,
						},
						{
							pipeline_id: "p-persons",
							error_family: "deserialization",
							error_type: "parse_failure",
							count: 1,
						},
					],
				}),
			},
			NOW,
			window,
		);
		expect(health.status).toBe("unhealthy");
		expect(health.problems.map((p) => [p.code, p.subject])).toEqual([
			["late", "cron"],
			["daily_job_failed", "daily_job"],
			["erasure_waiting", "erasures"],
			["rows_dropped", "p-events"],
			["rows_dropped", "p-persons"],
		]);
		expect(health.problems[2]?.detail).toContain("2 erasures waiting");
		expect(health.problems[3]?.detail).toBe(
			"5 rows dropped between 2026-10-16T09:00:00.000Z and 2026-10-16T10:00:00.000Z: 3 deserialization/type_mismatch, 2 deserialization/missing_field",
		);
	});

	it("says a daily job the cron could not start, at once and until it does", async () => {
		const reason =
			"the daily job needs R2_SQL_ACCOUNT_ID, R2_SQL_BUCKET, R2_CATALOG_TOKEN, ERASURE_TOKEN and PUBLIC_URL";
		// A first deployment, a token missing: its start has never gone well, and failing was unsaid.
		const never = await healthOf(
			{
				heartbeats: async () => [
					beat({ name: "cron", ok_at: NOW, due_at: NOW + CRON_ALLOWANCE_MS }),
					beat({
						name: "cron:daily_job",
						failed_at: NOW - HOUR,
						error: reason,
						due_at: NOW + 20 * HOUR,
					}),
				],
				dailyJob: async () => null,
			},
			NOW,
			window,
		);
		expect(never.status).toBe("unhealthy");
		expect(never.problems).toEqual([
			{
				code: "daily_job_not_started",
				subject: "daily_job",
				detail: `the cron could not start it at ${new Date(NOW - HOUR).toISOString()}: ${reason}; it has never started`,
			},
		]);
		// Started since: nothing to say.
		const started = await healthOf(
			{
				heartbeats: async () => [
					beat({
						name: "cron:daily_job",
						ok_at: NOW,
						failed_at: NOW - 24 * HOUR,
						error: reason,
						due_at: NOW + DAILY_ALLOWANCE_MS,
					}),
				],
			},
			NOW,
			window,
		);
		expect(started.problems).toEqual([]);
	});

	it("expects the daily job's start from the cron's first run, so one that never starts is late", async () => {
		const { health } = object();
		const namespace = namespaceOf(health);
		await expectDailyStart(namespace, NOW);
		// Every hour after, the deadline the first set stands.
		await expectDailyStart(namespace, NOW + HOUR);
		expect(await health.heartbeats()).toContainEqual({
			name: "cron:daily_job",
			ok_at: null,
			failed_at: null,
			error: null,
			due_at: NOW + DAILY_ALLOWANCE_MS,
		});
		// Not started at its hour: failing keeps the deadline, and past it the job is late.
		await health.beat("cron:daily_job", { ok: false, error: "no container" }, NOW + 3 * HOUR);
		const late = await healthOf(
			{ heartbeats: () => health.heartbeats() },
			NOW + DAILY_ALLOWANCE_MS + MINUTE,
			window,
		);
		expect(late.problems).toContainEqual({
			code: "late",
			subject: "cron:daily_job",
			detail: expect.stringContaining("never went well, and last failed at"),
		});
		// Before the deadline it is said too, as failing: the hour it failed, not a day on.
		const failing = await healthOf(
			{ heartbeats: () => health.heartbeats() },
			NOW + 4 * HOUR,
			window,
		);
		expect(failing.problems.map((p) => p.code)).toContain("daily_job_not_started");
	});

	it("says a run that started and was never seen to end, once past its cap and the grace", async () => {
		const run = (started_at: number) => ({
			dailyJob: async () => ({ started_at, ended_at: null, exit_code: null, reason: null }),
		});
		// Going still, inside the half hour a run may take and the grace: nothing to say.
		const going = await healthOf(run(NOW - RUN_CAP_MS - DAILY_END_GRACE_MS), NOW, window);
		expect(going.problems).toEqual([]);
		const lost = await healthOf(run(NOW - RUN_CAP_MS - DAILY_END_GRACE_MS - 1), NOW, window);
		expect(lost.status).toBe("unhealthy");
		expect(lost.problems).toEqual([
			{
				code: "daily_job_unfinished",
				subject: "daily_job",
				detail: expect.stringContaining("was never seen to end"),
			},
		]);
	});

	it("says what it could not read, and leaves out what the deployment does not bind", async () => {
		const health = await healthOf(
			{
				heartbeats: async () => {
					throw new Error("the object is down");
				},
				dropped: async (from, to) => ({
					from,
					to,
					rows: [],
					error: "Cloudflare's GraphQL Analytics API answered 403",
				}),
			},
			NOW,
			window,
		);
		expect(health.problems).toEqual([
			{ code: "unreadable", subject: "heartbeats", detail: "could not be read (Error)" },
			{
				code: "dropped_rows_unread",
				subject: "pipelines",
				detail: "Cloudflare's GraphQL Analytics API answered 403",
			},
		]);
		expect(health).toMatchObject({
			heartbeats: null,
			daily_job: null,
			erasures: null,
			version: null,
		});
	});
});

describe("a project's budget", () => {
	const window = checkedHour(NOW);
	const use = (spent: number, projected: number | null) => ({
		project: "shop",
		budget: 50,
		month: "2026-10",
		events: 1_000,
		spent,
		costs: { events: spent - 1, recordings: 1, evaluations: 0 },
		projected,
	});
	const notices = (spent: number, projected: number | null) =>
		budgetNotices(use(spent, projected)).map(({ notice }) => notice);

	it("is a notice past 50, 80 and 100%, its share in the subject so each is its own issue", () => {
		expect(notices(10, 20)).toEqual([]);
		expect(budgetNotices(use(26, 45))).toEqual([
			{
				mark: "50",
				notice: {
					code: "budget",
					subject: "shop 50%",
					detail:
						"2026-10 has cost $26.00 of its $50.00 budget: 1000 events $25.00, recordings $1.00, AI evaluations $0.00; on pace for $45.00 by the month's end",
				},
			},
		]);
		expect(notices(51, null)).toEqual([
			{
				code: "budget",
				subject: "shop 100%",
				detail:
					"2026-10 has cost $51.00 of its $50.00 budget: 1000 events $50.00, recordings $1.00, AI evaluations $0.00; past it, its visitors are sampled",
			},
			{
				code: "budget_sampling",
				subject: "shop 1/2",
				detail:
					"2026-10 has cost $51.00 of its $50.00 budget: 1000 events $50.00, recordings $1.00, AI evaluations $0.00: one visitor in 2 is kept, whole, each of their events counted 2 times; the rest are dropped until the month turns",
			},
		]);
	});

	it("is a notice on pace to pass it, before it does", () => {
		expect(budgetNotices(use(41, 75)).map(({ mark }) => mark)).toEqual(["80", "projected"]);
		expect(notices(5, 75)).toEqual([
			{
				code: "budget_projected",
				subject: "shop",
				detail:
					"2026-10 has cost $5.00 of its $50.00 budget: 1000 events $4.00, recordings $1.00, AI evaluations $0.00; on pace for $75.00 by the month's end",
			},
		]);
	});

	it("leaves the deployment ok: a notice beside the problems, not one of them", async () => {
		const health = await healthOf(
			{ budgets: async () => [use(10, 20), { ...use(45, 60), project: "blog" }] },
			NOW,
			window,
		);
		expect(health.status).toBe("ok");
		expect(health.problems).toEqual([]);
		expect(health.notices.map((notice) => [notice.code, notice.subject])).toEqual([
			["budget", "blog 80%"],
			["budget_projected", "blog"],
		]);
		expect(health.budgets).toHaveLength(2);
		const unread = await healthOf(
			{
				budgets: async () => {
					throw new Error("the object is down");
				},
			},
			NOW,
			window,
		);
		expect(unread.problems).toEqual([
			{ code: "unreadable", subject: "budgets", detail: "could not be read (Error)" },
		]);
	});

	it("is logged once a month a mark, from the cron, and a failure to tell fails nothing else", async () => {
		const errors = vi.spyOn(console, "error").mockImplementation(() => {});
		vi.spyOn(console, "log").mockImplementation(() => {});
		const told = new Set<string>();
		const sampled: string[] = [];
		const budgets = {
			sample: async (month: ReturnType<typeof use>, n: number) => {
				sampled.push(`${month.project} ${n}`);
			},
			uses: async () => [use(10, 20), { ...use(45, 60), project: "blog" }],
			tell: async (month: ReturnType<typeof use>, mark: string) => {
				if (mark === "projected") throw new Error("the usage object is down");
				const key = `${month.project} ${mark}`;
				if (told.has(key)) return false;
				told.add(key);
				return true;
			},
		};
		await checkHealth({}, NOW, budgets);
		await checkHealth({}, NOW + HOUR, budgets);
		const logged = errors.mock.calls.map((call) => call[0]);
		expect(logged.filter((line) => line === "health: budget blog 80%")).toHaveLength(1);
		expect(logged).not.toContain("health: budget_projected blog");
		expect(logged.filter((line) => line === "budget not told")).toHaveLength(2);
		// Each project's day held to its budget every hour, every visitor kept below it.
		expect(sampled).toEqual(["shop 1", "blog 1", "shop 1", "blog 1"]);
		// Past the budget, the project samples its visitors, and says so once.
		errors.mockClear();
		sampled.length = 0;
		budgets.uses = async () => [{ ...use(56, 80), project: "shop" }];
		await checkHealth({}, NOW, budgets);
		await checkHealth({}, NOW + HOUR, budgets);
		expect(sampled).toEqual(["shop 4", "shop 4"]);
		expect(
			errors.mock.calls.filter((call) => call[0] === "health: budget_sampling shop 1/4"),
		).toHaveLength(1);
	});
});

describe("a live alert's hours held to the table (API.md §5.29)", () => {
	const window = { from: NOW - 60 * MINUTE, to: NOW };

	it("tells one past 5% apart as a notice, leaving the deployment ok", async () => {
		const health = await healthOf(
			{
				liveDrift: async () => [
					{
						project: "shop",
						alert_id: "a1",
						name: "Checkouts surged",
						hour: Date.parse("2026-10-02T10:00:00Z"),
						live: 90,
						stored: 100,
						share: 0.1,
					},
				],
			},
			NOW,
			window,
		);
		expect(health.status).toBe("ok");
		expect(health.notices).toEqual([
			{
				code: "live_alert_drift",
				subject: "shop a1",
				detail:
					'the live alert "Checkouts surged" counted 90 events that arrived in the hour from 2026-10-02T10:00:00.000Z, where the events table holds 100 (10% apart): its counts and what it told from them are provisional',
			},
		]);
	});
});
