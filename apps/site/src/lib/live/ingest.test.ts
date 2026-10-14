import { describe, expect, it } from "vitest";

import { answerBatch, readBody } from "./ingest.ts";

describe("the in-page ingest", () => {
	it("answers ok for every event in the batch, keyed by uuid", () => {
		const body = JSON.stringify({
			created_at: "2026-10-01T12:00:00.000Z",
			batch: [
				{ uuid: "a", event: "$pageview", properties: {} },
				{ uuid: "b", event: "cta_clicked", properties: { cta: "hero_deploy" } },
			],
		});
		const answer = answerBatch(body);
		expect(answer.results).toEqual({ a: { result: "ok" }, b: { result: "ok" } });
		expect(answer.events.map((e) => e.event)).toEqual(["$pageview", "cta_clicked"]);
	});

	it("skips what is not an event rather than failing the batch", () => {
		const answer = answerBatch(
			JSON.stringify({ batch: [null, { uuid: 1 }, { uuid: "c", event: "x" }] }),
		);
		expect(Object.keys(answer.results)).toEqual(["c"]);
	});

	it("reads a gzipped body", async () => {
		const text = JSON.stringify({ batch: [] });
		const gzipped = await new Response(
			new Blob([text]).stream().pipeThrough(new CompressionStream("gzip")),
		).blob();
		expect(await readBody(gzipped)).toBe(text);
	});
});
