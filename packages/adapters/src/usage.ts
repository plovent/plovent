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
 * thirty million events a month, whose ingest and a year's storage cost
 * about $64 past the plan's allowances (`pnpm bench:month`), and whose rows
 * every later question would read. A
 * project sets its own, or false for none, in `PROJECTS`; `DAILY_EVENT_QUOTA`
 * sets every project's.
 *
 * Where neither says, a project with a budget takes its quota from it
 * (`dailyQuotaFor`): `DAILY_SHARES` times the budget's daily share of
 * events, some 4.7 million a day at the default $100, so that past the
 * budget sampling has room to work before a flood is refused; never under
 * `DEFAULT_DAILY_EVENT_QUOTA`, so a budget set low never refuses a site's
 * real traffic. Its budget is
 * what the hourly check last held it to, `PATCH /v0/project/budget`'s
 * among them, else what is configured. A project with none keeps
 * `DEFAULT_DAILY_EVENT_QUOTA`.
 *
 * ## The month's budget
 *
 * The object also keeps each calendar month's events (UTC), recordings'
 * blocks and bytes, and AI evaluations' model calls, which a project's
 * `monthly_budget` is held to: events at what they cost to ingest and keep a
 * year past every allowance, `USD_PER_MILLION_EVENTS` a million, as
 * `pnpm bench:month` bills them; a recording's blocks at
 * `USD_PER_MILLION_RECORDING_BLOCKS`, and its bytes at R2's storage for as
 * long as they are kept; an evaluation at what its model's tokens cost on
 * Workers AI, none on the project's own key. It's told, not refused, as Cloudflare's
 * budget alerts are: the hourly check says when the month passes 50, 80 and
 * 100% of it, or is on pace to (`budgetUse`). Past it, the check has the
 * project keep one visitor in `sampleFor` (`samples`, which only rises
 * through a day), each kept visitor's events weighted as many, which
 * capture, ingest and `/s/` read with the project's day (`DailyQuotas`).
 * The daily quota holds the events taken, a visitor's sampled out among
 * them: each cost a Worker, at capture or in ingest, so the quota still
 * bounds what a stranger with the token can make a deployment pay for,
 * however few are kept.
 * `DEFAULT_MONTHLY_BUDGET` where it says nothing; `MONTHLY_BUDGET` sets every
 * project's.
 */

import {
	type BotSample,
	type BotTally,
	type BotVerdict,
	MAX_SAMPLE,
	type Meter,
	type Tenant,
	type TenantResolver,
	type UsageRecord,
} from "@plovent/ingest";
import {
	ARM_SEPARATOR,
	dailyQuotaFor,
	objectSql,
	PRICING,
	USD_PER_MILLION_EVENTS,
	RECORDINGS_PER_ARM,
	USD_PER_MILLION_RECORDING_BLOCKS,
} from "@plovent/schema";
import { retryable } from "cloudflare:durable-objects";
import { DurableObject } from "cloudflare:workers";

export { DAILY_SHARES, dailyQuotaFor, DEFAULT_DAILY_EVENT_QUOTA } from "@plovent/schema";

/**
 * What a project's events may cost a month, in US dollars, unless it, or
 * `MONTHLY_BUDGET`, says: some 47 million events at `USD_PER_MILLION_EVENTS`,
 * past what the daily quota lets through a month, with room for what else it
 * keeps.
 */
export const DEFAULT_MONTHLY_BUDGET = 100;

/** The shares of a budget the hourly check tells of, in percent. */
export const BUDGET_MARKS = [50, 80, 100] as const;

/**
 * The most arm entries an isolate holds for a project's day, and an add
 * takes: an arm needs `RECORDINGS_PER_ARM` sessions, so a few hundred cover
 * every running experiment's arms, and no flood of sessions grows either.
 */
export const MAX_ARM_ENTRIES = 500;

/** The UTC day before one, `YYYY-MM-DD`. */
const dayBefore = (day: string): string =>
	new Date(Date.parse(`${day}T00:00:00Z`) - 86_400_000).toISOString().slice(0, 10);

/** How often, at most, an isolate adds what it counted to a project's object. */
export const FLUSH_MS = 10_000;

/**
 * The bytes of rows a day's quota takes for each of its events: 8 KB, six
 * times a posthog-js event with its person as sent to the stream (1,354
 * bytes, DESIGN.md), so a day's rows are held to its events' quota times
 * this, 37 GB at the default budget, and a project over either is over its
 * quota. The count of events alone let 4.6 million of a person holding all
 * they may through a day, 2.3 TB. It follows the project's budget and
 * `daily_event_quota` as the events' does, and has no setting of its own.
 */
export const QUOTA_BYTES_PER_EVENT = 8_000;

/**
 * Days the object keeps what capture left out, marked or refused as bots'
 * or over a rate limit (API.md §4.9): about three months, for an owner to
 * find a day their numbers fell and see why.
 */
export const BOT_DAYS_KEPT = 92;
/**
 * Days a project's object keeps its days' totals, and their visitors
 * sampled out: as long as the bot audit, whose shares are of each day's
 * events taken. 92 rows of each. Hours it keeps its fetches.
 */
const DAYS_KEPT = BOT_DAYS_KEPT;
const HOURS_KEPT = 48;
/** Months the object keeps its months' totals, and what it told of each. */
const MONTHS_KEPT = 13;
/** The newest events of each verdict and reason the object keeps to show. */
export const BOT_SAMPLES_KEPT = 20;
/**
 * The most bots by name, and networks, the object counts a day, and an
 * isolate holds between adding to it: the first to come, each counted in
 * full; every other one's events counted together as the day's rest, so a
 * flood of user agents or addresses never grows the object past them.
 */
export const BOT_NAMES_KEPT = 50;
export const BOT_NETWORKS_KEPT = 50;
/** How a tally and the object write the rest past those kept: no bot's name, no network's ASN. */
const OTHER_NAME = "";
const OTHER_ASN = -1;
/** A network the object counts with no ASN known. */
const UNKNOWN_ASN = 0;
/**
 * The most of each verdict and reason an isolate holds to show between
 * adding to the object, the newest: so a flood of one kind leaves room for
 * the rest.
 */
const BOT_SAMPLES_PENDING = 5;

const DAY_MS = 86_400_000;
/** The whole days before today a month's pace is taken from. */
const PACE_DAYS = 7;

const HOUR_MS = 3_600_000;

