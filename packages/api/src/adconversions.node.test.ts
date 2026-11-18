/**
 * Conversions to ad platforms through the API (API.md §5.63): a
 * conversions destination made from its template, its credentials never
 * read back, and `test_conversion` saying which kind of check it ran, a
 * limited credential's test sending nothing anyone sees.
 */

import { CONSENT_COUNTRIES } from "@plovent/cookieless/portable";
import { AD_CONSENT_COUNTRIES, secretBox, SqlDestinations } from "@plovent/destinations";
import { MemoryFlagStore } from "@plovent/flags";
import { describe, expect, it } from "vitest";
import { nodeSql } from "../../destinations/src/sql.fixture.ts";
import { type ApiEnv, handleApi } from "./api.ts";
import { MemoryTokenStore } from "./tokens.ts";

type Json = Record<string, unknown>;

const ADMIN = "admin-secret-for-tests";
const ENV: ApiEnv = {
	ADMIN_TOKEN: ADMIN,
	PROJECT_ID: "test",
	PUBLIC_URL: "https://plovent.example",
};
const KEY = btoa(String.fromCharCode(...new Uint8Array(32).map((_, i) => i)));

async function project() {
	const tokens = new MemoryTokenStore();
	const flags = new MemoryFlagStore();
	const now = Date.parse("2026-11-18T12:00:00Z");
	const object = new SqlDestinations(nodeSql(), () => now);
	const sent: { url: string; body: Json }[] = [];
	const fetch = async (url: string, init?: RequestInit) => {
		sent.push({ url, body: JSON.parse(String(init?.body ?? "{}")) as Json });
		return new Response(JSON.stringify({ events_received: 1 }), { status: 200 });
	};
	const call = async (method: string, path: string, body?: unknown, token = ADMIN) => {
		const response = await handleApi(
			new Request(`https://example.com${path}`, {
				method,
				headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
				...(body === undefined ? {} : { body: JSON.stringify(body) }),
			}),
			ENV,
			{ tokens, flags, now: () => now, destinations: { object, box: await secretBox(KEY), fetch } },
		);
		if (!response) throw new Error(`nothing answered ${method} ${path}`);
		const text = await response.text();
		return { status: response.status, body: (text ? JSON.parse(text) : {}) as Json };
	};
	const issue = async (scopes: string[]) => {
		const made = await call("POST", "/v0/tokens", { label: "an agent", scopes });
		if (made.status !== 201) throw new Error(JSON.stringify(made.body));
		return made.body.token as string;
	};
	return { call, issue, sent };
}

const metaDestination = {
	template_id: "template-meta-conversions",
	enabled: true,
	inputs: { pixel_id: { value: "1234567890" }, access_token: { value: "EAAB-secret" } },
};

