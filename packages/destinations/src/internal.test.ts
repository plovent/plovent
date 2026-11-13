/**
 * Internal events (`internal.ts`), held to PostHog's tests of its internal
 * events consumer (`nodejs/src/cdp/consumers/cdp-internal-events-consumer.test.ts`
 * at `6e7cc9f`): the globals an internal event becomes, and which functions
 * it invokes — only running internal destinations whose filters are
 * internal events', naming it, their compiled filters passing; and to
 * PostHog's tests of an alert's destinations
 * (`products/alerts/backend/test/test_destinations.py`): those that hear an
 * alert, and how a receipt names one, a URL kept only as its host. Each test
 * is named after PostHog's, a parameterized one's rows after their names.
 *
 * PostHog's consumer reads a Kafka topic and queues each team's
 * invocations; here an internal event is emitted to a project's functions
 * and its invocations queued for the destinations' consumer, which runs them
 * as it runs any function, so a function the watcher disabled is dropped
 * there. Its fixtures write a function straight to the database
 * (`insertHogFunction`), as `inserted` writes one here.
 *
 * Left out: parsing Kafka's messages and its retries, and team filtering,
 * which a project's own object has no use for; the hog flows (workflows) the
 * same consumer starts, which Plovent does not have; of `test_destinations.py`,
 * the alert API's Slack destinations — their groups, duplicates and grouped
 * deletes (`TestAlertDestinationGroupKey`, `TestGroupAlertDestinationRows`,
 * `TestRaiseIfAlertAlreadyHasTheseDestinationConfigs`,
 * `TestSoftDeleteAlertDestinations`), which the API's tests of an alert's
 * destinations hold through its routes;
 * Kafka's delivery (`TestAlertInternalEventDelivery`,
 * `TestProduceAlertInternalEvent`, `TestFlushAlertInternalEvents`); and the
 * receipts' JSON (`TestSerializeDeliveries`), which an alert's check writes.
 * An insight alert's destinations are internal destinations on
 * `$insight_alert_firing`, as here.
 */

import { secretBox } from "@plovent/secrets";
import { describe, expect, it } from "vitest";
import { consume, type QueuedMessage } from "./consumer.ts";
import type { DestinationMessage } from "./dispatch.ts";
import { HOG_EXAMPLES, HOG_FILTERS_EXAMPLES, HOG_INPUTS_EXAMPLES } from "./examples.fixture.ts";
import type { FilterContext } from "./filters.ts";
import { saveHogFunction, type StoredHogFunction } from "./hogfunction.ts";
import {
	activeAlertDestinations,
	alertDestinations,
	ERROR_TRACKING_ISSUE_CREATED,
	ERROR_TRACKING_ISSUE_REOPENED,
	ERROR_TRACKING_ISSUE_SPIKING,
	INSIGHT_ALERT_FIRING,
	type InternalEvent,
	internalEventGlobals,
	internalEvents,
	matchInternalEvent,
	redactUrlsInName,
	urlHostname,
} from "./internal.ts";
import { SqlDestinations } from "./object.ts";
import { nodeSql } from "./sql.fixture.ts";
import { templateById } from "./templates/index.ts";
import { WatcherState } from "./watcher.ts";

const NOW = Date.UTC(2026, 9, 2, 12);
const KEY = btoa(String.fromCharCode(...Array.from({ length: 32 }, (_, i) => i)));
const SITE_URL = "http://localhost:8000";

let ids = 0;

/** A function written straight to the store, PostHog's `insertHogFunction`: an internal destination unless it says. */
function inserted(fields: Record<string, unknown>): StoredHogFunction {
	return {
		id: `0199a3c1-0000-7000-8000-${String(++ids).padStart(12, "0")}`,
		type: "internal_destination",
		name: null,
		description: "",
		created_at: NOW,
		created_by: null,
		updated_at: NOW,
		enabled: true,
		deleted: false,
		hog: "",
		bytecode: null,
		inputs_schema: [],
		inputs: {},
		encrypted_inputs: null,
		filters: {},
		mappings: null,
		masking: null,
		icon_url: null,
		template_id: null,
		execution_order: null,
		version: 1,
		...fields,
	} as StoredHogFunction;
}

