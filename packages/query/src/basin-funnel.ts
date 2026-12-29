/**
 * Basin lacks recursive CTEs. Keep its windowing and aggregation, but stream
 * the ordered inputs through the Worker for the one stateful CTE. The two
 * statements share the original plan's project filters. No join back by
 * row number, which could mix snapshots if new events arrived in between.
 */
import { literal } from "./dialect.ts";

type Row = Record<string, unknown>;
export interface FunnelStage {
	cte: string;
	n: number;
	seconds: number;
	partition: string;
	extra: string[];
	ordered?: {
		optional: number[];
		strict: boolean;
		can: string[];
		at: number | null;
		value: string | null;
	};
}

export function funnelStage(
	ctes: string[],
	options: Omit<FunnelStage, "cte">,
): FunnelStage | undefined {
	const cte = ctes.find((c) =>
		c.startsWith(
			options.ordered ? "people AS (\n WITH RECURSIVE walk" : "assigned AS (\n WITH RECURSIVE walk",
		),
	);
	return cte ? { cte, ...options } : undefined;
}

function names(stage: FunnelStage) {
	const keys = stage.partition.split(", ");
	const steps = Array.from({ length: stage.n }, (_, i) => i + 1);
	const o = stage.ordered;
	const fields = o
		? [
				"person",
				...(o.value ? ["v"] : []),
				"w",
				"k",
				"path",
				...steps.map((i) => "t" + i),
				...(o.at ? ["mk"] : []),
			]
		: [...keys, "seg", "rn", "ts", "pushed", "o", ...stage.extra];
	const input = [
		...new Set([
			...keys,
			"rn",
			"ts",
			...steps.map((j) => "s" + j),
			...(o
				? [
						"uniform",
						"w",
						...o.can,
						...steps.slice(1).map((i) => "x" + i),
						...(o.value ? [o.value] : []),
						...(o.at ? ["mk"] : []),
					]
				: ["seg", "pushed", "o", ...stage.extra]),
		]),
	];
	return { keys, steps, fields, input };
}

export function stageInput(sql: string, stage: FunnelStage) {
	const offset = sql.indexOf(stage.cte);
	if (offset < 0 || sql.indexOf(stage.cte, offset + 1) >= 0)
		throw new Error("Expected a single funnel stage");
	const { input } = names(stage);
	return (
		sql.slice(0, offset).trimEnd().replace(/,$/, "") +
		"\nSELECT " +
		input.join(", ") +
		" FROM " +
		(stage.ordered ? "ordered_events" : "u3") +
		" ORDER BY " +
		stage.partition +
		", rn"
	);
}

// Event timestamps are microseconds. Preserve the sub-millisecond part
// when checking the inclusive conversion window.
function micros(row: Row) {
	const stamp = String(row.ts).replace(" ", "T").replace(/Z$/, "");
	const ms = Date.parse(stamp + "Z");
	if (!Number.isFinite(ms)) throw new Error("Invalid funnel event timestamp");
	return ms * 1000 + Number((stamp.split(".")[1] ?? "").padEnd(6, "0").slice(3, 6));
}

function unordered(stage: FunnelStage, steps: number[]) {
	const last = new Map<number, number>();
	let segment: unknown;
	return (row: Row) => {
		if (segment !== row.seg) {
			last.clear();
			segment = row.seg;
		}
		if (Number(row.pushed) !== 1) return row;
		const now = micros(row);
		const oldest = (eligible: number[]) =>
			eligible.reduce((a, b) => ((last.get(a) ?? -Infinity) <= (last.get(b) ?? -Infinity) ? a : b));
		if (last.size === steps.length) last.delete(oldest(steps));
		for (const [j, time] of last) if (time + stage.seconds * 1e6 < now) last.delete(j);
		const o = oldest(steps.filter((j) => Number(row["s" + j]) === 1));
		last.set(o, now);
		return { ...row, o };
	};
}

