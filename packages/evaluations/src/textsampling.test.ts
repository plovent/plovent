/**
 * How the judge fits an oversized prompt, held to PostHog's tests at
 * `019dfc5109`, in `products/ai_observability/backend/text_repr/formatters/test/`:
 * `test_uniform_sampling.py` whole (18 of 18 cases), and
 * `test_line_numbers.py`'s `TestAddLineNumbers` (4 of the file's 8). Each
 * test is named after PostHog's; a parameterized one's rows are titled
 * with pytest's ids.
 *
 * Left out: `test_line_numbers.py`'s `TestLineNumbersInGeneration` and
 * `TestLineNumbersInTrace` (2 each), which test the generation and trace
 * text formatters (`format_generation_text_repr`, `format_trace_text_repr`)
 * that number their lines with `add_line_numbers`; those formatters are
 * not ported here.
 *
 * Plovent's own, at the end: lengths and cuts in code points, as Python's
 * `len()` and slices count them, so an emoji is one character where
 * JavaScript's `length` counts two; the header's percentage rounded half to
 * even, as Python's `.0f` rounds, and its total written with commas. Each
 * expected value is what PostHog's functions return under CPython 3.14.7,
 * the version PostHog pins.
 */

import { describe, expect, it } from "vitest";
import {
	addLineNumbers,
	PRESERVE_HEADER_LINES,
	pythonLen,
	pythonSlice,
	reduceByUniformSampling,
} from "./textsampling.ts";

/** PostHog's `_create_numbered_text`: lines `L{n}: xxx…`, numbers zero-padded to the widest. */
function createNumberedText(numLines: number, lineContentLength = 50, char = "x"): string {
	const padding = String(numLines).length;
	const lines: string[] = [];
	for (let i = 1; i <= numLines; i++)
		lines.push(`L${String(i).padStart(padding, "0")}: ${char.repeat(lineContentLength)}`);
	return lines.join("\n");
}

describe("TestAddLineNumbers", () => {
	it("test_add_line_numbers_single_line", () => {
		expect(addLineNumbers("Hello world")).toBe("L1: Hello world");
	});

	it("test_add_line_numbers_multiple_lines", () => {
		const lines = addLineNumbers("Line 1\nLine 2\nLine 3").split("\n");
		expect(lines[0]).toBe("L1: Line 1");
		expect(lines[1]).toBe("L2: Line 2");
		expect(lines[2]).toBe("L3: Line 3");
	});

	it("test_add_line_numbers_padding", () => {
		const text = Array.from({ length: 100 }, (_, i) => `Line ${i + 1}`).join("\n");
		const lines = addLineNumbers(text).split("\n");
		// Padded with zeros to the widest number: `L001: Line 1`, `L010: …`, `L100: …`.
		expect(lines[0]).toMatch(/^L001:/);
		expect(lines[9]).toMatch(/^L010:/);
		expect(lines[99]).toMatch(/^L100:/);
	});

	it("test_add_line_numbers_empty_lines", () => {
		const lines = addLineNumbers("Line 1\n\nLine 3").split("\n");
		expect(lines[0]).toBe("L1: Line 1");
		expect(lines[1]).toBe("L2: ");
		expect(lines[2]).toBe("L3: Line 3");
	});
});