/** PostHog's `internalEventFilters`: the event, as an internal destination's filters name it, compiled. */
const internalEventFilters = (event = "$pageview") => ({
	source: "internal-events",
	events: [{ id: event, type: "events" }],
	bytecode: ["_H", 1, 32, event, 32, "event", 1, 1, 11],
});

/** PostHog's `createInternalEvent`: a `$pageview` of `distinct_id`, now. */
const internalEvent = (fields: Partial<InternalEvent> = {}): InternalEvent => ({
	event: "$pageview",
	distinct_id: "distinct_id",
	properties: {},
	timestamp: new Date(NOW).toISOString(),
	uuid: "b6da2f33-ba54-4550-9773-50d3278ad61f",
	...fields,
});

const CONTEXT = { name: "TEST PROJECT", siteUrl: SITE_URL, now: NOW, uuid: () => "inv" };

/** What an event invokes of these functions, by id. */
const invoked = (functions: StoredHogFunction[], event = internalEvent()) =>
	matchInternalEvent("1", event, functions, CONTEXT).invocations.map(
		(invocation) => invocation.function_id,
	);

/** The project's internal events, sending into a list, or failing. */
function emitter(functions: StoredHogFunction[], options: { failing?: boolean } = {}) {
	const sent: DestinationMessage[][] = [];
	let n = 0;
	const events = internalEvents({
		functions: async () => functions,
		send: async (messages) => {
			if (options.failing) throw new Error("queue unavailable");
			sent.push(messages);
		},
		project: () => ({ name: "TEST PROJECT", siteUrl: SITE_URL }),
		now: () => NOW,
		uuid: () => `0199a3c1-0000-7000-8000-${String(++n).padStart(12, "0")}`,
	});
	return { events, sent };
}

/** A queue's batch of these messages, as a consumer is handed it. */
const batchOf = (messages: DestinationMessage[]): QueuedMessage[] =>
	messages.map((body) => ({ body: structuredClone(body), ack: () => {}, retry: () => {} }));

