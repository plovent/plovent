/**
 * Exchange rates, for revenue analytics' conversions (API.md §5.35): each
 * currency's units per US dollar, a row for every currency and every day, as
 * PostHog keeps them (`posthog/models/exchange_rate/` and
 * `products/revenue_analytics/dags/exchange_rate.py` at `938cae8f0d`, MIT).
 *
 * - **Dense.** PostHog keeps the days its sources gave and looks a date up
 *   in a `RANGE_HASHED` dictionary, each rate standing until its currency's
 *   next. Basin SQL has no as-of join and refuses `LATERAL`, so a day here
 *   has a row for every currency, its last rate carried forward, and a
 *   lookup is an equi-join. A rate of 0, as PostHog's file gives every
 *   currency but the dollar on 1970-01-01, is the same as none: no row.
 * - **Two tables**, in the catalog's `warehouse` namespace. `historical`
 *   is PostHog's `historical.csv` at the pinned commit, 2000-01-01 to
 *   2024-12-31, a file a year, written once: the rates PostHog's tests read.
 *   `daily` is every day since, written again whole each time a day is
 *   added, one file, so the tables never hold more than 27 files and need
 *   no compaction. Its rows are made from the rates fetched, which this
 *   module keeps (`RatesState`), and the CSV's last rates carried on.
 * - **Fetched once a day**, for the days up to yesterday (UTC): from Open
 *   Exchange Rates, PostHog's source, where `OPEN_EXCHANGE_RATES_APP_ID` is
 *   set, its `historical/{date}.json` a day each, as PostHog's job asks;
 *   from the European Central Bank otherwise, its reference rates per euro
 *   divided by the dollar's. The ECB publishes about 30 currencies on its
 *   working days; the others keep the last rate the CSV gave them.
 * - **`through`** is the last day the tables hold. A question about a later
 *   day reads that day's rates, as PostHog's open last range does.
 */

import {
	commitChange,
	dataFile,
	dataPath,
	type ObjectStore,
	r2ObjectStore,
	RestCatalog,
	type TableMetadata,
} from "@plovent/iceberg";
import {
	EXCHANGE_RATE_DAILY_TABLE,
	EXCHANGE_RATE_HISTORICAL_TABLE,
	isCurrencyCode,
	RATES_SEED_THROUGH,
} from "@plovent/schema";
import { keptText } from "./kept-text.ts";
import { BATCH_SUMMARY_KEY } from "./load.ts";
import type { Sql } from "./store.ts";
import { WAREHOUSE_NAMESPACE } from "./records.ts";

/** PostHog's `historical.csv`, at the commit the rates were read from, and its digest. */
export const RATES_SEED = {
	commit: "938cae8f0d403267592e654158ea34577669c714",
	path: "posthog/models/exchange_rate/historical.csv",
	sha256: "1e34a54ef0c87e271ee84f0bf0ed35f83f711b34f64e6244573532ba2b665be7",
	/** Its first day after the 1970-01-01 row of zeros. */
	from: "2000-01-01",
	through: RATES_SEED_THROUGH,
} as const;

export const RATES_SEED_URL = `https://raw.githubusercontent.com/PostHog/posthog/${RATES_SEED.commit}/${RATES_SEED.path}`;

/** Where PostHog's job asks Open Exchange Rates (`OPEN_EXCHANGE_RATES_API_BASE_URL`). */
export const OPEN_EXCHANGE_RATES_API = "https://openexchangerates.org/api";

/** The ECB's daily reference rates, per euro, as CSV. */
export const ECB_RATES_API = "https://data-api.ecb.europa.eu/service/data/EXR/D..EUR.SP00.A";

/** The most days one refresh asks Open Exchange Rates for: its free plan is 1,000 requests a month. */
export const OXR_DAYS_PER_REFRESH = 100;

/** How far back the ECB is asked again each time, so the answer is never a weekend's nothing. */
const ECB_OVERLAP_DAYS = 10;

const DAY_MS = 86_400_000;

/** A day as `YYYY-MM-DD`, UTC. */
export const dayOf = (ms: number) => new Date(ms).toISOString().slice(0, 10);
const msOf = (day: string) => Date.parse(`${day}T00:00:00Z`);
const nextDay = (day: string) => dayOf(msOf(day) + DAY_MS);
export const addDays = (day: string, n: number) => dayOf(msOf(day) + n * DAY_MS);

/** A rate as decimal text, as the tables keep it: digits, maybe a point and more. */
const DECIMAL = /^\d+(\.\d+)?$/;

