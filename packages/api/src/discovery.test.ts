import { MemoryFlagStore } from "@plovent/flags";
import type { QueryEngine, QueryPlan } from "@plovent/query";
import * as v from "valibot";
import { describe, expect, it } from "vitest";
import { type ApiOptions, handleApi } from "./api.ts";
import { propertyType } from "./discovery.ts";
import { EventList, PropertyList, PropertyValues, SqlSchema } from "./schema.ts";
import { MemoryTokenStore } from "./tokens.ts";

const ADMIN = "admin-secret-for-tests";
const NOW = Date.parse("2026-09-25T12:00:00Z");

/** Answers each discovery query by what it asks for. */
function engine(answers: Record<string, Array<Record<string, unknown>>>) {
	const plans: QueryPlan[] = [];
	const run: QueryEngine = {
		run: async (plan) => {
			plans.push(plan);
			const kind = plan.sql.includes("_present")
				? "promoted"
				: plan.sql.includes("json_object_keys")
					? plan.tables.includes("persons")
						? "person_keys"
						: plan.tables.includes("groups")
							? "group_keys"
							: "keys"
					: plan.sql.includes("AS value")
						? "values"
						: "names";
			return { rows: answers[kind] ?? [], scanned_bytes: 100, files_scanned: 1 };
		},
	};
	return { plans, run };
}

const ANSWERS = {
	names: [
		{ event: "signup", events: 40, last_seen: "2026-09-25T11:00:00.000000Z" },
		{ event: "$pageview", events: 900, last_seen: "2026-09-25T11:59:00.000000Z" },
		{ event: "$pageleave", events: 900, last_seen: "2026-09-25T11:58:00.000000Z" },
	],
	keys: [
		{ key: "$browser", present: 900, nonnull: 900, numbers: 0, booleans: 0, sample: "Chrome" },
		{ key: "price", present: 40, nonnull: 40, numbers: 40, booleans: 0, sample: "12.5" },
		{ key: "paid", present: 40, nonnull: 40, numbers: 0, booleans: 40, sample: "true" },
		{
			key: "signup_at",
			present: 40,
			nonnull: 40,
			numbers: 0,
			booleans: 0,
			sample: "2026-09-01T10:00:00Z",
		},
		{ key: "$set", present: 40, nonnull: 40, numbers: 0, booleans: 0, sample: "{}" },
		{ key: "utm_source", present: 10, nonnull: 10, numbers: 10, booleans: 0, sample: "3" },
	],
	promoted: [
		{ url_present: 900, url_sample: "https://ex.com", referrer_present: 0, lib_present: 940 },
	],
	person_keys: [
		{ key: "email", present: 30, nonnull: 30, numbers: 0, booleans: 0, sample: "a@ex.com" },
	],
	group_keys: [
		{ key: "industry", present: 12, nonnull: 12, numbers: 0, booleans: 0, sample: "finance" },
		{ key: "seats", present: 9, nonnull: 9, numbers: 9, booleans: 0, sample: "40" },
	],
	values: [
		{ value: "Chrome", n: 800 },
		{ value: null, n: 100 },
	],
};

function setup(options: Partial<ApiOptions> = {}, answers: typeof ANSWERS = ANSWERS) {
	const { plans, run } = engine(answers);
	const all: ApiOptions = {
		tokens: new MemoryTokenStore(),
		now: () => NOW,
		engine: run,
		...options,
	};
	const call = async (path: string, token = ADMIN) => {
		const response = await handleApi(
			new Request(`https://example.com${path}`, { headers: { authorization: `Bearer ${token}` } }),
			{ ADMIN_TOKEN: ADMIN, PROJECT_ID: "test" },
			all,
		);
		if (!response) throw new Error("not an API path");
		return { status: response.status, body: (await response.json()) as Record<string, unknown> };
	};
	const issue = async (scopes: string[]) => {
		const response = await handleApi(
			new Request("https://example.com/v0/tokens", {
				method: "POST",
				headers: { authorization: `Bearer ${ADMIN}`, "content-type": "application/json" },
				body: JSON.stringify({ label: "t", scopes }),
			}),
			{ ADMIN_TOKEN: ADMIN },
			all,
		);
		if (!response) throw new Error("not an API path");
		return ((await response.json()) as { token: string }).token;
	};
	return { call, issue, plans };
}

/** What a list holds of each event that the tables count. */
const counted = (events: unknown) =>
	(events as Array<Record<string, unknown>>).map(({ name, volume_30_day, last_seen_at }) => ({
		name,
		volume_30_day,
		last_seen_at,
	}));

