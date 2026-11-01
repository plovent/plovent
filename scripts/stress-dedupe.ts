/**
 * Loads ingest's deduplicator on a real Cloudflare account and says how it
 * held: how long a claim takes for a visitor's first request (its object
 * made) and their next, how long a copy is held while its first is stored,
 * whether every copy was caught and nothing new taken for one, and how many
 * requests a second one object takes, as a server SDK's one distinct id needs.
 *
 *   pnpm stress:dedupe --url https://plovent-dedupe-stress.<sub>.workers.dev \
 *     --key-file <file holding the Worker's STRESS_KEY> [--scale 1]
 *
 * Against packages/dedupe/stress, deployed for the run and deleted after.
 * Times are the Worker's own, so the distance from here to Cloudflare is
 * left out of them; `wall` is a scenario's whole run from here.
 */

import { readFileSync } from "node:fs";
import { parseArgs } from "node:util";

const { values } = parseArgs({
	options: {
		url: { type: "string" },
		"key-file": { type: "string" },
		scale: { type: "string", default: "1" },
		only: { type: "string" },
	},
});
if (!values.url || !values["key-file"]) {
	console.error("usage: stress-dedupe --url <worker> --key-file <file> [--scale n] [--only name]");
	process.exit(2);
}
const URL_ = values.url.replace(/\/$/, "");
const KEY = readFileSync(values["key-file"], "utf8").trim();
const SCALE = Number(values.scale);
const RUN = Date.now().toString(36);

interface Wire {
	event: string;
	uuid: string;
	distinct_id: string;
	timestamp: string;
	properties: { $lib: string };
}
interface Answer {
	copies?: number[];
	claimMs: number;
	settleMs?: number;
	failed?: string;
	status: number;
}

let serial = 0;
function uuid(): string {
	const n = (serial++).toString(16).padStart(12, "0");
	return `0193a1b2-c3d4-7e5f-8a9b-${n}`;
}
function batch(distinct: string, size: number, lib = "web"): Wire[] {
	return Array.from({ length: size }, () => ({
		event: "$pageview",
		uuid: uuid(),
		distinct_id: distinct,
		timestamp: new Date().toISOString(),
		properties: { $lib: lib },
	}));
}

async function send(
	events: Wire[],
	options: { sinkMs?: number; unsent?: number[]; objects?: string } = {},
): Promise<Answer> {
	const response = await fetch(URL_, {
		method: "POST",
		headers: { authorization: `Bearer ${KEY}`, "content-type": "application/json" },
		body: JSON.stringify({ project: `stress-${RUN}`, events, ...options }),
	});
	const text = await response.text();
	try {
		return { ...(JSON.parse(text) as Omit<Answer, "status">), status: response.status };
	} catch {
		return { failed: text.slice(0, 120), claimMs: Number.NaN, status: response.status };
	}
}

/** Runs `tasks` with at most `limit` at once. */
async function pool<T>(tasks: (() => Promise<T>)[], limit: number): Promise<T[]> {
	const out: T[] = [];
	let next = 0;
	await Promise.all(
		Array.from({ length: Math.min(limit, tasks.length) }, async () => {
			while (next < tasks.length) {
				const i = next++;
				out[i] = await (tasks[i] as () => Promise<T>)();
			}
		}),
	);
	return out;
}

function quantile(sorted: number[], q: number): number {
	if (sorted.length === 0) return Number.NaN;
	return sorted[Math.min(sorted.length - 1, Math.floor(q * sorted.length))] as number;
}

interface Row {
	scenario: string;
	requests: number;
	failed: number;
	copies: string;
	p50: number;
	p95: number;
	p99: number;
	wall: number;
}
const rows: Row[] = [];

function record(
	scenario: string,
	answers: Answer[],
	expected: number,
	found: number,
	wall: number,
) {
	const times = answers
		.filter((a) => !a.failed)
		.map((a) => a.claimMs)
		.sort((a, b) => a - b);
	const failures = answers.filter((a) => a.failed);
	rows.push({
		scenario,
		requests: answers.length,
		failed: failures.length,
		copies: `${found}/${expected}`,
		p50: Math.round(quantile(times, 0.5)),
		p95: Math.round(quantile(times, 0.95)),
		p99: Math.round(quantile(times, 0.99)),
		wall: Math.round(wall),
	});
	if (failures.length > 0) {
		const kinds = new Map<string, number>();
		for (const one of failures) {
			const kind = `${one.status} ${one.failed?.slice(0, 80)}`;
			kinds.set(kind, (kinds.get(kind) ?? 0) + 1);
		}
		console.error(`${scenario} failures:`, Object.fromEntries(kinds));
	}
	console.error(`done: ${scenario}`);
}

