/**
 * Conversions destinations as the queue runs them: made from their
 * templates (credentials sealed, code fixed), their events of a batch sent
 * together by the consumer, rejected ones handed to the dead letters, ones
 * a platform could not take yet sent again by themselves and never twice;
 * and `test_conversion`, which says which kind of check it ran.
 */

import { secretBox } from "@plovent/secrets";
import { describe, expect, it } from "vitest";
import { consume, type QueuedMessage, runnableOf } from "../consumer.ts";
import type { InvocationMessage } from "../dispatch.ts";
import { hogFunctionJson, saveHogFunction, type StoredHogFunction } from "../hogfunction.ts";
import { SqlDestinations } from "../object.ts";
import { nodeSql } from "../sql.fixture.ts";
import { templateById } from "../templates/index.ts";
import { DestinationValidationError } from "../validation.ts";
import { forgetGoogleTokens, GOOGLE_TOKEN_URL, signedAssertion } from "./google-auth.ts";
import { testConversion, testGlobals } from "./index.ts";
import { metaEventName } from "./meta.ts";
import {
	type Call,
	eventsOf,
	fakeFetch,
	globalsOf,
	NOW,
	serviceAccount,
} from "./platforms.fixture.ts";

const KEY = btoa(String.fromCharCode(...Array.from({ length: 32 }, (_, i) => i + 7)));
let ids = 0;

async function made(templateId: string, inputs: Record<string, unknown>) {
	const saved = saveHogFunction(
		{
			template_id: templateId,
			enabled: true,
			inputs: Object.fromEntries(Object.entries(inputs).map(([key, value]) => [key, { value }])),
		},
		{
			current: null,
			filters: { actions: new Map() },
			template: templateById,
			newId: () => `fn-${++ids}`,
			by: "test",
			now: NOW,
		},
	);
	const box = await secretBox(KEY);
	const fn: StoredHogFunction = {
		...saved.fn,
		encrypted_inputs:
			Object.keys(saved.secrets).length > 0 ? await box.seal(saved.secrets, saved.fn.id) : null,
	};
	return { saved, fn, box };
}

const meta = () =>
	made("template-meta-conversions", { pixel_id: "1234567890", access_token: "EAAB-secret" });

function message(fn: StoredHogFunction, globals = globalsOf()): InvocationMessage {
	return {
		kind: "invocation",
		project: "p",
		id: `inv-${globals.event.uuid}`,
		function_id: fn.id,
		globals,
	};
}

function queued(messages: InvocationMessage[], attempts = 1) {
	const acked: number[] = [];
	const retried: number[] = [];
	const batch: QueuedMessage[] = messages.map((body, index) => ({
		body: structuredClone(body),
		attempts,
		ack: () => acked.push(index),
		retry: () => retried.push(index),
	}));
	return { batch, acked, retried };
}

/** Meta's endpoint: an event whose id starts `bad` is refused, the rest kept; `down` answers 503. */
function metaEndpoint(state: { down?: (events: Record<string, unknown>[]) => boolean } = {}) {
	return fakeFetch((call) => {
		const events = eventsOf(call);
		if (state.down?.(events)) return { status: 503, body: "" };
		return events.some((one) => String(one.event_id).startsWith("bad"))
			? {
					status: 400,
					body: { error: { message: "Invalid", code: 100, error_user_msg: "Bad email" } },
				}
			: { status: 200, body: { events_received: events.length } };
	});
}

describe("a conversions destination made from its template", () => {
	it("keeps its credentials sealed, read back only as set", async () => {
		const { saved, fn, box } = await meta();
		expect(saved.secrets.access_token).toMatchObject({ value: "EAAB-secret" });
		expect(saved.fn.inputs.access_token).toBeUndefined();
		expect(saved.fn.inputs.pixel_id).toMatchObject({ value: "1234567890" });
		expect(fn.encrypted_inputs).not.toContain("EAAB");
		expect(await box.open(fn.encrypted_inputs as string, fn.id)).toMatchObject({
			access_token: { value: "EAAB-secret" },
		});
		const read = hogFunctionJson(
			fn,
			{ state: 1, tokens: 0 },
			templateById(fn.template_id as string),
			new Set(["access_token"]),
		);
		expect((read.inputs as Record<string, unknown>).access_token).toEqual({ secret: true });
		expect(JSON.stringify(read)).not.toContain("EAAB-secret");

		const { json } = await serviceAccount();
		const google = await made("template-google-conversions", {
			service_account_key: json,
			customer_id: "1234567890",
			conversion_action_id: "1",
		});
		expect(google.saved.fn.inputs.service_account_key).toBeUndefined();
		expect(google.fn.encrypted_inputs).not.toContain("PRIVATE KEY");
	});

	it("hears `$conversion` as made, and its code is the template's, which cannot be changed", async () => {
		const { fn } = await meta();
		expect(fn.filters.events?.map((one) => one.id)).toEqual(["$conversion"]);
		expect(() =>
			saveHogFunction(
				{ hog: "print('mine')" },
				{
					current: fn,
					filters: { actions: new Map() },
					template: templateById,
					newId: () => "x",
					by: "test",
					now: NOW,
				},
			),
		).toThrow(DestinationValidationError);
	});

	it("names Meta's standard events however Plovent's are written, the mapping first", () => {
		expect(metaEventName("complete_registration", {})).toBe("CompleteRegistration");
		expect(metaEventName("purchase", {})).toBe("Purchase");
		expect(metaEventName("$conversion", {})).toBe("Purchase");
		expect(metaEventName("$conversion", { $conversion: "Lead" })).toBe("Lead");
		expect(metaEventName("demo booked", {})).toBe("demo booked");
	});
});