/** What a list holds of each property's name and type. */
const typed = (properties: unknown) =>
	(properties as Array<Record<string, unknown>>).map(({ name, property_type, is_numerical }) => ({
		name,
		property_type,
		is_numerical,
	}));

/** The written fields where nothing was written (§4.6). */
const NOTHING_WRITTEN = {
	description: null,
	tags: [],
	verified: false,
	verified_at: null,
	verified_by: null,
	hidden: false,
	updated_at: null,
	updated_by: null,
};

describe("GET /v0/events", () => {
	it("names the last 30 days' events, busiest first, with when each was last seen", async () => {
		const { call, plans } = setup();
		const { status, body } = await call("/v0/events");
		expect(status).toBe(200);
		expect(v.is(EventList, body)).toBe(true);
		expect(counted(body.events)).toEqual([
			{ name: "$pageleave", volume_30_day: 900, last_seen_at: "2026-09-25T11:58:00Z" },
			{ name: "$pageview", volume_30_day: 900, last_seen_at: "2026-09-25T11:59:00Z" },
			{ name: "signup", volume_30_day: 40, last_seen_at: "2026-09-25T11:00:00Z" },
		]);
		// Without the library object, nothing is written about any (§4.6).
		expect((body.events as unknown[])[0]).toMatchObject(NOTHING_WRITTEN);
		expect(plans[0]?.sql).toContain("TIMESTAMP '2026-08-26 12:00:00.000'");
		expect(body.meta).toMatchObject({ scanned_bytes: 100, cached: false });
	});

	it("searches every word, and pages with a cursor bound to its request", async () => {
		const { call } = setup();
		expect((await call("/v0/events?search=PAGE%20view")).body.events).toEqual([
			expect.objectContaining({ name: "$pageview" }),
		]);
		const first = await call("/v0/events?limit=2");
		expect((first.body.events as unknown[]).length).toBe(2);
		const cursor = first.body.next_cursor as string;
		const second = await call(`/v0/events?limit=2&cursor=${cursor}`);
		expect(second.body.events).toEqual([expect.objectContaining({ name: "signup" })]);
		expect(second.body.next_cursor).toBeNull();
		const elsewhere = await call(`/v0/events?search=sign&cursor=${cursor}`);
		expect(elsewhere.body).toMatchObject({ code: "invalid_value", attr: "cursor" });
	});

	it("refuses a parameter it does not take, and a limit out of range", async () => {
		const { call } = setup();
		expect((await call("/v0/events?evnt=x")).body).toMatchObject({
			code: "unknown_field",
			attr: "evnt",
		});
		expect((await call("/v0/events?limit=0")).body).toMatchObject({
			code: "invalid_value",
			attr: "limit",
		});
	});
});

