import { describe, expect, it } from "vitest";
import {
	AD_READ_RUN,
	adReadUse,
	atListPrice,
	bill,
	billable,
	PROPOSAL_BROWSER_SECONDS,
	proposalUse,
	together,
	type Use,
} from "./bill.ts";

const total = (use: Use) => [...bill(use).values()].reduce((a, b) => a + b, 0);

describe("bill", () => {
	// Cloudflare's own R2 calculator (r2-calculator.cloudflare.com), 2026-10-03.
	it("bills R2 as Cloudflare's calculator does", () => {
		expect(total({ storedGbMonths: 500, classA: 25_000_000 })).toBeCloseTo(117.065, 6);
		// 61.5 million writes past the free million, billed as 62.
		expect(total({ storedGbMonths: 1_250, classA: 62_500_000 })).toBeCloseTo(301.94, 6);
		expect(total({ storedGbMonths: 10, classA: 1_500_000 })).toBeCloseTo(4.5, 6);
		expect(total({ storedGbMonths: 10, classB: 20_000_000 })).toBeCloseTo(3.6, 6);
	});

	// R2's pricing page: "If you have used 1.1 GB-month, you will be billed for 2 GB-month."
	it("rounds R2 storage up to a whole GB-month past the allowance", () => {
		expect(total({ storedGbMonths: 11.1 })).toBeCloseTo(0.037, 6);
	});

	// Durable Objects' pricing page, its four examples' requests.
	it("rounds Durable Object requests up to a whole million past the allowance", () => {
		expect(total({ objectRequests: 1_500_000 })).toBeCloseTo(0.15, 6);
		expect(total({ objectRequests: 3_750_000 })).toBeCloseTo(0.45, 6);
		expect(total({ objectRequests: 12_960_100 })).toBeCloseTo(1.8, 6);
		expect(total({ objectRequests: 21_610_000 })).toBeCloseTo(3.15, 6);
		expect(total({ objectRequests: 1_000_000 })).toBe(0);
	});

	// The same examples' duration, each rounded up to a whole million GB-s past the 400,000.
	it("bills Durable Object duration as its pricing page's examples do", () => {
		expect(total({ objectGbSeconds: 128_000 })).toBe(0);
		expect(total({ objectGbSeconds: 11_059_200 })).toBeCloseTo(137.5, 6);
		expect(total({ objectGbSeconds: 33_177_600 })).toBeCloseTo(412.5, 6);
		expect(total({ objectGbSeconds: 552_960 })).toBeCloseTo(12.5, 6);
	});

	it("bills Durable Objects' SQLite rows and storage past their allowances", () => {
		expect(total({ objectRowsWritten: 50_000_000, objectRowsRead: 25e9 })).toBe(0);
		expect(total({ objectRowsWritten: 52_500_000 })).toBeCloseTo(3, 6);
		expect(total({ objectStoredGbMonths: 105 })).toBeCloseTo(20, 6);
	});

	// Cloudflare's invoice IN-86595395, October 2026: each line's use past its
	// allowance, rounded up to a whole million, its amount before tax.
	it("bills as Cloudflare's invoice did", () => {
		expect(total({ workerRequests: 30_391_735 })).toBeCloseTo(6.3, 6);
		expect(total({ workerCpuMs: 108_901_365 })).toBeCloseTo(1.58, 6);
		expect(total({ queueOperations: 31_350_779 })).toBeCloseTo(12.4, 6);
		expect(total({ objectRequests: 58_063_494 })).toBeCloseTo(8.7, 6);
		expect(total({ objectGbSeconds: 3_095_509 })).toBeCloseTo(37.5, 6);
		expect(total({ objectRowsWritten: 55_377_546 })).toBeCloseTo(6, 6);
	});

	// The notice of Observability's volume pricing, from 2026-12-01.
	it("bills logs by GB ingested and kept past their allowances", () => {
		expect(total({ logIngestedGb: 50, logStoredGbMonths: 10 })).toBe(0);
		expect(total({ logIngestedGb: 212, logStoredGbMonths: 49.5 })).toBeCloseTo(40.5 + 3.95, 6);
	});

	it("bills the rest as used", () => {
		expect(total({ catalogOperations: 1_500_000 })).toBeCloseTo(4.5, 6);
		expect(total({ workflowSteps: 550_000 })).toBeCloseTo(0.4, 6);
	});

	it("takes each allowance once, from everything used together, and rounds once", () => {
		expect(total({ classA: 600_000 })).toBe(0);
		expect(total(together({ classA: 600_000 }, { classA: 600_000 }))).toBeCloseTo(4.5, 6);
		expect(total(together({ classA: 1_000_000 }, { classA: 2_000_000 }))).toBeCloseTo(9, 6);
	});

	it("adds each meter to its line", () => {
		expect([...bill({ plan: 1, workerRequests: 20_000_000, objectRequests: 2e6 })]).toEqual([
			["Workers", 8],
			["Durable Object requests", 0.15],
		]);
	});

	it("lets a modelled use's floating-point hair go", () => {
		const used = 1e6 + 2e6 * ((0.1 + 0.2) / 0.3);
		expect(used).toBeGreaterThan(3e6);
		expect(billable(used, 1e6, 1e6, true)).toBe(2e6);
	});
});

