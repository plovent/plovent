/**
 * Exchange rates: PostHog's `historical.csv` read as its dictionary reads it
 * (`posthog/models/exchange_rate/sql.py`, held to `test/test_sql.py`), made
 * dense, and kept fresh as its Dagster job keeps them
 * (`products/revenue_analytics/dags/exchange_rate.py`, held to
 * `dags/tests/test_exchange_rate.py` at `938cae8f0d`): Open Exchange Rates'
 * day asked and refused as PostHog's job asks and refuses it, the ECB
 * asked in its place where there is no key, and the tables written read back
 * by DuckDB's `iceberg_scan`.
 */

import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { RestCatalog } from "@plovent/iceberg";
import { CURRENCY_CODES } from "@plovent/schema";
import { afterAll, describe, expect, it } from "vitest";
import { nodeSql } from "../../destinations/src/sql.fixture.ts";
import { MemoryCatalog, MemoryStore } from "../../iceberg/src/testing.ts";
import { duckRows, hasIceberg, scanSql, tablesOnDisk } from "./iceberg.fixture.ts";
import {
	addDays,
	denseRows,
	divideDecimal,
	fetchEcbRates,
	fetchOxrRates,
	fetchSeed,
	numberText,
	parseHistoricalCsv,
	RATES_SEED,
	RatesState,
	refreshRates,
} from "./rates.ts";
import { HISTORICAL_CSV } from "./rates.fixture.ts";

const work = mkdtempSync(join(tmpdir(), "rates-"));
afterAll(() => rmSync(work, { recursive: true, force: true }));

/** PostHog's tests' rates (`SAMPLE_EXCHANGE_RATES`). */
const SAMPLE = { EUR: 0.85, GBP: 0.75, JPY: 110.0, CAD: 1.25, AUD: 1.35 };

describe("PostHog's historical.csv (test_sql.py)", () => {
	const days = parseHistoricalCsv(HISTORICAL_CSV);

	it("loads its rows, 2024-12-31 among them with a euro rate", () => {
		// test_historical_dictionary_loads_real_data
		const last = days.find((day) => day.date === "2024-12-31");
		expect(last).toBeDefined();
		expect(Number(last?.rates.get("EUR"))).toBeGreaterThan(0);
	});

	it("keeps the 152 currencies, and only them (test_exchange_rate_table)", () => {
		const zero = days.find((day) => day.date === "1970-01-01");
		// The file's columns: every currency PostHog supports, and Slovakia's koruna, which it does not.
		expect(zero?.rates.size).toBe(152);
		expect([...(zero?.rates.keys() ?? [])].sort()).toEqual([...CURRENCY_CODES]);
		expect(zero?.rates.has("SKK")).toBe(false);
	});

	it("keeps each value's text, exact", () => {
		const day = days.find((d) => d.date === "2024-12-31");
		expect(day?.rates.get("EUR")).toBe("0.9621");
		expect(day?.rates.get("JPY")).toBe("156.6507");
		expect(day?.rates.get("BTC")).toBe("0.0000105753");
	});

	it("refuses a file that is not the one pinned, saying so (test_historical_dictionary_raises_actionable_error_when_csv_missing)", async () => {
		const answer =
			(body: string, status = 200) =>
			async () =>
				new Response(body, { status });
		await expect(fetchSeed(answer("", 404))).rejects.toThrow(/answered 404/);
		await expect(fetchSeed(answer(HISTORICAL_CSV))).rejects.toThrow(
			new RegExp(`not the file pinned.*${RATES_SEED.sha256}`),
		);
	});
});

describe("dense rows", () => {
	const days = [
		{
			date: "1970-01-01",
			rates: new Map([
				["USD", "1"],
				["EUR", "0"],
			]),
		},
		{ date: "2024-01-02", rates: new Map([["EUR", "0.91"]]) },
		{
			date: "2024-01-05",
			rates: new Map([
				["EUR", "0.92"],
				["GBP", "0.79"],
			]),
		},
	];

	it("carries each currency's last rate to every day, and leaves a 0 out", () => {
		const rows = [...denseRows(days, "2024-01-01", "2024-01-06")];
		expect(rows).toEqual([
			{ currency: "USD", date: "2024-01-01", rate: "1" },
			{ currency: "EUR", date: "2024-01-02", rate: "0.91" },
			{ currency: "USD", date: "2024-01-02", rate: "1" },
			{ currency: "EUR", date: "2024-01-03", rate: "0.91" },
			{ currency: "USD", date: "2024-01-03", rate: "1" },
			{ currency: "EUR", date: "2024-01-04", rate: "0.91" },
			{ currency: "USD", date: "2024-01-04", rate: "1" },
			{ currency: "EUR", date: "2024-01-05", rate: "0.92" },
			{ currency: "GBP", date: "2024-01-05", rate: "0.79" },
			{ currency: "USD", date: "2024-01-05", rate: "1" },
			{ currency: "EUR", date: "2024-01-06", rate: "0.92" },
			{ currency: "GBP", date: "2024-01-06", rate: "0.79" },
			{ currency: "USD", date: "2024-01-06", rate: "1" },
		]);
	});
});