describe("CDP Internal Events Consumer", () => {
	describe("_parseKafkaBatch", () => {
		it("should parse a valid message with an existing team and hog function ", () => {
			const event = internalEvent({
				timestamp: "2024-12-18T15:06:23.545Z",
				uuid: "b6da2f33-ba54-4550-9773-50d3278ad61f",
			});
			expect(
				internalEventGlobals(
					{ id: "1", name: "TEST PROJECT", siteUrl: SITE_URL },
					event,
					NOW,
					() => "unused",
				),
			).toEqual({
				event: {
					distinct_id: "distinct_id",
					elements_chain: "",
					event: "$pageview",
					captured_at: null,
					properties: {},
					timestamp: "2024-12-18T15:06:23.545Z",
					url: "",
					uuid: "b6da2f33-ba54-4550-9773-50d3278ad61f",
				},
				person: undefined,
				project: { id: "1", name: "TEST PROJECT", url: `${SITE_URL}/project/1` },
			});
		});
	});

	describe("processBatch", () => {
		it("should build invocations from internal events and queue them", async () => {
			const fn = inserted({
				...HOG_EXAMPLES.simple_fetch,
				...HOG_INPUTS_EXAMPLES.simple_fetch,
				type: "internal_destination",
				filters: internalEventFilters(),
			});
			const { events, sent } = emitter([fn]);

			const targets = await events.emit("1", internalEvent());

			const invocations = sent.flat().filter((message) => message.kind === "invocation");
			expect(invocations).toHaveLength(1);
			expect(invocations[0]?.function_id).toBe(fn.id);
			expect(targets.map((target) => target.id)).toEqual([fn.id]);
		});

		it("should return empty when given no events", async () => {
			// Here an event is emitted one at a time: one that nothing hears queues nothing.
			const { events, sent } = emitter([]);

			expect(await events.emit("1", internalEvent())).toEqual([]);
			expect(sent).toEqual([]);
		});

		it("should filter out functions that are disabled", async () => {
			// The watcher's state is the consumer's to read, as the queue's runs are.
			const fn = inserted({
				...HOG_EXAMPLES.simple_fetch,
				...HOG_INPUTS_EXAMPLES.simple_fetch,
				type: "internal_destination",
				filters: internalEventFilters(),
			});
			const { events, sent } = emitter([fn]);
			await events.emit("1", internalEvent());
			const object = new SqlDestinations(nodeSql(), () => NOW);
			object.state.setStatus(fn.id, WatcherState.forcefully_disabled);
			const fetched: string[] = [];

			await consume(batchOf(sent.flat()), {
				functions: async () => [fn],
				box: await secretBox(KEY),
				destinations: () => object,
				fetch: async (url) => {
					fetched.push(url);
					return new Response("{}", { status: 200 });
				},
				now: () => NOW,
			});

			expect(fetched).toEqual([]);
			const totals = Object.fromEntries(
				object.state
					.metrics(fn.id, { breakdownBy: "name" })
					.map((row) => [row.breakdown, row.count]),
			);
			expect(totals).toEqual({ disabled_permanently: 1 });
		});

		it("should only load internal_destination hog functions (filters out destination type)", () => {
			// Insert a `destination` type function for the same team
			const destination = inserted({
				...HOG_EXAMPLES.simple_fetch,
				...HOG_INPUTS_EXAMPLES.simple_fetch,
				filters: internalEventFilters(),
				type: "destination",
			});
			// Insert an internal_destination function — should be the only one picked up
			const internalFn = inserted({
				...HOG_EXAMPLES.simple_fetch,
				...HOG_INPUTS_EXAMPLES.simple_fetch,
				type: "internal_destination",
				filters: internalEventFilters(),
			});

			expect(invoked([destination, internalFn])).toEqual([internalFn.id]);
		});

		it("does not invoke legacy destinations", () => {
			const fn = inserted({
				...HOG_EXAMPLES.simple_fetch,
				...HOG_INPUTS_EXAMPLES.simple_fetch,
				type: "internal_destination",
				filters: {
					...HOG_FILTERS_EXAMPLES.no_filters.filters,
					events: [{ id: "$pageview", type: "events" }],
				},
			});

			expect(invoked([fn])).not.toContain(fn.id);
		});

		it("invokes canonical destinations with a matching explicit event filter", () => {
			const fn = inserted({
				...HOG_EXAMPLES.simple_fetch,
				...HOG_INPUTS_EXAMPLES.simple_fetch,
				type: "internal_destination",
				filters: internalEventFilters("$billing_alert_firing"),
			});

			expect(invoked([fn], internalEvent({ event: "$billing_alert_firing" }))).toEqual([fn.id]);
		});

		it.each([
			["no events", { source: "internal-events" }],
			["an empty event id", { source: "internal-events", events: [{ id: "", type: "events" }] }],
			[
				"only a different event",
				{ source: "internal-events", events: [{ id: "$another_internal_event", type: "events" }] },
			],
			[
				"an action filter",
				{
					source: "internal-events",
					events: [{ id: "$internal_event", type: "events" }],
					actions: [{ id: "1", type: "actions" }],
				},
			],
			[
				"a data warehouse filter",
				{
					source: "internal-events",
					events: [{ id: "$internal_event", type: "events" }],
					data_warehouse: [{ table_name: "events" }],
				},
			],
		])("does not invoke canonical destinations with %s", (_name, filters) => {
			const fn = inserted({
				...HOG_EXAMPLES.simple_fetch,
				...HOG_INPUTS_EXAMPLES.simple_fetch,
				type: "internal_destination",
				filters,
			});

			expect(invoked([fn])).toEqual([]);
		});
	});
});

/** An alert's destination as PostHog's tests make one: on its firing event, filtered to it. */
function alertDestination(
	fields: { template_id: string; alert_id: string; event_id?: string; name?: string } & Record<
		string,
		unknown
	>,
): StoredHogFunction {
	const { alert_id, event_id = INSIGHT_ALERT_FIRING, name = "Test destination", ...rest } = fields;
	return inserted({
		name,
		hog: "return event",
		filters: {
			source: "internal-events",
			events: [{ id: event_id, type: "events" }],
			properties: [{ key: "alert_id", value: alert_id }],
		},
		...rest,
	});
}

