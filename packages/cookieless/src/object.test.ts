// The object itself: CookielessDO in workerd, on real SQLite, with real alarms —
// salts made once a day under the current scheme, kept while their day may be
// hashed, and deleted after; a salt made before schemes kept through the
// table's migration as PostHog's; and a visitor-day's state, deleted with its
// day's salt, its identifies kept with their times, through the table's migration.

import { runDurableObjectAlarm, runInDurableObject } from "cloudflare:test";
import { env } from "cloudflare:workers";
import { COOKIELESS_SENTINEL, type WireEvent } from "@plovent/wire-posthog";
import { beforeEach, describe, expect, it } from "vitest";
import { saltWindow, toYYYYMMDDInTimezoneSafe } from "./hash.ts";
import { CURRENT_SCHEME, POSTHOG_SCHEME } from "./identity.ts";
import {
	forgetKeptSalts,
	objectCookielessStore,
	SALTS_OBJECT,
	STATE_SHARDS,
	shardOf,
	stateObjectName,
} from "./object.ts";
import { applyCookieless } from "./step.ts";

let runs = 0;
let saltsName = "";

beforeEach(() => {
	runs++;
	// Each test its own salts object, so that one's days do not reach another's.
	saltsName = `${SALTS_OBJECT}-test-${runs}-${Math.floor(Math.random() * 1e9)}`;
	forgetKeptSalts();
});

const salts = () => env.COOKIELESS.getByName(saltsName);
const today = (now = Date.now()) => toYYYYMMDDInTimezoneSafe(now, undefined, "UTC");
const dayBefore = (day: string, days: number) =>
	new Date(Date.parse(`${day}T00:00:00Z`) - days * 86_400_000).toISOString().slice(0, 10);

const alarmOf = (stub: ReturnType<typeof salts>) =>
	runInDurableObject(stub, (_object, state) => state.storage.getAlarm());

const tablesOf = (stub: ReturnType<typeof salts>) =>
	runInDurableObject(stub, (_object, state) =>
		state.storage.sql.exec("SELECT name FROM sqlite_master WHERE type = 'table'").toArray(),
	);

