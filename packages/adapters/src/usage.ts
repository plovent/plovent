/**
 * What a project used, against its limits (API.md §3.10, §5.22): the events
 * it stored each UTC day, which its daily quota is held to; and the source
 * maps error tracking fetched for it each hour, and their bytes, which an
 * hourly budget is held to. One Durable Object a project, `UsageDO`.
 *
 * ## Counted in the isolate, kept in the object
 *
 * Every stored batch adding to one object would put a round trip behind
 * every request, and the object at the mercy of the project's busiest
 * minute. So each isolate counts what its requests stored, and adds it to
 * the object at most every `FLUSH_MS`, off the response path, hearing the
 * day's total back each time. A project is over its quota once that total
 * and what the isolate has not added yet reach it. An isolate that has not
 * heard from the object today asks it, off the response path, and admits
 * meanwhile. So a quota holds to within what the isolates store between
 * their flushes — seconds of traffic, not a day's — and what an isolate
 * counted and never added, as it was stopped, is not counted.
 *
 * ## The default
 *
 * A project token ships in the page, so without a quota a stranger can make
 * a deployment store as much as it likes. `DEFAULT_DAILY_EVENT_QUOTA`, a
 * million events a UTC day, is far above a small or medium site — the test
 * deployment's three sites store a few thousand — and holds a flood to some
 * thirty million events a month, whose ingest and storage cost about $9
 * (`pnpm bench:month`), and whose rows every later question would read. A
 * project sets its own, or false for none, in `PROJECTS`; `DAILY_EVENT_QUOTA`
 * sets every project's.
 */

import type { Meter, Tenant, TenantResolver, UsageRecord } from "@plovent/ingest";
import { objectSql } from "@plovent/schema";
import { DurableObject } from "cloudflare:workers";

/** Events a project stores a UTC day unless it, or `DAILY_EVENT_QUOTA`, says. */
export const DEFAULT_DAILY_EVENT_QUOTA = 1_000_000;

/** How often, at most, an isolate adds what it counted to a project's object. */
export const FLUSH_MS = 10_000;

/** Days a project's object keeps its days' totals, and hours its fetches. */
const DAYS_KEPT = 8;
const HOURS_KEPT = 48;

const HOUR_MS = 3_600_000;

/** A project's usage, as its object keeps it. */
export interface UsageStore {
	/** Adds stored events to a UTC day, `YYYY-MM-DD`: the day's total after. */
	addEvents(day: string, events: number): Promise<number>;
	/** A UTC day's stored events. */
	events(day: string): Promise<number>;
	/**
	 * One source map fetch taken from an hour, epoch ms of its start, unless
	 * the hour's fetches or bytes are spent: the bytes it has left, or null.
	 */
	takeFetch(hour: number, fetches: number, bytes: number): Promise<number | null>;
	/** Adds what a fetch read to its hour. */
	addFetchBytes(hour: number, bytes: number): Promise<void>;
}

const SCHEMA = `
CREATE TABLE IF NOT EXISTS days (
	day TEXT PRIMARY KEY,
	events INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS fetch_hours (
	hour INTEGER PRIMARY KEY,
	fetches INTEGER NOT NULL,
	bytes INTEGER NOT NULL
);
`;

/** A UTC day, as `days` keys it. */
export function utcDay(ms: number): string {
	return new Date(ms).toISOString().slice(0, 10);
}

/** The start of the hour `ms` is in. */
export function hourOf(ms: number): number {
	return Math.floor(ms / HOUR_MS) * HOUR_MS;
}

/** A project's usage, `usage:<project>`: its days' events and its hours' fetches. */
export class UsageDO<Env = unknown> extends DurableObject<Env> {
	private held: SqlStorage | null = null;
	private ready = false;

	/** The object's SQL, held to Cloudflare's limits where its env sets `SQL_LIMITS_STRICT`. */
	private get sql(): SqlStorage {
		this.held ??= objectSql(this.ctx.storage.sql, this.env);
		if (!this.ready) {
			this.held.exec(SCHEMA);
			this.ready = true;
		}
		return this.held;
	}

	async addEvents(day: string, events: number): Promise<number> {
		const sql = this.sql;
		const total = sql
			.exec<{ events: number }>(
				`INSERT INTO days (day, events) VALUES (?, ?)
				 ON CONFLICT (day) DO UPDATE SET events = events + excluded.events
				 RETURNING events`,
				day,
				Math.max(0, Math.round(events)),
			)
			.one().events;
		const oldest = utcDay(Date.parse(`${day}T00:00:00Z`) - DAYS_KEPT * 86_400_000);
		sql.exec("DELETE FROM days WHERE day < ?", oldest);
		return total;
	}

	async events(day: string): Promise<number> {
		return (
			this.sql.exec<{ events: number }>("SELECT events FROM days WHERE day = ?", day).toArray()[0]
				?.events ?? 0
		);
	}