/** Whether a rate's text is zero, which is no rate at all. */
const isZero = (rate: string) => /^0+(\.0+)?$/.test(rate);

/** One day's rates, by currency, as decimal text. */
export interface RatesDay {
	date: string;
	rates: Map<string, string>;
}

/**
 * PostHog's `historical.csv` read as its `HISTORICAL_EXCHANGE_RATE_DICTIONARY`
 * reads it: a row a date, a column a currency, blank where it gave none;
 * only the 152 currencies kept (its `SKK` column is not one), and a value
 * that is no number left out. Values keep their text, which is exact.
 */
export function parseHistoricalCsv(text: string): RatesDay[] {
	const lines = text.split(/\r?\n/);
	const header = (lines[0] ?? "").split(",").map((cell) => cell.trim());
	const days: RatesDay[] = [];
	for (const line of lines.slice(1)) {
		if (line.trim() === "") continue;
		const cells = line.split(",");
		const date = (cells[0] ?? "").trim();
		if (!/^\d{4}-\d{2}-\d{2}$/.test(date)) continue;
		const rates = new Map<string, string>();
		for (let i = 1; i < cells.length; i++) {
			const currency = header[i] ?? "";
			const value = (cells[i] ?? "").trim();
			if (value === "" || !isCurrencyCode(currency) || !DECIMAL.test(value)) continue;
			rates.set(currency, value);
		}
		days.push({ date, rates });
	}
	return days.sort((a, b) => (a.date < b.date ? -1 : a.date > b.date ? 1 : 0));
}

/** A row of the rates tables. */
export type RateRow = {
	currency: string;
	/** `YYYY-MM-DD`. */
	date: string;
	/** Units of the currency per US dollar, as decimal text. */
	rate: string;
};

/**
 * Every day from `from` to `through`, inclusive, each currency's latest rate
 * on or before it: `days` sorted, each applied to `carry` as its date comes,
 * those before `from` too. `carry` holds where it leaves off. A currency
 * whose latest rate is 0 has no row that day.
 */
export function* denseRows(
	days: Iterable<RatesDay>,
	from: string,
	through: string,
	carry: Map<string, string> = new Map(),
): Generator<RateRow> {
	const iterator = days[Symbol.iterator]();
	let next = iterator.next();
	for (let date = from; date <= through; date = nextDay(date)) {
		while (!next.done && next.value.date <= date) {
			for (const [currency, rate] of next.value.rates) carry.set(currency, rate);
			next = iterator.next();
		}
		for (const currency of [...carry.keys()].sort()) {
			const rate = carry.get(currency) as string;
			if (!isZero(rate)) yield { currency, date, rate };
		}
	}
}

/** Each currency's latest rate in `days`, on or before `date`: where a series leaves off. */
export function latestRates(days: Iterable<RatesDay>, date: string): Map<string, string> {
	const carry = new Map<string, string>();
	for (const day of days) {
		if (day.date > date) break;
		for (const [currency, rate] of day.rates) carry.set(currency, rate);
	}
	return carry;
}

// ---------------------------------------------------------------------------
// Decimals.

/** Decimal text as an integer and its scale: `1.25` is 125 and 2. */
function scaled(text: string): { units: bigint; scale: number } {
	const [whole = "0", fraction = ""] = text.split(".");
	return { units: BigInt(`${whole}${fraction}`), scale: fraction.length };
}

/** An integer of `scale` decimal places as text, trailing zeros dropped. */
function decimalText(units: bigint, scale: number): string {
	const digits = units.toString().padStart(scale + 1, "0");
	const whole = digits.slice(0, digits.length - scale);
	const fraction = digits.slice(digits.length - scale).replace(/0+$/, "");
	return fraction === "" ? whole : `${whole}.${fraction}`;
}

/** `a / b` of positive decimal text, rounded half up to ten places. */
export function divideDecimal(a: string, b: string): string {
	const x = scaled(a);
	const y = scaled(b);
	if (y.units === 0n) throw new Error("exchange rates: a division by zero");
	// a / b = (x / 10^sx) / (y / 10^sy); at ten places: x * 10^(10 + sy - sx) / y.
	const shift = 10 + y.scale - x.scale;
	const numerator = shift >= 0 ? x.units * 10n ** BigInt(shift) : x.units;
	const denominator = shift >= 0 ? y.units : y.units * 10n ** BigInt(-shift);
	const quotient = (numerator * 2n + denominator) / (denominator * 2n);
	return decimalText(quotient, 10);
}

