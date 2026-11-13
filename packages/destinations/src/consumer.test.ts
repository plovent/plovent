/**
 * Ingest's matching (`dispatch.ts`) and the queue's consumer
 * (`consumer.ts`), end to end over a destinations object on `node:sqlite`:
 * what PostHog's invocation pipeline and CDP worker do with an event, from
 * its filters to its fetch, its logs and its metrics.
 */

import type { Event } from "@plovent/schema";
import { describe, expect, it, vi } from "vitest";
import { type QueuedMessage, consume, retryDelaySeconds, testInvocation } from "./consumer.ts";
import {
	type DestinationMessage,
	type InvocationMessage,
	destinationDispatcher,
	matchEvents,
} from "./dispatch.ts";
import type { FilterContext } from "./filters.ts";
import { saveHogFunction, type StoredHogFunction } from "./hogfunction.ts";
import { MAX_LOG_LENGTH } from "./logs.ts";
import { SqlDestinations } from "./object.ts";
import { type SecretBox, secretBox } from "@plovent/secrets";
import { nodeSql } from "./sql.fixture.ts";
import { WatcherState } from "./watcher.ts";

const NOW = Date.UTC(2026, 9, 2, 12);
const KEY = btoa(String.fromCharCode(...Array.from({ length: 32 }, (_, i) => i)));
const CONTEXT: FilterContext = { actions: new Map() };

function event(overrides: Partial<Event> = {}): Event {
	return {
		event_id: "0199a3c1-0000-7000-8000-000000000001",
		project_id: "p",
		event: "$pageview",
		timestamp: NOW - 1000,
		ingested_at: NOW,
		distinct_id: "ada",
		person_id: "0199a3c1-0000-7000-8000-0000000000aa",
		person_key: "abc",
		session_id: null,
		window_id: null,
		properties: JSON.stringify({ plan: "pro" }),
		person_properties: JSON.stringify({ email: "ada@example.com" }),
		person_created_at: null,
		person_mode: "full",
		groups: "{}",
		elements_chain: null,
		lib: null,
		lib_version: null,
		url: "https://example.com/pricing",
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
		...overrides,
	} as Event;
}

let ids = 0;
async function destination(body: Record<string, unknown>): Promise<StoredHogFunction> {
	const saved = saveHogFunction(
		{ type: "destination", enabled: true, ...body },
		{
			current: null,
			filters: CONTEXT,
			template: () => undefined,
			newId: () => `fn-${++ids}`,
			by: "test",
			now: NOW,
		},
	);
	const box = await secretBox(KEY);
	return {
		...saved.fn,
		encrypted_inputs:
			Object.keys(saved.secrets).length > 0 ? await box.seal(saved.secrets, saved.fn.id) : null,
	};
}

const WEBHOOK = {
	hog: "let res := fetch(inputs.url, {'method': 'POST', 'body': {'event': event.event, 'email': person.properties.email}, 'headers': {'Authorization': f'Bearer {inputs.token}'}}); print(res.status)",
	inputs_schema: [
		{ key: "url", type: "string", label: "URL", required: true },
		{ key: "token", type: "string", label: "Token", secret: true },
	],
	inputs: { url: { value: "https://hooks.example.com/{event.event}" }, token: { value: "s3cret" } },
};

function queued(messages: DestinationMessage[], attempts = 1) {
	const acked: number[] = [];
	const retried: number[] = [];
	/** The wait each retry asked for, in seconds. */
	const delays: Array<number | undefined> = [];
	const batch: QueuedMessage[] = messages.map((body, index) => ({
		body: structuredClone(body),
		attempts,
		ack: () => acked.push(index),
		retry: (options) => {
			retried.push(index);
			delays.push(options?.delaySeconds);
		},
	}));
	return { batch, acked, retried, delays };
}

