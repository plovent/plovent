/**
 * The R2 SQL client, against the shape R2 SQL actually answers with.
 *
 * The response body was undocumented when `r2-sql.ts` was written, so it
 * guessed — and guessed wrong about where the scan size lives. It looked for
 * `result.bytes_scanned`; the real answer puts it under `result.metrics`. The
 * failure was silent: every query returned its rows correctly and reported no
 * scan at all, so `estimateScan` had nothing to check itself against and a
 * runaway query would have looked free.
 *
 * `REAL_RESPONSE` below is copied verbatim from a query against a live
 * deployment on 2026-09-21, `plovent.events` in an R2 Data Catalog
 * bucket. It is here so the guess cannot come back.
 */

import { describe, expect, it } from "vitest";
import { stageOutput } from "./basin-funnel.ts";
import { QueryError, R2SqlEngine } from "./r2-sql.ts";
import type { QueryPlan } from "./types.ts";

/** Verbatim, from `POST /api/v1/accounts/{id}/r2-sql/query/{bucket}`. */
const REAL_RESPONSE = JSON.stringify({
	result: {
		request_id: "dqe-prod-01M32R97F0HY2W5CM3PW12Z42R",
		schema: [{ name: "n", descriptor: { type: { name: "int64" }, nullable: false } }],
		rows: [{ n: 847 }],
		metrics: { r2_requests_count: 4, files_scanned: 7, bytes_scanned: 14061, cache_hits: 0 },
	},
	success: true,
	errors: [],
	messages: [],
});

/** Verbatim refusals from the same endpoint, 2026-09-22. */
const REFUSED_PARSE =
	'{"result":null,"success":false,"errors":[{"code":40004,"message":"invalid query: sql parser error: Expected: an SQL statement, found: SELEC at Line: 1, Column: 1"}],"messages":["[40004] invalid query: sql parser error: Expected: an SQL statement, found: SELEC at Line: 1, Column: 1"]}';
const REFUSED_TABLE =
	'{"result":null,"success":false,"errors":[{"code":40010,"message":"iceberg table not found \\"plovent.nope\\""}],"messages":["[40010] iceberg table not found \\"plovent.nope\\""]}';

const plan: QueryPlan = {
	sql: "SELECT count(*) AS n FROM plovent.events",
	reads: ["__ingest_ts"],
	tables: [],
	source: "raw",
};

function engine(body: string, status = 200) {
	const calls: Array<{ url: string; init: RequestInit }> = [];
	const fake = (async (url: string | URL | Request, init?: RequestInit) => {
		calls.push({ url: String(url), init: init ?? {} });
		return new Response(body, { status });
	}) as unknown as typeof fetch;
	return {
		calls,
		engine: new R2SqlEngine({
			account_id: "acct",
			bucket: "plovent-test",
			token: "tok",
			fetch: fake,
		}),
	};
}