/** A JSON number as decimal text to ten places, as Open Exchange Rates' floats are read. */
export function numberText(value: number): string {
	return decimalText(BigInt(value.toFixed(10).replace(".", "")), 10);
}

// ---------------------------------------------------------------------------
// Fetching.

type Fetch = (input: string, init?: RequestInit) => Promise<Response>;

/**
 * One day's rates from Open Exchange Rates, as PostHog's
 * `fetch_exchange_rates` asks for them, and refuses them: an answer other
 * than 200, or one without rates. Only the 152 currencies are kept, as its
 * `store_exchange_rates_in_clickhouse` keeps them.
 */
export async function fetchOxrRates(
	fetch: Fetch,
	appId: string,
	date: string,
	base: string = OPEN_EXCHANGE_RATES_API,
): Promise<Map<string, string>> {
	const response = await fetch(
		`${base}/historical/${date}.json?app_id=${encodeURIComponent(appId)}`,
	);
	if (response.status !== 200) {
		const text = await response.text();
		// The key is in the URL, never in what is said.
		throw new Error(
			`Failed to fetch exchange rates: ${response.status} - ${text.slice(0, 300).replaceAll(appId, "***")}`,
		);
	}
	const data = (await response.json()) as { rates?: Record<string, unknown> };
	const given = data.rates && typeof data.rates === "object" ? data.rates : {};
	if (Object.keys(given).length === 0) throw new Error(`No rates found for ${date}`);
	const rates = new Map<string, string>();
	for (const [currency, value] of Object.entries(given)) {
		if (!isCurrencyCode(currency) || typeof value !== "number" || !(value > 0)) continue;
		rates.set(currency, numberText(value));
	}
	return rates;
}

/**
 * The ECB's reference rates for `from` to `to`, a day each it published,
 * per dollar: each currency's rate per euro divided by the dollar's, and
 * the euro's the dollar's inverse; a day without the dollar's is left out.
 * An empty answer is a span without a working day.
 */
export async function fetchEcbRates(
	fetch: Fetch,
	from: string,
	to: string,
	base: string = ECB_RATES_API,
): Promise<RatesDay[]> {
	const response = await fetch(
		`${base}?startPeriod=${from}&endPeriod=${to}&format=csvdata&detail=dataonly`,
		{ headers: { accept: "text/csv" } },
	);
	if (response.status !== 200) {
		throw new Error(
			`Failed to fetch the ECB's exchange rates: ${response.status} - ${(await response.text()).slice(0, 200)}`,
		);
	}
	const text = await response.text();
	const [head = "", ...lines] = text.split(/\r?\n/);
	const columns = head.split(",");
	const currencyAt = columns.indexOf("CURRENCY");
	const dateAt = columns.indexOf("TIME_PERIOD");
	const valueAt = columns.indexOf("OBS_VALUE");
	if (text.trim() !== "" && (currencyAt < 0 || dateAt < 0 || valueAt < 0)) {
		throw new Error("The ECB's exchange rates came in a shape not read here");
	}
	const perEuro = new Map<string, Map<string, string>>();
	for (const line of lines) {
		const cells = line.split(",");
		const currency = cells[currencyAt] ?? "";
		const date = cells[dateAt] ?? "";
		const value = (cells[valueAt] ?? "").trim();
		if (!/^\d{4}-\d{2}-\d{2}$/.test(date) || !DECIMAL.test(value) || isZero(value)) continue;
		const day = perEuro.get(date) ?? new Map<string, string>();
		day.set(currency, value);
		perEuro.set(date, day);
	}
	const days: RatesDay[] = [];
	for (const [date, euro] of perEuro) {
		const dollar = euro.get("USD");
		if (!dollar) continue;
		const rates = new Map<string, string>([
			["USD", "1"],
			["EUR", divideDecimal("1", dollar)],
		]);
		for (const [currency, value] of euro) {
			if (currency === "USD" || !isCurrencyCode(currency)) continue;
			rates.set(currency, divideDecimal(value, dollar));
		}
		days.push({ date, rates });
	}
	return days.sort((a, b) => (a.date < b.date ? -1 : 1));
}

