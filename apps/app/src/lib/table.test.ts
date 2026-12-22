import { describe, expect, it } from "vitest";

import { fileName, toCsv, toTabbed } from "./table.ts";

describe("a table taken away", () => {
	it("quotes what CSV needs quoted, and leaves nothing for null", () => {
		expect(
			toCsv({
				columns: ["page", "views"],
				rows: [
					['a "b", c', 2],
					[null, -3],
				],
			}),
		).toBe('page,views\r\n"a ""b"", c",2\r\n,-3');
	});

	it("keeps a visitor's text from running as a formula, and a number a number", () => {
		expect(
			toCsv({ columns: ["v"], rows: [["=HYPERLINK(1)"], ["@x"], ["-5"], ["-x"], [-5]] }).split(
				"\r\n",
			),
		).toEqual(["v", "'=HYPERLINK(1)", "'@x", "-5", "'-x", "-5"]);
	});

	it("keeps each row on its line and each cell in its column when pasted", () => {
		expect(toTabbed({ columns: ["a", "b"], rows: [["one\ttwo\nthree", true]] })).toBe(
			"a\tb\none two three\ttrue",
		);
	});

	it("is named for its title", () => {
		expect(fileName("Page view by $browser")).toBe("page-view-by-browser.csv");
		expect(fileName("→")).toBe("export.csv");
	});
});
