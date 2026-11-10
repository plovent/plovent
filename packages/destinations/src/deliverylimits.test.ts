/**
 * Delivery limits, Plovent's own (types.ts `DeliveryLimits`): any
 * destination's deliveries held to so many a day and so many a subject a
 * period, checked as a function is saved, counted in the project's object
 * once an invocation however often it is retried, and enforced where the
 * consumer runs it, a delivery held back dropped, logged and counted
 * `rate_limited`, as PostHog's workflows count theirs.
 */

import type { Event } from "@plovent/schema";
import { secretBox } from "@plovent/secrets";
import { describe, expect, it } from "vitest";
import { consume, type QueuedMessage } from "./consumer.ts";
import { type DestinationMessage, matchEvents } from "./dispatch.ts";
import type { FilterContext } from "./filters.ts";
import {
	comparableContent,
	hogFunctionJson,
	saveHogFunction,
	type StoredHogFunction,
} from "./hogfunction.ts";
import { type DestinationsObject, DestinationsState, SqlDestinations } from "./object.ts";
import { nodeSql } from "./sql.fixture.ts";
import type { DeliveryLimits } from "./types.ts";
import { DestinationValidationError, validateDeliveryLimits } from "./validation.ts";

const NOW = Date.UTC(2026, 9, 9, 12);
const HOUR = 3_600_000;
const DAY = 24 * HOUR;
const KEY = btoa(String.fromCharCode(...Array.from({ length: 32 }, (_, i) => i)));
const CONTEXT: FilterContext = { actions: new Map() };

const refusal = (given: unknown) => {
	try {
		validateDeliveryLimits(given);
	} catch (error) {
		if (error instanceof DestinationValidationError)
			return { detail: error.message, attr: error.attr };
		throw error;
	}
	return null;
};

describe("delivery limits, as a function is saved", () => {
	it("are none unless set, and either limit alone", () => {
		expect(validateDeliveryLimits(undefined)).toBeNull();
		expect(validateDeliveryLimits(null)).toBeNull();
		expect(validateDeliveryLimits({})).toBeNull();
		expect(validateDeliveryLimits({ per_day: null, per_subject: null })).toBeNull();
		expect(validateDeliveryLimits({ per_day: 10 })).toEqual({ per_day: 10, per_subject: null });
		expect(validateDeliveryLimits({ per_subject: { count: 1, period_hours: 24 } })).toEqual({
			per_day: null,
			per_subject: { count: 1, period_hours: 24 },
		});
	});

	it("refuse what is not a whole number within its bounds, or not a limit, naming the field", () => {
		expect(refusal([])).toEqual({
			detail: "Invalid data. Expected a dictionary.",
			attr: "delivery_limits",
		});
		expect(refusal({ per_day: 0 })).toEqual({
			detail: "Ensure this value is greater than or equal to 1.",
			attr: "delivery_limits.per_day",
		});
		expect(refusal({ per_day: 10_001 })).toEqual({
			detail: "Ensure this value is less than or equal to 10000.",
			attr: "delivery_limits.per_day",
		});
		expect(refusal({ per_day: 2.5 })).toEqual({
			detail: "A valid integer is required.",
			attr: "delivery_limits.per_day",
		});
		expect(refusal({ per_subject: { count: 1 } })).toEqual({
			detail: "This field is required.",
			attr: "delivery_limits.per_subject.period_hours",
		});
		expect(refusal({ per_subject: { count: 1, period_hours: 169 } })).toEqual({
			detail: "Ensure this value is less than or equal to 168.",
			attr: "delivery_limits.per_subject.period_hours",
		});
		expect(refusal({ per_hour: 5 })).toEqual({
			detail: "Only `per_day` and `per_subject` are delivery limits.",
			attr: "delivery_limits.per_hour",
		});
	});

	const save = (body: Record<string, unknown>, current: StoredHogFunction | null = null) =>
		saveHogFunction(body, {
			current,
			filters: CONTEXT,
			template: () => undefined,
			newId: () => "fn-1",
			by: "test",
			now: NOW,
		});

	it("are kept, read back, and count as a change to what runs", () => {
		const made = save({
			type: "destination",
			hog: "fetch('https://hooks.example.com')",
			delivery_limits: { per_day: 5 },
		});
		expect(made.fn.delivery_limits).toEqual({ per_day: 5, per_subject: null });
		const kept = { ...made.fn, encrypted_inputs: null } as StoredHogFunction;
		expect(
			hogFunctionJson(kept, { state: 1, tokens: 0 }, undefined, new Set()).delivery_limits,
		).toEqual({
			per_day: 5,
			per_subject: null,
		});
		// Left out of a change, they stay; changed, a new version.
		expect(save({ name: "renamed" }, kept).fn).toMatchObject({
			delivery_limits: { per_day: 5 },
			version: 1,
		});
		const changed = save({ delivery_limits: { per_day: 6 } }, kept);
		expect(changed.changed).toBe(true);
		expect(changed.fn.version).toBe(2);
		expect(save({ delivery_limits: null }, kept).fn.delivery_limits).toBeNull();
	});

	it("leave a function kept before them as it was", () => {
		const made = save({ type: "destination", hog: "fetch('https://hooks.example.com')" });
		const { delivery_limits: _none, ...before } = made.fn;
		expect(comparableContent(before as StoredHogFunction)).toBe(
			comparableContent(made.fn as StoredHogFunction),
		);
		expect(made.fn.delivery_limits).toBeNull();
	});
});