/** PostHog's CSV, fetched from its repository at the pinned commit and checked against its digest. */
export async function fetchSeed(fetch: Fetch, url: string = RATES_SEED_URL): Promise<string> {
	const response = await fetch(url);
	if (response.status !== 200)
		throw new Error(`PostHog's historical.csv answered ${response.status} at ${url}`);
	const bytes = new Uint8Array(await response.arrayBuffer());
	const digest = [...new Uint8Array(await crypto.subtle.digest("SHA-256", bytes))]
		.map((byte) => byte.toString(16).padStart(2, "0"))
		.join("");
	if (digest !== RATES_SEED.sha256) {
		throw new Error(
			`PostHog's historical.csv is not the file pinned: its SHA-256 is ${digest}, not ${RATES_SEED.sha256}`,
		);
	}
	return new TextDecoder().decode(bytes);
}

// ---------------------------------------------------------------------------
// What is kept between refreshes.

const STATE_SCHEMA = `
CREATE TABLE IF NOT EXISTS exchange_rates (
	date TEXT NOT NULL,
	currency TEXT NOT NULL,
	rate TEXT NOT NULL,
	PRIMARY KEY (date, currency)
);
CREATE TABLE IF NOT EXISTS exchange_rates_meta (
	key TEXT PRIMARY KEY,
	value TEXT
);
`;

/** Where the refresher stands. */
export interface RatesMeta {
	/** The last day the tables hold: null until the CSV is written. */
	through: string | null;
	/** The UTC day the source was last asked successfully. */
	checked_on: string | null;
	/** Why the last refresh failed, if it did. */
	last_error: string | null;
	/** Which source gave the last rates: `ecb` or `openexchangerates`. */
	source: string | null;
}

const META_KEYS = ["through", "checked_on", "last_error", "source"] as const;

/**
 * The rates the daily table is made from, in the imports object's SQLite:
 * the CSV's last rate of each currency, at its own date, and every rate
 * fetched since; and where the refresher stands.
 */
export class RatesState {
	private readonly sql: Sql;

	constructor(sql: Sql) {
		this.sql = sql;
		for (const statement of STATE_SCHEMA.split(";")
			.map((s) => s.trim())
			.filter(Boolean))
			this.sql.exec(statement);
	}

	meta(): RatesMeta {
		const rows = this.sql
			.exec<{ key: string; value: string | null }>("SELECT key, value FROM exchange_rates_meta")
			.toArray();
		const found = new Map(rows.map((row) => [row.key, row.value]));
		return Object.fromEntries(META_KEYS.map((key) => [key, found.get(key) ?? null])) as never;
	}

	setMeta(change: Partial<RatesMeta>): void {
		for (const [key, value] of Object.entries(change)) {
			this.sql.exec(
				"INSERT INTO exchange_rates_meta (key, value) VALUES (?, ?) ON CONFLICT (key) DO UPDATE SET value = excluded.value",
				key,
				value ?? null,
			);
		}
	}

	/** Rates kept, a day's replacing what that day had. */
	put(days: Iterable<RatesDay>): void {
		for (const day of days) {
			for (const [currency, rate] of day.rates) {
				this.sql.exec(
					"INSERT INTO exchange_rates (date, currency, rate) VALUES (?, ?, ?) ON CONFLICT (date, currency) DO UPDATE SET rate = excluded.rate",
					day.date,
					currency,
					rate,
				);
			}
		}
	}

	/** Every day kept, in order. */
	days(): RatesDay[] {
		const out = new Map<string, Map<string, string>>();
		for (const row of this.sql
			.exec<{ date: string; currency: string; rate: string }>(
				"SELECT date, currency, rate FROM exchange_rates ORDER BY date, currency",
			)
			.toArray()) {
			const day = out.get(row.date) ?? new Map<string, string>();
			day.set(row.currency, row.rate);
			out.set(row.date, day);
		}
		return [...out].map(([date, rates]) => ({ date, rates }));
	}

	/** Whether the CSV's last rates are kept: the days are made from them. */
	seeded(): boolean {
		return (
			(this.sql
				.exec<{ n: number }>(
					"SELECT count(*) AS n FROM exchange_rates WHERE date <= ?",
					RATES_SEED.through,
				)
				.toArray()[0]?.n ?? 0) > 0
		);
	}
}

// ---------------------------------------------------------------------------
// Writing the tables.

/** The rates tables' columns: all text, the rate exact. */
const RATE_COLUMNS = [
	{ id: 1, name: "currency", required: false, type: "string" },
	{ id: 2, name: "date", required: false, type: "string" },
	{ id: 3, name: "rate", required: false, type: "string" },
];

/** Where the tables live. */
export interface RatesTarget {
	catalog: RestCatalog;
	store: ObjectStore;
	namespace: string;
}

/** What a commit of the rates says it was: which rows it wrote. */
const RATES_THROUGH_KEY = "plovent.rates-through";