describe("decimals", () => {
	it("divides to ten places, rounding half up", () => {
		expect(divideDecimal("1", "1.1225")).toBe("0.8908685969");
		expect(divideDecimal("176.99", "1.1225")).toBe("157.6748329621");
		expect(divideDecimal("2", "4")).toBe("0.5");
		expect(divideDecimal("1", "3")).toBe("0.3333333333");
		expect(divideDecimal("2", "3")).toBe("0.6666666667");
	});
	it("writes a float as its decimal text", () => {
		expect(numberText(0.851234)).toBe("0.851234");
		expect(numberText(110)).toBe("110");
		expect(numberText(0.0000105753)).toBe("0.0000105753");
	});
});

describe("Open Exchange Rates (test_exchange_rate.py)", () => {
	const answering = (body: unknown, status = 200) => {
		const asked: string[] = [];
		const fetch = async (url: string) => {
			asked.push(url);
			return Response.json(body, { status });
		};
		return { asked, fetch };
	};

	it("fetches a day's rates, with the key (test_fetch_exchange_rates_success)", async () => {
		const { asked, fetch } = answering({ base: "USD", rates: SAMPLE });
		const rates = await fetchOxrRates(fetch, "test_app_id", "2023-01-15");
		expect(Object.fromEntries(rates)).toEqual({
			EUR: "0.85",
			GBP: "0.75",
			JPY: "110",
			CAD: "1.25",
			AUD: "1.35",
		});
		expect(asked).toEqual([
			"https://openexchangerates.org/api/historical/2023-01-15.json?app_id=test_app_id",
		]);
	});

	it("fails on an answer other than 200, the key kept out (test_fetch_exchange_rates_api_error)", async () => {
		const { fetch } = answering({ error: "Invalid API key test_app_id" }, 401);
		await expect(fetchOxrRates(fetch, "test_app_id", "2023-01-15")).rejects.toThrow(
			/^Failed to fetch exchange rates: 401 - .*Invalid API key \*\*\*/,
		);
	});

	it("fails on an answer with no rates (test_fetch_exchange_rates_empty_rates)", async () => {
		const { fetch } = answering({ base: "USD", rates: {} });
		await expect(fetchOxrRates(fetch, "test_app_id", "2023-01-15")).rejects.toThrow(
			"No rates found for 2023-01-15",
		);
	});

	it("keeps only the currencies supported (test_store_exchange_rates_in_clickhouse)", async () => {
		const { fetch } = answering({ base: "USD", rates: { ...SAMPLE, XYZ: 4, SKK: 30 } });
		const rates = await fetchOxrRates(fetch, "test_app_id", "2023-01-15");
		expect([...rates.keys()].sort()).toEqual(["AUD", "CAD", "EUR", "GBP", "JPY"]);
	});
});

describe("the ECB", () => {
	const CSV = [
		"KEY,FREQ,CURRENCY,CURRENCY_DENOM,EXR_TYPE,EXR_SUFFIX,TIME_PERIOD,OBS_VALUE",
		"EXR.D.GBP.EUR.SP00.A,D,GBP,EUR,SP00,A,2026-10-01,0.85373",
		"EXR.D.GBP.EUR.SP00.A,D,GBP,EUR,SP00,A,2026-10-02,0.85033",
		"EXR.D.JPY.EUR.SP00.A,D,JPY,EUR,SP00,A,2026-10-02,176.99",
		"EXR.D.USD.EUR.SP00.A,D,USD,EUR,SP00,A,2026-10-02,1.1225",
		"",
	].join("\n");

	it("gives its rates per dollar: per euro, divided by the dollar's", async () => {
		const asked: string[] = [];
		const days = await fetchEcbRates(
			async (url) => {
				asked.push(url);
				return new Response(CSV);
			},
			"2026-10-01",
			"2026-10-02",
		);
		expect(asked).toEqual([
			"https://data-api.ecb.europa.eu/service/data/EXR/D..EUR.SP00.A?startPeriod=2026-10-01&endPeriod=2026-10-02&format=csvdata&detail=dataonly",
		]);
		// 2026-10-01 had no dollar rate: it is left out.
		expect(days.map((day) => day.date)).toEqual(["2026-10-02"]);
		expect(Object.fromEntries(days[0]?.rates ?? [])).toEqual({
			USD: "1",
			EUR: "0.8908685969",
			GBP: "0.757532294",
			JPY: "157.6748329621",
		});
	});

	it("gives nothing for a span without a working day, and fails on an error", async () => {
		expect(await fetchEcbRates(async () => new Response(""), "2026-10-03", "2026-10-04")).toEqual(
			[],
		);
		await expect(
			fetchEcbRates(
				async () => new Response("timeout", { status: 504 }),
				"2026-10-03",
				"2026-10-04",
			),
		).rejects.toThrow(/504/);
	});
});