describe("GET /v0/properties", () => {
	it("types properties as PostHog does, leaves out what PostHog leaves out, and adds the promoted ones", async () => {
		const { call } = setup();
		const { status, body } = await call("/v0/properties");
		expect(status).toBe(200);
		expect(v.is(PropertyList, body)).toBe(true);
		expect((body.properties as unknown[])[0]).toMatchObject(NOTHING_WRITTEN);
		// Commonest first: `$lib` is on every event, `$current_url` only on web ones.
		expect(typed(body.properties)).toEqual([
			{ name: "$lib", property_type: "String", is_numerical: false },
			{ name: "$browser", property_type: "String", is_numerical: false },
			{ name: "$current_url", property_type: "String", is_numerical: false },
			{ name: "paid", property_type: "Boolean", is_numerical: false },
			{ name: "price", property_type: "Numeric", is_numerical: true },
			{ name: "signup_at", property_type: "DateTime", is_numerical: false },
			{ name: "utm_source", property_type: "String", is_numerical: false },
		]);
	});

	it("counts what it could not list, past Basin SQL's cap on JSON, and names no property for it", async () => {
		const none = { present: 0, nonnull: 0, numbers: 0, booleans: 0, sample: null };
		const { call } = setup({}, {
			...ANSWERS,
			keys: [...ANSWERS.keys, { ...none, key: null, present: 3 }] as typeof ANSWERS.keys,
			person_keys: [{ ...none, key: null, present: 2 }, ...ANSWERS.person_keys],
		} as typeof ANSWERS);
		const events = await call("/v0/properties");
		expect(v.is(PropertyList, events.body)).toBe(true);
		expect(typed(events.body.properties).map(({ name }) => name)).not.toContain("null");
		expect(events.body.meta).toMatchObject({ unlisted: 3 });
		const people = await call("/v0/properties?type=person");
		expect(typed(people.body.properties).map(({ name }) => name)).toEqual(["email"]);
		expect(people.body.meta).toMatchObject({ unlisted: 2 });
		expect((await setup().call("/v0/properties")).body.meta).not.toHaveProperty("unlisted");
	});

	it("reads only the events asked about, and people as they are now", async () => {
		const { call, plans } = setup();
		await call("/v0/properties?event=signup&event=%24pageview");
		expect(plans.at(-1)?.sql).toContain("event IN ('signup', '$pageview')");
		const people = await call("/v0/properties?type=person");
		expect(typed(people.body.properties)).toEqual([
			{ name: "email", property_type: "String", is_numerical: false },
		]);
		expect((await call("/v0/properties?type=person&event=x")).body).toMatchObject({
			code: "invalid_value",
			attr: "event",
		});
	});

	it("lists a group type's properties, by the index PostHog names it by, as the groups are now", async () => {
		const flags = new MemoryFlagStore();
		await flags.seeGroupTypes(["company", "team"], NOW);
		const { call, plans } = setup({ flags });
		const listed = await call("/v0/properties?type=group&group_type_index=1");
		expect(listed.status, JSON.stringify(listed.body)).toBe(200);
		expect(typed(listed.body.properties)).toEqual([
			{ name: "industry", property_type: "String", is_numerical: false },
			{ name: "seats", property_type: "Numeric", is_numerical: true },
		]);
		expect(plans.at(-1)?.sql).toContain("group_type = 'team'");
		const refusals: Array<[string, Record<string, unknown>]> = [
			["type=group", { code: "missing_field", attr: "group_type_index" }],
			["type=group&group_type_index=3", { attr: "group_type_index" }],
			["type=group&group_type_index=x", { attr: "group_type_index" }],
			["group_type_index=0", { attr: "group_type_index" }],
			["type=group&group_type_index=0&from=-1d", { attr: "from" }],
		];
		for (const [query, problem] of refusals) {
			const refused = await call(`/v0/properties?${query}`);
			expect(refused.status, query).toBe(400);
			expect(refused.body, query).toMatchObject(problem);
		}
	});
});

describe("GET /v0/properties/values", () => {
	it("counts a property's values, and needs the scope for the data they are", async () => {
		const { call, issue } = setup();
		const { status, body } = await call("/v0/properties/values?key=%24browser");
		expect(status).toBe(200);
		expect(v.is(PropertyValues, body)).toBe(true);
		expect(body.values).toEqual([
			{ value: "Chrome", count: 800 },
			{ value: null, count: 100 },
		]);
		const reader = await issue(["query:read"]);
		expect((await call("/v0/properties/values?key=%24browser", reader)).body).toMatchObject({
			code: "missing_scope",
			extra: { scope: "event:read" },
		});
		const events = await issue(["event:read"]);
		expect((await call("/v0/properties/values?key=%24browser", events)).status).toBe(200);
		expect((await call("/v0/properties/values?key=email&type=person", events)).body).toMatchObject({
			extra: { scope: "person:read" },
		});
	});

	it("counts a group property's values with group:read, the groups' data", async () => {
		const flags = new MemoryFlagStore();
		await flags.seeGroupTypes(["company"], NOW);
		const { call, issue, plans } = setup({ flags });
		const path = "/v0/properties/values?key=industry&type=group&group_type_index=0";
		const counted = await call(path);
		expect(counted.status, JSON.stringify(counted.body)).toBe(200);
		expect(v.is(PropertyValues, counted.body)).toBe(true);
		expect(counted.body).toMatchObject({ key: "industry", type: "group", group_type_index: 0 });
		expect(plans.at(-1)?.sql).toContain("group_type = 'company'");
		expect((await call(path, await issue(["event:read"]))).body).toMatchObject({
			extra: { scope: "group:read" },
		});
		expect((await call(path, await issue(["group:read"]))).status).toBe(200);
	});

	it("refuses a property kept in a column of its own, as a question does", async () => {
		const { call } = setup();
		const { status, body } = await call("/v0/properties/values?key=%24groups");
		expect(status).toBe(400);
		expect(body).toMatchObject({ code: "invalid_value", attr: "key" });
		expect(body.detail).toMatch(/`groups` column/);
		expect((await call("/v0/properties/values?key=%24groups&type=person")).status).toBe(200);
	});

	it("says the key is required", async () => {
		const { call } = setup();
		expect((await call("/v0/properties/values")).body).toMatchObject({
			code: "missing_field",
			attr: "key",
		});
	});
});