describe("TestReduceByUniformSampling", () => {
	it("test_text_under_max_length_unchanged", () => {
		const text = createNumberedText(10, 20);
		const [result, wasSampled] = reduceByUniformSampling(text, 10000);
		expect(result).toBe(text);
		expect(wasSampled).toBe(false);
	});

	it("test_text_exactly_at_max_length_unchanged", () => {
		const text = createNumberedText(10, 20);
		const [result, wasSampled] = reduceByUniformSampling(text, text.length);
		expect(result).toBe(text);
		expect(wasSampled).toBe(false);
	});

	it("test_large_text_is_sampled", () => {
		const text = createNumberedText(1000, 100);
		const maxLength = 5000;
		const [result, wasSampled] = reduceByUniformSampling(text, maxLength);
		expect(result.length).toBeLessThanOrEqual(maxLength);
		expect(wasSampled).toBe(true);
	});

	it("test_sampled_text_contains_header_note", () => {
		const text = createNumberedText(1000, 100);
		const [result, wasSampled] = reduceByUniformSampling(text, 5000);
		expect(result).toContain("[SAMPLED VIEW:");
		expect(result).toContain("Gaps in line numbers indicate omitted content");
		expect(wasSampled).toBe(true);
	});

	it("test_header_lines_are_preserved", () => {
		const lines: string[] = [];
		for (let i = 1; i <= PRESERVE_HEADER_LINES; i++)
			lines.push(`L${String(i).padStart(3, "0")}: Header ${i}`);
		for (let i = PRESERVE_HEADER_LINES + 1; i <= 1000; i++)
			lines.push(`L${String(i).padStart(4, "0")}: Body line ${i}`);

		const [result] = reduceByUniformSampling(lines.join("\n"), 3000);

		for (let i = 1; i <= PRESERVE_HEADER_LINES; i++) expect(result).toContain(`Header ${i}`);
	});

	it("test_sampled_lines_show_gaps_in_line_numbers", () => {
		const text = createNumberedText(100, 100);
		const [result] = reduceByUniformSampling(text, 2000);

		const lineNumbers: number[] = [];
		for (const line of result.split("\n")) {
			if (line.startsWith("L") && line.slice(0, 15).includes(": ")) {
				const numPart = line.slice(1, line.indexOf(": "));
				if (/^\d+$/.test(numPart)) lineNumbers.push(Number(numPart));
			}
		}

		if (lineNumbers.length > 1) {
			const gaps = lineNumbers.slice(1).map((number, i) => number - (lineNumbers[i] ?? 0));
			expect(gaps.some((gap) => gap > 1)).toBe(true);
		}
	});

	it("test_sample_header_inserted_after_first_two_lines", () => {
		const text = createNumberedText(1000, 100);
		const [result] = reduceByUniformSampling(text, 5000);
		const resultLines = result.split("\n");

		expect(resultLines[0]).toMatch(/^L/);
		expect(resultLines[1]).toMatch(/^L/);
		expect(resultLines[2]).toContain("[SAMPLED VIEW:");
	});

	it.each([
		[100, 2000],
		[500, 5000],
		[1000, 10000],
		[5000, 50000],
	])("test_result_fits_within_max_length[%i-%i]", (numLines, maxLength) => {
		const text = createNumberedText(numLines, 100);
		const [result] = reduceByUniformSampling(text, maxLength);
		expect(result.length).toBeLessThanOrEqual(maxLength);
	});

	it("test_very_small_max_length_reduces_aggressively", () => {
		const text = createNumberedText(100, 50);
		const [result] = reduceByUniformSampling(text, 1000);
		expect(result.length).toBeLessThanOrEqual(1000);
	});

	it.each([1, PRESERVE_HEADER_LINES - 1, PRESERVE_HEADER_LINES])(
		"test_oversized_text_with_too_few_lines_to_sample_is_truncated[%i]",
		(numLines) => {
			const text = createNumberedText(numLines, 200);
			const [result, wasSampled] = reduceByUniformSampling(text, 100);
			expect(result.length).toBe(100);
			expect(wasSampled).toBe(true);
		},
	);

	it("test_text_with_only_header_lines_within_max_length_unchanged", () => {
		const text = createNumberedText(PRESERVE_HEADER_LINES, 20);
		const [result, wasSampled] = reduceByUniformSampling(text, 10000);
		expect(result).toBe(text);
		expect(wasSampled).toBe(false);
	});

	it("test_empty_text_unchanged", () => {
		const [result, wasSampled] = reduceByUniformSampling("", 1000);
		expect(result).toBe("");
		expect(wasSampled).toBe(false);
	});

	it("test_percentage_in_header_is_accurate", () => {
		const text = createNumberedText(1000, 100);
		const [result] = reduceByUniformSampling(text, 10000);

		const match = /Showing ~(\d+)% of ([\d,]+) lines/.exec(result);
		expect(match).not.toBeNull();

		const reportedPercent = Number(match?.[1]);
		const totalLines = Number(match?.[2]?.replaceAll(",", ""));

		expect(totalLines).toBe(1000);

		const bodyLinesInResult = result
			.split("\n")
			.filter((line) => line.startsWith("L") && !line.includes("[SAMPLED VIEW:")).length;
		const actualPercent = (bodyLinesInResult / totalLines) * 100;

		expect(Math.abs(reportedPercent - actualPercent)).toBeLessThan(5);
	});
});

