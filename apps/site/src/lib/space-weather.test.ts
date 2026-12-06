import { describe, expect, it } from "vitest";

import { kpFromSwpc } from "./space-weather.ts";

const NOW = Date.parse("2026-12-06T17:45:00Z");

/** planetary_k_index_1m.json's rows, as services.swpc.noaa.gov gave them on 2026-12-06. */
const rows = [
	{ time_tag: "2026-12-06T17:38:00", kp_index: 1, estimated_kp: 1.0, kp: "1Z" },
	{ time_tag: "2026-12-06T17:39:00", kp_index: 1, estimated_kp: 1.0, kp: "1Z" },
	{ time_tag: "2026-12-06T17:40:00", kp_index: 1, estimated_kp: 0.67, kp: "1M" },
];

describe("the planetary K index", () => {
	it("is the feed's latest estimate", () => {
		expect(kpFromSwpc(rows, NOW)).toBe(0.67);
		expect(
			kpFromSwpc([...rows, { time_tag: "2026-12-06T17:41:00", estimated_kp: 7.33 }], NOW),
		).toBe(7.33);
	});

	it("passes over rows without a figure, and holds one to 0 through 9", () => {
		expect(
			kpFromSwpc([...rows, { time_tag: "2026-12-06T17:41:00", estimated_kp: null }], NOW),
		).toBe(0.67);
		expect(kpFromSwpc([{ time_tag: "2026-12-06T17:41:00", estimated_kp: 12 }], NOW)).toBe(9);
		expect(kpFromSwpc([{ time_tag: "2026-12-06T17:41:00", estimated_kp: -1 }], NOW)).toBe(0);
	});

	it("says nothing of a feed that stopped hours ago, or an answer that is not the feed", () => {
		expect(kpFromSwpc(rows, NOW + 4 * 3_600_000)).toBeUndefined();
		expect(kpFromSwpc([{ time_tag: "not a time", estimated_kp: 5 }], NOW)).toBeUndefined();
		expect(kpFromSwpc([{ estimated_kp: 5 }], NOW)).toBeUndefined();
		expect(kpFromSwpc([], NOW)).toBeUndefined();
		expect(kpFromSwpc({ estimated_kp: 5 }, NOW)).toBeUndefined();
		expect(kpFromSwpc(null, NOW)).toBeUndefined();
	});
});