	async takeFetch(hour: number, fetches: number, bytes: number): Promise<number | null> {
		const sql = this.sql;
		return this.ctx.storage.transactionSync(() => {
			const row = sql
				.exec<{ fetches: number; bytes: number }>(
					"SELECT fetches, bytes FROM fetch_hours WHERE hour = ?",
					hour,
				)
				.toArray()[0] ?? { fetches: 0, bytes: 0 };
			if (row.fetches >= fetches || row.bytes >= bytes) return null;
			sql.exec(
				`INSERT INTO fetch_hours (hour, fetches, bytes) VALUES (?, 1, 0)
				 ON CONFLICT (hour) DO UPDATE SET fetches = fetches + 1`,
				hour,
			);
			sql.exec("DELETE FROM fetch_hours WHERE hour < ?", hour - HOURS_KEPT * HOUR_MS);
			return bytes - row.bytes;
		});
	}

	async addFetchBytes(hour: number, bytes: number): Promise<void> {
		this.sql.exec(
			`INSERT INTO fetch_hours (hour, fetches, bytes) VALUES (?, 0, ?)
			 ON CONFLICT (hour) DO UPDATE SET bytes = bytes + excluded.bytes`,
			hour,
			Math.max(0, Math.round(bytes)),
		);
	}
}

/** A project's usage object, as a `UsageStore`. */
export function objectUsage(
	namespace: DurableObjectNamespace<UsageDO>,
	project: string,
): UsageStore {
	const stub = () => namespace.getByName(`usage:${project}`);
	return {
		addEvents: (day, events) => stub().addEvents(day, events),
		events: (day) => stub().events(day),
		takeFetch: (hour, fetches, bytes) => stub().takeFetch(hour, fetches, bytes),
		addFetchBytes: async (hour, bytes) => {
			await stub().addFetchBytes(hour, bytes);
		},
	};
}

/** A `UsageStore` in memory: tests', and the benchmark's. */
export class MemoryUsageStore implements UsageStore {
	readonly days = new Map<string, number>();
	readonly hours = new Map<number, { fetches: number; bytes: number }>();
	/** Calls made, in order: what a test counts round trips by. */
	readonly calls: string[] = [];

	async addEvents(day: string, events: number): Promise<number> {
		this.calls.push(`addEvents ${day} ${events}`);
		const total = (this.days.get(day) ?? 0) + events;
		this.days.set(day, total);
		return total;
	}

	async events(day: string): Promise<number> {
		this.calls.push(`events ${day}`);
		return this.days.get(day) ?? 0;
	}

	async takeFetch(hour: number, fetches: number, bytes: number): Promise<number | null> {
		this.calls.push(`takeFetch ${hour}`);
		const row = this.hours.get(hour) ?? { fetches: 0, bytes: 0 };
		if (row.fetches >= fetches || row.bytes >= bytes) return null;
		this.hours.set(hour, { ...row, fetches: row.fetches + 1 });
		return bytes - row.bytes;
	}

	async addFetchBytes(hour: number, bytes: number): Promise<void> {
		this.calls.push(`addFetchBytes ${hour} ${bytes}`);
		const row = this.hours.get(hour) ?? { fetches: 0, bytes: 0 };
		this.hours.set(hour, { ...row, bytes: row.bytes + bytes });
	}
}

/** What an isolate knows of a project's day. */
interface Day {
	day: string;
	/** The object's total when last heard; null before this isolate has heard it today. */
	total: number | null;
	/** Counted here and not yet added to the object. */
	pending: number;
	/** When this isolate last began adding to the object, epoch ms. */
	flushedAt: number;
	/** A call to the object in flight: an add, or a read. */
	busy: boolean;
}

export interface DailyQuotasOptions {
	/** Each project's usage: its object. */
	store: (project: string) => UsageStore;
	/** A project's quota where its settings say nothing: `DEFAULT_DAILY_EVENT_QUOTA`. */
	quota?: number | null;
	now?: () => number;
	flushMs?: number;
}

/**
 * Each project's daily event quota, as an isolate holds it: ingest's meter
 * counting what it stored, and the tenants answered with how much is left.
 * One for the isolate: what it counted is shared by its requests.
 */
export class DailyQuotas {
	private readonly days = new Map<string, Day>();
	private readonly options: DailyQuotasOptions;

	constructor(options: DailyQuotasOptions) {
		this.options = options;
	}

	private now(): number {
		return (this.options.now ?? Date.now)();
	}

	/** A project's day as this isolate knows it, begun again when the UTC day turns. */
	private dayOf(project: string): Day {
		const today = utcDay(this.now());
		const known = this.days.get(project);
		if (known?.day === today) return known;
		const fresh: Day = { day: today, total: null, pending: 0, flushedAt: 0, busy: false };
		this.days.set(project, fresh);
		return fresh;
	}