const copiesIn = (answers: Answer[]) => answers.reduce((n, a) => n + (a.copies?.length ?? 0), 0);

const scenarios: Record<string, () => Promise<void>> = {
	/** Visitors' first requests: each makes its object. Then their next, the objects warm. */
	async visitors() {
		const visitors = Array.from({ length: 500 * SCALE }, (_, i) => `visitor-${RUN}-${i}`);
		let started = performance.now();
		const first = await pool(
			visitors.map((v) => () => send(batch(v, 5))),
			50,
		);
		record("first request (object made)", first, 0, copiesIn(first), performance.now() - started);
		started = performance.now();
		const next = await pool(
			visitors.map((v) => () => send(batch(v, 5))),
			50,
		);
		record("next request (object warm)", next, 0, copiesIn(next), performance.now() - started);
	},

	/** A page closing while its batch is stored: the batch again, with $pageleave, held until the first is answered. */
	async teardown() {
		const started = performance.now();
		const answers = await pool(
			Array.from({ length: 200 * SCALE }, (_, i) => async () => {
				const events = batch(`teardown-${RUN}-${i}`, 3);
				const first = send(events, { sinkMs: 1_500 });
				await new Promise((done) => setTimeout(done, 300));
				const again = await send([...events, ...batch(`teardown-${RUN}-${i}`, 1)]);
				// Either send may be the one dropped: where the second reached the
				// object first, the first is the copy.
				const before = await first;
				return { ...again, copies: [...(again.copies ?? []), ...(before.copies ?? [])] };
			}),
			50,
		);
		record(
			"teardown copy, held",
			answers,
			answers.length * 3,
			copiesIn(answers),
			performance.now() - started,
		);
	},

	/** An SDK's retry after an answer that came too late: the whole batch again, once stored. */
	async retry() {
		const started = performance.now();
		const answers = await pool(
			Array.from({ length: 200 * SCALE }, (_, i) => async () => {
				const events = batch(`retry-${RUN}-${i}`, 5);
				await send(events);
				return send(events);
			}),
			50,
		);
		record(
			"retry after stored",
			answers,
			answers.length * 5,
			copiesIn(answers),
			performance.now() - started,
		);
	},

	/** The sink did not take a batch: sent again, it is new, every event of it. */
	async unsent() {
		const started = performance.now();
		const answers = await pool(
			Array.from({ length: 100 * SCALE }, (_, i) => async () => {
				const events = batch(`unsent-${RUN}-${i}`, 5);
				await send(events, { unsent: [0, 1, 2, 3, 4] });
				return send(events);
			}),
			50,
		);
		record("resend after sink failed", answers, 0, copiesIn(answers), performance.now() - started);
	},

	/** One distinct id pushed until its one object overloads: where fail-open starts. */
	async overload() {
		for (const concurrency of [400, 800]) {
			const started = performance.now();
			const answers = await pool(
				Array.from(
					{ length: 4_000 * SCALE },
					() => () => send(batch(`hot-${RUN}-${concurrency}`, 20)),
				),
				concurrency,
			);
			const wall = performance.now() - started;
			record(
				`one object, ${concurrency} at once (${Math.round((answers.length / wall) * 1000)}/s)`,
				answers,
				0,
				copiesIn(answers),
				wall,
			);
		}
	},

	/** For comparison: a pool of 64 objects a project, each visitor hashed to one. */
	async pool() {
		const started = performance.now();
		const answers = await pool(
			Array.from(
				{ length: 500 * SCALE },
				(_, i) => () => send(batch(`pool-${RUN}-${i}`, 5), { objects: "pool:64" }),
			),
			50,
		);
		record("pool of 64, by visitor", answers, 0, copiesIn(answers), performance.now() - started);
	},
};

for (const [name, run] of Object.entries(scenarios)) {
	if (values.only && values.only !== name) continue;
	await run();
}

console.log(
	"| Scenario | Requests | Failed | Copies caught | p50 ms | p95 ms | p99 ms | Wall ms |",
);
console.log("|---|---|---|---|---|---|---|---|");
for (const row of rows) {
	console.log(
		`| ${row.scenario} | ${row.requests} | ${row.failed} | ${row.copies} | ${row.p50} | ${row.p95} | ${row.p99} | ${row.wall} |`,
	);
}
