/**
 * A regular expression as it matches one of several texts, run over them
 * joined by line breaks: for Basin SQL, whose engine — Rust's `regex`, in
 * DataFusion — has no function that tests each item of a list. Nothing the
 * result matches is a line break, so a match never spans two texts, and `^`
 * and `$` are each text's own start and end. So it matches the joined texts
 * exactly where the pattern matches one of them, for texts with no line
 * break of their own.
 *
 * Every class, `.` and class escape (`\s`, `\W`, `\p{…}`) loses the line
 * break, by Rust's class intersection; a line break written in the pattern
 * matches nothing; `^`, `$`, `\A` and `\z` become multi-line. Refused, by
 * throwing: verbose mode (`x`), whose spaces and comments would need reading
 * apart, and escapes Rust's engine does not read, such as RE2's `\Q…\E`.
 */

/** Matches nothing, wherever it stands: a boundary and no boundary at once. */
const NEVER = "(?:\\b\\B)";

/** A class that has lost the line break. */
const lineless = (cls: string) => `[${cls}&&[^\\n]]`;

const CLASS_ESCAPES = new Set(["d", "D", "w", "W", "s", "S"]);
const LITERAL_ESCAPES = new Set(["t", "r", "f", "v", "a"]);
const ASSERTIONS = new Set(["b", "B", "<", ">"]);

export function perLine(pattern: string): string {
	let out = "";
	let i = 0;
	while (i < pattern.length) {
		const c = pattern[i] as string;
		if (c === "\\") {
			const { text, next, kind, code } = escapeAt(pattern, i);
			if (kind === "class") out += lineless(text);
			else if (kind === "start") out += "(?m:^)";
			else if (kind === "end") out += "(?m:$)";
			else if (code === 10) out += NEVER;
			else out += text;
			i = next;
		} else if (c === "[") {
			const end = classEnd(pattern, i);
			out += lineless(pattern.slice(i, end));
			i = end;
		} else if (c === ".") {
			out += "(?-s:.)";
			i++;
		} else if (c === "^") {
			out += "(?m:^)";
			i++;
		} else if (c === "$") {
			out += "(?m:$)";
			i++;
		} else if (c === "\n") {
			out += NEVER;
			i++;
		} else {
			if (c === "(" && pattern[i + 1] === "?") {
				const flags = /^\(\?([a-zA-Z-]*)[:)]/.exec(pattern.slice(i))?.[1];
				if (flags?.split("-")[0]?.includes("x")) {
					throw new Error("verbose mode (`x`) is not read here");
				}
			}
			out += c;
			i++;
		}
	}
	return out;
}

interface Escape {
	text: string;
	next: number;
	kind: "class" | "start" | "end" | "char" | "other";
	/** The character a literal escape stands for. */
	code?: number;
}

/** The escape at `i`, a backslash, as Rust's `regex` reads it. */
function escapeAt(pattern: string, i: number): Escape {
	const c = pattern[i + 1];
	if (c === undefined) throw new Error("the pattern ends in a backslash");
	const braced = (from: number) => {
		const close = pattern.indexOf("}", from);
		if (close < 0) throw new Error(`\`\\${c}{\` is not closed`);
		return close + 1;
	};
	if (CLASS_ESCAPES.has(c)) return { text: pattern.slice(i, i + 2), next: i + 2, kind: "class" };
	if (c === "p" || c === "P") {
		const next = pattern[i + 2] === "{" ? braced(i + 2) : i + 3;
		return { text: pattern.slice(i, next), next, kind: "class" };
	}
	if (c === "A") return { text: "\\A", next: i + 2, kind: "start" };
	if (c === "z") return { text: "\\z", next: i + 2, kind: "end" };
	if (c === "b" && pattern[i + 2] === "{") {
		const next = braced(i + 2);
		return { text: pattern.slice(i, next), next, kind: "other" };
	}
	if (ASSERTIONS.has(c)) return { text: pattern.slice(i, i + 2), next: i + 2, kind: "other" };
	if (c === "n") return { text: "\\n", next: i + 2, kind: "char", code: 10 };
	if (LITERAL_ESCAPES.has(c)) return { text: pattern.slice(i, i + 2), next: i + 2, kind: "char" };
	if (c === "x" || c === "u" || c === "U") {
		const width = c === "x" ? 2 : c === "u" ? 4 : 8;
		const next = pattern[i + 2] === "{" ? braced(i + 2) : i + 2 + width;
		const digits = pattern.slice(i + 2, next).replace(/[{}]/g, "");
		if (!/^[0-9a-fA-F]+$/.test(digits)) throw new Error(`\`\\${c}\` takes hexadecimal digits`);
		return { text: pattern.slice(i, next), next, kind: "char", code: Number.parseInt(digits, 16) };
	}
	// Any other ASCII punctuation stands for itself; a letter or digit not
	// above, or a character past ASCII, is no escape Rust reads.
	if (/[!-/:-@[-`{-~ ]/.test(c))
		return { text: pattern.slice(i, i + 2), next: i + 2, kind: "char" };
	throw new Error(`\`\\${c}\` is not an escape Basin SQL's engine reads`);
}

/** Where the class opening at `start` ends, past its `]`: nested classes and escapes read. */
function classEnd(pattern: string, start: number): number {
	let depth = 0;
	let i = start;
	while (i < pattern.length) {
		const c = pattern[i];
		if (c === "\\") {
			i = escapeAt(pattern, i).next;
			continue;
		}
		if (c === "[") {
			if (pattern[i + 1] === ":") {
				// A POSIX class, `[:alpha:]`, inside one.
				const close = pattern.indexOf(":]", i + 2);
				if (close >= 0 && depth > 0) {
					i = close + 2;
					continue;
				}
			}
			depth++;
			i++;
			if (pattern[i] === "^") i++;
			// A `]` first is itself, not the end.
			if (pattern[i] === "]") i++;
			continue;
		}
		if (c === "]") {
			depth--;
			i++;
			if (depth === 0) return i;
			continue;
		}
		i++;
	}
	throw new Error("a class is not closed");
}