async function ensureRatesTable(target: RatesTarget, table: string): Promise<TableMetadata> {
	const found = await target.catalog.findTable(target.namespace, table);
	if (found) return found.metadata;
	await target.catalog.createNamespace(target.namespace);
	try {
		return (
			await target.catalog.createTable(target.namespace, table, {
				schema: { type: "struct", fields: RATE_COLUMNS },
			})
		).metadata;
	} catch (error) {
		const again = await target.catalog.findTable(target.namespace, table);
		if (!again) throw error;
		return again.metadata;
	}
}

/** Rows as one data file of a rates table, sorted as they came. */
async function writeRates(
	target: RatesTarget,
	metadata: TableMetadata,
	rows: readonly RateRow[],
	name: string,
) {
	const schema = metadata.schemas.find((s) => s["schema-id"] === metadata["current-schema-id"]);
	if (!schema) throw new Error("iceberg: the rates table's schema is missing");
	const { bytes, records } = dataFile(rows, schema);
	const path = dataPath(metadata, `${name}.parquet`);
	await target.store.put(path, bytes);
	return { path, size: bytes.length, records };
}

/** Whether a table has a commit made under `batch`. */
const madeAs = (metadata: TableMetadata, batch: string) =>
	(metadata.snapshots ?? []).some((snapshot) => snapshot.summary[BATCH_SUMMARY_KEY] === batch);

/**
 * PostHog's CSV, written: a file a year, 2000 to 2024, in one commit of the
 * historical table, made once whatever retries; and its last rates kept,
 * which the daily table carries on from.
 */
export async function seedRates(
	target: RatesTarget,
	state: RatesState,
	csv: string,
): Promise<{ rows: number; files: number; committed: boolean }> {
	const days = parseHistoricalCsv(csv);
	const batch = `rates-seed:${RATES_SEED.sha256}`;
	const metadata = await ensureRatesTable(target, EXCHANGE_RATE_HISTORICAL_TABLE);
	let rows = 0;
	let files = 0;
	let committed = false;
	if (!madeAs(metadata, batch)) {
		const written = [];
		const carry = new Map<string, string>();
		const first = Number(RATES_SEED.from.slice(0, 4));
		const last = Number(RATES_SEED.through.slice(0, 4));
		for (let year = first; year <= last; year++) {
			const yearRows = [
				...denseRows(
					days.filter(
						(day) =>
							day.date.startsWith(`${year}-`) || (year === first && day.date < RATES_SEED.from),
					),
					year === first ? RATES_SEED.from : `${year}-01-01`,
					`${year}-12-31`,
					carry,
				),
			];
			rows += yearRows.length;
			written.push(await writeRates(target, metadata, yearRows, `seed-${year}`));
		}
		files = written.length;
		await commitChange({
			...target,
			table: EXCHANGE_RATE_HISTORICAL_TABLE,
			change: { kind: "append", files: written },
			summary: { [BATCH_SUMMARY_KEY]: batch, [RATES_THROUGH_KEY]: RATES_SEED.through },
		});
		committed = true;
	}
	// Each currency's last rate, at its own date: where the daily table begins.
	const last = new Map<string, { date: string; rate: string }>();
	for (const day of days) {
		if (day.date > RATES_SEED.through) break;
		for (const [currency, rate] of day.rates) last.set(currency, { date: day.date, rate });
	}
	const byDate = new Map<string, Map<string, string>>();
	for (const [currency, { date, rate }] of last) {
		const at = byDate.get(date) ?? new Map<string, string>();
		at.set(currency, rate);
		byDate.set(date, at);
	}
	state.put([...byDate].map(([date, rates]) => ({ date, rates })));
	return { rows, files, committed };
}

/**
 * The daily table written again, whole, through `through`: every day after
 * the CSV's last, each currency's latest rate kept or fetched. One file, in
 * one commit replacing the last.
 */
export async function writeDailyRates(
	target: RatesTarget,
	state: RatesState,
	through: string,
): Promise<{ rows: number; committed: boolean }> {
	const metadata = await ensureRatesTable(target, EXCHANGE_RATE_DAILY_TABLE);
	const batch = `rates-daily:${through}`;
	if (madeAs(metadata, batch)) return { rows: 0, committed: false };
	const rows = [...denseRows(state.days(), nextDay(RATES_SEED.through), through)];
	const file = await writeRates(target, metadata, rows, `daily-${through}-${crypto.randomUUID()}`);
	await commitChange({
		...target,
		table: EXCHANGE_RATE_DAILY_TABLE,
		change: { kind: "overwrite", files: [file] },
		summary: { [BATCH_SUMMARY_KEY]: batch, [RATES_THROUGH_KEY]: through },
	});
	return { rows: rows.length, committed: true };
}