// Browser Run's pricing page, 2026-11-14: the month's seconds rounded to the nearest
// hour (1,800 s or more up, 1,799 or fewer down), then 10 hours free and $0.09 an hour;
// 10 concurrent browsers, each day's peak averaged, then $2 each.
describe("Browser Run", () => {
	it("rounds the month's browser time to the nearest hour before its allowance", () => {
		// "One minute per day for 30 days is 30 minutes, which bills as one hour": within the 10.
		expect(total({ browserSeconds: 30 * 60 })).toBe(0);
		expect(total({ browserSeconds: 10 * 3600 + 1799 })).toBe(0);
		expect(total({ browserSeconds: 10 * 3600 + 1800 })).toBeCloseTo(0.09, 6);
		expect(total({ browserSeconds: 25 * 3600 + 1000 })).toBeCloseTo(15 * 0.09, 6);
	});

	it("bills concurrent browsers past 10, averaged, as used", () => {
		// "450 browser-days divided by 30 days gives 15 browsers."
		expect(total({ browserConcurrency: 450 / 30 })).toBeCloseTo(10, 6);
		expect(total({ browserConcurrency: 3 })).toBe(0);
	});

	it("prices a proposal's gates: free within the allowance, a sixteenth of a cent past it", () => {
		expect(
			[...bill(proposalUse(1_000)).entries()].find(([line]) => line === "Browser Run")?.[1],
		).toBe(0);
		// 5,000 proposals: 125,000 s, 34.7 h, billed as 35, 25 past the 10.
		expect(bill(proposalUse(5_000)).get("Browser Run")).toBeCloseTo(25 * 0.09, 6);
		expect((PROPOSAL_BROWSER_SECONDS.cold / 3600) * 0.09).toBeCloseTo(0.000625, 9);
		// The control's renders reused: fewer seconds.
		expect(proposalUse(10, 10).browserSeconds).toBe(150);
	});
});

describe("atListPrice", () => {
	it("prices use with no allowance and no rounding", () => {
		expect(atListPrice({ classA: 500_000, storedGbMonths: 1.1 })).toBeCloseTo(2.25 + 0.02035, 6);
	});
});

describe("ad accounts' daily reads", () => {
	it("bill nothing past the allowances for a hundred accounts of each platform, at under a cent a run listed", () => {
		const use = adReadUse({ google: 100, meta: 100, openai: 100 });
		// 300 accounts a day for 30 days: 9,000 runs, 75,000 steps of the 500,000 free.
		expect(use.workflowSteps).toBe(30 * 100 * (7 + 13 + 5));
		expect(use.classA).toBe(30 * 100 * (7 + 5 + 6) * 5);
		const lines = bill(use);
		for (const line of [
			"Workflows",
			"R2 Class A",
			"R2 Class B",
			"Catalog operations",
			"Durable Object requests",
		]) {
			expect(lines.get(line) ?? 0, line).toBe(0);
		}
		// Past the allowances, 2,000 Google accounts' steps: 420,000 a month, all but free.
		expect(bill(adReadUse({ google: 2_000 })).get("Workflows")).toBe(0);
		// One Google read at list price, its allowances aside.
		expect(atListPrice(adReadUse({ google: 1 }, 1))).toBeLessThan(0.001);
		expect(AD_READ_RUN.google.steps).toBe(7);
	});
});
