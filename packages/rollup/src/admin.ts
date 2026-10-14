/**
 * Reading and moving the rollup's watermark, from outside.
 *
 * A Durable Object can only be reached through a Worker, so without a route
 * there is no way to see where the rollup has got to or to send it back over
 * data it has already passed. `RollupDO` has always had `reset`; nothing could
 * call it, which meant a deployed rollup could only ever move forward.
 *
 * ## Why this is not part of the router
 *
 * `packages/edge` serves the surface a PostHog SDK sees. This is an operator's
 * control, it is authenticated differently, and conflating the two would put
 * an admin path behind the same CORS and the same token as `capture`. The app
 * checks for it before handing anything to the router.
 *
 * ## The token
 *
 * A **separate secret**, never the project token. `PROJECT_TOKEN` ships in the
 * page's JavaScript and identifies a project; it grants writing events and
 * nothing else, and it is not a secret at all. Rewinding a rollup is not
 * something the public may do: moved backwards it costs money re-reading, and
 * moved forwards it skips data for ever.
 *
 * Without `ROLLUP_ADMIN_TOKEN` set, these paths **do not exist** — 404, not
 * 401, so an unconfigured deployment does not advertise a door.
 *
 * ## Reconciliation
 *
 * `/_plovent/rollup/reconcile` shows what reconciliation has checked and
 * where the rollup disagreed with the events table — the first place to look
 * when a query says `rollup_declined` — and how far the late index reaches.
 * `POST` checks again now, and indexes late arrivals, and with
 * `{"from": ...}` forgets what was found from that hour on first: after a
 * repair, or an erasure that reached both tables, the hours it touched are
 * re-checked rather than left disagreeing.
 */

import { authorized, parseInstant } from "@plovent/query";
import { ROLLUP_CURSOR_NAME, type RollupDO } from "./do.ts";
import type { CountsStream } from "./counts.ts";
import type { FirstsStream } from "./firsts.ts";
import type { RollupStream } from "./job.ts";
import { countsTick, firstsTick, lateTick, reconcileTick } from "./scheduled.ts";

export const ROLLUP_ADMIN_PATHS: ReadonlySet<string> = new Set([
	"/_plovent/rollup",
	"/_plovent/rollup/",
]);

const RECONCILE_PATHS: ReadonlySet<string> = new Set([
	"/_plovent/rollup/reconcile",
	"/_plovent/rollup/reconcile/",
]);

export interface RollupAdminEnv {
	ROLLUP_CURSOR?: DurableObjectNamespace<RollupDO>;
	/** Set to enable these paths at all. A secret, not the project token. */
	ROLLUP_ADMIN_TOKEN?: string;
	/** R2 SQL, for checking again on demand. */
	R2_SQL_ACCOUNT_ID?: string;
	R2_SQL_BUCKET?: string;
	R2_SQL_TOKEN?: string;
	/** The rollup's stream, for mending the hours found to disagree. */
	ROLLUP?: RollupStream;
	/** The count table's stream, for writing and mending it on demand too. */
	COUNTS?: CountsStream;
	/** The first-seen table's stream, likewise. */
	FIRSTS?: FirstsStream;
}

function json(body: unknown, status = 200): Response {
	return new Response(JSON.stringify(body, null, 2), {
		status,
		headers: { "content-type": "application/json" },
	});
}

/**
 * Handles a rollup admin request, or returns `null` when the path is not one.
 *
 * `GET` reports where the rollup has got to. `POST` moves it, and is the only
 * thing in this codebase that can lose or duplicate data on purpose — so it
 * says what it did, and refuses to skip forward unless asked in so many words.
 */