describe("the destinations object's deliveries", () => {
	const ask = (
		invocationId: string,
		subject = "ada",
		limits: DeliveryLimits = { per_day: 2, per_subject: null },
	) => ({
		functionId: "f",
		invocationId,
		subject,
		limits,
	});

	it("lets so many a day through, the 24 hours before each", () => {
		const state = new DestinationsState(nodeSql());
		expect(state.reserve([ask("a"), ask("b"), ask("c")], NOW).refusals).toEqual([
			null,
			null,
			"per_day",
		]);
		// What is refused is not counted: still two in the day.
		expect(state.reserve([ask("d")], NOW + HOUR).refusals).toEqual(["per_day"]);
		// A day after the first two, there is room again.
		expect(state.reserve([ask("e"), ask("f"), ask("g")], NOW + DAY).refusals).toEqual([
			null,
			null,
			"per_day",
		]);
	});

	it("counts an invocation once, however often it is retried", () => {
		const state = new DestinationsState(nodeSql());
		expect(state.reserve([ask("a")], NOW).refusals).toEqual([null]);
		// The queue's retry: the same invocation runs again, and is not counted again.
		expect(state.reserve([ask("a"), ask("a")], NOW + 1000).refusals).toEqual([null, null]);
		expect(state.reserve([ask("b"), ask("c")], NOW + 2000).refusals).toEqual([null, "per_day"]);
		// Even at the limit, one already counted runs.
		expect(state.reserve([ask("a")], NOW + 3000).refusals).toEqual([null]);
	});

	it("lets so many a subject through in its period, each subject apart", () => {
		const state = new DestinationsState(nodeSql());
		const limits = { per_day: null, per_subject: { count: 1, period_hours: 24 } };
		const asks = [
			ask("a", "issue-1", limits),
			ask("b", "issue-1", limits),
			ask("c", "issue-2", limits),
		];
		expect(state.reserve(asks, NOW).refusals).toEqual([null, "per_subject", null]);
		expect(state.reserve([ask("d", "issue-1", limits)], NOW + DAY - 1).refusals).toEqual([
			"per_subject",
		]);
		expect(state.reserve([ask("e", "issue-1", limits)], NOW + DAY).refusals).toEqual([null]);
	});

	it("checks the day before the subject, and keeps each function's apart", () => {
		const state = new DestinationsState(nodeSql());
		const both = { per_day: 1, per_subject: { count: 1, period_hours: 48 } };
		expect(
			state.reserve(
				[ask("a", "s1", both), ask("b", "s1", both), { ...ask("a", "s1", both), functionId: "g" }],
				NOW,
			).refusals,
		).toEqual([null, "per_day", null]);
		// A day on, the day's limit has room; the subject's 48 hours do not.
		expect(state.reserve([ask("c", "s1", both)], NOW + DAY).refusals).toEqual(["per_subject"]);
		expect(state.reserve([ask("d", "s2", both)], NOW + DAY).refusals).toEqual([null]);
	});

	it("drops deliveries past the longest any limit looks back", () => {
		const sql = nodeSql();
		const state = new DestinationsState(sql);
		state.reserve(
			[
				ask("a"),
				{
					...ask("b"),
					functionId: "g",
					limits: { per_day: null, per_subject: { count: 5, period_hours: 168 } },
				},
			],
			NOW,
		);
		const rows = () =>
			sql.exec<{ n: number }>("SELECT COUNT(*) AS n FROM deliveries").toArray()[0]?.n;
		state.prune(NOW + 7 * DAY - 1);
		expect(rows()).toBe(2);
		state.prune(NOW + 7 * DAY);
		expect(rows()).toBe(0);
	});
});