/** A project's usage, as its object keeps it. */
export interface UsageStore {
	/**
	 * Adds stored events to a UTC day, `YYYY-MM-DD`, what else it kept to its
	 * month, and the events it took and dropped, their visitors sampled out:
	 * the day's taken after.
	 */
	addEvents(
		day: string,
		events: number,
		spend?: Spend,
		sampledOut?: number,
		bots?: BotTally,
		/** The stored events' rows, in bytes as sent to the stream. */
		bytes?: number,
	): Promise<DayTotal>;
	/**
	 * A UTC day's events taken: those stored, and those dropped as their
	 * visitors were sampled out, which cost a Worker all the same. What the
	 * daily quota holds.
	 */
	events(day: string): Promise<number>;
	/** A UTC day's events taken, and the one visitor in how many it keeps. */
	day(day: string): Promise<DayTotal>;
	/**
	 * Counts recorded sessions toward their experiment arms' UTC day (API.md
	 * §5.8): each `<flag>\0<variant>\0<session>`, kept while its arm has
	 * fewer than `perArm` that day. The arms, `<flag>\0<variant>`, that have
	 * them all, after.
	 */
	addArms?(day: string, entries: readonly string[], perArm: number): Promise<string[]>;
	/**
	 * Keeps one visitor in at least `n` for the rest of a UTC day: never fewer
	 * than it kept, so a visitor left out is left out until the day turns.
	 * And holds the day to `budget` where given, the budget the hourly check
	 * read, null for none, which the quota is taken from (`dailyQuotaFor`).
	 * The day's rate after.
	 */
	sample(day: string, n: number, budget?: number | null): Promise<number>;
	/** A UTC month's stored events, `YYYY-MM`, and each day's kept from `from` on. */
	spending(month: string, from: string): Promise<Spending>;
	/** Keeps that a month's mark was told of: true the first time, false after. */
	told(month: string, mark: string): Promise<boolean>;
	/**
	 * One source map fetch taken from an hour, epoch ms of its start, unless
	 * the hour's fetches or bytes are spent: the bytes it has left, or null.
	 */
	takeFetch(hour: number, fetches: number, bytes: number): Promise<number | null>;
	/** Adds what a fetch read to its hour. */
	addFetchBytes(hour: number, bytes: number): Promise<void>;
	/**
	 * What capture left out, marked or refused from a UTC day on, to one
	 * where given, as the object keeps it (API.md §4.9): each day's events by
	 * verdict and reason, by bot and by network, the newest few of each
	 * verdict and reason, newest first, and each day's events taken.
	 */
	bots(from: string, to?: string): Promise<BotAudit>;
}

/** What capture left out, marked or refused, as a project's object keeps it (API.md §4.9). */
export interface BotAudit {
	/** Each day's events by verdict and reason, the oldest day first. */
	days: Array<{ day: string; verdict: BotVerdict; reason: string; events: number }>;
	/**
	 * Each day's events by verdict and bot: its name, else its first
	 * reason; null for the rest past `BOT_NAMES_KEPT` that day. The oldest
	 * day first.
	 */
	names: Array<{
		day: string;
		verdict: BotVerdict;
		name: string | null;
		reason: string;
		events: number;
	}>;
	/**
	 * Each day's events by verdict and network: its ASN and organisation,
	 * both null where unknown, or `other` for the rest past
	 * `BOT_NETWORKS_KEPT` that day. The oldest day first.
	 */
	networks: Array<{
		day: string;
		verdict: BotVerdict;
		asn: number | null;
		as_organization: string | null;
		other: boolean;
		events: number;
	}>;
	/** Each day's events taken, stored, sampled out and left out as bots': what shares are of. */
	taken: Array<{ day: string; events: number }>;
	/** The newest of each verdict and reason, newest first. */
	samples: BotSample[];
}

/** A day past any the object keeps: a read's end where none is given. */
const LAST_DAY = "9999-12-31";

/**
 * `value` where it is one of `kept`, or `kept` has room for it, which it
 * then takes; `other` past `most`.
 */
function keptOf<T>(kept: Set<T>, value: T, other: T, most: number): T {
	if (kept.has(value)) return value;
	if (kept.size >= most) return other;
	kept.add(value);
	return value;
}

/**
 * The ASN a network is counted under: its own while `kept` has room,
 * `UNKNOWN_ASN` for none, `OTHER_ASN` for the rest.
 */
function networkKey(asn: number | null, kept: Set<number>): number {
	if (asn === OTHER_ASN) return OTHER_ASN;
	if (asn === null || asn <= 0) return UNKNOWN_ASN;
	return keptOf(kept, asn, OTHER_ASN, BOT_NETWORKS_KEPT);
}

/** A network's row as the audit reads it, from how it is counted. */
function networkRow(
	day: string,
	verdict: BotVerdict,
	asn: number,
	organization: string | null,
	events: number,
): BotAudit["networks"][number] {
	return {
		day,
		verdict,
		asn: asn > 0 ? asn : null,
		as_organization: asn > 0 ? organization : null,
		other: asn === OTHER_ASN,
		events,
	};
}

/** Each day's taken that took any, the oldest first. */
function takenOf(taken: Map<string, number>): Array<{ day: string; events: number }> {
	return [...taken]
		.filter(([, events]) => events > 0)
		.sort(([a], [b]) => a.localeCompare(b))
		.map(([day, events]) => ({ day, events }));
}

/** A tally's events left out: what the day's quota holds as taken. */
function droppedOf(bots: BotTally | undefined): number {
	return (bots?.counts ?? []).reduce(
		(sum, count) => (count.verdict === "dropped" ? sum + Math.max(0, count.events) : sum),
		0,
	);
}

/** A day's row of `samples`, as read. */
type Sampled = { n: number; dropped: number; held: number; budget: number | null };

/** The rate a day keeps, and the budget it was held to where the hourly check said one. */
const heldOf = (sampled: Sampled): Pick<DayTotal, "sample" | "budget"> => ({
	sample: sampled.n,
	...(sampled.held === 1 ? { budget: sampled.budget } : {}),
});

/** A day's events taken, and the one visitor in how many its project keeps (`sample`); 1 for all. */
export interface DayTotal {
	/** Stored, and dropped as their visitors were sampled out: what the daily quota holds. */
	events: number;
	sample: number;
	/** The budget the hourly check held the day to, null for none; absent before it has. */
	budget?: number | null;
	/** The day's rows, in bytes as sent to the stream: what the quota's bytes hold. */
	bytes?: number;
	/** The experiment arms that have had their day's recordings (`addArms`); absent for none. */
	arms_full?: string[];
}

/** What a project kept besides events, which its budget counts (API.md §3.10). */
export interface Spend {
	/** A recording's blocks written. */
	blocks: number;
	/** Their bytes times the months they are kept. */
	byte_months: number;
	/** AI evaluations' model calls on Workers AI, in US dollars. */
	ai_usd: number;
}

const NO_SPEND: Spend = { blocks: 0, byte_months: 0, ai_usd: 0 };

/** A month's events and spend as its object keeps them, and its last days' events. */
export interface Spending extends Spend {
	events: number;
	days: Array<{ day: string; events: number }>;
}

const SCHEMA = `
CREATE TABLE IF NOT EXISTS days (
	day TEXT PRIMARY KEY,
	events INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS day_bytes (
	day TEXT PRIMARY KEY,
	bytes INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS months (
	month TEXT PRIMARY KEY,
	events INTEGER NOT NULL,
	blocks INTEGER NOT NULL DEFAULT 0,
	byte_months REAL NOT NULL DEFAULT 0,
	ai_usd REAL NOT NULL DEFAULT 0
);
CREATE TABLE IF NOT EXISTS samples (
	day TEXT PRIMARY KEY,
	n INTEGER NOT NULL DEFAULT 1,
	dropped INTEGER NOT NULL DEFAULT 0,
	held INTEGER NOT NULL DEFAULT 0,
	budget REAL
);
CREATE TABLE IF NOT EXISTS told (
	month TEXT NOT NULL,
	mark TEXT NOT NULL,
	PRIMARY KEY (month, mark)
);
CREATE TABLE IF NOT EXISTS fetch_hours (
	hour INTEGER PRIMARY KEY,
	fetches INTEGER NOT NULL,
	bytes INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS bot_days (
	day TEXT NOT NULL,
	verdict TEXT NOT NULL,
	reason TEXT NOT NULL,
	events INTEGER NOT NULL,
	PRIMARY KEY (day, verdict, reason)
);
CREATE TABLE IF NOT EXISTS recording_arms (
	day TEXT NOT NULL,
	arm TEXT NOT NULL,
	session TEXT NOT NULL,
	PRIMARY KEY (day, arm, session)
);
CREATE TABLE IF NOT EXISTS bot_samples (
	id INTEGER PRIMARY KEY AUTOINCREMENT,
	day TEXT NOT NULL,
	verdict TEXT NOT NULL,
	reason TEXT NOT NULL,
	sample TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS bot_names (
	day TEXT NOT NULL,
	verdict TEXT NOT NULL,
	name TEXT NOT NULL,
	reason TEXT NOT NULL,
	events INTEGER NOT NULL,
	PRIMARY KEY (day, verdict, name, reason)
);
CREATE TABLE IF NOT EXISTS bot_networks (
	day TEXT NOT NULL,
	verdict TEXT NOT NULL,
	asn INTEGER NOT NULL,
	as_organization TEXT,
	events INTEGER NOT NULL,
	PRIMARY KEY (day, verdict, asn)
);
`;

