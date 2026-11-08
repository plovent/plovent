import { describe, expect, it } from "vitest";
import { countedExceptions } from "./error-counts.ts";

describe("exceptions counted into Analytics Engine (the urgent errors path's step 13)", () => {
	const processor = (kinds: Array<"processed" | "dropped">) =>
		({
			clientRules: async () => [],
			process: async () =>
				kinds.map((kind) => (kind === "dropped" ? { kind } : { kind, properties: {} })),
		}) as never;

	it("writes a project's exceptions taken, a data point a call, and none for none", async () => {
		const points: AnalyticsEngineDataPoint[] = [];
		const counts = { writeDataPoint: (point: AnalyticsEngineDataPoint) => void points.push(point) };
		const counted = countedExceptions(
			processor(["processed", "dropped", "processed"]),
			counts as AnalyticsEngineDataset,
		);
		await counted.process("shop", [], { origin: null });
		expect(points).toEqual([{ indexes: ["shop"], blobs: ["shop"], doubles: [2] }]);
		await countedExceptions(processor(["dropped"]), counts as AnalyticsEngineDataset).process(
			"shop",
			[],
			{ origin: null },
		);
		expect(points).toHaveLength(1);
	});

	it("never holds ingest where a write fails, and is the processor itself without the binding", async () => {
		const failing = {
			writeDataPoint: () => {
				throw new Error("too many points");
			},
		} as unknown as AnalyticsEngineDataset;
		const outcomes = await countedExceptions(processor(["processed"]), failing).process(
			"shop",
			[],
			{
				origin: null,
			},
		);
		expect(outcomes).toHaveLength(1);
		const plain = processor(["processed"]);
		expect(countedExceptions(plain, undefined)).toBe(plain);
	});
});