describe("a conversions destination through the API", () => {
	it("is made from its template hearing `$conversion`, its token read back only as set", async () => {
		const p = await project();
		const made = await p.call("POST", "/v0/hog_functions", metaDestination);
		expect(made.status).toBe(201);
		expect(JSON.stringify(made.body)).not.toContain("EAAB-secret");
		expect((made.body.inputs as Json).access_token).toEqual({ secret: true });
		expect((made.body.filters as Json).events).toEqual([
			{ id: "$conversion", name: "$conversion", type: "events", order: 0 },
		]);
		const changed = await p.call("PATCH", `/v0/hog_functions/${made.body.id as string}`, {
			hog: "print(1)",
		});
		expect(changed.status).toBe(400);
		expect(changed.body.detail).toContain("conversions sender");
	});

	it("sends Meta one test event with the code given, and says it is not a dry run", async () => {
		const p = await project();
		const { body } = await p.call("POST", "/v0/hog_functions", metaDestination);
		const tested = await p.call("POST", `/v0/hog_functions/${body.id as string}/test_conversion`, {
			test_event_code: "TEST42",
		});
		expect(tested.status).toBe(200);
		expect(tested.body).toMatchObject({
			platform: "Meta",
			check: "test_event",
			visible: true,
			ok: true,
		});
		expect(p.sent).toHaveLength(1);
		expect(p.sent[0]?.url).toBe("https://graph.facebook.com/v27.0/1234567890/events");
		expect(p.sent[0]?.body.test_event_code).toBe("TEST42");
		expect(JSON.stringify(tested.body)).not.toContain("EAAB-secret");
	});

	it("checks an event given, locally where no test code is sent", async () => {
		const p = await project();
		const { body } = await p.call("POST", "/v0/hog_functions", metaDestination);
		const tested = await p.call("POST", `/v0/hog_functions/${body.id as string}/test_conversion`, {
			event: {
				event: "purchase",
				properties: {
					revenue: 5,
					currency: "EUR",
					email: "ada@example.com",
					$geoip_country_code: "US",
				},
			},
		});
		expect(tested.body).toMatchObject({
			check: "local",
			visible: false,
			ok: true,
			event: { event_name: "Purchase", custom_data: { value: 5, currency: "EUR" } },
		});
		expect(p.sent).toHaveLength(0);
		// The same from France, where consent is asked: no yes to advertising, so Meta is sent nothing.
		const asked = await p.call("POST", `/v0/hog_functions/${body.id as string}/test_conversion`, {
			event: {
				event: "purchase",
				properties: { revenue: 5, currency: "EUR", $geoip_country_code: "FR" },
			},
		});
		expect(asked.body).toMatchObject({ check: "local", ok: false });
		expect(asked.body.detail).toContain("where consent is asked");
	});

	it("asks consent to advertising where `@plovent/cookieless` asks consent, unless its destination says its prompt covers it", async () => {
		expect([...AD_CONSENT_COUNTRIES].sort()).toEqual([...CONSENT_COUNTRIES].sort());
		const p = await project();
		const made = await p.call("POST", "/v0/hog_functions", {
			...metaDestination,
			inputs: { ...metaDestination.inputs, ad_consent: { value: "covered_by_prompt" } },
		});
		expect(made.status).toBe(201);
		const tested = await p.call(
			"POST",
			`/v0/hog_functions/${made.body.id as string}/test_conversion`,
			{
				event: {
					event: "purchase",
					properties: {
						revenue: 5,
						currency: "EUR",
						email: "a@b.example",
						$geoip_country_code: "FR",
					},
				},
			},
		);
		expect(tested.body).toMatchObject({ check: "local", ok: true });
	});

	it("refuses a limited credential's visible test, and a destination that is not a conversions one", async () => {
		const p = await project();
		const { body } = await p.call("POST", "/v0/hog_functions", metaDestination);
		const agent = await p.issue(["hog_function:write"]);
		const visible = await p.call(
			"POST",
			`/v0/hog_functions/${body.id as string}/test_conversion`,
			{ test_event_code: "T" },
			agent,
		);
		expect(visible.status).toBe(403);
		expect(visible.body.code).toBe("agent_real_send");
		const local = await p.call(
			"POST",
			`/v0/hog_functions/${body.id as string}/test_conversion`,
			{},
			agent,
		);
		expect(local.status).toBe(200);
		expect(local.body.check).toBe("local");
		expect(p.sent).toHaveLength(0);

		const hook = await p.call("POST", "/v0/hog_functions", {
			template_id: "template-webhook",
			inputs: { url: { value: "https://hooks.example.com" } },
		});
		const refused = await p.call(
			"POST",
			`/v0/hog_functions/${hook.body.id as string}/test_conversion`,
			{},
		);
		expect(refused.status).toBe(400);
		expect(refused.body.code).toBe("not_a_conversions_destination");
		const reader = await p.issue(["hog_function:read"]);
		expect(
			(await p.call("POST", `/v0/hog_functions/${body.id as string}/test_conversion`, {}, reader))
				.status,
		).toBe(403);
	});
});
