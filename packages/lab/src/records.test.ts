import { describe, expect, it } from "vitest";
import { emptyCell, INLINE_MANIFEST, mergeCells, Records } from "./records.ts";

describe("records", () => {
	it("adds up cells from every load object", () => {
		const one = new Records();
		const two = new Records();
		one.sent("a", "s", "first", 5, "200", 100);
		two.sent("a", "s", "resend-5m", 5, "200", 120);
		one.begun("a", "s", 5);
		one.visited("a", "s", "v1", 0, 4);
		const [cell] = mergeCells([...one.cells.values(), ...two.cells.values()]);
		expect(cell?.requests).toMatchObject({ first: 1, "resend-5m": 1 });
		expect(cell?.events.first).toBe(5);
		expect(cell?.lastSeq).toEqual({ v1: 4 });
	});

	it("points at the partials once a cell's visitors outgrow the summary", () => {
		const cells = Array.from({ length: 3 }, (_, part) => {
			const cell = emptyCell("a", "s");
			cell.lastSeq = Object.fromEntries(
				Array.from({ length: INLINE_MANIFEST / 2 + 1 }, (_, i) => [`v${part}-${i}`, i]),
			);
			return cell;
		});
		const [merged] = mergeCells(cells, "runs/r/partials/");
		expect(merged?.lastSeq).toBeUndefined();
		expect(merged?.manifestKey).toBe("runs/r/partials/");
	});

	it("reads cells recorded before the late resend kinds", () => {
		const old = emptyCell("a", "s") as unknown as { requests: Record<string, number> };
		delete old.requests["resend-1m"];
		const [merged] = mergeCells([old as never]);
		expect(merged?.requests["resend-1m"]).toBe(0);
	});

	it("takes back what a parked object recorded", () => {
		const records = new Records();
		const before = new Records();
		before.sent("b", "s", "first", 3, "200", 50);
		records.restore([...before.cells.values()]);
		records.sent("b", "s", "first", 2, "200", 60);
		expect(records.cell("b", "s").requests.first).toBe(2);
	});
});