describe("the queue's consumer", () => {
	async function setup(
		fn: StoredHogFunction,
		fetch: ReturnType<typeof fakeFetch>["fetch"],
		deadLetter?: (project: string, messages: InvocationMessage[]) => Promise<void>,
	) {
		const object = new SqlDestinations(nodeSql(), () => NOW);
		const deps = {
			functions: async () => [fn],
			box: await secretBox(KEY),
			destinations: () => object,
			fetch,
			now: () => NOW,
			...(deadLetter ? { deadLetter } : {}),
		};
		return { object, deps };
	}

	it("sends a batch's conversions in one request, hands the rejected to the dead letters, and says each", async () => {
		const { fn } = await meta();
		const endpoint = metaEndpoint();
		const kept: InvocationMessage[] = [];
		const { object, deps } = await setup(fn, endpoint.fetch, async (_project, messages) => {
			kept.push(...messages);
		});
		const good = message(fn, globalsOf({ uuid: "good-1" }));
		const bad = message(fn, globalsOf({ uuid: "bad-2" }));
		const cookieless = message(
			fn,
			globalsOf({ uuid: "c-3", properties: { $cookieless_mode: true } }),
		);
		const { batch, acked, retried } = queued([good, bad, cookieless]);
		await consume(batch, deps);
		expect(retried).toEqual([]);
		expect(acked).toEqual([0, 1, 2]);
		expect(endpoint.calls.map((call) => eventsOf(call).map((one) => one.event_id))).toEqual([
			["good-1", "bad-2"],
			["good-1"],
			["bad-2"],
		]);
		expect(kept.map((one) => one.id)).toEqual([bad.id]);
		expect(kept[0]?.globals?.event.uuid).toBe("bad-2");
		const logs = object.state.logs(fn.id, { limit: 50, after: 0 }).map((log) => log.message);
		expect(logs).toEqual(
			expect.arrayContaining([
				"Conversion [Event:good-1] sent as Purchase, dedupe key good-1.",
				"Conversion [Event:bad-2] rejected, kept with the dead letters: Meta: Bad email",
				expect.stringContaining("Conversion [Event:c-3] not sent: counted cookieless"),
			]),
		);
		expect(logs.some((line) => line.includes("EAAB-secret"))).toBe(false);
		const totals = Object.fromEntries(
			object.state.metrics(fn.id, { breakdownBy: "name" }).map((row) => [row.breakdown, row.count]),
		);
		expect(totals).toMatchObject({ triggered: 3, succeeded: 1, failed: 1, filtered: 1, fetch: 3 });
	});

	it("logs and counts a rejected conversion where there are no dead letters", async () => {
		const { fn } = await meta();
		const { deps, object } = await setup(fn, metaEndpoint().fetch);
		const { batch, acked } = queued([message(fn, globalsOf({ uuid: "bad-1" }))]);
		await consume(batch, deps);
		expect(acked).toEqual([0]);
		const totals = Object.fromEntries(
			object.state.metrics(fn.id, { breakdownBy: "name" }).map((row) => [row.breakdown, row.count]),
		);
		expect(totals).toMatchObject({ failed: 1 });
	});

	it("sends again what the platform could not take yet, never twice what it took, the batch delivered again whole or not", async () => {
		const { fn } = await meta();
		let outage = true;
		// Meta is down for batches of more than one: the near-limit event, sent alone, gets through.
		const endpoint = metaEndpoint({ down: (events) => outage && events.length > 1 });
		const { deps } = await setup(fn, endpoint.fetch);
		const near = message(fn, globalsOf({ uuid: "near", at: NOW - 7 * 86_400_000 + 600_000 }));
		const messages = [
			near,
			message(fn, globalsOf({ uuid: "a" })),
			message(fn, globalsOf({ uuid: "b" })),
		];
		const first = queued(messages);
		await consume(first.batch, deps);
		expect(first.retried).toEqual([1, 2]);
		expect(first.acked).toEqual([0]);
		outage = false;
		endpoint.calls.length = 0;
		const second = queued(messages, 2);
		await consume(second.batch, deps);
		expect(second.acked).toEqual([0, 1, 2]);
		expect(endpoint.calls.map((call) => eventsOf(call).map((one) => one.event_id))).toEqual([
			["a", "b"],
		]);
	});

	it("sends again only the conversions that wait: what finished is acknowledged, and what matching counted is recorded once", async () => {
		const { fn } = await meta();
		let outage = true;
		// Meta is down for `slow-…` until the outage ends; the rest it takes.
		const endpoint = fakeFetch((call) => {
			const events = eventsOf(call);
			if (outage && events.some((one) => String(one.event_id).startsWith("slow")))
				return { status: 503, body: "" };
			return { status: 200, body: { events_received: events.length } };
		});
		const { object, deps } = await setup(fn, endpoint.fetch);
		// A week old, less ten minutes: sent alone, at once, and so through the outage.
		const near = message(fn, globalsOf({ uuid: "near", at: NOW - 7 * 86_400_000 + 600_000 }));
		const slow = message(fn, globalsOf({ uuid: "slow-1" }));
		// What matching the events counted and logged, queued beside the invocations.
		const outcome = {
			kind: "outcome",
			project: "p",
			logs: [
				{
					functionId: fn.id,
					instanceId: "matching",
					timestamp: NOW,
					level: "info",
					message: "Matched 2 events.",
				},
			],
			metrics: [{ functionId: fn.id, kind: "other", name: "matched", count: 2, timestamp: NOW }],
		} as unknown as InvocationMessage;
		const first = queued([outcome, near, slow]);
		await consume(first.batch, deps);
		expect(first.retried).toEqual([2]);
		expect(first.acked).toEqual([0, 1]);

		// The queue delivers what waits again, twice: still down, then taken.
		const second = queued([slow], 2);
		await consume(second.batch, deps);
		expect(second.retried).toEqual([0]);
		outage = false;
		endpoint.calls.length = 0;
		const third = queued([slow], 3);
		await consume(third.batch, deps);
		expect(third.acked).toEqual([0]);
		expect(endpoint.calls.map((call) => eventsOf(call).map((one) => one.event_id))).toEqual([
			["slow-1"],
		]);

		const logs = object.state.logs(fn.id, { limit: 50, after: 0 }).map((log) => log.message);
		expect(logs.filter((line) => line === "Matched 2 events.")).toHaveLength(1);
		expect(logs.filter((line) => line.includes("[Event:near] sent"))).toHaveLength(1);
		expect(logs.filter((line) => line.includes("[Event:slow-1] sent"))).toHaveLength(1);
		expect(logs.some((line) => line.startsWith("Sent before"))).toBe(false);
		const totals = Object.fromEntries(
			object.state.metrics(fn.id, { breakdownBy: "name" }).map((row) => [row.breakdown, row.count]),
		);
		expect(totals).toMatchObject({ matched: 2, succeeded: 2 });
	});

	it("holds a server's conversion with no answer where the project asks its visitors, and one whose customer said no anywhere", async () => {
		const { fn } = await meta();
		const endpoint = metaEndpoint();
		const { object, deps } = await setup(fn, endpoint.fetch);
		const server = (uuid: string, person: Record<string, unknown>) =>
			message(
				fn,
				globalsOf({
					uuid,
					person,
					properties: { $geoip_country_code: undefined, $lib: "plovent-conversions" },
				}),
			);
		const { batch, acked } = queued([
			server("asked-1", { $initial_geoip_country_code: "US" }),
			server("agreed-2", { $initial_geoip_country_code: "US", $ad_consent: true }),
			server("refused-3", { $initial_geoip_country_code: "US", $ad_consent: false }),
		]);
		// The project asks everywhere (`consent_required: true`).
		await consume(batch, { ...deps, consentRequired: async () => true });
		expect(acked).toEqual([0, 1, 2]);
		expect(endpoint.calls.flatMap((call) => eventsOf(call).map((one) => one.event_id))).toEqual([
			"agreed-2",
		]);
		const logs = object.state.logs(fn.id, { limit: 50, after: 0 }).map((log) => log.message);
		expect(logs).toEqual(
			expect.arrayContaining([
				expect.stringContaining(
					"Conversion [Event:asked-1] not sent: a server's conversion for a visitor in US, where they are asked",
				),
				expect.stringContaining(
					"Conversion [Event:refused-3] not sent: the visitor's last answer about advertising, kept on their person, is a no",
				),
			]),
		);
	});

	it("keeps a rejected conversion dead once, however often its batch is delivered again, and sends it once replayed", async () => {
		const { fn } = await meta();
		let outage = true;
		// Meta refuses a batch holding `bad-…`, and is down for `slow-…` until the outage ends.
		const endpoint = fakeFetch((call) => {
			const events = eventsOf(call);
			if (events.some((one) => String(one.event_id).startsWith("bad")))
				return { status: 400, body: { error: { message: "Invalid", code: 100 } } };
			if (outage && events.some((one) => String(one.event_id).startsWith("slow")))
				return { status: 503, body: "" };
			return { status: 200, body: { events_received: events.length } };
		});
		const kept: InvocationMessage[] = [];
		const { deps } = await setup(fn, endpoint.fetch, async (_project, messages) => {
			kept.push(...messages);
		});
		const messages = [
			message(fn, globalsOf({ uuid: "bad-1" })),
			message(fn, globalsOf({ uuid: "slow-2" })),
		];
		const first = queued(messages);
		await consume(first.batch, deps);
		expect(first.retried).toEqual([1]);
		expect(first.acked).toEqual([0]);
		expect(kept.map((one) => one.globals?.event.uuid)).toEqual(["bad-1"]);
		// Delivered again, the outage over: the slow one sent, the rejected one neither sent nor kept again.
		outage = false;
		endpoint.calls.length = 0;
		const second = queued(messages, 2);
		await consume(second.batch, deps);
		expect(second.acked).toEqual([0, 1]);
		expect(endpoint.calls.flatMap((call) => eventsOf(call).map((one) => one.event_id))).toEqual([
			"slow-2",
		]);
		expect(kept).toHaveLength(1);
		// Queued again from the dead letters once its destination is fixed: sent, not skipped as sent.
		endpoint.calls.length = 0;
		const replayed = queued([
			{ ...(kept[0] as InvocationMessage), replayed: { first_dead_at: NOW, count: 1 } },
		] as InvocationMessage[]);
		await consume(replayed.batch, deps);
		expect(endpoint.calls).toHaveLength(1);
	});

	it("sends the batch again where its settings are wrong or the dead letters cannot keep what was rejected", async () => {
		const broken = await made("template-meta-conversions", {
			pixel_id: "not-digits",
			access_token: "t",
		});
		const one = await setup(broken.fn, metaEndpoint().fetch);
		const first = queued([message(broken.fn)]);
		await consume(first.batch, one.deps);
		expect(first.retried).toEqual([0]);
		const logs = one.object.state
			.logs(broken.fn.id, { limit: 50, after: 0 })
			.map((log) => log.message);
		expect(logs[0]).toContain("its settings: `pixel_id` is the dataset's (pixel's) id");

		const { fn } = await meta();
		const two = await setup(fn, metaEndpoint().fetch, async () => {
			throw new Error("bucket down");
		});
		const second = queued([message(fn, globalsOf({ uuid: "bad-9" }))]);
		await consume(second.batch, two.deps);
		expect(second.retried).toEqual([0]);
	});
});

