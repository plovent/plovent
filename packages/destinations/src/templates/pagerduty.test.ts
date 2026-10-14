/**
 * PostHog's PagerDuty template tests
 * (`nodejs/src/cdp/templates/_destinations/pagerduty/pagerduty.template.test.ts` at `6e7cc9f`).
 * The fetch a run suspends on is `invocation.fetch`, PostHog's
 * `invocation.queueParameters` without its `type: 'fetch'`; Jest's `%p` in a
 * title is vitest's `%j`.
 */

import { describe, expect, it } from "vitest";
import type { InvocationResult } from "../types.ts";
import { TemplateTester } from "./harness.fixture.ts";
import { template } from "./pagerduty.ts";

const ENQUEUE_URL = "https://events.pagerduty.com/v2/enqueue";

describe("PagerDuty template", () => {
	const tester = new TemplateTester(template);

	const inputs = (overrides: Record<string, unknown> = {}): Record<string, unknown> => ({
		routing_key: "abcdef0123456789abcdef0123456789",
		event_action: "trigger",
		dedup_key: "posthog-alert-1",
		summary: "Log alert Checkout errors is firing",
		source: "My project",
		severity: "critical",
		component: "logs alert",
		event_class: "firing",
		custom_details: { threshold: 100 },
		links: [{ href: "https://example.com/alert", text: "View alert" }],
		...overrides,
	});

	const sentBody = (
		response: InvocationResult,
	): Record<string, unknown> & { payload: Record<string, unknown> } => {
		const params = response.invocation.fetch as { body: string };
		return JSON.parse(params.body);
	};

	it("sends a trigger as an Events API v2 event", () => {
		const response = tester.invoke(inputs());

		expect(response.error).toBeUndefined();
		expect(response.invocation.fetch).toMatchObject({
			url: ENQUEUE_URL,
			method: "POST",
			headers: { "Content-Type": "application/json" },
		});
		expect(sentBody(response)).toEqual({
			routing_key: "abcdef0123456789abcdef0123456789",
			event_action: "trigger",
			dedup_key: "posthog-alert-1",
			payload: {
				summary: "Log alert Checkout errors is firing",
				source: "My project",
				severity: "critical",
				component: "logs alert",
				class: "firing",
				custom_details: { threshold: 100 },
			},
			client: "PostHog",
			links: [{ href: "https://example.com/alert", text: "View alert" }],
		});

		const fetchResponse = tester.invokeFetchResponse(response, {
			status: 202,
			body: { status: "success", dedup_key: "posthog-alert-1" },
		});
		expect(fetchResponse.finished).toBe(true);
		expect(fetchResponse.error).toBeUndefined();
	});

	it("leaves out empty optional fields on a trigger", () => {
		const response = tester.invoke(
			inputs({ dedup_key: "", component: "", event_class: "", custom_details: {}, links: [] }),
		);

		const body = sentBody(response);
		expect(body).not.toHaveProperty("dedup_key");
		expect(body).not.toHaveProperty("links");
		expect(body.payload).toEqual({
			summary: "Log alert Checkout errors is firing",
			source: "My project",
			severity: "critical",
		});
	});

	it.each(["resolve", "acknowledge"])("sends only the key fields for %s", (action) => {
		const response = tester.invoke(inputs({ event_action: action }));

		expect(sentBody(response)).toEqual({
			routing_key: "abcdef0123456789abcdef0123456789",
			event_action: action,
			dedup_key: "posthog-alert-1",
		});
	});

	it.each(["resolve", "acknowledge"])("needs a dedup key to %s an incident", (action) => {
		const response = tester.invoke(inputs({ event_action: action, dedup_key: "" }));

		expect(response.error).toContain(`A dedup key is required to ${action} an incident.`);
		expect(response.invocation.fetch).toBeFalsy();
	});

	it.each(["high", "", null])("sends the unknown severity %j as error", (severity) => {
		const response = tester.invoke(inputs({ severity }));

		expect(sentBody(response).payload.severity).toBe("error");
	});

	it.each([
		["the event property when it is set", "checkout-api", "checkout-api"],
		["the project name when the event property is empty", "", "project-name"],
		["the project name when the event property is missing", undefined, "project-name"],
	])("defaults the source to %s", (_label, eventSource, expected) => {
		const { source: _omitted, ...withoutSource } = inputs();
		const response = tester.invoke(
			withoutSource,
			eventSource === undefined ? {} : { event: { properties: { source: eventSource } } },
		);

		expect(sentBody(response).payload.source).toBe(expected);
	});

	it.each(["", null])("sends a fallback source when the source renders as %j", (source) => {
		const response = tester.invoke(inputs({ source }));

		expect(sentBody(response).payload.source).toBe("PostHog");
	});

	it.each([
		["us", ENQUEUE_URL],
		["eu", "https://events.eu.pagerduty.com/v2/enqueue"],
	])("posts to the %s endpoint", (region, url) => {
		const response = tester.invoke(inputs({ region }));

		expect(response.invocation.fetch).toMatchObject({ url });
	});

	it("cuts the summary to the PagerDuty limit", () => {
		const response = tester.invoke(inputs({ summary: "x".repeat(1100) }));

		expect(sentBody(response).payload.summary).toHaveLength(1024);
	});

	it("rejects an unknown event action", () => {
		const response = tester.invoke(inputs({ event_action: "page" }));

		expect(response.error).toContain(
			'Unsupported event action "page". Use trigger, acknowledge or resolve.',
		);
	});

	it.each([400, 302])("fails when PagerDuty answers with status %j", (status) => {
		const response = tester.invoke(inputs());

		const fetchResponse = tester.invokeFetchResponse(response, {
			status,
			body: { status: "invalid event", message: "Event object is invalid" },
		});

		expect(fetchResponse.error).toContain(`PagerDuty rejected the event: ${status}`);
	});
});