describe("TestListActiveAlertDestinations", () => {
	it("test_list_active_alert_destinations_returns_name_and_type", () => {
		const functions = [
			alertDestination({
				template_id: "template-slack",
				alert_id: "alert-1",
				name: "Alerts — Signups (firing) → Slack #eng-alerts",
			}),
			alertDestination({
				template_id: "template-slack",
				alert_id: "alert-1",
				name: "Alerts — Signups (firing) → Slack #alerts",
			}),
			alertDestination({ template_id: "template-webhook", alert_id: "alert-2" }),
			alertDestination({
				template_id: "template-slack",
				alert_id: "alert-1",
				name: "Disabled",
				enabled: false,
			}),
			alertDestination({
				template_id: "template-slack",
				alert_id: "alert-1",
				name: "Deleted",
				deleted: true,
			}),
		];

		const destinations = activeAlertDestinations(functions, "alert-1");
		const namesAndTypes = destinations.map((d) => [d.name, d.destination_type]);

		expect(namesAndTypes).toContainEqual(["Slack #eng-alerts", "slack"]);
		expect(namesAndTypes).toContainEqual(["Slack #alerts", "slack"]);
		expect(destinations.every((d) => typeof d.id === "string")).toBe(true);
		expect(destinations).toHaveLength(2);
	});

	it.each([
		[
			"alert_name_contains_separator",
			"Alerts — A → B (firing) → Slack #eng-alerts",
			"Slack #eng-alerts",
		],
		["renamed_destination_has_no_separator", "My renamed destination", "My renamed destination"],
		[
			"name_clipped_before_separator",
			"Alerts — a very long alert name…",
			"Alerts — a very long alert name…",
		],
	])("test_destination_name_reduces_to_its_trailing_segment_%s", (_name, name, expected) => {
		const functions = [
			alertDestination({ template_id: "template-slack", alert_id: "alert-1", name }),
		];

		expect(activeAlertDestinations(functions, "alert-1").map((d) => d.name)).toEqual([expected]);
	});

	it.each([
		[
			"userinfo_credentials_are_dropped",
			"https://user:s3cret@hooks.example.com/hook",
			"hooks.example.com",
		],
		[
			"uppercase_scheme_is_matched",
			"HTTPS://hooks.example.com/services/secret",
			"hooks.example.com",
		],
		["non_http_scheme_is_matched", "ftp://hooks.example.com/secret", "hooks.example.com"],
		["port_is_dropped", "https://hooks.example.com:8443/secret", "hooks.example.com"],
	])("test_receipt_names_keep_only_the_url_host_%s", (_name, url, expectedHost) => {
		const functions = [
			alertDestination({
				template_id: "template-webhook",
				alert_id: "alert-1",
				name: `Alerts — X (firing) → Webhook ${url}`,
			}),
		];

		expect(activeAlertDestinations(functions, "alert-1").map((d) => d.name)).toEqual([
			`Webhook ${expectedHost}`,
		]);
	});

	it("test_list_active_alert_destinations_strips_webhook_urls_to_host", () => {
		// Webhook names embed the full URL, whose path is the channel credential —
		// receipts surface in the API and tooltip, so only the host may survive.
		const functions = [
			alertDestination({
				template_id: "template-webhook",
				alert_id: "alert-1",
				name: "Alerts — Signups (firing) → Webhook https://discord.com/api/webhooks/123/secret-token",
			}),
		];

		expect(activeAlertDestinations(functions, "alert-1").map((d) => d.name)).toEqual([
			"Webhook discord.com",
		]);
	});
});