/** A UTC day, as `days` keys it. */
export function utcDay(ms: number): string {
	return new Date(ms).toISOString().slice(0, 10);
}

/** A UTC month, as `months` keys it. */
export function utcMonth(ms: number): string {
	return new Date(ms).toISOString().slice(0, 7);
}

/** The month a kept `count` months before `month` is: the oldest kept. */
function monthsBefore(month: string, count: number): string {
	const [year, index] = month.split("-").map(Number) as [number, number];
	const at = new Date(Date.UTC(year, index - 1 - count, 1));
	return utcMonth(at.getTime());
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
			const counted =
				this.held
					.exec("SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'months'")
					.toArray().length > 0;
			this.held.exec(SCHEMA);
			// An object that counted days before it counted months: its month
			// begun from the days it kept, at most the 8 it kept then.
			if (!counted) {
				this.held.exec(
					"INSERT INTO months (month, events) SELECT substr(day, 1, 7), sum(events) FROM days GROUP BY 1",
				);
			}
			this.ready = true;
		}
		return this.held;
	}

	async addEvents(
		day: string,
		events: number,
		spend: Spend = NO_SPEND,
		sampledOut = 0,
		bots?: BotTally,
		bytes = 0,
	): Promise<DayTotal> {
		const sql = this.sql;
		const added = Math.max(0, Math.round(events));
		const dropped = Math.max(0, Math.round(sampledOut));
		const rows = Number.isFinite(bytes) && bytes > 0 ? Math.round(bytes) : 0;
		const kept = (value: number) => (Number.isFinite(value) && value > 0 ? value : 0);
		const month = day.slice(0, 7);
		return this.ctx.storage.transactionSync(() => {
			const total = sql
				.exec<{ events: number }>(
					`INSERT INTO days (day, events) VALUES (?, ?)
					 ON CONFLICT (day) DO UPDATE SET events = events + excluded.events
					 RETURNING events`,
					day,
					added,
				)
				.one().events;
			sql.exec(
				`INSERT INTO months (month, events, blocks, byte_months, ai_usd) VALUES (?, ?, ?, ?, ?)
				 ON CONFLICT (month) DO UPDATE SET
					events = events + excluded.events,
					blocks = blocks + excluded.blocks,
					byte_months = byte_months + excluded.byte_months,
					ai_usd = ai_usd + excluded.ai_usd`,
				month,
				added,
				Math.round(kept(spend.blocks)),
				kept(spend.byte_months),
				kept(spend.ai_usd),
			);
			if (dropped > 0) {
				sql.exec(
					`INSERT INTO samples (day, dropped) VALUES (?, ?)
					 ON CONFLICT (day) DO UPDATE SET dropped = dropped + excluded.dropped`,
					day,
					dropped,
				);
			}
			if (rows > 0) {
				sql.exec(
					`INSERT INTO day_bytes (day, bytes) VALUES (?, ?)
					 ON CONFLICT (day) DO UPDATE SET bytes = bytes + excluded.bytes`,
					day,
					rows,
				);
			}
			if (bots) this.addBots(day, bots);
			const oldest = utcDay(Date.parse(`${day}T00:00:00Z`) - DAYS_KEPT * DAY_MS);
			sql.exec("DELETE FROM days WHERE day < ?", oldest);
			sql.exec("DELETE FROM day_bytes WHERE day < ?", oldest);
			sql.exec("DELETE FROM samples WHERE day < ?", oldest);
			const oldestMonth = monthsBefore(month, MONTHS_KEPT);
			sql.exec("DELETE FROM months WHERE month < ?", oldestMonth);
			sql.exec("DELETE FROM told WHERE month < ?", oldestMonth);
			const sampled = this.sampledOf(day);
			return {
				events: total + sampled.dropped + this.botsDroppedOf(day),
				...heldOf(sampled),
				...this.bytesOf(day),
			};
		});
	}

	/** A UTC day's rows, in bytes, where it has any counted. */
	private bytesOf(day: string): { bytes?: number } {
		const bytes = this.sql
			.exec<{ bytes: number }>("SELECT bytes FROM day_bytes WHERE day = ?", day)
			.toArray()[0]?.bytes;
		return bytes ? { bytes } : {};
	}

	/**
	 * What capture left out, marked or refused, added to its day, by reason,
	 * by bot and by network, each of the last two its first
	 * `BOT_NAMES_KEPT` and `BOT_NETWORKS_KEPT` and the rest together; the
	 * newest few of each verdict and reason kept; and every day of it past
	 * `BOT_DAYS_KEPT` forgotten.
	 */
	private addBots(day: string, bots: BotTally): void {
		const sql = this.sql;
		const names = new Set(
			sql
				.exec<{ name: string }>(
					"SELECT DISTINCT name FROM bot_names WHERE day = ? AND name != ?",
					day,
					OTHER_NAME,
				)
				.toArray()
				.map((row) => row.name),
		);
		for (const count of bots.names ?? []) {
			const events = Math.max(0, Math.round(count.events));
			if (events === 0) continue;
			const name =
				count.name === OTHER_NAME
					? OTHER_NAME
					: keptOf(names, count.name, OTHER_NAME, BOT_NAMES_KEPT);
			sql.exec(
				`INSERT INTO bot_names (day, verdict, name, reason, events) VALUES (?, ?, ?, ?, ?)
				 ON CONFLICT (day, verdict, name, reason) DO UPDATE SET events = events + excluded.events`,
				day,
				count.verdict,
				name,
				count.reason,
				events,
			);
		}
		const networks = new Set(
			sql
				.exec<{ asn: number }>(
					"SELECT DISTINCT asn FROM bot_networks WHERE day = ? AND asn > 0",
					day,
				)
				.toArray()
				.map((row) => row.asn),
		);
		for (const count of bots.networks ?? []) {
			const events = Math.max(0, Math.round(count.events));
			if (events === 0) continue;
			const asn = networkKey(count.asn, networks);
			sql.exec(
				`INSERT INTO bot_networks (day, verdict, asn, as_organization, events) VALUES (?, ?, ?, ?, ?)
				 ON CONFLICT (day, verdict, asn) DO UPDATE SET events = events + excluded.events,
					as_organization = coalesce(excluded.as_organization, as_organization)`,
				day,
				count.verdict,
				asn,
				asn > 0 ? count.as_organization : null,
				events,
			);
		}
		for (const count of bots.counts) {
			const events = Math.max(0, Math.round(count.events));
			if (events === 0) continue;
			sql.exec(
				`INSERT INTO bot_days (day, verdict, reason, events) VALUES (?, ?, ?, ?)
				 ON CONFLICT (day, verdict, reason) DO UPDATE SET events = events + excluded.events`,
				day,
				count.verdict,
				count.reason,
				events,
			);
		}
		const kinds = new Map<string, [string, string]>();
		for (const sample of bots.samples) {
			const reason = sample.reasons[0] ?? "";
			sql.exec(
				"INSERT INTO bot_samples (day, verdict, reason, sample) VALUES (?, ?, ?, ?)",
				utcDay(sample.at),
				sample.verdict,
				reason,
				JSON.stringify(sample),
			);
			kinds.set(`${sample.verdict} ${reason}`, [sample.verdict, reason]);
		}
		for (const [verdict, reason] of kinds.values()) {
			sql.exec(
				`DELETE FROM bot_samples WHERE verdict = ? AND reason = ? AND id NOT IN
				 (SELECT id FROM bot_samples WHERE verdict = ? AND reason = ? ORDER BY id DESC LIMIT ?)`,
				verdict,
				reason,
				verdict,
				reason,
				BOT_SAMPLES_KEPT,
			);
		}
		const oldest = utcDay(Date.parse(`${day}T00:00:00Z`) - BOT_DAYS_KEPT * DAY_MS);
		sql.exec("DELETE FROM bot_days WHERE day < ?", oldest);
		sql.exec("DELETE FROM bot_samples WHERE day < ?", oldest);
		sql.exec("DELETE FROM bot_names WHERE day < ?", oldest);
		sql.exec("DELETE FROM bot_networks WHERE day < ?", oldest);
	}

	/** A day's events capture left out as bots': taken, so held to the quota. */
	private botsDroppedOf(day: string): number {
		return (
			this.sql
				.exec<{ events: number | null }>(
					"SELECT sum(events) AS events FROM bot_days WHERE day = ? AND verdict = 'dropped'",
					day,
				)
				.toArray()[0]?.events ?? 0
		);
	}

	async bots(from: string, to = LAST_DAY): Promise<BotAudit> {
		const sql = this.sql;
		const days = sql
			.exec<{ day: string; verdict: BotVerdict; reason: string; events: number }>(
				`SELECT day, verdict, reason, events FROM bot_days WHERE day >= ? AND day <= ?
				 ORDER BY day, verdict, events DESC, reason`,
				from,
				to,
			)
			.toArray()
			.map((row) => ({
				day: row.day,
				verdict: row.verdict,
				reason: row.reason,
				events: row.events,
			}));
		const names = sql
			.exec<{ day: string; verdict: BotVerdict; name: string; reason: string; events: number }>(
				`SELECT day, verdict, name, reason, events FROM bot_names WHERE day >= ? AND day <= ?
				 ORDER BY day, verdict, events DESC, name, reason`,
				from,
				to,
			)
			.toArray()
			.map((row) => ({
				day: row.day,
				verdict: row.verdict,
				name: row.name === OTHER_NAME ? null : row.name,
				reason: row.reason,
				events: row.events,
			}));
		const networks = sql
			.exec<{
				day: string;
				verdict: BotVerdict;
				asn: number;
				as_organization: string | null;
				events: number;
			}>(
				`SELECT day, verdict, asn, as_organization, events FROM bot_networks
				 WHERE day >= ? AND day <= ? ORDER BY day, verdict, events DESC, asn`,
				from,
				to,
			)
			.toArray()
			.map((row) => networkRow(row.day, row.verdict, row.asn, row.as_organization, row.events));
		// Each day's taken: stored, sampled out, and left out as bots'.
		const taken = new Map<string, number>();
		const add = (rows: Array<{ day: string; events: number | null }>) => {
			for (const row of rows) taken.set(row.day, (taken.get(row.day) ?? 0) + (row.events ?? 0));
		};
		add(
			sql
				.exec<{ day: string; events: number }>(
					"SELECT day, events FROM days WHERE day >= ? AND day <= ?",
					from,
					to,
				)
				.toArray(),
		);
		add(
			sql
				.exec<{ day: string; events: number }>(
					"SELECT day, dropped AS events FROM samples WHERE day >= ? AND day <= ? AND dropped > 0",
					from,
					to,
				)
				.toArray(),
		);
		add(
			sql
				.exec<{ day: string; events: number }>(
					`SELECT day, sum(events) AS events FROM bot_days
					 WHERE day >= ? AND day <= ? AND verdict = 'dropped' GROUP BY day`,
					from,
					to,
				)
				.toArray(),
		);
		const samples = sql
			.exec<{ sample: string }>(
				"SELECT sample FROM bot_samples WHERE day >= ? AND day <= ? ORDER BY id DESC",
				from,
				to,
			)
			.toArray()
			.map((row) => JSON.parse(row.sample) as BotSample);
		return { days, names, networks, taken: takenOf(taken), samples };
	}

	/**
	 * One visitor in how many a day keeps, 1 for all unless the hourly check
	 * said; and the events it dropped of those it left out.
	 */
	private sampledOf(day: string): Sampled {
		return (
			this.sql
				.exec<Sampled>("SELECT n, dropped, held, budget FROM samples WHERE day = ?", day)
				.toArray()[0] ?? { n: 1, dropped: 0, held: 0, budget: null }
		);
	}

	async day(day: string): Promise<DayTotal> {
		return {
			events: await this.events(day),
			...heldOf(this.sampledOf(day)),
			...this.bytesOf(day),
			...this.armsOf(day),
		};
	}

	/** The arms that have had their day's recordings: as many as `RECORDINGS_PER_ARM` or more. */
	private armsOf(day: string, perArm = RECORDINGS_PER_ARM): { arms_full?: string[] } {
		const full = this.sql
			.exec<{ arm: string }>(
				"SELECT arm FROM recording_arms WHERE day = ? GROUP BY arm HAVING count(*) >= ? ORDER BY arm",
				day,
				perArm,
			)
			.toArray()
			.map((row) => row.arm);
		return full.length > 0 ? { arms_full: full } : {};
	}

	async addArms(day: string, entries: readonly string[], perArm: number): Promise<string[]> {
		const sql = this.sql;
		this.ctx.storage.transactionSync(() => {
			// Yesterday's are kept, as a day turns at different times in different isolates.
			sql.exec("DELETE FROM recording_arms WHERE day < ?", dayBefore(day));
			for (const entry of entries.slice(0, MAX_ARM_ENTRIES)) {
				const cut = entry.lastIndexOf(ARM_SEPARATOR);
				if (cut <= 0) continue;
				const arm = entry.slice(0, cut);
				const session = entry.slice(cut + 1);
				const had = sql
					.exec<{ n: number }>(
						"SELECT count(*) AS n FROM recording_arms WHERE day = ? AND arm = ?",
						day,
						arm,
					)
					.one().n;
				if (had >= perArm) continue;
				sql.exec(
					"INSERT OR IGNORE INTO recording_arms (day, arm, session) VALUES (?, ?, ?)",
					day,
					arm,
					session,
				);
			}
		});
		return this.armsOf(day, perArm).arms_full ?? [];
	}

	async sample(day: string, n: number, budget?: number | null): Promise<number> {
		const asked = Math.max(1, Math.round(n));
		const held = budget !== undefined;
		return this.sql
			.exec<{ n: number }>(
				`INSERT INTO samples (day, n, held, budget) VALUES (?, ?, ?, ?)
				 ON CONFLICT (day) DO UPDATE SET n = max(n, excluded.n),
					held = CASE WHEN excluded.held = 1 THEN 1 ELSE held END,
					budget = CASE WHEN excluded.held = 1 THEN excluded.budget ELSE budget END
				 RETURNING n`,
				day,
				asked,
				held ? 1 : 0,
				held ? budget : null,
			)
			.one().n;
	}

	async spending(month: string, from: string): Promise<Spending> {
		const sql = this.sql;
		const row = sql
			.exec<{ events: number; blocks: number; byte_months: number; ai_usd: number }>(
				"SELECT events, blocks, byte_months, ai_usd FROM months WHERE month = ?",
				month,
			)
			.toArray()[0];
		const days = sql
			.exec<{ day: string; events: number }>(
				"SELECT day, events FROM days WHERE day >= ? ORDER BY day",
				from,
			)
			.toArray()
			.map((day) => ({ day: day.day, events: day.events }));
		return {
			events: row?.events ?? 0,
			blocks: row?.blocks ?? 0,
			byte_months: row?.byte_months ?? 0,
			ai_usd: row?.ai_usd ?? 0,
			days,
		};
	}

	async told(month: string, mark: string): Promise<boolean> {
		return (
			this.sql
				.exec(
					"INSERT INTO told (month, mark) VALUES (?, ?) ON CONFLICT DO NOTHING RETURNING mark",
					month,
					mark,
				)
				.toArray().length > 0
		);
	}

	async events(day: string): Promise<number> {
		const stored =
			this.sql.exec<{ events: number }>("SELECT events FROM days WHERE day = ?", day).toArray()[0]
				?.events ?? 0;
		return stored + this.sampledOf(day).dropped + this.botsDroppedOf(day);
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

	// Safe to run twice, so the runtime's automatic retries may run them again where it cannot
	// tell a call arrived: reads, and `sample`, which keeps the larger rate. Not the counters
	// (`addEvents`, `takeFetch`, `addFetchBytes`), nor `told`, true only its first time.
	static {
		/* oxlint-disable typescript/unbound-method -- retryable() is given the methods themselves and calls none of them */
		retryable(
			this.prototype.bots,
			this.prototype.day,
			this.prototype.events,
			this.prototype.spending,
			this.prototype.sample,
		);
		/* oxlint-enable typescript/unbound-method */
	}
}

