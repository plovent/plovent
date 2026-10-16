/**
 * A deployment over its rate limit answers 429 (API.md §3.10). The page
 * goes on: nothing is thrown at it, the refused batch is dropped as
 * posthog-js drops a 4xx rather than sent again into the window that refused
 * it, and what is captured next is sent as usual.
 */

import { analytics } from "../src/analytics.ts";
import type { AnalyticsMessage } from "../src/analytics-internal.ts";
import { type BrowserFetch, createPostHog } from "./support/core.ts";

describe("a capture refused over a rate limit", () => {
	it("is dropped, throws nothing, and what is captured next is sent", async () => {
		const sent: string[][] = [];
		let limited = true;
		const fetch: BrowserFetch = async (_input, init = {}) => {
			const body = JSON.parse(String(init.body)) as { batch: AnalyticsMessage[] };
			sent.push(body.batch.map((message) => message.event));
			if (limited) {
				return new Response("rate limited", {
					status: 429,
					headers: { "Retry-After": "60", "Content-Type": "text/plain" },
				});
			}
			const results = Object.fromEntries(
				body.batch.map((message) => [message.uuid, { result: "ok" }]),
			);
			return new Response(JSON.stringify({ results }), {
				status: 200,
				headers: { "Content-Type": "application/json" },
			});
		};
		const errors: unknown[] = [];
		const onError = (event: unknown) => errors.push(event);
		process.on("unhandledRejection", onError);
		try {
			const posthog = await createPostHog({
				projectToken: "ph_test",
				capturePageview: false,
				storage: false,
				navigator: false,
				fetch,
				extensions: [analytics({ flushAt: 100, flushInterval: 0 })],
			});
			expect(() => posthog.capture("refused")).not.toThrow();
			await posthog.flush();
			expect(sent).toEqual([["refused"]]);

			limited = false;
			posthog.capture("sent");
			await posthog.flush();
			// The refused one is not sent again.
			expect(sent).toEqual([["refused"], ["sent"]]);
			await new Promise((resolve) => setTimeout(resolve, 0));
			expect(errors).toEqual([]);
		} finally {
			process.off("unhandledRejection", onError);
		}
	});
});