export async function handleRollupAdmin(
	request: Request,
	env: RollupAdminEnv,
): Promise<Response | null> {
	const path = new URL(request.url).pathname;
	const reconciling = RECONCILE_PATHS.has(path);
	if (!ROLLUP_ADMIN_PATHS.has(path) && !reconciling) return null;

	// Unconfigured: the route does not exist, rather than existing and refusing.
	const expected = env.ROLLUP_ADMIN_TOKEN;
	if (!expected || !env.ROLLUP_CURSOR) return new Response("Not found", { status: 404 });

	if (!authorized(request, expected)) return json({ error: "unauthorized" }, 401);

	const stub = env.ROLLUP_CURSOR.get(env.ROLLUP_CURSOR.idFromName(ROLLUP_CURSOR_NAME));

	if (reconciling) return handleReconcile(request, env, env.ROLLUP_CURSOR, stub);

	if (request.method === "GET") {
		const state = await stub.describe();
		return json({
			watermark: state.watermark,
			watermark_iso: state.watermark === 0 ? null : new Date(state.watermark).toISOString(),
			behind_ms: state.watermark === 0 ? null : Date.now() - state.watermark,
			leased_until: state.leased_until,
			running: state.leased_until > Date.now(),
		});
	}

	if (request.method !== "POST") {
		return json({ error: "method not allowed" }, 405);
	}

	let body: unknown;
	try {
		body = await request.json();
	} catch {
		return json({ error: "body is not JSON" }, 400);
	}
	if (typeof body !== "object" || body === null)
		return json({ error: "body is not an object" }, 400);
	const asked = body as { to?: unknown; skip_forward?: unknown };

	const to = parseWhen(asked.to);
	if (to === null) {
		return json({ error: "`to` must be epoch milliseconds or an RFC 3339 timestamp" }, 400);
	}

	const before = (await stub.describe()).watermark;

	// Forward is the dangerous direction: every slice stepped over is events
	// that will never be aggregated, and nothing downstream will say so.
	// Backward only costs money and duplicate rows, which are repairable.
	if (to > before && asked.skip_forward !== true) {
		return json(
			{
				error: "moving the watermark forward skips events permanently",
				watermark: before,
				watermark_iso: new Date(before).toISOString(),
				asked: to,
				asked_iso: new Date(to).toISOString(),
				skipping_ms: to - before,
				hint: 'send `"skip_forward": true` if that is what you mean',
			},
			409,
		);
	}

	await stub.reset(to);
	// An operator moving a watermark by hand is worth a line in the log
	// whatever the outcome: it is the one action here that changes what the
	// table will contain.
	console.log(`rollup watermark moved ${JSON.stringify({ from: before, to, by_ms: to - before })}`);

	return json({
		moved: true,
		from: before,
		from_iso: before === 0 ? null : new Date(before).toISOString(),
		to,
		to_iso: new Date(to).toISOString(),
		direction: to < before ? "back" : "forward",
		note:
			to < before
				? "the job will re-read those slices; rows it writes again are duplicates, and the rollup can be rebuilt from events if that matters"
				: "those slices will never be aggregated",
	});
}