/** A project's usage object, as a `UsageStore`. */
export function objectUsage(
	namespace: DurableObjectNamespace<UsageDO>,
	project: string,
): UsageStore {
	const stub = () => namespace.getByName(`usage:${project}`);
	return {
		addEvents: (day, events, spend, sampledOut, bots, bytes) =>
			stub().addEvents(day, events, spend, sampledOut, bots, bytes),
		day: (day) => stub().day(day),
		addArms: (day, entries, perArm) => stub().addArms(day, entries, perArm),
		sample: (day, n, budget) => stub().sample(day, n, budget),
		events: (day) => stub().events(day),
		spending: (month, from) => stub().spending(month, from),
		told: (month, mark) => stub().told(month, mark),
		takeFetch: (hour, fetches, bytes) => stub().takeFetch(hour, fetches, bytes),
		addFetchBytes: async (hour, bytes) => {
			await stub().addFetchBytes(hour, bytes);
		},
		bots: (from, to) => stub().bots(from, to),
	};
}

/** A `UsageStore` in memory: tests', and the benchmark's. */
export class MemoryUsageStore implements UsageStore {
	readonly days = new Map<string, number>();
	readonly hours = new Map<number, { fetches: number; bytes: number }>();
	/** Calls made, in order: what a test counts round trips by. */
	readonly calls: string[] = [];

