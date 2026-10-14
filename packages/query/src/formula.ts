/**
 * A trend's formula, as PostHog's `FormulaAST` reads and runs it
 * (`posthog/hogql_queries/utils/formula_ast.py` at `6e7cc9f`): arithmetic
 * over the series, `A` the first, `B` the second, in either case; numbers;
 * `+`, `-`, `*`, `/`, `%` and `**`; unary signs; and parentheses.
 *
 * Python's grammar and arithmetic, as PostHog evaluates them with `ast`:
 * `**` binds tighter than a sign on its left and is right-associative, so
 * `-A ** 2` is `-(A ** 2)`; `/` divides into fractions; `%` takes the
 * divisor's sign. A division or remainder by zero is 0, as PostHog catches
 * `ZeroDivisionError`; so is anything else that is not a finite number,
 * where Python would answer a complex number or overflow, and PostHog fail.
 *
 * Read when the question is, so a formula PostHog would refuse as it runs —
 * a function call, an operator it has not, a series that is not there — is
 * refused with the field named.
 */

export type Formula =
	| { kind: "number"; value: number }
	| { kind: "series"; index: number }
	| { kind: "sign"; negative: boolean; operand: Formula }
	| { kind: "binary"; op: "+" | "-" | "*" | "/" | "%" | "**"; left: Formula; right: Formula };

/** Why a formula cannot be read: PostHog's own words where it has them. */
export class FormulaError extends Error {
	constructor(message: string) {
		super(message);
		this.name = "FormulaError";
	}
}

type Token =
	| { kind: "number"; value: number; at: number }
	| { kind: "name"; text: string; at: number }
	| { kind: "op"; text: string; at: number };

const OPERATORS = [
	"**",
	"//",
	"<<",
	">>",
	"<=",
	">=",
	"==",
	"!=",
	"+",
	"-",
	"*",
	"/",
	"%",
	"(",
	")",
	"@",
	"&",
	"|",
	"^",
	"~",
	"<",
	">",
	",",
];

/** What each operator PostHog's `op_map` lacks is called in Python's `ast`, as its error names it. */
const UNSUPPORTED: Record<string, string> = {
	"//": "FloorDiv",
	"@": "MatMult",
	"&": "BitAnd",
	"|": "BitOr",
	"^": "BitXor",
	"<<": "LShift",
	">>": "RShift",
	"~": "Invert",
	"<": "Compare",
	">": "Compare",
	"<=": "Compare",
	">=": "Compare",
	"==": "Compare",
	"!=": "Compare",
};

function tokens(text: string): Token[] {
	const out: Token[] = [];
	let i = 0;
	while (i < text.length) {
		const c = text[i] as string;
		if (/\s/.test(c)) {
			i++;
			continue;
		}
		const number = /^(?:\d+(?:\.\d*)?|\.\d+)(?:[eE][+-]?\d+)?/.exec(text.slice(i));
		if (number && /[\d.]/.test(c)) {
			if (/^[A-Za-z_]/.test(text.slice(i + number[0].length))) {
				throw new FormulaError(`\`${text.slice(i).split(/\s/)[0]}\` is not a number or a series`);
			}
			out.push({ kind: "number", value: Number(number[0]), at: i });
			i += number[0].length;
			continue;
		}
		const name = /^[A-Za-z_][A-Za-z0-9_]*/.exec(text.slice(i));
		if (name) {
			out.push({ kind: "name", text: name[0].toLowerCase(), at: i });
			i += name[0].length;
			continue;
		}
		const op = OPERATORS.find((candidate) => text.startsWith(candidate, i));
		if (!op) throw new FormulaError(`\`${c}\` is not arithmetic`);
		out.push({ kind: "op", text: op, at: i });
		i += op.length;
	}
	return out;
}

/** A formula over `series` series, read: or the reason it cannot be. */
export function parseFormula(text: string, series: number): Formula {
	const list = tokens(text);
	let i = 0;
	const peek = () => list[i];
	const isOp = (t: Token | undefined, ...ops: string[]): t is Token & { kind: "op" } =>
		t?.kind === "op" && ops.includes(t.text);
	const unsupported = (t: Token | undefined) => {
		if (t?.kind === "op" && UNSUPPORTED[t.text]) {
			throw new FormulaError(
				`Formulas only support arithmetic ( + - * / % ** ) between series, not ${UNSUPPORTED[t.text]}`,
			);
		}
	};

	const additive = (): Formula => {
		let left = multiplicative();
		while (isOp(peek(), "+", "-")) {
			const op = (list[i++] as { text: "+" | "-" }).text;
			left = { kind: "binary", op, left, right: multiplicative() };
		}
		return left;
	};
	const multiplicative = (): Formula => {
		let left = unary();
		while (isOp(peek(), "*", "/", "%")) {
			const op = (list[i++] as { text: "*" | "/" | "%" }).text;
			left = { kind: "binary", op, left, right: unary() };
		}
		unsupported(peek());
		return left;
	};
	const unary = (): Formula => {
		const t = peek();
		if (isOp(t, "+", "-")) {
			i++;
			return { kind: "sign", negative: t.text === "-", operand: unary() };
		}
		unsupported(t);
		return power();
	};
	const power = (): Formula => {
		const base = atom();
		if (isOp(peek(), "**")) {
			i++;
			return { kind: "binary", op: "**", left: base, right: unary() };
		}
		return base;
	};
	const atom = (): Formula => {
		const t = list[i++];
		if (!t) throw new FormulaError("the formula ends before its arithmetic does");
		if (t.kind === "number") return { kind: "number", value: t.value };
		if (t.kind === "name") {
			if (isOp(peek(), "(")) {
				throw new FormulaError(
					`Formulas only support arithmetic between series (like (A + B) / 2), not ${t.text.toUpperCase()}(). To aggregate a series, set its measurement (for example median or p95) on the series itself.`,
				);
			}
			const index = t.text.length === 1 ? t.text.charCodeAt(0) - 97 : -1;
			if (index < 0 || index >= series) {
				const available = Array.from({ length: series }, (_, n) => String.fromCharCode(65 + n));
				throw new FormulaError(
					`Formula references series ${t.text.toUpperCase()}, but only ${series} ${series === 1 ? "series is" : "series are"} defined (${available.join(", ") || "none"})`,
				);
			}
			return { kind: "series", index };
		}
		if (t.text === "(") {
			const inner = additive();
			if (!isOp(list[i++], ")")) throw new FormulaError("a `(` is not closed");
			return inner;
		}
		unsupported(t);
		throw new FormulaError(`\`${t.text}\` does not begin a value`);
	};

	if (list.length === 0) throw new FormulaError("the formula is empty");
	const formula = additive();
	const rest = peek();
	if (rest) {
		unsupported(rest);
		throw new FormulaError(
			`\`${text.trim().slice(rest.at)}\` follows a whole formula: one expression, of series and numbers`,
		);
	}
	return formula;
}