interface Attempt {
	start: number;
	path: Row;
	blocked: boolean;
}
function ordered(stage: FunnelStage, steps: number[]) {
	const mode = stage.ordered;
	if (!mode) throw new Error("Missing ordered funnel options");
	const slots = new Map<number, Attempt>();
	let best = 0;
	let winner: Attempt | undefined;
	let weight = Infinity;
	let person: unknown;
	let value: unknown;
	const push = (row: Row) => {
		person = row.person;
		if (mode.value) value = row[mode.value];
		weight = Math.min(weight, Number(row.w));
		if (best === stage.n && !winner?.blocked) return;
		const now = micros(row);
		const active = (a: Attempt | undefined) => a && a.start + stage.seconds * 1e6 >= now;
		const uniform = Number(row.uniform) === 1;
		const sources = new Map<number, Attempt>();
		for (const j of steps.slice(1)) {
			let p = j - 1;
			while (mode.optional.includes(p) && !active(slots.get(p))) p--;
			const prior = slots.get(p);
			if (!prior || !active(prior) || prior.start === slots.get(j)?.start) continue;
			sources.set(j, prior);
			if (uniform && Number(row["x" + j]) === 1 && !prior.blocked) {
				prior.blocked = true;
				if (winner && best === p && active(winner)) winner.blocked = true;
			}
		}
		let reached = 0;
		for (const j of steps) {
			const prev = sources.get(j);
			const hit = Number(row["s" + j]) === 1 && (j === 1 || prev);
			const clear = mode.strict && uniform && Number(row[mode.can[j - 1] as string]) === 0;
			if (clear) slots.delete(j);
			if (!hit) continue;
			reached = j;
			const path: Row = {
				...prev?.path,
				["t" + j]: row.ts,
				path: Number(prev?.path.path ?? 0) + 2 ** (j - 1),
			};
			if (j === mode.at) path.mk = row.mk;
			const attempt = { start: prev?.start ?? now, path, blocked: prev?.blocked ?? false };
			if (!clear && !attempt.blocked) slots.set(j, attempt);
			if (j > best || (j === best && winner?.blocked)) {
				best = reached;
				winner = { ...attempt };
			}
		}
	};
	return {
		push,
		result: () =>
			winner?.blocked
				? undefined
				: { person, v: value, w: weight, k: best, path: 0, ...winner?.path },
	};
}

function columnType(name: string) {
	if (/^t(s|\d+)$/.test(name)) return "TIMESTAMP";
	if (["seg", "rn", "o", "pushed", "pi", "k", "path", "w"].includes(name)) return "BIGINT";
	return "VARCHAR";
}

// Columnar literals keep parsing cost independent of the row count. Escape
// delimiters separately from SQL quoting so even recording keys round trip.
export async function stageOutput(stage: FunnelStage, rows: AsyncIterable<Row> | Iterable<Row>) {
	const { keys, steps, fields } = names(stage);
	const columns = fields.map(() => [] as string[]);
	let size = 0;
	let count = 0;
	const emit = (row: Row | undefined) => {
		if (!row) return;
		count++;
		for (const [i, name] of fields.entries()) {
			const x = row[name];
			const s = x == null ? "~" : "=" + String(x).replaceAll("%", "%25").replaceAll("|", "%7C");
			size += s.length + 1;
			if (size > 4_000_000 || count > 50000)
				throw new RangeError(
					"Funnel intermediate result too large. Narrow the date range or filter the events.",
				);
			columns[i]?.push(s);
		}
	};
	let previous: Row | undefined;
	let state: ReturnType<typeof ordered> | undefined;
	let choose = unordered(stage, steps);
	for await (const row of rows) {
		if (!previous || keys.some((k) => previous?.[k] !== row[k])) {
			emit(state?.result());
			if (stage.ordered) state = ordered(stage, steps);
			else choose = unordered(stage, steps);
		}
		previous = row;
		if (state) state.push(row);
		else emit(choose(row));
	}
	emit(state?.result());
	const projection = fields.map((name, i) => {
		const type = columnType(name);
		if (!count) return "CAST(NULL AS " + type + ") AS " + name;
		const packed = literal(columns[i]?.join("|") ?? "");
		const cell = "nullif(unnest(string_to_array(" + packed + ", '|')), '~')";
		const text = "substr(" + cell + ", 2)";
		const decoded =
			type === "VARCHAR" ? "replace(replace(" + text + ", '%7C', '|'), '%25', '%')" : text;
		return "CAST(" + decoded + " AS " + type + ") AS " + name;
	});
	return (
		(stage.ordered ? "people" : "assigned") +
		" AS (SELECT " +
		projection.join(", ") +
		(count ? "" : " WHERE false") +
		")"
	);
}