describe("GET /v0/schema", () => {
	it("describes the virtual tables, and says SQL is not here without its parser", async () => {
		const { call } = setup();
		const { status, body } = await call("/v0/schema");
		expect(status).toBe(200);
		expect(v.is(SqlSchema, body)).toBe(true);
		expect((body.tables as Array<{ name: string }>).map((t) => t.name)).toEqual([
			"events",
			"persons",
			"groups",
		]);
		expect(body.available).toBe(false);
		expect(body.promoted).toContainEqual({ property: "$current_url", column: "current_url" });
	});
});

describe("a property's type", () => {
	const row = (fields: Record<string, unknown>) => ({
		present: 1,
		nonnull: 1,
		numbers: 0,
		booleans: 0,
		...fields,
	});
	it("is DateTime for a recent unix time under a time-like name, as PostHog decides", () => {
		expect(
			propertyType("created_at", row({ numbers: 1, sample: String(NOW / 1000 - 60) }), NOW),
		).toBe("DateTime");
		expect(propertyType("created_at", row({ numbers: 1, sample: "12" }), NOW)).toBe("Numeric");
		expect(propertyType("amount", row({ numbers: 1, sample: String(NOW / 1000) }), NOW)).toBe(
			"Numeric",
		);
	});
	it("is String when values disagree", () => {
		expect(propertyType("mixed", row({ nonnull: 2, numbers: 1, sample: "x" }), NOW)).toBe("String");
	});
});

/**
 * The type PostHog's ingestion gives one value under a key, as discovery
 * decides it: the row `eventProperties` counts for a key holding just that
 * value (`packages/query/src/discovery.ts`, its `ltrim(rtrim(…))` trimming
 * spaces), typed by `propertyType`.
 */
function detect(key: string, value: unknown): string {
	const text = value === null ? null : typeof value === "string" ? value : JSON.stringify(value);
	const trimmed = text?.replace(/^ +| +$/g, "");
	return propertyType(
		key,
		{
			present: 1,
			nonnull: text === null ? 0 : 1,
			numbers: typeof value === "number" ? 1 : 0,
			booleans: typeof value === "boolean" ? 1 : 0,
			boolean_like:
				trimmed !== undefined && ["true", "false", "TRUE", "FALSE"].includes(trimmed) ? 1 : 0,
			sample: text,
		},
		NOW,
	);
}

/** A unix time of now, in seconds: `Utc::now().timestamp_millis() as u64 / 1000`. */
const RECENT = Math.floor(NOW / 1000);

/**
 * PostHog's ingestion's type detection, ported case by case from
 * `rust/property-defs-rs/tests/types.rs` at `019dfc5109`: every value of
 * its timestamp, rejection, `utm`, MCP protocol and key-case tests, under
 * its keys, `Utc::now()` this file's `NOW`.
 */