describe("test_conversion", () => {
	const deps = (fetch: ReturnType<typeof fakeFetch>["fetch"], testEventCode?: string) => ({
		fetch,
		now: () => NOW,
		...(testEventCode ? { testEventCode } : {}),
	});
	const runnable = async (fn: StoredHogFunction) => runnableOf(fn, "p", await secretBox(KEY));

	it("runs a true dry run at Google, saying so", async () => {
		forgetGoogleTokens();
		const { json } = await serviceAccount();
		const { fn } = await made("template-google-conversions", {
			service_account_key: json,
			customer_id: "1234567890",
			conversion_action_id: "1",
		});
		const fake = fakeFetch((call) =>
			call.url === GOOGLE_TOKEN_URL
				? { status: 200, body: { access_token: "ya29" } }
				: { status: 200, body: { requestId: "r" } },
		);
		const test = await testConversion(
			await runnable(fn),
			testGlobals("p", NOW, "u-1"),
			deps(fake.fetch),
		);
		expect(test).toMatchObject({
			platform: "Google Ads",
			check: "validate_only",
			visible: false,
			ok: true,
		});
		expect(test.detail).toContain("a dry run");
		const ingest = fake.calls.find((call) => call.url !== GOOGLE_TOKEN_URL) as Call;
		expect((ingest.body as Record<string, unknown>).validateOnly).toBe(true);
	});

	it("runs a true dry run at OpenAI, and says what it refused", async () => {
		const { fn } = await made("template-openai-conversions", { pixel_id: "px", api_key: "sk" });
		const fake = fakeFetch(() => ({ status: 400, body: { error: { message: "unknown pixel" } } }));
		const test = await testConversion(
			await runnable(fn),
			testGlobals("p", NOW, "u-2"),
			deps(fake.fetch),
		);
		expect(test).toMatchObject({
			check: "validate_only",
			visible: false,
			ok: false,
			response: { status: 400 },
		});
		expect((fake.calls[0]?.body as Record<string, unknown> | undefined)?.validate_only).toBe(true);
		expect(fake.calls).toHaveLength(1);
	});

	it("sends Meta one visible test event with the code given, and nothing without one", async () => {
		const { fn } = await meta();
		const fake = metaEndpoint();
		const test = await testConversion(
			await runnable(fn),
			testGlobals("p", NOW, "u-3"),
			deps(fake.fetch, "TEST123"),
		);
		expect(test).toMatchObject({ platform: "Meta", check: "test_event", visible: true, ok: true });
		expect(test.detail).toContain("not a dry run");
		expect((fake.calls[0]?.body as Record<string, unknown> | undefined)?.test_event_code).toBe(
			"TEST123",
		);
		expect(JSON.stringify(test)).not.toContain("EAAB-secret");

		const none = metaEndpoint();
		const local = await testConversion(
			await runnable(fn),
			testGlobals("p", NOW, "u-4"),
			deps(none.fetch),
		);
		expect(local).toMatchObject({ check: "local", visible: false, ok: true });
		expect(none.calls).toHaveLength(0);
	});

	it("checks Microsoft with Plovent's own validation only", async () => {
		const { fn } = await made("template-microsoft-conversions", { tag_id: "1", api_token: "t" });
		const fake = fakeFetch(() => ({ status: 200, body: {} }));
		const test = await testConversion(
			await runnable(fn),
			testGlobals("p", NOW, "u-5"),
			deps(fake.fetch),
		);
		expect(test).toMatchObject({
			check: "local",
			visible: false,
			ok: true,
			event: { adStorageConsent: "G" },
		});
		expect(test.detail).toContain("nothing was sent");
		expect(fake.calls).toHaveLength(0);
	});

	it("says why it would send nothing: the settings, the consent, the event", async () => {
		const broken = await made("template-microsoft-conversions", { tag_id: "x", api_token: "t" });
		const fake = fakeFetch(() => ({ status: 200, body: {} }));
		expect(
			(
				await testConversion(
					await runnable(broken.fn),
					testGlobals("p", NOW, "u"),
					deps(fake.fetch),
				)
			).detail,
		).toBe("Its settings are wrong: `tag_id` is the UET tag's id: digits.");
		const { fn } = await meta();
		const cookieless = globalsOf({ properties: { $cookieless_mode: true } });
		const refused = await testConversion(await runnable(fn), cookieless, deps(fake.fetch, "T"));
		expect(refused).toMatchObject({ ok: false, check: "local" });
		expect(refused.detail).toContain("counted cookieless");
		expect(fake.calls).toHaveLength(0);
	});
});