	/** Each month's spend besides events. */
	readonly spends = new Map<string, Spend>();

	/** Each day's one visitor in how many. */
	readonly samples = new Map<string, number>();
	/** Each day's events dropped, their visitors sampled out. */
	readonly dropped = new Map<string, number>();

	/** What capture left out, marked or refused, as it was added. */
	readonly botTallies: Array<{ day: string; bots: BotTally }> = [];

	private taken(day: string): number {
		const bots = this.botTallies
			.filter((added) => added.day === day)
			.reduce((sum, added) => sum + droppedOf(added.bots), 0);
		return (this.days.get(day) ?? 0) + (this.dropped.get(day) ?? 0) + bots;
	}

	/** Each day's budget, where the hourly check held it to one. */
	readonly budgets = new Map<string, number | null>();

	private held(day: string): Pick<DayTotal, "sample" | "budget"> {
		return {
			sample: this.samples.get(day) ?? 1,
			...(this.budgets.has(day) ? { budget: this.budgets.get(day) ?? null } : {}),
		};
	}

	/** Each day's rows, in bytes. */
	readonly rows = new Map<string, number>();

	async day(day: string): Promise<DayTotal> {
		this.calls.push(`day ${day}`);
		const full = this.fullArms(day, RECORDINGS_PER_ARM);
		return {
			events: this.taken(day),
			...this.held(day),
			...this.bytesOf(day),
			...(full.length > 0 ? { arms_full: full } : {}),
		};
	}

	/** Each day's arms' recorded sessions, by `<flag>\0<variant>`. */
	readonly arms = new Map<string, Map<string, Set<string>>>();

	private fullArms(day: string, perArm: number): string[] {
		return [...(this.arms.get(day) ?? new Map<string, Set<string>>())]
			.filter(([, sessions]) => sessions.size >= perArm)
			.map(([arm]) => arm)
			.sort();
	}

	async addArms(day: string, entries: readonly string[], perArm: number): Promise<string[]> {
		this.calls.push(`addArms ${day} ${entries.length}`);
		const arms = this.arms.get(day) ?? new Map<string, Set<string>>();
		this.arms.set(day, arms);
		for (const entry of entries.slice(0, MAX_ARM_ENTRIES)) {
			const cut = entry.lastIndexOf(ARM_SEPARATOR);
			if (cut <= 0) continue;
			const sessions = arms.get(entry.slice(0, cut)) ?? new Set<string>();
			arms.set(entry.slice(0, cut), sessions);
			if (sessions.size < perArm) sessions.add(entry.slice(cut + 1));
		}
		return this.fullArms(day, perArm);
	}

	private bytesOf(day: string): { bytes?: number } {
		const bytes = this.rows.get(day);
		return bytes ? { bytes } : {};
	}

	async sample(day: string, n: number, budget?: number | null): Promise<number> {
		this.calls.push(`sample ${day} ${n}${budget === undefined ? "" : ` ${budget}`}`);
		const kept = Math.max(this.samples.get(day) ?? 1, Math.max(1, Math.round(n)));
		this.samples.set(day, kept);
		if (budget !== undefined) this.budgets.set(day, budget);
		return kept;
	}