describe("a property's type, as PostHog's ingestion detects it", () => {
	it("is DateTime for a date-like string under any key, and for a recent unix time under a time-like one (test_property_timestamp_detection)", () => {
		for (const value of [
			"2025-03-11T09:48:12.863948+00:00",
			"2023-12-13T15:45:30Z",
			"2023-12-13T15:45:30.123Z",
			"2023-12-13T15:45:30+00:00",
			"2023-12-13T15:45:30-07:00",
			"2023/12/13 15:45:30Z",
			"2023/12/13 15:45:30",
			"12-13-2023 15:45:30-07:00",
			"12/13/2023 15:45:30-07",
			"2023/12/13 15:45:30",
			"2023-12-13 15:45:30",
			"12/13/2023T15:45:30",
			"2023-13-12T15:45:30",
			"2023-12-13",
			"2023/12/13",
			"12-13-2023",
			"12/13/2023",
		]) {
			expect(detect("random_property", value), value).toBe("DateTime");
		}
		for (const key of [
			"time",
			"timestamp",
			"TIMESTAMP",
			"created_time",
			"sent_at",
			"random_property_has_datetime_value",
			"updatedAt",
			"last-seen-at",
			"sent_date",
		]) {
			expect(detect(key, RECENT), key).toBe("DateTime");
		}
	});

	it("is no DateTime for text that is no date, for a boolean's text, or for an old or unkeyed unix time (test_property_timestamp_rejections)", () => {
		for (const [key, value] of [
			["timestamp", "15:45:30"],
			["signup_date", "not a date"],
			["created_at", "not a date"],
			["timestamp", "any value"],
			["created_time", "any value"],
			["sent_at", "any value"],
			["date_of_purchase", "any value"],
			["signup_date", "not a date but classified due to trigger tokens in key"],
		] as const) {
			expect(detect(key, value), `${key}: ${value}`).toBe("String");
		}
		for (const [key, value] of [
			["signup_date", "true"],
			["timestamp", "false"],
			["updatedAt", "true"],
			["posthog_is_awesome", "FALSE"],
		] as const) {
			expect(detect(key, value), `${key}: ${value}`).toBe("Boolean");
		}
		for (const key of [
			"timestamp",
			"TIMESTAMP",
			"user_timestamp",
			"user_TIMESTAMP",
			"timestampValue",
			"time",
			"TIME",
			"created_time",
			"created_at",
			"createdAt",
			"updated_at",
			"created_TIME",
			"timeValue",
			"sent-at",
			"updated-at",
			"was_detected_at",
		]) {
			expect(detect(key, 1639400730), key).toBe("Numeric");
		}
		expect(detect("hedgehogs_enumerated", RECENT)).toBe("Numeric");
		expect(detect("thyme_stamp", RECENT)).toBe("Numeric");
		expect(detect("count", 42)).toBe("Numeric");
		expect(detect("amount", 100)).toBe("Numeric");
	});

	it("is String for every `$initial_utm_*`, whatever its value (test_initial_utm_properties_always_string)", () => {
		for (const [key, value] of [
			["$initial_utm_campaign", "2025-03-11T09:48:12.863948+00:00"],
			["$initial_utm_source", "2023-12-13"],
			["$initial_utm_medium", "2023-12-13T15:45:30Z"],
			["$initial_utm_content", 12345],
			["$initial_utm_term", 42],
			["$initial_utm_campaign", "true"],
			["$initial_utm_source", true],
			["$initial_utm_campaign", "summer_sale"],
			["$initial_utm_source", "google"],
			["$initial_utm_medium", "cpc"],
			["$initial_utm_content", "banner_ad"],
			["$initial_utm_term", "running+shoes"],
		] as const) {
			expect(detect(key, value), `${key}: ${String(value)}`).toBe("String");
		}
	});

	it("is String for every bare `utm_*` too (test_bare_utm_properties_still_string)", () => {
		for (const [key, value] of [
			["utm_source", "2025-03-11T09:48:12.863948+00:00"],
			["utm_campaign", 12345],
			["utm_medium", "true"],
			["utm_content", "google"],
		] as const) {
			expect(detect(key, value), `${key}: ${String(value)}`).toBe("String");
		}
	});

	it.each(["2026-07-28", "2025-06-18", "draft"])(
		"is String for `$mcp_protocol_version` %s, a revision's name and no date (test_mcp_protocol_version_always_string)",
		(value) => {
			expect(detect("$mcp_protocol_version", value)).toBe("String");
		},
	);

	it.each([
		["UTM_Source", "utm_source", 12345, "String"],
		["$Initial_UTM_Campaign", "$initial_utm_campaign", "2023-12-13", "String"],
		["$FEATURE/My-Flag", "$feature/my-flag", true, "String"],
		["$Feature_Flag_Response", "$feature_flag_response", true, "String"],
		["$Survey_Response_2", "$survey_response_2", 7, "String"],
		["Created_At", "created_at", RECENT, "DateTime"],
		["UTM_Sourceǅ", "utm_sourceǆ", 12345, "String"],
	] as const)(
		"reads %s as its lower case, %s (test_property_type_detection_normalizes_key_case)",
		(mixed, lower, value, type) => {
			expect(detect(mixed, value)).toBe(type);
			expect(detect(lower, value)).toBe(type);
		},
	);
});

/**
 * A person's push subscriptions, one property per device, which PostHog's
 * ingestion never defines (`test_push_subscription_person_properties_skip_
 * property_definition`, `rust/property-defs-rs/tests/types.rs` at
 * `019dfc5109`): left out of a person's properties, whichever of `$set` and
 * `$set_once` set them, as people are read as they are now.
 */
describe("GET /v0/properties?type=person, as PostHog's ingestion defines people's properties", () => {
	it.each(["$set", "$set_once"])("leaves out the push subscriptions %s set", async () => {
		const keys = [
			"$device_push_subscription_my-app",
			"$device_push_subscription_my-app:0123456789abcdef",
			"email",
		].map((key) => ({ key, present: 1, nonnull: 1, numbers: 0, booleans: 0, sample: "x" }));
		const { call } = setup({ engine: engine({ ...ANSWERS, person_keys: keys }).run });
		const { status, body } = await call("/v0/properties?type=person");
		expect(status).toBe(200);
		expect(typed(body.properties).map((property) => property.name)).toEqual(["email"]);
	});
});