describe("Python's lengths and its header, exactly (Plovent's own)", () => {
	const header = (percent: string, total: string) =>
		`[SAMPLED VIEW: Showing ~${percent}% of ${total} lines. Gaps in line numbers indicate omitted content.]`;
	/** A sample of `text` as PostHog writes it: the lines kept, by number, the note third. */
	const sampled = (text: string, kept: number[], note: string) => {
		const lines = text.split("\n");
		const body = kept.map((number) => lines[number - 1]);
		return [...body.slice(0, 2), note, ...body.slice(2)].join("\n");
	};
	/** Five header lines `L0n: x`, then a body line of each many `y`s. */
	const bodyOf = (ys: number[]) =>
		[
			...[1, 2, 3, 4, 5].map((number) => `L0${number}: x`),
			...ys.map((count, i) => `L${String(i + 6).padStart(2, "0")}: ${"y".repeat(count)}`),
		].join("\n");

	it("counts and cuts in code points, as Python's len() and slices do", () => {
		expect(pythonLen("😀")).toBe(1);
		// A lone surrogate, as `json.loads` leaves one, is a character too.
		expect(pythonLen("a\ud83db")).toBe(3);
		expect(pythonLen("\ude00\ud83d")).toBe(2);
		expect(pythonSlice("😀😀😀", 2)).toBe("😀😀");
		expect(pythonSlice("a😀b😀c", 4)).toBe("a😀b😀");
		expect(pythonSlice("abc", 5)).toBe("abc");
		// A negative stop counts from the end, as `text[:-1]` does.
		expect(pythonSlice("a😀c", -1)).toBe("a😀");
		expect(pythonSlice("abc", -5)).toBe("");
	});

	it("cuts a line too long to sample in code points, never inside a pair", () => {
		expect(reduceByUniformSampling("😀".repeat(200), 100)).toEqual(["😀".repeat(100), true]);
		expect(reduceByUniformSampling("a😀b😀c".repeat(3), 7)).toEqual(["a😀b😀ca😀", true]);
	});

	it("samples by code points: an emoji counts one", () => {
		// 30 lines of 20 emoji, to 300 characters: PostHog keeps 296 code
		// points, which JavaScript's `length` counts as 456.
		const text = createNumberedText(30, 20, "😀");
		const [result, wasSampled] = reduceByUniformSampling(text, 300);
		expect(result).toBe(sampled(text, [1, 2, 3, 4, 5, 6, 14, 22], header("12", "30")));
		expect(pythonLen(result)).toBe(296);
		expect(wasSampled).toBe(true);
	});

	it("draws again, smaller by PostHog's margin, while the sample is too long", () => {
		// The first draw takes the average line, and the long lines it lands
		// on push it past the bound; a 0.8 margin would keep fewer lines.
		const text = bodyOf([
			120, 2, 1, 120, 40, 40, 2, 1, 40, 1, 2, 1, 1, 2, 120, 1, 1, 120, 1, 2, 40, 2,
		]);
		const kept = [1, 2, 3, 4, 5, 6, 7, 8, 10, 11, 13, 14, 16, 17, 19, 20, 22, 23, 25, 26];
		expect(reduceByUniformSampling(text, 808)).toEqual([
			sampled(text, kept, header("68", "27")),
			true,
		]);
	});

	it("draws again as often as it takes, up to ten times", () => {
		// It takes two redraws to fit here; stopping after one would not do.
		const text = bodyOf([120, 40, 1, 40, 1, 120, 2, 40, 40, 1]);
		expect(reduceByUniformSampling(text, 352)).toEqual([
			sampled(text, [1, 2, 3, 4, 5, 6], header("10", "15")),
			true,
		]);
	});

	it("cuts what ten draws leave too long", () => {
		// One body line, the first drawn, is longer than the room for the
		// body: the draws stop at it, and the sample is cut mid-line.
		const text = bodyOf([300, ...Array.from({ length: 53 }, () => 1)]);
		const [result, wasSampled] = reduceByUniformSampling(text, 400);
		expect(result).toBe(sampled(text, [1, 2, 3, 4, 5, 6], header("2", "59")).slice(0, 400));
		expect(wasSampled).toBe(true);
	});

	it("cuts rather than samples where the header and its note leave no room", () => {
		const text = "L1: aaaaaaaaaa\nL2: b\nL3: c\nL4: d\nL5: e\nL6: f\nL7: g";
		expect(reduceByUniformSampling(text, 49)).toEqual([
			"L1: aaaaaaaaaa\nL2: b\nL3: c\nL4: d\nL5: e\nL6: f\nL7: ",
			true,
		]);
	});

	it("rounds the percentage half to even, as Python's .0f does", () => {
		// One of 8 body lines kept is 12.5%: Python writes 12, `toFixed` 13.
		expect(reduceByUniformSampling(createNumberedText(13, 10), 200)).toEqual([
			"L01: xxxxxxxxxx\nL02: xxxxxxxxxx\n" +
				header("12", "13") +
				"\nL03: xxxxxxxxxx\nL04: xxxxxxxxxx\nL05: xxxxxxxxxx\nL06: xxxxxxxxxx",
			true,
		]);
	});

	it("writes the total with commas, and keeps the lines PostHog keeps", () => {
		const [result] = reduceByUniformSampling(createNumberedText(1000, 100), 10000);
		const kept = [
			1, 2, 3, 4, 5, 6, 17, 29, 40, 52, 63, 75, 86, 98, 110, 121, 133, 144, 156, 167, 179, 191, 202,
			214, 225, 237, 248, 260, 272, 283, 295, 306, 318, 329, 341, 353, 364, 376, 387, 399, 410, 422,
			434, 445, 457, 468, 480, 491, 503, 515, 526, 538, 549, 561, 572, 584, 596, 607, 619, 630, 642,
			653, 665, 677, 688, 700, 711, 723, 734, 746, 758, 769, 781, 792, 804, 815, 827, 839, 850, 862,
			873, 885, 896, 908, 920, 931, 943, 954, 966, 977, 989,
		];
		expect(result).toBe(sampled(createNumberedText(1000, 100), kept, header("9", "1,000")));
		expect(result.length).toBe(9918);
	});

	it("numbers an empty text's one line, and pads to the widest number", () => {
		expect(addLineNumbers("")).toBe("L1: ");
		expect(addLineNumbers("0\n1\n2\n3\n4\n5\n6\n7\n8\n9")).toBe(
			"L01: 0\nL02: 1\nL03: 2\nL04: 3\nL05: 4\nL06: 5\nL07: 6\nL08: 7\nL09: 8\nL10: 9",
		);
	});
});
