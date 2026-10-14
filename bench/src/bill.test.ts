import { describe, expect, it } from "vitest";
import { atListPrice, bill, billable, together, type Use } from "./bill.ts";

const total = (use: Use) => [...bill(use).values()].reduce((a, b) => a + b, 0);

describe("bill", () => {
	// Cloudflare's own R2 calculator (r2-calculator.cloudflare.com), 2026-10-03.
	it("bills R2 as Cloudflare's calculator does", () => {
		expect(total({ storedGbMonths: 500, classA: 25_000_000 })).toBeCloseTo(115.35, 6);
		// 61.5 million writes past the free million, billed as 62.
		expect(total({ storedGbMonths: 1_250, classA: 62_500_000 })).toBeCloseTo(297.6, 6);
		expect(total({ storedGbMonths: 10, classA: 1_500_000 })).toBeCloseTo(4.5, 6);
		expect(total({ storedGbMonths: 10, classB: 20_000_000 })).toBeCloseTo(3.6, 6);
	});

	// R2's pricing page: "If you have used 1.1 GB-month, you will be billed for 2 GB-month."
	it("rounds R2 storage up to a whole GB-month past the allowance", () => {
		expect(total({ storedGbMonths: 11.1 })).toBeCloseTo(0.03, 6);
	});

	// Durable Objects' pricing page, its four examples' requests.
	it("rounds Durable Object requests up to a whole million past the allowance", () => {
		expect(total({ objectRequests: 1_500_000 })).toBeCloseTo(0.15, 6);
		expect(total({ objectRequests: 3_750_000 })).toBeCloseTo(0.45, 6);
		expect(total({ objectRequests: 12_960_100 })).toBeCloseTo(1.8, 6);
		expect(total({ objectRequests: 21_610_000 })).toBeCloseTo(3.15, 6);
		expect(total({ objectRequests: 1_000_000 })).toBe(0);
	});

	it("bills the rest as used", () => {
		expect(total({ workerRequests: 10_500_000 })).toBeCloseTo(0.15, 6);
		expect(total({ queueOperations: 1_500_000 })).toBeCloseTo(0.2, 6);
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

describe("atListPrice", () => {
	it("prices use with no allowance and no rounding", () => {
		expect(atListPrice({ classA: 500_000, storedGbMonths: 1.1 })).toBeCloseTo(2.25 + 0.0165, 6);
	});
});