	/** A tenant's quota: its own, the deployment's, or none. */
	quotaOf(tenant: Pick<Tenant, "daily_event_quota">): number | null {
		if (tenant.daily_event_quota !== undefined) return tenant.daily_event_quota;
		return this.options.quota === undefined ? DEFAULT_DAILY_EVENT_QUOTA : this.options.quota;
	}

	/**
	 * Ingest's meter, for one request: each batch's stored events counted
	 * toward its project's day, and added to its object off the response path.
	 */
	meter(waitUntil: (promise: Promise<unknown>) => void): Meter {
		return {
			record: (project: string, usage: UsageRecord) => {
				if (usage.events <= 0) return;
				const day = this.dayOf(project);
				day.pending += usage.events;
				const flushMs = this.options.flushMs ?? FLUSH_MS;
				if (!day.busy && this.now() - day.flushedAt >= flushMs) waitUntil(this.flush(project, day));
			},
		};
	}

	/** What this isolate counted of a project's day, added to its object. */
	private async flush(project: string, day: Day): Promise<void> {
		const taken = day.pending;
		day.pending = 0;
		day.busy = true;
		day.flushedAt = this.now();
		try {
			day.total = await this.options.store(project).addEvents(day.day, taken);
		} catch (error) {
			// Counted again with the next: a call that failed added nothing.
			day.pending += taken;
			console.error("usage not counted", error instanceof Error ? error.message : "error");
		} finally {
			day.busy = false;
		}
	}

	/** A project's day's total, heard from its object, off the response path. */
	private async ask(project: string, day: Day): Promise<void> {
		day.busy = true;
		try {
			const total = await this.options.store(project).events(day.day);
			if (day.total === null) day.total = total;
		} catch (error) {
			console.error("usage not read", error instanceof Error ? error.message : "error");
		} finally {
			day.busy = false;
		}
	}

	/**
	 * The deployment's tenants, each with its quota, and how much of it is
	 * left today: over it once what the project's object has and what this
	 * isolate has not added yet reach it.
	 */
	tenants(
		resolver: TenantResolver,
		waitUntil: (promise: Promise<unknown>) => void,
	): TenantResolver {
		return {
			byToken: async (token) => {
				const tenant = await resolver.byToken(token);
				if (!tenant) return null;
				const quota = this.quotaOf(tenant);
				if (quota === null) return { ...tenant, quota: null };
				const day = this.dayOf(tenant.project_id);
				if (day.total === null && !day.busy) waitUntil(this.ask(tenant.project_id, day));
				const used = (day.total ?? 0) + day.pending;
				return {
					...tenant,
					quota: { events_remaining: Math.max(0, quota - used), over_limit: used >= quota },
				};
			},
		};
	}

	/** A project's day so far: its object's total, and what this isolate has not added yet. */
	async today(project: string): Promise<number> {
		const day = this.dayOf(project);
		const total = await this.options.store(project).events(day.day);
		return total + day.pending;
	}
}

export interface SourceMapBudgetOptions {
	/** Fetches a project may make an hour: scripts, their maps, and the probes for them. */
	fetches: number;
	/** Bytes they may read an hour, together. */
	bytes: number;
	now?: () => number;
}

/** Fetches a project may make an hour, unless `SOURCE_MAP_FETCHES_PER_HOUR` says. */
export const DEFAULT_SOURCE_MAP_FETCHES = 100;

/**
 * Bytes they may read an hour, unless `SOURCE_MAP_BYTES_PER_HOUR` says: ten
 * of the largest responses PostHog's cymbal reads, 25 MB each.
 */
export const DEFAULT_SOURCE_MAP_BYTES = 250_000_000;

/** Projects whose hour is spent, by project, until the hour ends: no call made to learn it again. */
const spentUntil = new Map<string, number>();

/**
 * A project's hourly budget of source map fetches (API.md §5.22), as error
 * tracking's fetcher spends it: each fetch taken before it is made, with the
 * bytes the hour has left, and what it read told after. Once the object says
 * the hour is spent, this isolate refuses the rest of it without asking.
 */
export function sourceMapBudget(
	store: UsageStore,
	project: string,
	options: SourceMapBudgetOptions,
): { take(): Promise<number | null>; spent(bytes: number): Promise<void> } {
	const now = options.now ?? Date.now;
	return {
		async take() {
			const at = now();
			if ((spentUntil.get(project) ?? 0) > at) return null;
			const hour = hourOf(at);
			const left = await store.takeFetch(hour, options.fetches, options.bytes);
			if (left === null) {
				if (spentUntil.size > 1_000) spentUntil.clear();
				spentUntil.set(project, hour + HOUR_MS);
			}
			return left;
		},
		async spent(bytes) {
			if (bytes > 0) await store.addFetchBytes(hourOf(now()), bytes);
		},
	};
}