/** The formula's value, with the series' values in order. */
export function evaluate(formula: Formula, values: readonly number[]): number {
	const value = run(formula, values);
	return Number.isFinite(value) ? value : 0;
}

function run(formula: Formula, values: readonly number[]): number {
	switch (formula.kind) {
		case "number":
			return formula.value;
		case "series":
			return values[formula.index] ?? 0;
		case "sign": {
			const operand = run(formula.operand, values);
			return formula.negative ? -operand : operand;
		}
		case "binary": {
			const a = run(formula.left, values);
			const b = run(formula.right, values);
			switch (formula.op) {
				case "+":
					return a + b;
				case "-":
					return a - b;
				case "*":
					return a * b;
				case "/":
					return b === 0 ? 0 : a / b;
				case "%": {
					if (b === 0) return 0;
					// Python's: the remainder takes the divisor's sign.
					const r = a % b;
					return r !== 0 && b < 0 !== r < 0 ? r + b : r;
				}
				case "**":
					// Python raises ZeroDivisionError for zero to a negative power.
					return a === 0 && b < 0 ? 0 : a ** b;
			}
		}
	}
}

// ---------------------------------------------------------------------------
// Formulas over a trend's answer, as PostHog's `apply_formula` and
// `apply_formula_to_results_group` (`trends_query_runner.py`).

/** One line of a formula's answer: the formula, or its breakdown value's. */
export interface FormulaLine {
	formula: number;
	/** 0 a value (or no breakdown), 1 events without the property, 2 "other". */
	kind: 0 | 1 | 2;
	bucket: string | null;
	/** One per period: the formula over the series' values in it. */
	values: number[];
	/** The formula over the series' totals, as PostHog's ratio of sums. */
	total: number;
}

interface Line {
	series: number;
	kind: 0 | 1 | 2;
	bucket: string | null;
	values: number[];
	total: number;
}

/**
 * Each formula over the lines: one line each, or with a breakdown one per
 * value any series has, where a series without it reads 0 in every period,
 * as PostHog's filler rows do. Ordered as PostHog orders them: values by the
 * sum of their periods (by total for a window's), then by total, by the
 * values themselves and by the value, largest first; then events without
 * the property; then "other".
 */
export function formulaLines(
	lines: readonly Line[],
	formulas: readonly Formula[],
	series: number,
	periods: number,
): FormulaLine[] {
	const keys = new Map<string, { kind: 0 | 1 | 2; bucket: string | null }>();
	const byKey = new Map<string, Line>();
	for (const line of lines) {
		const key = `${line.kind}\u0000${line.bucket ?? ""}`;
		keys.set(key, { kind: line.kind, bucket: line.bucket });
		byKey.set(`${key}\u0000${line.series}`, line);
	}
	const out: FormulaLine[] = [];
	formulas.forEach((formula, index) => {
		const mine: FormulaLine[] = [];
		for (const [key, { kind, bucket }] of keys) {
			const of = Array.from({ length: series }, (_, s) => byKey.get(`${key}\u0000${s}`));
			const values = Array.from({ length: periods }, (_, i) =>
				evaluate(
					formula,
					of.map((line) => line?.values[i] ?? 0),
				),
			);
			const total = evaluate(
				formula,
				of.map((line) => line?.total ?? 0),
			);
			mine.push({ formula: index, kind, bucket, values, total });
		}
		const rank = (line: FormulaLine) =>
			periods > 0 ? line.values.reduce((a, b) => a + b, 0) : line.total;
		// PostHog's: by the sum, the total, the values themselves, then the value, each largest first.
		const byValues = (a: FormulaLine, b: FormulaLine) => {
			for (let i = 0; i < a.values.length; i++) {
				const d = (b.values[i] ?? 0) - (a.values[i] ?? 0);
				if (d !== 0) return d;
			}
			return 0;
		};
		mine.sort(
			(a, b) =>
				a.kind - b.kind ||
				rank(b) - rank(a) ||
				b.total - a.total ||
				byValues(a, b) ||
				((b.bucket ?? "") < (a.bucket ?? "") ? -1 : (b.bucket ?? "") > (a.bucket ?? "") ? 1 : 0),
		);
		out.push(...mine);
	});
	return out;
}