describe("TestRedactUrlsInName", () => {
	it.each([
		// A scheme glued to a word character used to skip the match entirely, leaving the
		// credential path in a name any read surface then showed.
		[
			"scheme_glued_to_a_word_character",
			"hook_https://hooks.example.com/p/s3cr3t",
			"hook_hooks.example.com",
		],
		[
			"punctuation_after_the_url_survives",
			"Docs (https://example.com/p/s3cr3t)",
			"Docs (example.com)",
		],
		[
			"every_url_in_the_name_is_redacted",
			"a https://one.example.com/s, b https://two.example.com/s",
			"a one.example.com, b two.example.com",
		],
		// An apostrophe and a double quote are legal in a URL query, and stopping at one used
		// to leave the rest of the credential in the name.
		[
			"a_quote_inside_the_url_does_not_end_it",
			"Errors https://hooks.example.com/hook?token='s3cr3t fires",
			"Errors hooks.example.com fires",
		],
		[
			"a_url_written_inside_quotes_keeps_them",
			'named "https://example.com/p/s3cr3t" here',
			'named "example.com" here',
		],
	])("test_redacts_a_url_to_its_host_%s", (_name, name, expected) => {
		expect(redactUrlsInName(name)).toBe(expected);
	});
});

// ---------------------------------------------------------------------------
// Plovent's own: emitting, end to end, and what deleting an alert reaches.

const CONTEXT_FILTERS: FilterContext = { actions: new Map() };

/** An internal destination saved as the API saves one. */
async function saved(body: Record<string, unknown>): Promise<StoredHogFunction> {
	const kept = saveHogFunction(
		{ type: "internal_destination", enabled: true, ...body },
		{
			current: null,
			filters: CONTEXT_FILTERS,
			template: () => undefined,
			newId: () => `0199a3c1-0000-7000-8000-${String(++ids).padStart(12, "0")}`,
			by: "test",
			now: NOW,
		},
	);
	return { ...kept.fn, encrypted_inputs: null };
}