async function handleReconcile(
	request: Request,
	env: RollupAdminEnv,
	namespace: DurableObjectNamespace<RollupDO>,
	stub: DurableObjectStub<RollupDO>,
): Promise<Response> {
	if (request.method === "GET") {
		const { state, mismatched_hours, recent, mends } = await stub.describeReconciliation();
		const counts = await stub.describeCounts();
		const firsts = await stub.describeFirsts();
		const late = await stub.describeLate();
		return json({
			checked_from: state ? new Date(state.since).toISOString() : null,
			checked_to: state ? new Date(state.horizon).toISOString() : null,
			behind_ms: state ? Date.now() - state.horizon : null,
			last_checked: state ? new Date(state.checked_at).toISOString() : null,
			mismatched_hours,
			recent: recent.map((m) => ({
				arrived: new Date(m.arrived).toISOString(),
				day:
					m.day < 0 ? "every day: too many to compare" : new Date(m.day).toISOString().slice(0, 10),
				events_table: m.raw_events,
				rollup: m.rollup_events,
				names: m.names,
			})),
			// Hours mended and not yet found to agree.
			mends: mends.map((m) => ({
				hour: new Date(m.hour).toISOString(),
				mended_at: new Date(m.mended_at).toISOString(),
				attempts: m.attempts,
			})),
			// The count table's ledger: how far it is written, and how much of
			// that is not yet checked, or was touched by an erasure.
			counts: {
				since: counts.state ? new Date(counts.state.since).toISOString() : null,
				written_to: counts.state ? new Date(counts.state.written_to).toISOString() : null,
				last_checked: counts.state ? new Date(counts.state.checked_at).toISOString() : null,
				unverified_hours: counts.unverified_hours,
				erased_hours: counts.dirty_hours,
			},
			// The first-seen table's: how far written, and how much unchecked.
			firsts: {
				since: firsts.state ? new Date(firsts.state.since).toISOString() : null,
				written_to: firsts.state ? new Date(firsts.state.written_to).toISOString() : null,
				last_checked: firsts.state ? new Date(firsts.state.checked_at).toISOString() : null,
				unchecked_hours: firsts.unchecked_hours,
			},
			// The late index: how far it reaches, and the latest hours it found
			// late events in.
			late: {
				since: late.state ? new Date(late.state.since).toISOString() : null,
				indexed_to: late.state ? new Date(late.state.indexed_to).toISOString() : null,
				// The hours since, not yet settled, read this far.
				read_to: late.state ? new Date(late.state.read_to).toISOString() : null,
				last_checked: late.state ? new Date(late.state.checked_at).toISOString() : null,
				cells: late.cells,
				recent: late.recent.map((cell) => ({
					arrived: new Date(cell.arrived).toISOString(),
					day:
						cell.day < 0
							? "every day: too many to read"
							: new Date(cell.day).toISOString().slice(0, 10),
					earliest: new Date(cell.first_ts).toISOString(),
					events: cell.events,
				})),
			},
		});
	}
	if (request.method !== "POST") return json({ error: "method not allowed" }, 405);

	const { R2_SQL_ACCOUNT_ID, R2_SQL_BUCKET, R2_SQL_TOKEN } = env;
	if (!R2_SQL_ACCOUNT_ID || !R2_SQL_BUCKET || !R2_SQL_TOKEN) {
		return json(
			{ error: "checking needs R2 SQL: set R2_SQL_ACCOUNT_ID, R2_SQL_BUCKET and R2_SQL_TOKEN" },
			409,
		);
	}

	let body: unknown = {};
	const text = await request.text();
	if (text.trim() !== "") {
		try {
			body = JSON.parse(text);
		} catch {
			return json({ error: "body is not JSON" }, 400);
		}
	}
	const from = (body as { from?: unknown } | null)?.from;
	let rewound: number | null = null;
	if (from !== undefined) {
		rewound = parseWhen(from);
		if (rewound === null) {
			return json({ error: "`from` must be epoch milliseconds or an RFC 3339 timestamp" }, 400);
		}
		await stub.rewindReconciliation(rewound);
	}

	const sql = { ROLLUP_CURSOR: namespace, R2_SQL_ACCOUNT_ID, R2_SQL_BUCKET, R2_SQL_TOKEN };
	const report = await reconcileTick({ ...sql, ...(env.ROLLUP ? { ROLLUP: env.ROLLUP } : {}) });
	const counts = env.COUNTS ? await countsTick({ ...sql, COUNTS: env.COUNTS }) : null;
	const firsts = env.FIRSTS ? await firstsTick({ ...sql, FIRSTS: env.FIRSTS }) : null;
	const late = await lateTick(sql);
	return json({
		...(rewound === null ? {} : { rewound_to: new Date(rewound).toISOString() }),
		checked_from: report.since === null ? null : new Date(report.since).toISOString(),
		checked_to: report.horizon === null ? null : new Date(report.horizon).toISOString(),
		hours_checked: report.hours_checked,
		mismatched: report.mismatched,
		queries: report.queries,
		stopped: report.stopped,
		hours_mended: report.hours_mended,
		rows_mended: report.rows_mended,
		hours_rechecked: report.hours_rechecked,
		hours_repaired: report.hours_repaired,
		unmendable: report.unmendable,
		...(counts
			? {
					counts: {
						...counts,
						written_to:
							counts.written_to === null ? null : new Date(counts.written_to).toISOString(),
					},
				}
			: {}),
		...(firsts
			? {
					firsts: {
						...firsts,
						written_to:
							firsts.written_to === null ? null : new Date(firsts.written_to).toISOString(),
					},
				}
			: {}),
		late: {
			...late,
			since: late.since === null ? null : new Date(late.since).toISOString(),
			indexed_to: late.indexed_to === null ? null : new Date(late.indexed_to).toISOString(),
			read_to: late.read_to === null ? null : new Date(late.read_to).toISOString(),
		},
	});
}

/**
 * Epoch milliseconds, or an RFC 3339 timestamp — which says its offset. The
 * query route's parser: `Date.parse` alone reads far more than it promises,
 * and reads a time without an offset as local.
 */
function parseWhen(value: unknown): number | null {
	return typeof value === "number" && Number.isFinite(value) && !Number.isInteger(value)
		? Math.trunc(value)
		: parseInstant(value);
}
