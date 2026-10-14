/**
 * PostHog's webhook template tests
 * (`nodejs/src/cdp/templates/_destinations/webhook/webhook.template.test.ts` at `6e7cc9f`).
 * Their inline snapshots are written out as values; the fetch a run suspends
 * on is `invocation.fetch`, PostHog's `invocation.queueParameters` without
 * its `type: 'fetch'`.
 */

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { TemplateTester } from "./harness.fixture.ts";
import { template } from "./webhook.ts";

describe("Webhook template", () => {
	const tester = new TemplateTester(template);

	beforeEach(() => {
		const fixedTime = new Date("2025-01-01T00:00:00Z");
		vi.spyOn(Date, "now").mockReturnValue(fixedTime.getTime());
	});

	afterEach(() => {
		vi.restoreAllMocks();
	});

	it("should invoke the function", () => {
		const response = tester.invoke(
			{
				url: "https://example.com?v={event.properties.$lib_version}",
				debug: false,
			},
			{
				event: {
					properties: {
						$lib_version: "1.0.0",
					},
				},
			},
		);

		expect(response.error).toBeUndefined();
		expect(response.finished).toEqual(false);
		expect(response.invocation.fetch).toEqual({
			body: '{"event":{"uuid":"event-id","event":"event-name","distinct_id":"distinct-id","properties":{"$lib_version":"1.0.0"},"timestamp":"2024-01-01T00:00:00Z","elements_chain":"","url":"https://us.posthog.com/projects/1/events/1234"},"person":{"id":"person-id","name":"person-name","properties":{"email":"example@posthog.com"},"url":"https://us.posthog.com/projects/1/persons/1234"}}',
			headers: {
				"Content-Type": "application/json",
			},
			method: "POST",
			url: "https://example.com?v=1.0.0",
		});

		const fetchResponse = tester.invokeFetchResponse(response, {
			status: 200,
			body: { message: "Hello, world!" },
		});

		expect(fetchResponse.finished).toBe(true);
		expect(fetchResponse.error).toBeUndefined();
	});

	// The queue payload is stored as plaintext JSON, so the template must pass
	// an input-key reference for the executor to resolve at fetch time, never
	// the secret itself.
	it("passes a signing secret reference, not the secret, to the fetch queue", () => {
		const response = tester.invoke({
			url: "https://example.com",
			signing_secret: "whsec_MfKQ9r8GKYqrTwjUPD8ILPZIo2LaLaSw",
		});

		expect(response.error).toBeUndefined();
		const params = response.invocation.fetch;
		expect(params?.standard_webhooks).toEqual({
			secret_input: "signing_secret",
			webhook_id: expect.any(String),
		});
		expect(JSON.stringify(params)).not.toContain("MfKQ9r8GKYqrTwjUPD8ILPZIo2LaLaSw");
	});

	it("should log details of given", () => {
		let response = tester.invoke({
			url: "https://example.com?v={event.properties.$lib_version}",
			debug: true,
		});

		expect(response.error).toBeUndefined();
		expect(response.logs.filter((l) => l.level === "info").map((l) => l.message)).toEqual([
			'Request, https://example.com?v=, {"headers":{"Content-Type":"application/json"},"body":{"event":{"uuid":"event-id","event":"event-name","distinct_id":"distinct-id","properties":{"$current_url":"https://example.com"},"timestamp":"2024-01-01T00:00:00Z","elements_chain":"","url":"https://us.posthog.com/projects/1/events/1234"},"person":{"id":"person-id","name":"person-name","properties":{"email":"example@posthog.com"},"url":"https://us.posthog.com/projects/1/persons/1234"}},"method":"POST"}',
		]);

		response = tester.invokeFetchResponse(response, {
			status: 200,
			body: { message: "Hello, world!" },
		});

		expect(response.error).toBeUndefined();
		expect(response.logs.filter((l) => l.level === "info").map((l) => l.message)).toEqual([
			'Response, 200, {"message":"Hello, world!"}',
		]);
	});

	it("should throw an error if the webhook fails", () => {
		let response = tester.invoke({
			url: "https://example.com?v={event.properties.$lib_version}",
			debug: true,
		});

		response = tester.invokeFetchResponse(response, {
			status: 400,
			body: { message: "Bad Request" },
		});

		expect(response.error).toEqual("Webhook failed with status 400: {'message': 'Bad Request'}");
		expect(response.logs.filter((l) => l.level === "error").map((l) => l.message)).toEqual([
			"Error executing function on event event-id: Error('Webhook failed with status 400: {\\'message\\': \\'Bad Request\\'}')",
		]);
	});
});