describe("the refresh", () => {
	function deployment(start: string) {
		const store = new MemoryStore();
		const memory = new MemoryCatalog({}, store);
		const catalog = new RestCatalog({
			endpoint: "https://catalog.example/a/b",
			warehouse: "a_b",
			token: "t",
			fetch: memory.fetch,
		});
		const state = new RatesState(nodeSql());
		const asked: string[] = [];
		let now = Date.parse(start);
		let oxr: Record<string, Record<string, number>> = {};
		let ecb = "";
		let failing = false;
		const fetch = async (url: string) => {
			asked.push(url);
			if (failing) return new Response("down", { status: 503 });
			const day = /historical\/(\d{4}-\d{2}-\d{2})\.json/.exec(url)?.[1];
			if (day) return Response.json({ base: "USD", rates: oxr[day] ?? {} });
			return new Response(ecb);
		};
		const refresh = (appId?: string) =>
			refreshRates({
				state,
				target: { catalog, store, namespace: "warehouse" },
				fetch,
				appId,
				now,
				seed: async () => HISTORICAL_CSV,
			});
		const rate = (currency: string, date: string) => {
			const roots = tablesOnDisk(memory, store, join(work, crypto.randomUUID()));
			const tables = [...roots].filter(([name]) => name.startsWith("exchange_rate_"));
			const union = tables.map(([, root]) => `SELECT * FROM ${scanSql(root)}`).join(" UNION ALL ");
			return duckRows(
				`SELECT rate FROM (${union}) WHERE currency = '${currency}' AND date = '${date}'`,
			).map((row) => row.rate);
		};
		return {
			memory,
			state,
			asked,
			refresh,
			rate,
			at: (iso: string) => (now = Date.parse(iso)),
			oxr: (given: typeof oxr) => (oxr = given),
			ecb: (given: string) => (ecb = given),
			fail: (on: boolean) => (failing = on),
		};
	}
	const ecbDay = (date: string, usd: string, gbp: string) =>
		[
			`EXR.D.USD.EUR.SP00.A,D,USD,EUR,SP00,A,${date},${usd}`,
			`EXR.D.GBP.EUR.SP00.A,D,GBP,EUR,SP00,A,${date},${gbp}`,
		].join("\n");
	const HEAD = "KEY,FREQ,CURRENCY,CURRENCY_DENOM,EXR_TYPE,EXR_SUFFIX,TIME_PERIOD,OBS_VALUE";

	it.skipIf(!hasIceberg)(
		"writes the CSV once, then the ECB's days after it, without a key (test_daily_exchange_rates_missing_app_id: here the ECB is asked instead)",
		async () => {
			const d = deployment("2025-01-04T00:15:00Z");
			d.ecb(
				[HEAD, ecbDay("2025-01-02", "1.04", "0.83"), ecbDay("2025-01-03", "1.03", "0.83")].join(
					"\n",
				),
			);
			const first = await d.refresh();
			expect(first).toEqual({ through: "2025-01-03", status: "refreshed", source: "ecb" });
			// The CSV: one commit of its files, a year each; the days after it: one file, written whole.
			expect(d.memory.commits.get("exchange_rate_historical")).toBe(1);
			expect(d.memory.commits.get("exchange_rate_daily")).toBe(1);
			expect(d.rate("EUR", "2023-12-31")).toEqual(["0.9049"]);
			// 2024-01-01 is not in the file: 2023-12-31's rate carried on, as PostHog's ranges carry it.
			expect(d.rate("EUR", "2024-01-01")).toEqual(["0.9049"]);
			expect(d.rate("CAD", "2024-12-31")).toEqual(["1.4370"]);
			// 2025-01-01, before the ECB's first day of the year: the CSV's last rate carried on.
			expect(d.rate("EUR", "2025-01-01")).toEqual(["0.9621"]);
			expect(d.rate("EUR", "2025-01-02")).toEqual(["0.9615384615"]);
			expect(d.rate("GBP", "2025-01-03")).toEqual(["0.8058252427"]);
			// A currency the ECB does not publish keeps the CSV's last rate.
			expect(d.rate("ARS", "2025-01-03")).toEqual(d.rate("ARS", "2024-12-31"));
			expect(d.asked.filter((url) => url.includes("ecb"))).toHaveLength(1);
			expect(d.asked.at(0)).toContain("startPeriod=2024-12-21&endPeriod=2025-01-03");

			// Asked once a day: again the same day, nothing.
			expect(await d.refresh()).toEqual({ through: "2025-01-03", status: "checked" });
			expect(d.asked).toHaveLength(1);
		},
	);

	it.skipIf(!hasIceberg)(
		"carries a weekend over, and writes it once the next working day comes",
		async () => {
			const d = deployment("2025-01-04T00:15:00Z");
			d.ecb([HEAD, ecbDay("2025-01-03", "1.03", "0.83")].join("\n"));
			await d.refresh();
			// Saturday and Sunday: the ECB gives nothing new; the days stay as they were.
			d.at("2025-01-05T00:15:00Z");
			expect(await d.refresh()).toMatchObject({ through: "2025-01-03", status: "unchanged" });
			d.at("2025-01-07T00:15:00Z");
			d.ecb(
				[HEAD, ecbDay("2025-01-03", "1.03", "0.83"), ecbDay("2025-01-06", "1.05", "0.84")].join(
					"\n",
				),
			);
			expect(await d.refresh()).toMatchObject({ through: "2025-01-06", status: "refreshed" });
			expect(d.rate("GBP", "2025-01-05")).toEqual(["0.8058252427"]);
			expect(d.rate("GBP", "2025-01-06")).toEqual(["0.8"]);
			expect(d.memory.commits.get("exchange_rate_daily")).toBe(2);
		},
	);

	it.skipIf(!hasIceberg)(
		"asks Open Exchange Rates for each day up to yesterday, with the key (test_daily_exchange_rates, test_daily_exchange_rates_schedule)",
		async () => {
			const d = deployment("2025-01-03T01:30:00Z");
			d.oxr({
				"2025-01-01": { EUR: 0.97, GBP: 0.8 },
				"2025-01-02": { ...SAMPLE, XYZ: 3 },
			});
			const outcome = await d.refresh("test_app_id");
			expect(outcome).toEqual({
				through: "2025-01-02",
				status: "refreshed",
				source: "openexchangerates",
			});
			// Scheduled on the 3rd: the days after the file's last, through the 2nd, a request each.
			expect(d.asked).toEqual([
				"https://openexchangerates.org/api/historical/2025-01-01.json?app_id=test_app_id",
				"https://openexchangerates.org/api/historical/2025-01-02.json?app_id=test_app_id",
			]);
			// The day's rates stored, a row a currency (test_daily_exchange_rates_in_clickhouse).
			const day = d.state.days().find((x) => x.date === "2025-01-02");
			expect(Object.fromEntries(day?.rates ?? [])).toEqual({
				AUD: "1.35",
				CAD: "1.25",
				EUR: "0.85",
				GBP: "0.75",
				JPY: "110",
			});
			expect(d.rate("JPY", "2025-01-02")).toEqual(["110"]);
			expect(d.rate("JPY", "2025-01-01")).toEqual(["156.6507"]);
		},
	);

	it.skipIf(!hasIceberg)("keeps a failure, and tries again on the next call", async () => {
		const d = deployment("2025-01-04T00:15:00Z");
		d.fail(true);
		const failed = await d.refresh();
		// The CSV is written; the ECB fails.
		expect(failed).toMatchObject({ through: "2024-12-31", status: "failed" });
		expect(d.state.meta().last_error).toMatch(/503/);
		d.fail(false);
		d.ecb([HEAD, ecbDay("2025-01-03", "1.03", "0.83")].join("\n"));
		expect(await d.refresh()).toMatchObject({ through: "2025-01-03", status: "refreshed" });
		expect(d.state.meta().last_error).toBeNull();
	});

	it("goes no further than yesterday, so today's rate is yesterday's", () => {
		expect(addDays("2025-01-01", -1)).toBe("2024-12-31");
		expect(addDays("2024-02-28", 1)).toBe("2024-02-29");
	});
});