	async addEvents(
		day: string,
		events: number,
		spend?: Spend,
		sampledOut = 0,
		bots?: BotTally,
		bytes = 0,
	): Promise<DayTotal> {
		const tallied = bots
			? ` bots ${bots.counts.map((c) => `${c.verdict}:${c.reason}:${c.events}`).join(",")}`
			: "";
		this.calls.push(
			`addEvents ${day} ${events}${spend ? ` ${JSON.stringify(spend)}` : ""}${sampledOut > 0 ? ` dropped ${sampledOut}` : ""}${tallied}${bytes > 0 ? ` bytes ${bytes}` : ""}`,
		);
		this.days.set(day, (this.days.get(day) ?? 0) + events);
		if (bytes > 0) this.rows.set(day, (this.rows.get(day) ?? 0) + bytes);
		if (bots) this.botTallies.push({ day, bots });
		if (sampledOut > 0) this.dropped.set(day, (this.dropped.get(day) ?? 0) + sampledOut);
		if (spend) {
			const month = day.slice(0, 7);
			const kept = this.spends.get(month) ?? NO_SPEND;
			this.spends.set(month, {
				blocks: kept.blocks + spend.blocks,
				byte_months: kept.byte_months + spend.byte_months,
				ai_usd: kept.ai_usd + spend.ai_usd,
			});
		}
		return { events: this.taken(day), ...this.held(day), ...this.bytesOf(day) };
	}

	async events(day: string): Promise<number> {
		this.calls.push(`events ${day}`);
		return this.taken(day);
	}

	async spending(month: string, from: string): Promise<Spending> {
		this.calls.push(`spending ${month} ${from}`);
		const days = [...this.days]
			.filter(([day]) => day >= from)
			.sort(([a], [b]) => a.localeCompare(b))
			.map(([day, events]) => ({ day, events }));
		const events = [...this.days]
			.filter(([day]) => day.startsWith(month))
			.reduce((sum, [, count]) => sum + count, 0);
		return { events, ...(this.spends.get(month) ?? NO_SPEND), days };
	}

	readonly marks = new Set<string>();

	async told(month: string, mark: string): Promise<boolean> {
		this.calls.push(`told ${month} ${mark}`);
		const key = `${month} ${mark}`;
		if (this.marks.has(key)) return false;
		this.marks.add(key);
		return true;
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

	async bots(from: string, to = LAST_DAY): Promise<BotAudit> {
		this.calls.push(`bots ${from}${to === LAST_DAY ? "" : ` ${to}`}`);
		const counts = new Map<string, BotAudit["days"][number]>();
		const names = new Map<string, BotAudit["names"][number]>();
		const networks = new Map<string, BotAudit["networks"][number]>();
		// Each day's names and networks counted, as the object caps them.
		const namesOf = new Map<string, Set<string>>();
		const networksOf = new Map<string, Set<number>>();
		const samples: BotSample[] = [];
		const inRange = (day: string) => day >= from && day <= to;
		for (const { day, bots } of this.botTallies) {
			if (!inRange(day)) continue;
			for (const count of bots.counts) {
				const key = `${day} ${count.verdict} ${count.reason}`;
				const kept = counts.get(key);
				if (kept) kept.events += count.events;
				else counts.set(key, { day, ...count });
			}
			const dayNames = namesOf.get(day) ?? new Set<string>();
			namesOf.set(day, dayNames);
			for (const count of bots.names ?? []) {
				const name =
					count.name === OTHER_NAME
						? OTHER_NAME
						: keptOf(dayNames, count.name, OTHER_NAME, BOT_NAMES_KEPT);
				const key = `${day}\t${count.verdict}\t${name}\t${count.reason}`;
				const kept = names.get(key);
				if (kept) kept.events += count.events;
				else
					names.set(key, {
						day,
						verdict: count.verdict,
						name: name === OTHER_NAME ? null : name,
						reason: count.reason,
						events: count.events,
					});
			}
			const dayNetworks = networksOf.get(day) ?? new Set<number>();
			networksOf.set(day, dayNetworks);
			for (const count of bots.networks ?? []) {
				const asn = networkKey(count.asn, dayNetworks);
				const key = `${day}\t${count.verdict}\t${asn}`;
				const kept = networks.get(key);
				if (kept) kept.events += count.events;
				else
					networks.set(
						key,
						networkRow(day, count.verdict, asn, count.as_organization, count.events),
					);
			}
			samples.push(...bots.samples.filter((sample) => inRange(utcDay(sample.at))));
		}
		const days = [...counts.values()].sort(
			(a, b) =>
				a.day.localeCompare(b.day) ||
				a.verdict.localeCompare(b.verdict) ||
				b.events - a.events ||
				a.reason.localeCompare(b.reason),
		);
		const taken = new Map<string, number>();
		for (const day of new Set([...this.days.keys(), ...this.dropped.keys(), ...namesOf.keys()])) {
			if (inRange(day) && this.taken(day) > 0) taken.set(day, this.taken(day));
		}
		return {
			days,
			names: [...names.values()].sort(
				(a, b) =>
					a.day.localeCompare(b.day) || a.verdict.localeCompare(b.verdict) || b.events - a.events,
			),
			networks: [...networks.values()].sort(
				(a, b) =>
					a.day.localeCompare(b.day) || a.verdict.localeCompare(b.verdict) || b.events - a.events,
			),
			taken: takenOf(taken),
			samples: samples.reverse(),
		};
	}
}

/** A project's month against its budget, as the hourly check and `GET /v0` say it. */
export interface BudgetUse {
	project: string;
	/** In US dollars. */
	budget: number;
	/** `YYYY-MM`, UTC. */
	month: string;
	events: number;
	/** What the month's events, recordings and AI evaluations cost so far, in US dollars. */
	spent: number;
	/** `spent`, by what it was spent on. */
	costs: { events: number; recordings: number; evaluations: number };
	/**
	 * What the month will have cost by its end at the pace of its last whole
	 * days, up to `PACE_DAYS`, or of the month so far where none is kept; null
	 * in its first day, with no pace to go on.
	 */
	projected: number | null;
}

/** A project's budget: its own, the deployment's, or none. */
export function budgetOf(
	tenant: Pick<Tenant, "monthly_budget">,
	deployment: number | null = DEFAULT_MONTHLY_BUDGET,
): number | null {
	return tenant.monthly_budget !== undefined ? tenant.monthly_budget : deployment;
}

const usdOf = (events: number) => (events * USD_PER_MILLION_EVENTS) / 1e6;

/** What a month's recordings cost: their blocks written, and their bytes kept. */
const recordingsUsd = (spend: Spend) =>
	(spend.blocks * USD_PER_MILLION_RECORDING_BLOCKS) / 1e6 +
	(spend.byte_months / 1e9) * PRICING.r2.storageGbMonth.value;

/** A project's month against its budget at `now`, read from its object. */
export async function budgetUse(
	store: UsageStore,
	project: string,
	budget: number,
	now: number,
): Promise<BudgetUse> {
	const month = utcMonth(now);
	const today = utcDay(now);
	const spending = await store.spending(month, utcDay(now - PACE_DAYS * DAY_MS));
	const { events, days } = spending;
	const whole = days.filter((day) => day.day < today);
	const start = Date.parse(`${month}-01T00:00:00Z`);
	const end = Date.UTC(new Date(start).getUTCFullYear(), new Date(start).getUTCMonth() + 1, 1);
	// A day kept with no row stored nothing: the pace is over every whole day
	// since the object first kept one, at most PACE_DAYS.
	const first = whole[0]?.day;
	const paced = first
		? Math.min(
				PACE_DAYS,
				Math.round((Date.parse(`${today}T00:00:00Z`) - Date.parse(`${first}T00:00:00Z`)) / DAY_MS),
			)
		: 0;
	const perMs =
		paced > 0
			? whole.reduce((sum, day) => sum + day.events, 0) / (paced * DAY_MS)
			: now - start >= DAY_MS
				? events / (now - start)
				: null;
	const costs = {
		events: usdOf(events),
		recordings: recordingsUsd(spending),
		evaluations: spending.ai_usd,
	};
	const spent = costs.events + costs.recordings + costs.evaluations;
	// Events at their last days' pace; the rest, which no day keeps, at the month's so far.
	const rest = costs.recordings + costs.evaluations;
	return {
		project,
		budget,
		month,
		events,
		spent,
		costs,
		projected:
			perMs === null
				? null
				: spent + usdOf(perMs * (end - now)) + (rest * (end - now)) / Math.max(now - start, DAY_MS),
	};
}

/**
 * What the hourly check tells of a month: the highest share of its budget
 * spent among `BUDGET_MARKS`, and whether it is on pace to pass it before
 * that. Each said in the log every hour it lasts, and recorded as an
 * ingestion warning once a month.
 */
export function budgetMarks(use: Pick<BudgetUse, "budget" | "spent" | "projected">): {
	reached: number | null;
	projected: boolean;
} {
	const share = use.budget > 0 ? (use.spent / use.budget) * 100 : 0;
	const reached = [...BUDGET_MARKS].reverse().find((mark) => share >= mark) ?? null;
	return {
		reached,
		projected: reached !== 100 && use.projected !== null && use.projected >= use.budget,
	};
}

/**
 * One visitor in how many a month past its budget keeps (API.md §3.10):
 * every one below it; past it one in 2, and one in twice as many for each
 * further tenth of the budget spent, to one in `MAX_SAMPLE` at half again
 * past it. Its stored events, not what they stand for, are what it spends,
 * so the spend slows as the share kept falls.
 */
export function sampleFor(use: Pick<BudgetUse, "budget" | "spent">): number {
	if (use.budget <= 0 || use.spent < use.budget) return 1;
	const tenths = Math.floor(((use.spent - use.budget) / use.budget) * 10 + 1e-9);
	return Math.min(MAX_SAMPLE, 2 ** (1 + tenths));
}

/** What an isolate knows of a project's day. */
interface Day {
	day: string;
	/** The object's total when last heard; null before this isolate has heard it today. */
	total: number | null;
	/** Counted here and not yet added to the object. */
	pending: number;
	/** The object's rows' bytes when last heard, and those counted here and not yet added. */
	totalBytes: number | null;
	bytes: number;
	/** Taken and dropped here, their visitors sampled out, and not yet added: the quota's too. */
	dropped: number;
	/** And what else was kept, the same. */
	spend: Spend;
	/**
	 * What capture left out, marked or refused here and has not added yet
	 * (API.md §4.9): events by `verdict reason`, a few to show, and those
	 * left out, which the quota holds as taken.
	 */
	bots: Map<string, number>;
	/** The same by bot and by network, at most `BOT_NAMES_KEPT` and `BOT_NETWORKS_KEPT` of each. */
	botNames: Map<string, NonNullable<BotTally["names"]>[number]>;
	botNetworks: Map<string, NonNullable<BotTally["networks"]>[number]>;
	botSamples: BotSample[];
	botsDropped: number;
	/** One visitor in how many the project keeps today, as the object last said: 1 for all. */
	sample: number;
	/** Recorded sessions by arm counted here and not yet added (`<flag>\0<variant>\0<session>`). */
	arms: Set<string>;
	/** The arms the object last said have had their day's recordings. */
	armsFull: Set<string>;
	/** The budget the hourly check held today to, as the object last said; absent before. */
	budget?: number | null;
	/** When this isolate last began adding to the object, epoch ms. */
	flushedAt: number;
	/** When it last began asking the object its day, which an add tells it too. */
	askedAt: number;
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
		const fresh: Day = {
			day: today,
			total: null,
			pending: 0,
			totalBytes: null,
			bytes: 0,
			dropped: 0,
			spend: { ...NO_SPEND },
			bots: new Map(),
			botNames: new Map(),
			botNetworks: new Map(),
			botSamples: [],
			botsDropped: 0,
			sample: 1,
			arms: new Set(),
			armsFull: new Set(),
			flushedAt: 0,
			askedAt: 0,
			busy: false,
		};
		this.days.set(project, fresh);
		return fresh;
	}