describe("emitting an internal event", () => {
	it("defaults the distinct id to the project's and the time to now", () => {
		const globals = internalEventGlobals(
			{ id: "p", name: "p", siteUrl: SITE_URL },
			{ event: INSIGHT_ALERT_FIRING, properties: { alert_id: "a" } },
			NOW,
			() => "0199a3c1-0000-7000-8000-000000000001",
		);
		expect(globals.event).toMatchObject({
			distinct_id: "team_p",
			timestamp: new Date(NOW).toISOString(),
			uuid: "0199a3c1-0000-7000-8000-000000000001",
		});
		expect(globals.person).toBeUndefined();
	});

	it("runs only the destinations its filters' properties pass, and answers a target for each", async () => {
		const mine = await saved({
			name: "Signups → Webhook https://hooks.example.com/secret",
			template_id: null,
			hog: "return event",
			filters: {
				events: [{ id: INSIGHT_ALERT_FIRING, type: "events" }],
				properties: [{ key: "alert_id", value: "alert-1", operator: "exact", type: "event" }],
			},
		});
		const theirs = await saved({
			hog: "return event",
			filters: {
				events: [{ id: INSIGHT_ALERT_FIRING, type: "events" }],
				properties: [{ key: "alert_id", value: "alert-2", operator: "exact", type: "event" }],
			},
		});
		expect(mine.filters.source).toBe("internal-events");
		const { events, sent } = emitter([mine, theirs]);

		const targets = await events.emit("p", {
			event: INSIGHT_ALERT_FIRING,
			properties: { alert_id: "alert-1" },
		});

		expect(targets).toEqual([
			{ id: mine.id, name: "Webhook hooks.example.com", destination_type: null },
		]);
		const messages = sent.flat();
		expect(messages.filter((message) => message.kind === "invocation")).toHaveLength(1);
		// What the other's filters counted goes too.
		expect(messages.find((message) => message.kind === "outcome")).toMatchObject({
			metrics: [{ functionId: theirs.id, kind: "other", name: "filtered", count: 1 }],
		});
	});

	it("throws when the queue refuses, so a check's notification is tried again", async () => {
		const fn = await saved({
			hog: "return event",
			filters: { events: [{ id: INSIGHT_ALERT_FIRING, type: "events" }] },
		});
		const { events } = emitter([fn], { failing: true });

		await expect(events.emit("p", { event: INSIGHT_ALERT_FIRING, properties: {} })).rejects.toThrow(
			"queue unavailable",
		);
	});

	it("puts an invocation too big for a message in R2, and answers no target for one it cannot", async () => {
		const fn = await saved({
			hog: "return event",
			filters: { events: [{ id: INSIGHT_ALERT_FIRING, type: "events" }] },
		});
		const big = { event: INSIGHT_ALERT_FIRING, properties: { breaches: "x".repeat(200_000) } };
		const spilled = new Map<string, string>();
		const sent: DestinationMessage[][] = [];
		const deps = {
			functions: async () => [fn],
			send: async (messages: DestinationMessage[]) => void sent.push(messages),
			project: () => ({ name: "p", siteUrl: SITE_URL }),
			now: () => NOW,
		};

		const kept = await internalEvents({
			...deps,
			spill: async (key, body) => void spilled.set(key, body),
		}).emit("p", big);
		expect(kept.map((target) => target.id)).toEqual([fn.id]);
		expect(spilled.size).toBe(1);
		expect(sent.flat()[0]).toMatchObject({ kind: "invocation", spilled: [...spilled.keys()][0] });

		sent.length = 0;
		expect(await internalEvents(deps).emit("p", big)).toEqual([]);
		expect(sent.flat()).toMatchObject([
			{ kind: "outcome", metrics: [{ functionId: fn.id, kind: "failure", name: "failed" }] },
		]);
	});

	it("told once, makes the same invocations however often an event is handed on", async () => {
		const fn = await saved({
			name: "Signups: Webhook hooks.example.com",
			hog: "fetch(inputs.url, {'method': 'POST', 'body': {'alert': event.properties.alert_name}})",
			inputs_schema: [{ key: "url", type: "string", label: "URL", required: true }],
			inputs: { url: { value: "https://hooks.example.com/alerts" } },
			filters: { events: [{ id: INSIGHT_ALERT_FIRING, type: "events" }] },
		});
		const { events, sent } = emitter([fn]);
		const notice = {
			event: INSIGHT_ALERT_FIRING,
			uuid: "0199a3c1-1111-7000-8000-000000000001",
			properties: { alert_name: "Signups" },
		};
		await events.emit("p", notice, { once: true });
		await events.emit("p", notice, { once: true });
		const invocations = sent.flat().filter((message) => message.kind === "invocation");
		expect(invocations).toMatchObject([
			{ id: `${notice.uuid}:${fn.id}`, function_id: fn.id, once: true },
			{ id: `${notice.uuid}:${fn.id}`, function_id: fn.id, once: true },
		]);
		// Not told so, or with nothing to name it by, each has an id of its own.
		await events.emit("p", notice);
		await events.emit("p", { event: notice.event, properties: notice.properties }, { once: true });
		const plain = sent
			.flat()
			.filter((message) => message.kind === "invocation")
			.slice(2);
		expect(plain.map((message) => "once" in message)).toEqual([false, false]);
		expect(new Set(plain.map((message) => message.id)).size).toBe(2);

		// And the consumer runs the two that are one once.
		const fetched: string[] = [];
		const object = new SqlDestinations(nodeSql(), () => NOW);
		const deps = {
			functions: async () => [fn],
			box: await secretBox(KEY),
			destinations: () => object,
			fetch: async (url: string) => {
				fetched.push(url);
				return new Response("{}", { status: 200 });
			},
			now: () => NOW,
		};
		await consume(batchOf([invocations[0] as DestinationMessage]), deps);
		await consume(batchOf([invocations[1] as DestinationMessage]), deps);
		expect(fetched).toEqual(["https://hooks.example.com/alerts"]);
	});

	it("is run by the consumer as any function is: a webhook sent the alert's breaches", async () => {
		const fn = await saved({
			name: "Signups: Webhook hooks.example.com",
			hog: "fetch(inputs.url, {'method': 'POST', 'body': {'alert': event.properties.alert_name, 'breaches': event.properties.breaches, 'project': project.name}})",
			inputs_schema: [{ key: "url", type: "string", label: "URL", required: true }],
			inputs: { url: { value: "https://hooks.example.com/alerts" } },
			filters: {
				events: [{ id: INSIGHT_ALERT_FIRING, type: "events" }],
				properties: [{ key: "alert_id", value: "alert-1", operator: "exact", type: "event" }],
			},
		});
		const { events, sent } = emitter([fn]);
		await events.emit("p", {
			event: INSIGHT_ALERT_FIRING,
			properties: { alert_id: "alert-1", alert_name: "Signups", breaches: "Too few" },
		});
		const object = new SqlDestinations(nodeSql(), () => NOW);
		const fetched: { url: string; body: unknown }[] = [];

		await consume(batchOf(sent.flat()), {
			functions: async () => [fn],
			box: await secretBox(KEY),
			destinations: () => object,
			fetch: async (url, init) => {
				fetched.push({ url, body: JSON.parse(String(init?.body)) });
				return new Response("{}", { status: 200 });
			},
			now: () => NOW,
		});

		expect(fetched).toEqual([
			{
				url: "https://hooks.example.com/alerts",
				body: { alert: "Signups", breaches: "Too few", project: "TEST PROJECT" },
			},
		]);
		const totals = Object.fromEntries(
			object.state.metrics(fn.id, { breakdownBy: "name" }).map((row) => [row.breakdown, row.count]),
		);
		expect(totals).toMatchObject({ triggered: 1, succeeded: 1 });
	});
});