describe("salts", () => {
	it("are 128 random bits a day, made once, the same to every caller", async () => {
		const now = Date.now();
		const first = await salts().salt(today(now), now);
		const again = await salts().salt(today(now), now);
		expect(first?.salt).toHaveLength(16);
		expect(Array.from(again?.salt ?? [])).toEqual(Array.from(first?.salt ?? []));
		const yesterday = await salts().salt(dayBefore(today(now), 1), now);
		expect(Array.from(yesterday?.salt ?? [])).not.toEqual(Array.from(first?.salt ?? []));
		expect(await salts().days()).toEqual([dayBefore(today(now), 1), today(now)].sort());
	});

	it("are made under the current scheme, and keep it", async () => {
		const now = Date.now();
		expect((await salts().salt(today(now), now))?.scheme).toBe(CURRENT_SCHEME);
		expect((await salts().salt(today(now), now))?.scheme).toBe(CURRENT_SCHEME);
	});

	it("made before schemes were kept, are kept through the table's migration as PostHog's", async () => {
		const now = Date.now();
		const before = crypto.getRandomValues(new Uint8Array(16));
		const window = saltWindow(today(now));
		// The table as it was made before schemes, with today's salt in it.
		await runInDurableObject(salts(), (_object, state) => {
			state.storage.sql.exec(
				"CREATE TABLE salts (day TEXT PRIMARY KEY, salt BLOB NOT NULL, until INTEGER NOT NULL)",
			);
			state.storage.sql.exec(
				"INSERT INTO salts (day, salt, until) VALUES (?, ?, ?)",
				today(now),
				before.buffer,
				window?.until,
			);
		});
		const kept = await salts().salt(today(now), now);
		expect(Array.from(kept?.salt ?? [])).toEqual(Array.from(before));
		expect(kept?.scheme).toBe(POSTHOG_SCHEME);
		// The next day's salt is the current scheme's, beside it.
		const yesterday = await salts().salt(dayBefore(today(now), 1), now);
		expect(yesterday?.scheme).toBe(CURRENT_SCHEME);
		expect((await salts().salt(today(now), now))?.scheme).toBe(POSTHOG_SCHEME);
		expect(await salts().days()).toEqual([dayBefore(today(now), 1), today(now)]);
		const columns = await runInDurableObject(salts(), (_object, state) =>
			state.storage.sql
				.exec<{ name: string }>("PRAGMA table_info(salts)")
				.toArray()
				.map((column) => column.name),
		);
		expect(columns).toEqual(["day", "salt", "until", "scheme"]);
	});

	it("are made again under the current scheme after the sweep empties the object", async () => {
		const now = Date.now();
		await salts().salt(today(now), now);
		await salts().sweep(saltWindow(today(now))?.until as number);
		expect(await tablesOf(salts())).toEqual([]);
		const again = await salts().salt(today(now), now);
		expect(again?.scheme).toBe(CURRENT_SCHEME);
		expect(await salts().days()).toEqual([today(now)]);
	});

	it("are never made for a day that may not be hashed now", async () => {
		const now = Date.now();
		expect(await salts().salt(dayBefore(today(now), 6), now)).toBeNull();
		expect(await salts().salt("2099-01-01", now)).toBeNull();
		expect(await salts().salt("not-a-day", now)).toBeNull();
		expect(await salts().days()).toEqual([]);
		expect(await tablesOf(salts())).toEqual([]);
	});

	it("are deleted when their day's window closes, by alarm, the next one's alarm set", async () => {
		const now = Date.now();
		const older = dayBefore(today(now), 2);
		await salts().salt(older, now);
		await salts().salt(today(now), now);
		const olderUntil = saltWindow(older)?.until as number;
		const todayUntil = saltWindow(today(now))?.until as number;
		expect(await alarmOf(salts())).toBe(olderUntil);

		// Swept just before the older closes: both kept.
		await salts().sweep(olderUntil - 1);
		expect(await salts().days()).toEqual([older, today(now)]);
		// At its close: it goes, and the alarm moves to today's.
		await salts().sweep(olderUntil);
		expect(await salts().days()).toEqual([today(now)]);
		expect(await alarmOf(salts())).toBe(todayUntil);
		// At today's: nothing is left, not even the table.
		await salts().sweep(todayUntil);
		expect(await salts().days()).toEqual([]);
		expect(await tablesOf(salts())).toEqual([]);
		expect(await alarmOf(salts())).toBeNull();
	});

	it("runs its sweep from the alarm itself", async () => {
		const now = Date.now();
		// A day whose window is open now, the earliest that still is.
		let oldest = today(now);
		while ((saltWindow(dayBefore(oldest, 1))?.until ?? 0) > now) oldest = dayBefore(oldest, 1);
		await salts().salt(oldest, now);
		await salts().salt(today(now), now);
		expect(await runDurableObjectAlarm(salts())).toBe(true);
		// The alarm ran at its time's real now: only salts whose window closed by then went.
		const left = await salts().days();
		expect(left).toContain(today(now));
		expect(await alarmOf(salts())).toBe(saltWindow(left[0] as string)?.until);
	});
});

