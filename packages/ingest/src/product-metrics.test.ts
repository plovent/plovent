import type { Event } from "@plovent/schema";
import { describe, expect, it } from "vitest";
import { blobsOf, eventNameOf, ProductMetrics } from "./product-metrics.ts";

let n = 0;
function event(name: string, over: Partial<Event> = {}, properties: object = {}): Event {
	n += 1;
	return {
		event_id: `e${n}`,
		project_id: "shop",
		event: name,
		timestamp: 0,
		ingested_at: 0,
		distinct_id: "someone@example.com",
		person_id: "0199a1b2-0000-7000-8000-000000000001",
		person_key: "0123456789abcdef",
		session_id: "0199a1b2-0000-7000-8000-000000000002",
		window_id: null,
		properties: JSON.stringify(properties),
		person_properties: "{}",
		person_created_at: null,
		person_mode: "full",
		groups: "{}",
		elements_chain: null,
		lib: "web",
		lib_version: "1.0.0",
		url: "https://shop.test/account?email=someone@example.com",
		host: "Shop.Test",
		pathname: "/account",
		referrer: null,
		country: null,
		region: null,
		city: null,
		browser: null,
		os: null,
		device_type: null,
		...over,
	} as Event;
}

describe("product metrics' data points", () => {
	it("holds the project, the event, the host, the SDK, and the release, flag and variant where they are the event's", () => {
		expect(blobsOf(event("$pageview"))).toEqual([
			"shop",
			"$pageview",
			"shop.test",
			"web",
			"",
			"",
			"",
		]);
		expect(
			blobsOf(event("$exception", {}, { $app_version: "2.4.1", $exception_message: "boom" })),
		).toEqual(["shop", "$exception", "shop.test", "web", "2.4.1", "", ""]);
		expect(blobsOf(event("$exception", {}, { $exception_release: { version: "abc123" } }))[4]).toBe(
			"abc123",
		);
		expect(
			blobsOf(
				event(
					"$feature_flag_called",
					{},
					{
						$feature_flag: "new-checkout",
						$feature_flag_response: "test",
					},
				),
			),
		).toEqual(["shop", "$feature_flag_called", "shop.test", "web", "", "new-checkout", "test"]);
		expect(
			blobsOf(
				event("$feature_flag_called", {}, { $feature_flag: "beta", $feature_flag_response: false }),
			)[6],
		).toBe("false");
	});

	it("writes nothing that could name a person: no ids, URLs or free text", () => {
		const blobs = blobsOf(
			event(
				"$feature_flag_called",
				{ host: "shop.test:8443" },
				{
					$feature_flag: "beta",
					$feature_flag_response: "Jane Doe's variant",
				},
			),
		);
		expect(blobs[2]).toBe("shop.test");
		expect(blobs[6]).toBe("(other)");
		expect(JSON.stringify(blobs)).not.toMatch(/someone|account|0199a1b2|Jane/);
		expect(eventNameOf("signed_up")).toBe("signed_up");
		expect(eventNameOf("Signed up: jane@example.com")).toBe("(custom)");
		expect(eventNameOf("order 12345678 paid")).toBe("(custom)");
		expect(eventNameOf("x".repeat(65))).toBe("(custom)");
		expect(eventNameOf("$weird name")).toBe("(other)");
	});

	it("counts by group, and folds the smallest past the bound into their project's (other)", () => {
		const metrics = new ProductMetrics();
		metrics.count([event("$pageview"), event("$pageview"), event("$identify")]);
		metrics.count(
			Array.from({ length: 5 }, (_, i) => event(`custom_${i}`, { project_id: "blog" })),
		);
		metrics.count([event("$pageview", { event_id: "big" })], new Set(["big"]));
		const all = metrics.points();
		expect(all).toHaveLength(7);
		expect(all[0]).toEqual({
			indexes: ["shop"],
			blobs: ["shop", "$pageview", "shop.test", "web", "", "", ""],
			doubles: [2],
		});
		const bounded = metrics.points(4);
		expect(bounded.length).toBeLessThanOrEqual(4);
		const total = (project: string, points: typeof all) =>
			points
				.filter((point) => point.indexes[0] === project)
				.reduce((sum, point) => sum + point.doubles[0], 0);
		expect(total("shop", bounded)).toBe(3);
		expect(total("blog", bounded)).toBe(5);
		expect(bounded.some((point) => point.blobs[1] === "(other)")).toBe(true);
	});

	it("counts what a sink took, all of it or its first delivered, and stops writing at a refusal", async () => {
		const metrics = new ProductMetrics();
		const events = [event("$pageview"), event("$pageview"), event("$identify")];
		const landed = metrics.tap({ emit: async () => undefined });
		await landed.emit(events);
		const partly = metrics.tap({
			emit: async () => {
				throw Object.assign(new Error("down"), { delivered: 1 });
			},
		});
		await expect(partly.emit(events)).rejects.toThrow("down");
		const written: unknown[] = [];
		let calls = 0;
		const dataset = {
			writeDataPoint: (point: unknown) => {
				calls += 1;
				if (calls > 1) throw new Error("limit");
				written.push(point);
			},
		};
		expect(metrics.flush(dataset)).toBe(1);
		expect(written).toEqual([
			{
				indexes: ["shop"],
				blobs: ["shop", "$pageview", "shop.test", "web", "", "", ""],
				doubles: [3],
			},
		]);
		expect(calls).toBe(2);
		expect(metrics.points()).toEqual([]);
	});
});