describe("error tracking's internal events (PostHog `5593f28637`)", () => {
	it("may be named by an internal destination: an issue made, reopened or spiking", async () => {
		for (const event of [
			ERROR_TRACKING_ISSUE_CREATED,
			ERROR_TRACKING_ISSUE_REOPENED,
			ERROR_TRACKING_ISSUE_SPIKING,
		]) {
			const fn = await saved({
				hog: "return event",
				filters: { events: [{ id: event, type: "events" }] },
			});
			expect(fn.filters.source).toBe("internal-events");
		}
	});

	it("spread the exception's properties under the event's own, as `convertInternalEventToHogFunctionInvocationGlobals`'s KLUDGE does", () => {
		const globals = internalEventGlobals(
			{ id: "p", name: "p", siteUrl: SITE_URL },
			{
				event: ERROR_TRACKING_ISSUE_CREATED,
				distinct_id: "issue-1",
				properties: {
					name: "TypeError",
					status: "active",
					exception_props: {
						$exception_types: ["TypeError"],
						status: "theirs",
						$browser: "Chrome",
					},
				},
			},
			NOW,
			() => "u",
		);
		expect(globals.event.properties).toEqual({
			$exception_types: ["TypeError"],
			$browser: "Chrome",
			name: "TypeError",
			status: "active",
		});
		// Only error tracking's: another event's `exception_props` stays as it is.
		const other = internalEventGlobals(
			{ id: "p", name: "p", siteUrl: SITE_URL },
			{ event: INSIGHT_ALERT_FIRING, properties: { exception_props: { a: 1 } } },
			NOW,
			() => "u",
		);
		expect(other.event.properties).toEqual({ exception_props: { a: 1 } });
	});

	it("reach the destinations whose filters the exception's properties pass", async () => {
		const typeErrors = await saved({
			hog: "return event",
			filters: {
				events: [{ id: ERROR_TRACKING_ISSUE_CREATED, type: "events" }],
				properties: [
					{ key: "$exception_types", value: "TypeError", operator: "icontains", type: "event" },
				],
			},
		});
		const { events, sent } = emitter([typeErrors]);
		const exception = (type: string) => ({
			event: ERROR_TRACKING_ISSUE_CREATED,
			distinct_id: "issue-1",
			properties: { name: type, exception_props: { $exception_types: [type] } },
		});
		expect(await events.emit("p", exception("TypeError"))).toHaveLength(1);
		expect(await events.emit("p", exception("RangeError"))).toEqual([]);
		const invocation = sent.flat().find((message) => message.kind === "invocation");
		expect(invocation).toBeDefined();
	});

	it("reach a plain webhook as they happen, as a coding agent would be told: PostHog's `template-webhook`", async () => {
		const kept = saveHogFunction(
			{
				type: "internal_destination",
				enabled: true,
				template_id: "template-webhook",
				inputs: {
					url: { value: "https://agent.example.com/hooks/issues" },
					method: { value: "POST" },
					headers: { value: { "Content-Type": "application/json" } },
					body: {
						value: {
							event: "{event.event}",
							issue: "{event.distinct_id}",
							name: "{event.properties.name}",
							ray_id: "{event.properties.$cf_ray}",
							session_id: "{event.properties.$session_id}",
						},
					},
				},
				filters: {
					events: [
						{ id: ERROR_TRACKING_ISSUE_CREATED, type: "events" },
						{ id: ERROR_TRACKING_ISSUE_REOPENED, type: "events" },
						{ id: ERROR_TRACKING_ISSUE_SPIKING, type: "events" },
					],
				},
			},
			{
				current: null,
				filters: CONTEXT_FILTERS,
				template: templateById,
				newId: () => `0199a3c1-0000-7000-8000-${String(++ids).padStart(12, "0")}`,
				by: "test",
				now: NOW,
			},
		);
		const fn: StoredHogFunction = { ...kept.fn, encrypted_inputs: null };
		const { events, sent } = emitter([fn]);
		await events.emit("p", {
			event: ERROR_TRACKING_ISSUE_REOPENED,
			distinct_id: "issue-1",
			properties: {
				name: "TypeError",
				status: "Active",
				exception_props: { $cf_ray: "8f2a3b4c5d6e7f80-AMS", $session_id: "session-1" },
			},
		});
		const object = new SqlDestinations(nodeSql(), () => NOW);
		const fetched: { url: string; method: unknown; body: unknown }[] = [];
		await consume(batchOf(sent.flat()), {
			functions: async () => [fn],
			box: await secretBox(KEY),
			destinations: () => object,
			fetch: async (url, init) => {
				fetched.push({ url, method: init?.method, body: JSON.parse(String(init?.body)) });
				return new Response("{}", { status: 200 });
			},
			now: () => NOW,
		});
		expect(fetched).toEqual([
			{
				url: "https://agent.example.com/hooks/issues",
				method: "POST",
				body: {
					event: ERROR_TRACKING_ISSUE_REOPENED,
					issue: "issue-1",
					name: "TypeError",
					ray_id: "8f2a3b4c5d6e7f80-AMS",
					session_id: "session-1",
				},
			},
		]);
	});
});