// ---------------------------------------------------------------------------
// The refresh.

export interface RatesDeps {
	state: RatesState;
	target: RatesTarget;
	fetch: Fetch;
	/** `OPEN_EXCHANGE_RATES_APP_ID`: Open Exchange Rates is asked where it is set, the ECB otherwise. */
	appId?: string | undefined;
	now: number;
	/** PostHog's CSV; fetched from its repository unless said. */
	seed?: () => Promise<string>;
}

export interface RatesOutcome {
	/** The last day the tables hold. */
	through: string | null;
	/** What was done: nothing, the day already checked; or what the source gave. */
	status: "checked" | "refreshed" | "unchanged" | "failed";
	source?: "ecb" | "openexchangerates";
	error?: string;
}

/**
 * Brings the rates up to yesterday (UTC), once a day: the CSV written first
 * where it is not; the source asked for the days after the last held; and,
 * where it gave a later day, the daily table written again through it. A
 * failure is kept and the next call tries again; a day asked successfully is
 * not asked again.
 */
export async function refreshRates(deps: RatesDeps): Promise<RatesOutcome> {
	const { state, target, fetch } = deps;
	const today = dayOf(deps.now);
	const yesterday = addDays(today, -1);
	const meta = state.meta();
	if (meta.checked_on === today && meta.last_error === null)
		return { through: meta.through, status: "checked" };
	const source = deps.appId ? "openexchangerates" : "ecb";
	try {
		if (!state.seeded() || meta.through === null) {
			await seedRates(target, state, await (deps.seed ?? (() => fetchSeed(fetch)))());
			state.setMeta({ through: meta.through ?? RATES_SEED.through });
		}
		const through = state.meta().through ?? RATES_SEED.through;
		let latest = through;
		if (deps.appId) {
			for (
				let day = nextDay(through), n = 0;
				day <= yesterday && n < OXR_DAYS_PER_REFRESH;
				day = nextDay(day), n++
			) {
				const rates = await fetchOxrRates(fetch, deps.appId, day);
				state.put([{ date: day, rates }]);
				latest = day;
			}
		} else if (through < yesterday) {
			const days = await fetchEcbRates(fetch, addDays(through, -ECB_OVERLAP_DAYS), yesterday);
			state.put(days);
			for (const day of days) if (day.date > latest && day.date <= yesterday) latest = day.date;
		}
		if (latest > through) await writeDailyRates(target, state, latest);
		state.setMeta({ through: latest, checked_on: today, last_error: null, source });
		return { through: latest, status: latest > through ? "refreshed" : "unchanged", source };
	} catch (error) {
		// The source's words, cut before the meta keeps them (`kept-text.ts`).
		const message = keptText(error instanceof Error ? error.message : String(error));
		state.setMeta({ last_error: message });
		return { through: state.meta().through, status: "failed", source, error: message };
	}
}

/** The bindings the rates are written with: those an import's tables are. */
export interface RatesEnv {
	TABLES?: R2Bucket;
	R2_CATALOG_TOKEN?: string;
	R2_SQL_ACCOUNT_ID?: string;
	R2_SQL_BUCKET?: string;
	/** Open Exchange Rates' key: its rates in place of the ECB's. A secret. */
	OPEN_EXCHANGE_RATES_APP_ID?: string;
}

/** Where the rates are written: the deployment's catalog, its `warehouse` namespace; null without it. */
export function ratesTarget(env: RatesEnv): RatesTarget | null {
	const { TABLES, R2_CATALOG_TOKEN, R2_SQL_ACCOUNT_ID, R2_SQL_BUCKET } = env;
	if (!TABLES || !R2_CATALOG_TOKEN || !R2_SQL_ACCOUNT_ID || !R2_SQL_BUCKET) return null;
	return {
		catalog: new RestCatalog({
			endpoint: `https://catalog.cloudflarestorage.com/${R2_SQL_ACCOUNT_ID}/${R2_SQL_BUCKET}`,
			warehouse: `${R2_SQL_ACCOUNT_ID}_${R2_SQL_BUCKET}`,
			token: R2_CATALOG_TOKEN,
		}),
		store: r2ObjectStore(TABLES, R2_SQL_BUCKET),
		namespace: WAREHOUSE_NAMESPACE,
	};
}