describe("the store over the objects", () => {
	it("asks the salts' object once an isolate a day, and again after forgetting", async () => {
		const store = objectCookielessStore(env.COOKIELESS);
		const now = Date.now();
		const first = await store.salt(today(now), now);
		const again = await store.salt(today(now), now);
		expect(again).toBe(first);
		forgetKeptSalts();
		// PostHog's "should work even if the local salt map is torn down": the object still has it.
		const fromObject = await store.salt(today(now), now);
		expect(fromObject).not.toBe(first);
		expect(Array.from(fromObject?.salt ?? [])).toEqual(Array.from(first?.salt ?? []));
		expect(fromObject?.scheme).toBe(first?.scheme);
	});

	it("keeps a visitor's day in one of the day's objects, by their base hash", async () => {
		const store = objectCookielessStore(env.COOKIELESS);
		const project = `p${runs}x${Math.floor(Math.random() * 1e9)}`;
		const now = Date.now();
		const event = (at: number): WireEvent => ({
			event: "$pageview",
			distinct_id: COOKIELESS_SENTINEL,
			timestamp: new Date(at).toISOString(),
			uuid: crypto.randomUUID(),
			properties: { $cookieless_mode: true, $host: "example.com", $raw_user_agent: "Firefox" },
		});
		const context = {
			project,
			mode: 2 as const,
			timezone: "UTC",
			ip: "192.0.2.10",
			userAgent: null,
			sentAt: null,
			now,
		};
		const [first] = await applyCookieless([event(now)], context, store);
		const [second] = await applyCookieless(
			[event(now + 60_000)],
			{ ...context, now: now + 60_000 },
			store,
		);
		const session = (outcome: typeof first) =>
			outcome?.kind === "kept"
				? (outcome.event.properties as Record<string, unknown>).$session_id
				: null;
		expect(session(first)).toBeTruthy();
		expect(session(second)).toBe(session(first));

		// Its session is in exactly one of the day's objects, which deletes itself with the day.
		const day = today(now);
		let holding = 0;
		for (let shard = 0; shard < STATE_SHARDS; shard++) {
			const stub = env.COOKIELESS.getByName(stateObjectName(project, day, shard));
			const rows = await runInDurableObject(stub, (_object, state) =>
				state.storage.sql
					.exec("SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'sessions'")
					.toArray(),
			);
			if (rows.length === 0) continue;
			holding++;
			const kept = await runInDurableObject(stub, (_object, state) =>
				state.storage.sql.exec("SELECT * FROM sessions").toArray(),
			);
			// A base hash and a session: nothing it was hashed from.
			expect(JSON.stringify(kept)).not.toContain("192.0.2.10");
			expect(JSON.stringify(kept)).not.toContain("Firefox");
			expect(await alarmOf(stub)).toBe(saltWindow(day)?.until);
			await stub.sweep(Date.now());
			expect(
				await runInDurableObject(stub, (_object, state) =>
					state.storage.sql.exec("SELECT name FROM sqlite_master WHERE type = 'table'").toArray(),
				),
			).toEqual([]);
		}
		expect(holding).toBe(1);
	});

	it("counts a visitor's identifies for /flags without writing anything", async () => {
		const store = objectCookielessStore(env.COOKIELESS);
		const project = `p${runs}y${Math.floor(Math.random() * 1e9)}`;
		const day = today();
		const base = "AAECAwQFBgcICQoLDA0ODw";
		expect(await store.identifies(project, day, base)).toBe(0);
		const stub = env.COOKIELESS.getByName(stateObjectName(project, day, shardOf(base)));
		expect(await tablesOf(stub)).toEqual([]);
		await store.track(project, day, [
			{
				base,
				kind: "identify",
				uuid: "0192a0b0-0000-7000-8000-000000000001",
				timestamp: Date.now(),
			},
		]);
		expect(await store.identifies(project, day, base)).toBe(1);
	});

	it("keeps identifies' times, and counts one kept before times were before every event", async () => {
		const store = objectCookielessStore(env.COOKIELESS);
		const project = `p${runs}z${Math.floor(Math.random() * 1e9)}`;
		const day = today();
		const base = "AAECAwQFBgcICQoLDA0ODw";
		const stub = env.COOKIELESS.getByName(stateObjectName(project, day, shardOf(base)));
		// A visitor-day's object as it was made before identifies kept their times.
		await runInDurableObject(stub, (_object, state) => {
			state.storage.sql.exec(`
				CREATE TABLE identifies (base TEXT NOT NULL, uuid TEXT NOT NULL, PRIMARY KEY (base, uuid));
				CREATE TABLE sessions (
					base TEXT NOT NULL, n INTEGER NOT NULL, session_id TEXT NOT NULL, last INTEGER NOT NULL,
					PRIMARY KEY (base, n)
				);
			`);
			state.storage.sql.exec(
				"INSERT INTO identifies (base, uuid) VALUES (?, ?)",
				base,
				"0192a0b0-0000-7000-8000-000000000001",
			);
		});
		const now = Date.now();
		const [anonymous, identify] = await store.track(project, day, [
			// From before any time: the identify kept without one is still before it.
			{ base, kind: "anonymous", uuid: crypto.randomUUID(), timestamp: now - 60_000, clock: null },
			{
				base,
				kind: "identify",
				uuid: "0192a0b0-0000-7000-8000-000000000002",
				timestamp: now,
				clock: now - 5,
			},
		]);
		expect([anonymous?.n, identify?.n]).toEqual([1, 1]);
		const kept = await runInDurableObject(stub, (_object, state) =>
			state.storage.sql.exec("SELECT uuid, at, clock FROM identifies ORDER BY uuid").toArray(),
		);
		expect(kept).toEqual([
			{ uuid: "0192a0b0-0000-7000-8000-000000000001", at: null, clock: null },
			{ uuid: "0192a0b0-0000-7000-8000-000000000002", at: now, clock: now - 5 },
		]);
		expect(await store.identifies(project, day, base)).toBe(2);
	});

	it("spreads base hashes over every shard", () => {
		const seen = new Set<number>();
		for (let i = 0; i < 2_000; i++) {
			const bytes = crypto.getRandomValues(new Uint8Array(16));
			seen.add(shardOf(btoa(String.fromCharCode(...bytes)).replace(/=+$/, "")));
		}
		expect(seen.size).toBe(STATE_SHARDS);
	});
});