describe("R2SqlEngine", () => {
	it("reads the rows and the scan size out of a real answer", async () => {
		const { engine: r2 } = engine(REAL_RESPONSE);
		const result = await r2.run(plan);

		expect(result.rows).toEqual([{ n: 847 }]);
		// The whole point: this was silently undefined before.
		expect(result.scanned_bytes).toBe(14061);
		expect(result.files_scanned).toBe(7);
	});

	it("posts the query to the account's bucket endpoint, with the token", async () => {
		const { engine: r2, calls } = engine(REAL_RESPONSE);
		await r2.run(plan);

		const call = calls[0];
		expect(call?.url).toBe(
			"https://api.sql.cloudflarestorage.com/api/v1/accounts/acct/r2-sql/query/plovent-test",
		);
		expect(call?.init.method).toBe("POST");
		// `query` alone. The live API accepts a `warehouse` field too, and does
		// not need it: verified against the endpoint on 2026-09-21.
		expect(JSON.parse(String(call?.init.body))).toEqual({ query: plan.sql });
	});

	it("still finds a scan size if it moves back onto the result", async () => {
		// The shape was undocumented and may move again; the older spellings
		// cost nothing to keep.
		const { engine: r2 } = engine(
			JSON.stringify({ result: { rows: [{ n: 1 }], bytes_scanned: 99 } }),
		);
		expect((await r2.run(plan)).scanned_bytes).toBe(99);
	});

	it("reports no scan rather than a wrong one when the answer has none", async () => {
		const { engine: r2 } = engine(JSON.stringify({ result: { rows: [{ n: 1 }] } }));
		const result = await r2.run(plan);
		expect(result.rows).toEqual([{ n: 1 }]);
		expect(result.scanned_bytes).toBeUndefined();
	});

	it("says what came back when it is not JSON", async () => {
		const { engine: r2 } = engine("<html>504 gateway</html>");
		await expect(r2.run(plan)).rejects.toThrow("not JSON");
	});

	it("says what came back when the query was refused", async () => {
		const { engine: r2 } = engine(
			JSON.stringify({ success: false, errors: [{ message: "budget exceeded" }] }),
			400,
		);
		await expect(r2.run(plan)).rejects.toThrow(QueryError);
		await expect(r2.run(plan)).rejects.toThrow("400");
	});

	it("keeps R2 SQL's status, which is what says whose problem a refusal is", async () => {
		// 400 is the query as written; 404 a table never provisioned. The query
		// route answers the first as the asker's and the second as its own.
		const parse = await engine(REFUSED_PARSE, 400)
			.engine.run(plan)
			.catch((e: unknown) => e);
		const table = await engine(REFUSED_TABLE, 404)
			.engine.run(plan)
			.catch((e: unknown) => e);
		expect(parse).toBeInstanceOf(QueryError);
		expect((parse as QueryError).status).toBe(400);
		expect((table as QueryError).status).toBe(404);
	});

	it("says what R2 SQL said, not the envelope it said it in", async () => {
		const refused = (await engine(REFUSED_PARSE, 400)
			.engine.run(plan)
			.catch((e: unknown) => e)) as QueryError;
		expect(refused.message).toBe(
			"R2 SQL answered 400: invalid query: sql parser error: Expected: an SQL statement, found: SELEC at Line: 1, Column: 1",
		);
		const missing = (await engine(REFUSED_TABLE, 404)
			.engine.run(plan)
			.catch((e: unknown) => e)) as QueryError;
		expect(missing.message).toBe('R2 SQL answered 404: iceberg table not found "plovent.nope"');
	});

	it("names the keys it did get when there are no rows to find", async () => {
		const { engine: r2 } = engine(JSON.stringify({ result: { metrics: {} } }));
		await expect(r2.run(plan)).rejects.toThrow(/without rows/);
	});

	it("streams the rows and the columns, and cancels the answer when its reader stops early", async () => {
		// A page stopped at its limit, or an export cut short, must not keep
		// downloading the rest of an answer that can run to hundreds of megabytes.
		let cancelled = false;
		// An answer without end, as a big one is to its reader: the head and a
		// row, then a row a piece, for as long as it is read.
		let k = 0;
		const head =
			'{"result":{"request_id":"dqe-1","schema":[{"name":"n","descriptor":{"type":{"name":"int64"},"nullable":false}}],"rows":[';
		const body = new ReadableStream<Uint8Array>({
			pull(controller) {
				controller.enqueue(new TextEncoder().encode(k === 0 ? `${head}{"n":0}` : `,{"n":${k}}`));
				k++;
			},
			cancel() {
				cancelled = true;
			},
		});
		const r2 = new R2SqlEngine({
			account_id: "acct",
			bucket: "b",
			token: "tok",
			fetch: (async () => new Response(body)) as unknown as typeof fetch,
		});
		const answer = await r2.stream(plan);
		const rows = answer.rows[Symbol.asyncIterator]();
		expect((await rows.next()).value).toEqual({ n: 0 });
		expect(answer.columns?.()).toEqual([{ name: "n", type: "int64" }]);
		await rows.return?.();
		expect(cancelled).toBe(true);
	});
});

describe("stateful Basin funnels", () => {
	const stage = {
		cte: "assigned AS (WITH RECURSIVE walk AS (...))",
		partition: "person",
		seconds: 60,
		n: 2,
		extra: [],
	};
	const query = {
		...plan,
		sql: `WITH u3 AS (SELECT * FROM events),\n${stage.cte} SELECT * FROM assigned`,
		funnelStage: stage,
	};
	const row = {
		person: "private'|%7C",
		rn: 1,
		o: 1,
		pushed: 1,
		s1: 1,
		s2: 1,
		seg: 0,
		ts: "2026-01-01T00:00:00.000001Z",
	};
	function setupStage(refusal?: number) {
		const calls: string[] = [];
		const r2 = new R2SqlEngine({
			account_id: "acct",
			bucket: "test",
			token: "test",
			fetch: (async (_url: unknown, init: RequestInit) => {
				const sql = JSON.parse(String(init.body)).query;
				calls.push(sql);
				if (calls.length === 1)
					return Response.json({
						result: { rows: [row], metrics: { bytes_scanned: 10, files_scanned: 2 } },
						success: true,
					});
				if (refusal) return new Response(sql, { status: refusal });
				return new Response(REAL_RESPONSE);
			}) as typeof fetch,
		});
		return { calls, r2 };
	}
	it("charges both reads and leaves the reusable plan untouched", async () => {
		const { calls, r2 } = setupStage();
		expect(await r2.run(query)).toMatchObject({ scanned_bytes: 14071, files_scanned: 9 });
		expect(calls).toHaveLength(2);
		expect(calls.join(" ")).not.toContain("RECURSIVE");
		expect(calls[1]).toContain("private''%7C%257C");
		expect(query.sql).not.toContain("private");
	});
	it("includes both reads in a streamed export", async () => {
		const { r2 } = setupStage();
		const answer = await r2.streamText(query);
		const rows = [];
		for await (const text of answer.rows) rows.push(JSON.parse(text));
		expect(rows).toEqual([{ n: 847 }]);
		expect(answer.tail()).toEqual({ scanned_bytes: 14071, files_scanned: 9 });
	});
	it("rejects oversized results instead of returning partial funnels", async () => {
		function* many() {
			for (let i = 0; i < 50001; i++) yield row;
		}
		await expect(stageOutput(stage, many())).rejects.toThrow("Narrow the date range");
	});
	it.each([400, 200])("never echoes materialized actor data on a SQL echo (%i)", async (status) => {
		const { r2 } = setupStage(status);
		const error = await r2.run(query).catch((e: unknown) => e);
		if (!(error instanceof QueryError)) throw new Error("Expected a query refusal");
		expect(error.sql).toBe(query.sql);
		expect(error.message).not.toContain("private");
	});
});