describe("matching events at ingest", () => {
	it("queues an invocation for each function whose filters pass, and counts the rest as filtered", async () => {
		const pageviews = await destination({
			...WEBHOOK,
			filters: { events: [{ id: "$pageview", type: "events" }] },
		});
		const signups = await destination({
			...WEBHOOK,
			filters: { events: [{ id: "signed_up", type: "events" }] },
		});
		const matched = matchEvents(
			"p",
			[event(), event({ event: "signed_up" })],
			[pageviews, signups],
			{
				name: "Project",
				siteUrl: "https://plovent.example",
				groupTypes: {},
				now: NOW,
				uuid: () => "inv",
			},
		);
		expect(
			matched.invocations.map((invocation) => [
				invocation.function_id,
				invocation.globals?.event.event,
			]),
		).toEqual([
			[pageviews.id, "$pageview"],
			[signups.id, "signed_up"],
		]);
		expect(matched.invocations[0]?.globals).toMatchObject({
			project: { id: "p", name: "Project", url: "https://plovent.example/project/p" },
			source: {
				name: pageviews.name ?? `Hog function: ${pageviews.id}`,
				url: `https://plovent.example/project/p/functions/${pageviews.id}/configuration/`,
			},
			event: {
				uuid: "0199a3c1-0000-7000-8000-000000000001",
				event: "$pageview",
				properties: { plan: "pro", $current_url: "https://example.com/pricing" },
			},
			person: { properties: { email: "ada@example.com" } },
		});
		// No input, and so no secret, travels through the queue.
		expect(JSON.stringify(matched)).not.toContain("s3cret");
		expect(matched.outcome.metrics).toEqual([
			{ functionId: signups.id, kind: "other", name: "filtered", count: 1, timestamp: NOW },
			{ functionId: pageviews.id, kind: "other", name: "filtered", count: 1, timestamp: NOW },
		]);
	});

	it("queues one invocation per mapping that matches", async () => {
		const mapped = await destination({
			...WEBHOOK,
			mappings: [
				{
					name: "Pageviews",
					filters: { events: [{ id: "$pageview", type: "events" }] },
					inputs_schema: [],
					inputs: {},
				},
				{
					name: "Signups",
					filters: { events: [{ id: "signed_up", type: "events" }] },
					inputs_schema: [],
					inputs: {},
				},
			],
		});
		const matched = matchEvents("p", [event()], [mapped], {
			name: "p",
			siteUrl: "",
			groupTypes: {},
			now: NOW,
			uuid: () => "inv",
		});
		expect(matched.invocations.map((invocation) => invocation.mapping)).toEqual([0]);
	});

	it("dispatches off the response path, in queue-sized batches, big ones through R2", async () => {
		const fn = await destination({ ...WEBHOOK, filters: {} });
		const sent: DestinationMessage[][] = [];
		const spilled = new Map<string, string>();
		let waiting: Promise<unknown> = Promise.resolve();
		const dispatcher = destinationDispatcher({
			definitions: async () => ({ destinations: [fn], groupTypes: {} }),
			send: async (messages) => void sent.push(messages),
			spill: async (key, body) => void spilled.set(key, body),
			waitUntil: (promise) => {
				waiting = promise;
			},
			project: () => ({ name: "p", siteUrl: "https://plovent.example" }),
			now: () => NOW,
		});
		const events = Array.from({ length: 150 }, (_, i) => event({ event_id: `e${i}` }));
		events.push(
			event({ event_id: "big", properties: JSON.stringify({ blob: "x".repeat(200_000) }) }),
		);
		dispatcher.dispatch("p", events);
		await waiting;
		expect(sent.map((batch) => batch.length)).toEqual([100, 51]);
		const big = sent.flat().find((message) => message.kind === "invocation" && message.spilled);
		expect(big).toMatchObject({
			kind: "invocation",
			spilled: expect.stringMatching(/^destinations\/spill\/p\//),
		});
		expect(spilled.size).toBe(1);
	});

	it("sizes messages in bytes, as the queue does: text that is more bytes than characters still fits its batch", async () => {
		const fn = await destination({ ...WEBHOOK, filters: {} });
		const sent: DestinationMessage[][] = [];
		const spilled = new Map<string, string>();
		let waiting: Promise<unknown> = Promise.resolve();
		const dispatcher = destinationDispatcher({
			definitions: async () => ({ destinations: [fn], groupTypes: {} }),
			send: async (messages) => void sent.push(messages),
			spill: async (key, body) => void spilled.set(key, body),
			waitUntil: (promise) => {
				waiting = promise;
			},
			project: () => ({ name: "p", siteUrl: "https://plovent.example" }),
			now: () => NOW,
		});
		const bytes = (value: unknown) => new TextEncoder().encode(JSON.stringify(value)).length;
		// Each about 45,000 characters and 90,000 bytes; the last 70,000 characters, 140,000 bytes.
		const text = (id: string, characters: number) =>
			event({ event_id: id, properties: JSON.stringify({ text: "é".repeat(characters) }) });
		dispatcher.dispatch("p", [
			text("a", 45_000),
			text("b", 45_000),
			text("c", 45_000),
			text("d", 70_000),
		]);
		await waiting;
		// No batch past the queue's 256 KB, where three counted by characters would have gone as one.
		expect(sent.map((batch) => batch.length)).toEqual([2, 2]);
		for (const batch of sent) expect(bytes(batch)).toBeLessThan(256_000);
		// And one past a message's 128 KB in bytes goes through R2, though under it in characters.
		for (const message of sent.flat()) expect(bytes(message)).toBeLessThan(128_000);
		expect(spilled.size).toBe(1);
	});
});

describe("consuming the queue", () => {
	async function setup(
		fns: StoredHogFunction[],
		responses: (url: string) => Response = () => new Response("{}", { status: 200 }),
	) {
		const object = new SqlDestinations(nodeSql(), () => NOW);
		const fetched: { url: string; init: RequestInit | undefined }[] = [];
		const captured: unknown[] = [];
		const deps = {
			functions: async () => fns,
			box: await secretBox(KEY),
			destinations: () => object,
			fetch: async (url: string, init?: RequestInit) => {
				fetched.push({ url, init });
				return responses(url);
			},
			capture: async (_project: string, events: unknown[]) => void captured.push(...events),
			now: () => NOW,
			wait: async () => undefined,
			random: () => 0,
		};
		const run = async (messages: DestinationMessage[]) => {
			const { batch, acked, retried } = queued(messages);
			await consume(batch, deps);
			return { acked, retried };
		};
		return { object, fetched, captured, run };
	}

	function matched(fns: StoredHogFunction[], events: Event[] = [event()]) {
		let n = 0;
		const out = matchEvents("p", events, fns, {
			name: "p",
			siteUrl: "https://plovent.example",
			groupTypes: {},
			now: NOW,
			uuid: () => `0199a3c1-0000-7000-8000-${String(++n).padStart(12, "0")}`,
		});
		return [...out.invocations, out.outcome];
	}

	it("runs each invocation with its secrets opened, and reports what it logged and counted", async () => {
		const fn = await destination(WEBHOOK);
		const { object, fetched, run } = await setup([fn]);
		const { acked, retried } = await run(matched([fn]));
		expect(retried).toEqual([]);
		expect(acked).toEqual([0, 1]);
		expect(fetched).toHaveLength(1);
		expect(fetched[0]?.url).toBe("https://hooks.example.com/$pageview");
		expect(JSON.parse(String(fetched[0]?.init?.body))).toEqual({
			event: "$pageview",
			email: "ada@example.com",
		});
		expect((fetched[0]?.init?.headers as Record<string, string> | undefined)?.Authorization).toBe(
			"Bearer s3cret",
		);
		const logs = object.state.logs(fn.id, { limit: 50, after: 0 });
		expect(logs.map((log) => log.message)).toContain("200");
		expect(logs.every((log) => !log.message.includes("s3cret"))).toBe(true);
		const totals = Object.fromEntries(
			object.state.metrics(fn.id, { breakdownBy: "name" }).map((row) => [row.breakdown, row.count]),
		);
		expect(totals).toMatchObject({ triggered: 1, succeeded: 1 });
	});

	it("keeps a function's failure in its log cut as every log line is, however long its error", async () => {
		const fn = await destination(WEBHOOK);
		const { object } = await setup([fn]);
		// Its secrets fail to open, with 3 MB of an error: past what one row of the object holds.
		const huge = new Error(`unreadable ${"x".repeat(3_000_000)}`);
		const real = await secretBox(KEY);
		const failing: SecretBox = { seal: real.seal, open: async () => Promise.reject(huge) };
		const { batch } = queued(matched([fn]));
		await consume(batch, {
			functions: async () => [fn],
			box: failing,
			destinations: () => object,
			fetch: async () => new Response("{}"),
			capture: async () => undefined,
			now: () => NOW,
			wait: async () => undefined,
			random: () => 0,
		});
		const [line] = object.state.logs(fn.id, { limit: 50, after: 0, levels: ["ERROR"] });
		expect(line?.message.startsWith("Error executing function: unreadable xxx")).toBe(true);
		expect(line?.message).toHaveLength(MAX_LOG_LENGTH + "... (truncated)".length);
	});

	it("drops a disabled function's invocations, counting them", async () => {
		const fn = await destination(WEBHOOK);
		const { object, fetched, run } = await setup([fn]);
		object.state.setStatus(fn.id, WatcherState.forcefully_disabled);
		await run(matched([fn]));
		expect(fetched).toHaveLength(0);
		const totals = Object.fromEntries(
			object.state.metrics(fn.id, { breakdownBy: "name" }).map((row) => [row.breakdown, row.count]),
		);
		expect(totals).toEqual({ disabled_permanently: 1 });
	});

	it("masks what a function's masking says, counting it", async () => {
		const fn = await destination({
			...WEBHOOK,
			masking: { ttl: 60, threshold: null, hash: "{person.id}" },
		});
		const { object, fetched, run } = await setup([fn]);
		await run(
			matched(
				[fn],
				[event(), event({ event_id: "e2" }), event({ event_id: "e3", person_id: "someone-else" })],
			),
		);
		expect(fetched).toHaveLength(2);
		const totals = Object.fromEntries(
			object.state.metrics(fn.id, { breakdownBy: "name" }).map((row) => [row.breakdown, row.count]),
		);
		expect(totals).toMatchObject({ masked: 1, triggered: 2, succeeded: 2 });
	});

	it("answers a batch delivered again as the first time: one counted and not yet sent is not masked", async () => {
		const fn = await destination({
			...WEBHOOK,
			masking: { ttl: 60, threshold: null, hash: "{person.id}" },
			delivery_limits: { per_day: 10, per_subject: null },
		});
		const { object, fetched } = await setup([fn]);
		const messages = matched([fn], [event(), event({ event_id: "e2" })]);
		// The first delivery fails between its masks' counts and its runs.
		let down = true;
		const deps = {
			functions: async () => [fn],
			box: await secretBox(KEY),
			destinations: () => ({
				admit: object.admit.bind(object),
				reserve: async (asks: Parameters<SqlDestinations["reserve"]>[0]) => {
					if (down) throw new Error("down");
					return object.reserve(asks);
				},
				sent: object.sent.bind(object),
				markSent: object.markSent.bind(object),
				report: object.report.bind(object),
				statuses: object.statuses.bind(object),
				setStatus: object.setStatus.bind(object),
				logs: object.logs.bind(object),
				metrics: object.metrics.bind(object),
			}),
			fetch: async (url: string, init?: RequestInit) => {
				fetched.push({ url, init });
				return new Response("{}", { status: 200 });
			},
			now: () => NOW,
			wait: async () => undefined,
			random: () => 0,
		};
		const first = queued(messages);
		await consume(first.batch, deps);
		expect(first.retried).toEqual([0, 1, 2]);
		expect(fetched).toHaveLength(0);
		down = false;
		const again = queued(messages, 2);
		await consume(again.batch, deps);
		expect(again.acked).toEqual([0, 1, 2]);
		// The first of its window is sent, as it would have been; the second is masked, once.
		expect(fetched).toHaveLength(1);
		const totals = Object.fromEntries(
			object.state.metrics(fn.id, { breakdownBy: "name" }).map((row) => [row.breakdown, row.count]),
		);
		expect(totals).toMatchObject({ masked: 1, triggered: 1, succeeded: 1 });
	});

	it("retries a failing request, and counts the run failed after the last try", async () => {
		const fn = await destination(WEBHOOK);
		const { object, fetched, run } = await setup([fn], () => new Response("down", { status: 503 }));
		await run(matched([fn]));
		// Three tries, as PostHog's fetch makes on a 5xx.
		expect(fetched).toHaveLength(3);
		const totals = Object.fromEntries(
			object.state.metrics(fn.id, { breakdownBy: "name" }).map((row) => [row.breakdown, row.count]),
		);
		expect(totals).toEqual({ triggered: 1, fetch: 1, failed: 1 });
	});

	it("skips what a deleted or disabled function was matched for", async () => {
		const fn = await destination(WEBHOOK);
		const { fetched, run } = await setup([]);
		const { acked } = await run(matched([fn]));
		expect(fetched).toHaveLength(0);
		expect(acked).toEqual([0, 1]);
	});

	/** `object`, its reports refused while `down.report` says. */
	function flaky(object: SqlDestinations, down: { report: boolean }) {
		return new Proxy(object, {
			get(target, property) {
				if (property === "report" && down.report) {
					return async () => {
						throw new Error("down");
					};
				}
				const value = Reflect.get(target, property) as unknown;
				return typeof value === "function"
					? (value as (...args: unknown[]) => unknown).bind(target)
					: value;
			},
		});
	}

	it("does not send twice what a batch sent before its report failed: marked then, and asked on the next delivery", async () => {
		const fn = await destination(WEBHOOK);
		const object = new SqlDestinations(nodeSql(), () => NOW);
		const down = { report: true };
		let fetches = 0;
		const deps = {
			functions: async () => [fn],
			box: await secretBox(KEY),
			destinations: () => flaky(object, down),
			fetch: async () => {
				fetches++;
				return new Response("{}", { status: 200 });
			},
			now: () => NOW,
		};
		const messages = matched([fn]);
		const quiet = vi.spyOn(console, "error").mockImplementation(() => {});
		const first = queued(messages);
		await consume(first.batch, deps);
		quiet.mockRestore();
		expect(fetches).toBe(1);
		expect(first.acked).toEqual([]);
		expect(first.retried).toEqual([0, 1]);

		// The queue's second delivery, the object answering again: reported, not sent.
		down.report = false;
		const second = queued(messages, 2);
		await consume(second.batch, deps);
		expect(fetches).toBe(1);
		expect(second.acked).toEqual([0, 1]);
		expect(object.state.logs(fn.id, { limit: 50, after: 0 }).map((log) => log.message)).toContain(
			"Sent before, so not sent again: the queue delivered its batch a second time.",
		);

		// One that never ran is run by the delivery that reaches it, and marked as it is sent.
		const [later] = matched([fn]);
		const redelivered = queued([{ ...(later as InvocationMessage), id: "never-ran" }], 3);
		await consume(redelivered.batch, deps);
		expect(fetches).toBe(2);
		expect(object.state.sent([{ functionId: fn.id, invocationId: "never-ran" }])).toEqual([true]);
	});

	it("runs again a run whose captured events were not ingested, and not the others of its batch", async () => {
		const sends = await destination(WEBHOOK);
		const captures = await destination({
			hog: "fetch(inputs.url, {'method': 'POST'}); postHogCapture({'event': 'sent on', 'distinct_id': event.distinct_id})",
			inputs_schema: [{ key: "url", type: "string", label: "URL", required: true }],
			inputs: { url: { value: "https://hooks.example.com/captures" } },
		});
		const object = new SqlDestinations(nodeSql(), () => NOW);
		const fetched: string[] = [];
		const ingested: unknown[] = [];
		const down = { capture: true };
		const deps = {
			functions: async () => [sends, captures],
			box: await secretBox(KEY),
			destinations: () => object,
			fetch: async (url: string) => {
				fetched.push(url);
				return new Response("{}", { status: 200 });
			},
			capture: async (_project: string, events: unknown[]) => {
				if (down.capture) throw new Error("the sink is down");
				ingested.push(...events);
			},
			now: () => NOW,
		};
		const messages = matched([sends, captures]);
		const quiet = vi.spyOn(console, "error").mockImplementation(() => {});
		const first = queued(messages);
		await consume(first.batch, deps);
		// Delivered again, still not ingested: the one that captured is sent again, for its events.
		await consume(queued(messages, 2).batch, deps);
		quiet.mockRestore();
		expect(first.acked).toEqual([]);
		expect(fetched.toSorted()).toEqual([
			"https://hooks.example.com/$pageview",
			"https://hooks.example.com/captures",
			"https://hooks.example.com/captures",
		]);
		// Ingested on the third delivery, and marked then: a fourth sends nothing.
		down.capture = false;
		const third = queued(messages, 3);
		await consume(third.batch, deps);
		expect(third.acked).toEqual([0, 1, 2]);
		expect(ingested).toHaveLength(1);
		await consume(queued(messages, 4).batch, deps);
		expect(fetched).toHaveLength(4);
		expect(ingested).toHaveLength(1);
	});

	it("runs a message kept dead and queued again once, however often it comes back", async () => {
		const fn = await destination(WEBHOOK);
		const { object, fetched, run } = await setup([fn]);
		const [invocation] = matched([fn]);
		const replayed = (count: number): DestinationMessage => ({
			...(invocation as InvocationMessage),
			replayed: { count, first_dead_at: NOW - 3_600_000 },
		});
		expect((await run([replayed(1)])).acked).toEqual([0]);
		expect(fetched).toHaveLength(1);
		// Its batch died again after it was sent, and it is queued a second time.
		expect((await run([replayed(2)])).acked).toEqual([0]);
		expect(fetched).toHaveLength(1);
		expect(object.state.logs(fn.id, { limit: 50, after: 0 }).map((log) => log.message)).toContain(
			"Sent before, so not sent again: it was kept after its retries ran out and queued again.",
		);
		const totals = Object.fromEntries(
			object.state.metrics(fn.id, { breakdownBy: "name" }).map((row) => [row.breakdown, row.count]),
		);
		expect(totals).toMatchObject({ triggered: 1, succeeded: 1 });
	});

	it("drops a message queued again whose function is deleted or off, and says so", async () => {
		const fn = await destination(WEBHOOK);
		const { object, fetched, run } = await setup([]);
		const [invocation] = matched([fn]);
		const quiet = vi.spyOn(console, "warn").mockImplementation(() => {});
		const { acked } = await run([
			{ ...(invocation as InvocationMessage), replayed: { count: 2, first_dead_at: NOW } },
		]);
		expect(quiet).toHaveBeenCalledWith(
			"a destination's dead message is dropped: its function is deleted or off",
			"p",
			fn.id,
			(invocation as InvocationMessage).id,
		);
		quiet.mockRestore();
		expect(fetched).toHaveLength(0);
		expect(acked).toEqual([0]);
		expect(object.state.logs(fn.id, { limit: 50, after: 0 })).toMatchObject([
			{
				level: "WARN",
				message:
					"Kept after its retries ran out and queued again: its function has since been deleted or turned off, so it was not sent.",
			},
		]);
		expect(
			object.state.metrics(fn.id, { breakdownBy: "name" }).map((row) => [row.breakdown, row.count]),
		).toEqual([["dropped", 1]]);
	});

	it("runs once an invocation its batch holds twice", async () => {
		const fn = await destination(WEBHOOK);
		const { fetched, run } = await setup([fn]);
		const [invocation] = matched([fn]);
		const { acked } = await run([invocation as InvocationMessage, invocation as InvocationMessage]);
		expect(acked).toEqual([0, 1]);
		expect(fetched).toHaveLength(1);
	});

	it("retries the project's messages when its object fails, after a wait that doubles", async () => {
		const fn = await destination(WEBHOOK);
		expect([1, 2, 3, 4, 9].map(retryDelaySeconds)).toEqual([30, 60, 120, 240, 900]);
		const { batch, acked, retried, delays } = queued(matched([fn]), 2);
		await consume(batch, {
			functions: async () => [fn],
			box: await secretBox(KEY),
			destinations: () => ({
				admit: async () => {
					throw new Error("down");
				},
				reserve: async () => ({ refusals: [] }),
				sent: async (keys) => keys.map(() => false),
				markSent: async () => undefined,
				report: async () => [],
				statuses: async () => ({}),
				setStatus: async () => ({ state: 1, tokens: 0 }),
				logs: async () => [],
				metrics: async () => [],
			}),
			fetch: async () => new Response("{}"),
		});
		expect(acked).toEqual([]);
		expect(retried).toEqual([0, 1]);
		// Their second delivery: a minute before the third.
		expect(delays).toEqual([60, 60]);
	});
});

describe("test invocations", () => {
	it("mocks fetch, logging what it was asked", async () => {
		const fn = await destination(WEBHOOK);
		const box = await secretBox(KEY);
		const outcome = await testInvocation(
			{
				...fn,
				project_id: "p",
				type: "destination",
				bytecode: fn.bytecode ?? [],
				encrypted_inputs: await box.open(fn.encrypted_inputs as string, fn.id),
			},
			{
				project: { id: "p", name: "p", url: "https://plovent.example/project/p" },
				event: {
					uuid: "e",
					event: "$pageview",
					distinct_id: "ada",
					properties: {},
					elements_chain: "",
					timestamp: new Date(NOW).toISOString(),
					url: "",
				},
				person: { id: "ada", name: "ada", url: "", properties: { email: "ada@example.com" } },
			},
			{
				mock: true,
				fetch: async () => new Response("{}"),
				invocationId: "0199a3c1-0000-7000-8000-000000000000",
				now: () => NOW,
			},
		);
		expect(outcome.status).toBe("success");
		expect(outcome.logs.map((log) => log.message)).toContain(
			"Async function 'fetch' was mocked with arguments:",
		);
		expect(
			outcome.logs.some((log) =>
				log.message.startsWith("fetch('https://hooks.example.com/$pageview'"),
			),
		).toBe(true);
		// The secret is redacted where the mock logs it.
		expect(JSON.stringify(outcome.logs)).not.toContain("s3cret");
	});

	it("is skipped where the filters do not pass", async () => {
		const fn = await destination({
			...WEBHOOK,
			filters: { events: [{ id: "signed_up", type: "events" }] },
		});
		const outcome = await testInvocation(
			{
				...fn,
				project_id: "p",
				type: "destination",
				bytecode: fn.bytecode ?? [],
				encrypted_inputs: {},
			},
			{
				project: { id: "p", name: "p", url: "" },
				event: {
					uuid: "e",
					event: "$pageview",
					distinct_id: "ada",
					properties: {},
					elements_chain: "",
					timestamp: new Date(NOW).toISOString(),
					url: "",
				},
			},
			{
				mock: true,
				fetch: async () => new Response("{}"),
				invocationId: "0199a3c1-0000-7000-8000-000000000000",
				now: () => NOW,
			},
		);
		expect(outcome).toMatchObject({ status: "skipped", errors: [] });
		expect(outcome.logs.map((log) => log.message)).toEqual([
			"Mapping trigger not matching filters was ignored.",
		]);
	});
});