	/**
	 * A tenant's quota: its own, the deployment's, or none; else its budget's
	 * (`dailyQuotaFor`), the one held where `budget` is given, else its own.
	 */
	quotaOf(
		tenant: Pick<Tenant, "daily_event_quota" | "monthly_budget">,
		budget?: number | null,
	): number | null {
		if (tenant.daily_event_quota !== undefined) return tenant.daily_event_quota;
		if (this.options.quota !== undefined) return this.options.quota;
		return dailyQuotaFor(budget !== undefined ? budget : budgetOf(tenant));
	}

	/**
	 * Ingest's meter, for one request: each batch's stored events counted
	 * toward its project's day, and added to its object off the response path.
	 */
	meter(waitUntil: (promise: Promise<unknown>) => void): Meter {
		return {
			record: (project: string, usage: UsageRecord) => {
				const blocks = usage.recording_blocks ?? 0;
				const arms = usage.recording_arms ?? [];
				const byteMonths = usage.recording_byte_months ?? 0;
				const ai = usage.ai_usd ?? 0;
				const dropped = usage.sampled_out ?? 0;
				const bots = usage.bots;
				const tallied = (bots?.counts.length ?? 0) > 0 || (bots?.samples.length ?? 0) > 0;
				if (
					usage.events <= 0 &&
					blocks <= 0 &&
					byteMonths <= 0 &&
					ai <= 0 &&
					dropped <= 0 &&
					!tallied &&
					arms.length === 0
				) {
					return;
				}
				const day = this.dayOf(project);
				// Only an arm still short of its day's recordings, and only so many at once.
				for (const entry of arms) {
					if (day.arms.size >= MAX_ARM_ENTRIES) break;
					if (!day.armsFull.has(entry.slice(0, entry.lastIndexOf(ARM_SEPARATOR))))
						day.arms.add(entry);
				}
				if (bots) addTally(day, bots);
				day.pending += Math.max(0, usage.events);
				day.bytes += Math.max(0, usage.row_bytes ?? 0);
				day.dropped += Math.max(0, dropped);
				day.spend.blocks += Math.max(0, blocks);
				day.spend.byte_months += Math.max(0, byteMonths);
				day.spend.ai_usd += Math.max(0, ai);
				const flushMs = this.options.flushMs ?? FLUSH_MS;
				if (!day.busy && this.now() - day.flushedAt >= flushMs) waitUntil(this.flush(project, day));
			},
		};
	}