function event(id: string, distinctId = "ada"): Event {
	return {
		event_id: id,
		project_id: "p",
		event: "$pageview",
		timestamp: NOW - 1000,
		ingested_at: NOW,
		distinct_id: distinctId,
		person_id: "0199d0f0-0000-7000-8000-0000000000aa",
		person_key: "abc",
		session_id: null,
		window_id: null,
		properties: "{}",
		person_properties: "{}",
		person_created_at: null,
		person_mode: "full",
		groups: "{}",
		elements_chain: null,
		lib: null,
		lib_version: null,
		url: "https://example.com/",
		host: null,
		pathname: null,
		referrer: null,
		country: null,
		region: null,
		city: null,
		browser: null,
		os: null,
		device_type: null,
		referring_domain: null,
		utm_source: null,
		utm_medium: null,
		utm_campaign: null,
		utm_term: null,
		utm_content: null,
		decision_id: null,
	} as Event;
}

describe("the consumer, holding a destination to its limits", () => {
	async function setup(limits: Record<string, unknown> | null, masking?: Record<string, unknown>) {
		const saved = saveHogFunction(
			{
				type: "destination",
				enabled: true,
				hog: "fetch(inputs.url, {'method': 'POST', 'body': {'event': event.uuid}})",
				inputs_schema: [{ key: "url", type: "string", label: "URL", required: true }],
				inputs: { url: { value: "https://hooks.example.com/in" } },
				filters: { events: [{ id: "$pageview", type: "events" }] },
				delivery_limits: limits,
				...(masking ? { masking } : {}),
			},
			{
				current: null,
				filters: CONTEXT,
				template: () => undefined,
				newId: () => "fn-limited",
				by: "test",
				now: NOW,
			},
		);
		const fn = { ...saved.fn, encrypted_inputs: null } as StoredHogFunction;
		let clock = NOW;
		const object = new SqlDestinations(nodeSql(), () => clock);
		const sent: string[] = [];
		let reserved = 0;
		// The object, its reservations counted.
		const destinations: DestinationsObject = {
			admit: object.admit.bind(object),
			sent: object.sent.bind(object),
			markSent: object.markSent.bind(object),
			report: object.report.bind(object),
			statuses: object.statuses.bind(object),
			setStatus: object.setStatus.bind(object),
			logs: object.logs.bind(object),
			metrics: object.metrics.bind(object),
			reserve: async (asks: Parameters<typeof object.reserve>[0]) => {
				reserved++;
				return object.reserve(asks);
			},
		};
		let n = 0;
		const messagesFor = (events: Event[]) =>
			matchEvents("p", events, [fn], {
				name: "p",
				siteUrl: "https://plovent.example",
				groupTypes: {},
				now: clock,
				uuid: () => `0199d0f0-0000-7000-8000-${String(++n).padStart(12, "0")}`,
			}).invocations;
		const run = async (messages: DestinationMessage[]) => {
			const batch: QueuedMessage[] = messages.map((body) => ({
				body: structuredClone(body),
				ack: () => undefined,
				retry: () => undefined,
			}));
			await consume(batch, {
				functions: async () => [fn],
				box: await secretBox(KEY),
				destinations: () => destinations,
				fetch: async (_url, init) => {
					sent.push(JSON.parse(String(init.body)).event);
					return new Response("{}", { status: 200 });
				},
				now: () => clock,
				wait: async () => undefined,
				random: () => 0,
			});
		};
		const totals = () =>
			Object.fromEntries(
				object.state
					.metrics(fn.id, { breakdownBy: "name" })
					.map((row) => [row.breakdown, row.count]),
			);
		return {
			fn,
			object,
			sent,
			run,
			totals,
			messagesFor,
			reserved: () => reserved,
			tick: (ms: number) => {
				clock += ms;
			},
		};
	}

	it("drops what is past its day's limit, logging and counting each `rate_limited`", async () => {
		const { fn, object, sent, run, totals, messagesFor } = await setup({ per_day: 2 });
		const messages = messagesFor([event("e1"), event("e2"), event("e3")]);
		await run(messages);
		expect(sent).toEqual(
			messages
				.slice(0, 2)
				.map((message) => message.kind === "invocation" && message.globals?.event.uuid),
		);
		expect(totals()).toEqual({ triggered: 2, fetch: 2, succeeded: 2, rate_limited: 1 });
		const [line] = object.state.logs(fn.id, { limit: 10, after: 0, levels: ["WARN"] });
		const third = messages[2];
		expect(line).toMatchObject({
			level: "WARN",
			instance_id: third?.kind === "invocation" ? third.id : "",
			message: `Invocation dropped by the function's delivery limit (2 a day) for [Subject:ada] on [Event:${third?.kind === "invocation" ? third.globals?.event.uuid : ""}]`,
		});
		expect(
			object.state
				.metrics(fn.id, { breakdownBy: "kind" })
				.find((row) => row.breakdown === "failure")?.count,
		).toBe(1);
	});

	it("holds each subject to its own, and lets another through", async () => {
		const { sent, run, totals, messagesFor } = await setup({
			per_subject: { count: 1, period_hours: 24 },
		});
		await run(messagesFor([event("e1", "ada"), event("e2", "ada"), event("e3", "bo")]));
		expect(sent).toHaveLength(2);
		expect(totals()).toEqual({ triggered: 2, fetch: 2, succeeded: 2, rate_limited: 1 });
	});

	it("runs an invocation the queue delivers again without counting it again", async () => {
		const { sent, run, totals, messagesFor, tick } = await setup({ per_day: 2 });
		const [first] = messagesFor([event("e1")]);
		await run([first as DestinationMessage]);
		tick(60_000);
		// Delivered again, beside a new one: both run, and the day has had two.
		const [second] = messagesFor([event("e2")]);
		await run([first as DestinationMessage, second as DestinationMessage]);
		expect(sent).toHaveLength(3);
		tick(60_000);
		await run(messagesFor([event("e3")]));
		expect(sent).toHaveLength(3);
		expect(totals()).toMatchObject({ triggered: 3, rate_limited: 1 });
	});

	it("counts only what masking let through, and asks nothing of a function without limits", async () => {
		const masked = await setup(
			{ per_day: 1 },
			{ ttl: 60, threshold: null, hash: "{event.distinct_id}" },
		);
		await masked.run(masked.messagesFor([event("e1"), event("e2"), event("e3", "bo")]));
		// Two masked by person; of the two left, one is past the day's limit.
		expect(masked.totals()).toEqual({
			masked: 1,
			triggered: 1,
			fetch: 1,
			succeeded: 1,
			rate_limited: 1,
		});

		const free = await setup(null);
		await free.run(free.messagesFor([event("e1"), event("e2")]));
		expect(free.sent).toHaveLength(2);
		expect(free.reserved()).toBe(0);
	});
});
