import { describe, expect, it, vi } from "vitest";

vi.mock("@tanstack/react-router", () => ({ getRouteApi: () => ({}) }));
vi.mock("./queries.ts", () => ({}));

const { rangeOf, TYPED_RANGE } = await import("./search.ts");

describe("a range", () => {
	it("is one of the buttons' as they say it", () => {
		expect(rangeOf("24h")).toMatchObject({ from: "-24h", interval: "hour", long: "24 hours" });
		expect(rangeOf("90d")).toMatchObject({ from: "-90d", interval: "week" });
	});

	it("is any other typed, in the API's units, drawn by about as many points", () => {
		expect(rangeOf("6h")).toEqual({ label: "6h", long: "6 hours", from: "-6h", interval: "hour" });
		expect(rangeOf("2w")).toEqual({ label: "2w", long: "2 weeks", from: "-2w", interval: "day" });
		expect(rangeOf("1q")).toEqual({
			label: "1q",
			long: "1 quarter",
			from: "-1q",
			interval: "week",
		});
		expect(rangeOf("3y")).toMatchObject({ from: "-3y", interval: "month" });
	});

	it("takes no minutes, nothing past three digits, and falls back on the default where it can't", () => {
		expect(TYPED_RANGE.test("90m")).toBe(true); // months, as the API reads `m`
		expect(TYPED_RANGE.test("0d")).toBe(false);
		expect(TYPED_RANGE.test("1000d")).toBe(false);
		expect(TYPED_RANGE.test("5min")).toBe(false);
		expect(rangeOf("nonsense")).toMatchObject({ from: "-7d" });
	});
});