	/** What this isolate counted of a project's day, added to its object. */
	private async flush(project: string, day: Day): Promise<void> {
		const taken = day.pending;
		const bytes = day.bytes;
		const dropped = day.dropped;
		const spent = day.spend;
		const bots = tallyOf(day);
		const arms = [...day.arms];
		day.arms = new Set();
		day.pending = 0;
		day.bytes = 0;
		day.dropped = 0;
		day.spend = { ...NO_SPEND };
		day.bots = new Map();
		day.botNames = new Map();
		day.botNetworks = new Map();
		day.botSamples = [];
		day.botsDropped = 0;
		day.busy = true;
		day.flushedAt = this.now();
		try {
			const spends = spent.blocks > 0 || spent.byte_months > 0 || spent.ai_usd > 0;
			const store = this.options.store(project);
			// The rows' bytes last, and only where there are any: an add without says what it said.
			const total =
				bytes > 0
					? await store.addEvents(
							day.day,
							taken,
							bots || dropped > 0 || spends ? spent : undefined,
							dropped,
							bots,
							bytes,
						)
					: bots
						? await store.addEvents(day.day, taken, spent, dropped, bots)
						: dropped > 0
							? await store.addEvents(day.day, taken, spent, dropped)
							: await store.addEvents(day.day, taken, ...(spends ? [spent] : []));
			day.total = total.events;
			if (total.bytes !== undefined) day.totalBytes = total.bytes;
			day.sample = total.sample;
			if (arms.length > 0 && store.addArms) {
				day.armsFull = new Set(await store.addArms(day.day, arms, RECORDINGS_PER_ARM));
			}
			if (total.budget !== undefined) day.budget = total.budget;
		} catch (error) {
			// Counted again with the next: a call that failed added nothing.
			day.pending += taken;
			day.bytes += bytes;
			day.dropped += dropped;
			day.spend.blocks += spent.blocks;
			day.spend.byte_months += spent.byte_months;
			day.spend.ai_usd += spent.ai_usd;
			if (bots) addTally(day, bots);
			for (const entry of arms) day.arms.add(entry);
			console.error("usage not counted", error instanceof Error ? error.message : "error");
		} finally {
			day.busy = false;
		}
	}

	/** A project's day's total, heard from its object, off the response path. */
	private async ask(project: string, day: Day): Promise<void> {
		day.busy = true;
		day.askedAt = this.now();
		try {
			const total = await this.options.store(project).day(day.day);
			// The object's only grows: never taken back to what an earlier answer said.
			day.total = Math.max(day.total ?? 0, total.events);
			if (total.bytes !== undefined) day.totalBytes = Math.max(day.totalBytes ?? 0, total.bytes);
			day.sample = Math.max(day.sample, total.sample);
			if (total.budget !== undefined) day.budget = total.budget;
			day.armsFull = new Set(total.arms_full ?? []);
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
				const day = this.dayOf(tenant.project_id);
				// Heard where it never was, and again every `FLUSH_MS` where no add has told
				// it since: an isolate that only hands batches to the queue stores nothing
				// and so adds nothing, and would hold a project all day to the total it
				// first heard, queueing every batch after the quota was spent.
				const heard = Math.max(day.flushedAt, day.askedAt);
				const old = this.now() - heard >= (this.options.flushMs ?? FLUSH_MS);
				if ((day.total === null || old) && !day.busy) waitUntil(this.ask(tenant.project_id, day));
				// Past its budget, one visitor in how many it keeps (API.md §3.10); and
				// the experiment arms that have had their day's recordings (§5.8).
				const sampled = {
					...(day.sample > 1 ? { sample: day.sample } : {}),
					...(day.armsFull.size > 0 ? { recording_arms_full: [...day.armsFull] } : {}),
				};
				const quota = this.quotaOf(tenant, day.budget);
				if (quota === null) return { ...tenant, ...sampled, quota: null };
				// Taken, not only stored: a visitor sampled out, or a bot left out, cost a Worker too.
				const used = (day.total ?? 0) + day.pending + day.dropped + day.botsDropped;
				// And its rows' bytes, held to as many events' worth (`QUOTA_BYTES_PER_EVENT`):
				// over either, the project is over its quota, and answered so.
				const usedBytes = (day.totalBytes ?? 0) + day.bytes;
				const over = used >= quota || usedBytes >= quota * QUOTA_BYTES_PER_EVENT;
				return {
					...tenant,
					...sampled,
					quota: { events_remaining: over ? 0 : Math.max(0, quota - used), over_limit: over },
				};
			},
		};
	}

	/** A project's day so far: its object's total, and what this isolate has not added yet. */
	async today(project: string): Promise<number> {
		const day = this.dayOf(project);
		const total = await this.options.store(project).events(day.day);
		return total + day.pending + day.dropped + day.botsDropped;
	}

	/** And its rows' bytes so far, the same way: what the quota's bytes are held against. */
	async bytesToday(project: string): Promise<number> {
		const day = this.dayOf(project);
		const total = await this.options.store(project).day(day.day);
		return (total.bytes ?? 0) + day.bytes;
	}
}

/** A tally added to what an isolate holds of a day: its counts summed, its newest samples kept. */
function addTally(day: Day, bots: BotTally): void {
	for (const count of bots.counts) {
		const events = Math.max(0, count.events);
		if (events === 0) continue;
		const key = `${count.verdict} ${count.reason}`;
		day.bots.set(key, (day.bots.get(key) ?? 0) + events);
	}
	const names = new Set(
		[...day.botNames.values()].map((count) => count.name).filter((name) => name !== OTHER_NAME),
	);
	for (const count of bots.names ?? []) {
		const events = Math.max(0, count.events);
		if (events === 0) continue;
		const name =
			count.name === OTHER_NAME
				? OTHER_NAME
				: keptOf(names, count.name, OTHER_NAME, BOT_NAMES_KEPT);
		const key = `${count.verdict}\t${name}\t${count.reason}`;
		const held = day.botNames.get(key);
		if (held) held.events += events;
		else day.botNames.set(key, { verdict: count.verdict, name, reason: count.reason, events });
	}
	const networks = new Set(
		[...day.botNetworks.values()].flatMap((count) =>
			count.asn !== null && count.asn > 0 ? [count.asn] : [],
		),
	);
	for (const count of bots.networks ?? []) {
		const events = Math.max(0, count.events);
		if (events === 0) continue;
		const asn = networkKey(count.asn, networks);
		const key = `${count.verdict}\t${asn}`;
		const held = day.botNetworks.get(key);
		if (held) held.events += events;
		else
			day.botNetworks.set(key, {
				verdict: count.verdict,
				asn: asn === UNKNOWN_ASN ? null : asn,
				as_organization: asn > 0 ? count.as_organization : null,
				events,
			});
	}
	day.botsDropped += droppedOf(bots);
	for (const sample of bots.samples) {
		const kind = (held: BotSample) =>
			held.verdict === sample.verdict && held.reasons[0] === sample.reasons[0];
		if (day.botSamples.filter(kind).length >= BOT_SAMPLES_PENDING) {
			day.botSamples.splice(day.botSamples.findIndex(kind), 1);
		}
		day.botSamples.push(sample);
	}
}

/** What an isolate holds of a day's tally, to add to its object; undefined for none. */
function tallyOf(day: Day): BotTally | undefined {
	if (day.bots.size === 0 && day.botSamples.length === 0) return undefined;
	const counts = [...day.bots].map(([key, events]) => {
		const [verdict, reason = ""] = key.split(" ") as [BotVerdict, string?];
		return { verdict, reason, events };
	});
	return {
		counts,
		...(day.botNames.size > 0 ? { names: [...day.botNames.values()] } : {}),
		...(day.botNetworks.size > 0 ? { networks: [...day.botNetworks.values()] } : {}),
		samples: day.botSamples,
	};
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