describe("Google's service account", () => {
	it("signs an assertion for the Data Manager scope, to Google's own token endpoint", async () => {
		const { json, publicKey } = await serviceAccount();
		const key = JSON.parse(json) as { client_email: string; private_key: string };
		const jwt = await signedAssertion(key, NOW);
		const [header, claims, signature] = jwt.split(".") as [string, string, string];
		const decode = (part: string) =>
			Uint8Array.from(atob(part.replace(/-/g, "+").replace(/_/g, "/")), (char) =>
				char.charCodeAt(0),
			);
		expect(JSON.parse(new TextDecoder().decode(decode(header)))).toEqual({
			alg: "RS256",
			typ: "JWT",
		});
		expect(JSON.parse(new TextDecoder().decode(decode(claims)))).toEqual({
			iss: "plovent@ads-project.iam.gserviceaccount.com",
			scope: "https://www.googleapis.com/auth/datamanager",
			aud: "https://oauth2.googleapis.com/token",
			iat: NOW / 1000,
			exp: NOW / 1000 + 3600,
		});
		expect(
			await crypto.subtle.verify(
				"RSASSA-PKCS1-v1_5",
				publicKey,
				decode(signature),
				new TextEncoder().encode(`${header}.${claims}`),
			),
		).toBe(true);
	});
});
