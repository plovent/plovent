// `perLine`, held to what it promises: over texts joined by line breaks, the
// rewritten pattern matches exactly where the pattern matches one of the
// texts. Run in JavaScript's `v` mode, whose class intersection and inline
// flags read as Rust's do; DataFusion runs the same in actions.test.ts.

import { describe, expect, it } from "vitest";
import { perLine } from "./lines.ts";

/** Texts as elements chains hold them: no line breaks, no double quotes. */
const TEXTS = [
	"",
	"Sign up",
	"sign up now",
	"Pricing plans",
	"a",
	"ab",
	"b",
	"x y",
	"  padded  ",
	"Ünïcödé",
	"123",
	"a1b2",
	"end.",
	"tab\there",
	"Get started →",
];

/**
 * Patterns that read alike in Rust's syntax and JavaScript's `v` mode: its
 * inline flags only scoped, `(?i:…)`, where Rust also takes them for the rest
 * of the pattern.
 */
const PATTERNS = [
	"Sign",
	"^Sign up$",
	"^$",
	"up$",
	"^a",
	"b$",
	"a.b",
	"a.*b",
	"^.*$",
	".+",
	"\\s",
	"\\s+now",
	"^\\S+$",
	"\\W",
	"\\D{3}",
	"\\d",
	"[^a]",
	"[^a-z]+",
	"[a-z]+ [a-z]+",
	"\\p{L}+",
	"\\P{L}",
	"\\bup\\b",
	"\\Bp",
	"(?i:sign UP)",
	"(?i:PRICING)",
	"(?s:.)b",
	"(?m:^b)",
	"a|^b$",
	"x\\ny",
	"\\n",
	"\\n?ab",
	"[\\n]",
	"[\\s\\S]",
	"(?:a|b){2}",
	"\\x41|\\u{e9}",
	"\\.$",
	"→",
	"x$|^p",
];

const any = (pattern: string, texts: readonly string[]) =>
	texts.some((text) => new RegExp(pattern, "v").test(text));

describe("a pattern over texts joined by line breaks", () => {
	it("matches the joined texts exactly where it matches one of them", () => {
		let seed = 7;
		const random = () => {
			seed = (seed * 48271) % 2147483647;
			return seed / 2147483647;
		};
		let checked = 0;
		for (const pattern of PATTERNS) {
			const joined = new RegExp(perLine(pattern), "v");
			for (let k = 0; k < 60; k++) {
				const texts = Array.from(
					{ length: 1 + Math.floor(random() * 4) },
					() => TEXTS[Math.floor(random() * TEXTS.length)] as string,
				);
				expect(joined.test(texts.join("\n")), `${pattern} over ${JSON.stringify(texts)}`).toBe(
					any(pattern, texts),
				);
				checked++;
			}
		}
		expect(checked).toBe(PATTERNS.length * 60);
	});

	it("never matches across two texts, where the pattern could have", () => {
		// Each would match the texts read as one string, line break and all, in multi-line mode.
		for (const [pattern, texts] of [
			["a\\sb", ["xa", "by"]],
			["a.b", ["xa", "by"]],
			["a[^c]b", ["xa", "by"]],
			["a\\Wb", ["xa", "by"]],
			["(?s:a.b)", ["xa", "by"]],
			["a$\\n^b", ["xa", "by"]],
			["^ab$", ["a", "b"]],
		] as const) {
			expect(new RegExp(pattern, "vms").test(texts.join("\n")), pattern).toBe(pattern !== "^ab$");
			expect(new RegExp(perLine(pattern), "v").test(texts.join("\n")), pattern).toBe(false);
		}
	});

	it("refuses what it cannot rewrite: verbose mode, and escapes Rust does not read", () => {
		for (const pattern of ["(?x) a b", "(?ix:a)", "\\Qa.b\\E", "\\1", "\\é", "[a", "\\p{L"]) {
			expect(() => perLine(pattern), pattern).toThrow();
		}
		// A class's own `]` first, nested classes and POSIX ones read whole.
		expect(perLine("[]a]")).toBe("[[]a]&&[^\\n]]");
		expect(perLine("[[:alpha:][0-9]]x")).toBe("[[[:alpha:][0-9]]&&[^\\n]]x");
		expect(perLine("(?-x:a)")).toBe("(?-x:a)");
	});
});