describe("an alert's destinations", () => {
	it("are its internal destinations, on or off, not deleted: what deleting the alert reaches", () => {
		const on = alertDestination({ template_id: "template-webhook", alert_id: "alert-1" });
		const off = alertDestination({
			template_id: "template-webhook",
			alert_id: "alert-1",
			enabled: false,
		});
		const otherEvent = alertDestination({
			template_id: "template-webhook",
			alert_id: "alert-1",
			event_id: "$insight_alert_errored",
		});
		const deleted = alertDestination({
			template_id: "template-webhook",
			alert_id: "alert-1",
			deleted: true,
		});
		const otherAlert = alertDestination({ template_id: "template-webhook", alert_id: "alert-2" });
		const notInternal = alertDestination({
			template_id: "template-webhook",
			alert_id: "alert-1",
			type: "destination",
		});

		expect(
			alertDestinations([on, off, otherEvent, deleted, otherAlert, notInternal], "alert-1"),
		).toEqual([on, off, otherEvent]);
		// Those that hear it fire: on, and naming the firing event.
		expect(
			activeAlertDestinations([on, off, otherEvent], "alert-1").map((target) => target.id),
		).toEqual([on.id]);
		expect(
			activeAlertDestinations([on, off, otherEvent], "alert-1", ["$insight_alert_errored"]).map(
				(target) => target.id,
			),
		).toEqual([otherEvent.id]);
	});
});

describe("a URL's host, as Python's `urlsplit` reads it", () => {
	it.each([
		["https://[2001:DB8::1]:8443/hook", "2001:db8::1"],
		["https://[fe80::1%Zone]/hook", "fe80::1%Zone"],
		["https://[not-an-address]/hook", "destination"],
		["https://[2001:db8::1/hook", "destination"],
		["https:/hooks.example.com/hook", "destination"],
		["https://user@/hook", "destination"],
	])("%s is %s", (url, host) => {
		expect(urlHostname(url)).toBe(host);
	});
});
