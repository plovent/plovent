/**
 * Event and property definitions through the API (API.md §4.6): PostHog's
 * own cases, then plovent's.
 *
 * Ported from `posthog/api/test/test_event_definition.py` and
 * `posthog/api/test/test_property_definition.py` at `019dfc5109`, each
 * `it` naming the case it ports, and the tag case of
 * `services/mcp/tests/unit/event-definition-tag-length.test.ts`. They run
 * through `handleApi` over a real `LibraryDO` on `node:sqlite`, the tables'
 * lists answered by DuckDB over events made here. Where PostHog writes a
 * definition with the ORM, these send the events that would have made it,
 * or write one (`PATCH`, or the object's own tables, `work`). Where PostHog
 * answers differently on purpose, the case says so:
 *
 * - names, not UUIDs, find a definition, and `PATCH` makes one, so a
 *   create is a `PATCH` answered 200;
 * - a list is cursored, not counted, and ordered by what the window holds
 *   (busiest events, then the team's verified properties, then the
 *   commonest), so PostHog's order is asserted where the two agree and a
 *   set where PostHog's own test sorts;
 * - no virtual properties are appended, and no `is_seen_on_filtered_events`
 *   is kept: `event` narrows the list to those seen on those events;
 * - another project's written definitions are another object's, and the
 *   tables answer each project only its own rows.
 *
 * Not ported, with why, in API.md §4.6: label aliases and search's length
 * order, ordering, `names`, `event_type`, `exclude_stale`,
 * `excluded_properties`, `exclude_core_properties`, `is_feature_flag`,
 * `seen_together`, bulk actions, `primary_properties`, enterprise
 * refusals, access control, timeouts and Postgres plans.
 */

import { MemoryFlagStore } from "@plovent/flags";
import { LOCAL_CATALOG } from "@plovent/query";
import { type Made, type MadeGroup, type MadePerson, madeEngine } from "@plovent/query/made";
import * as v from "valibot";
import { afterAll, describe, expect, it } from "vitest";
import { nodeSql } from "../../destinations/src/sql.fixture.ts";
import { memoryEndpointCache } from "./endpoints.ts";
import { type Json, libraryProject, type ProjectOptions } from "./library.fixture.ts";
import {
	EventDefinition,
	EventDefinitionWritten,
	EventList,
	PropertyDefinition,
	PropertyDefinitionWritten,
	PropertyList,
	PropertyValues,
} from "./schema.ts";

const LOCAL = { catalog: LOCAL_CATALOG, dialect: "duckdb" } as const;

const cleanups: Array<() => void> = [];
afterAll(() => {
	for (const done of cleanups) done();
});

type Sql = ReturnType<typeof nodeSql>;

interface Deployed extends ProjectOptions {
	groups?: MadeGroup[];
	persons?: MadePerson[];
	/** The object's SQL, to share with another location of the same project. */
	sql?: Sql;
}

/** A project over these events, its library object on `node:sqlite`, DuckDB answering its lists. */
function deployment(events: Made[], options: Deployed = {}) {
	const { groups = [], persons = [], sql = nodeSql(), ...rest } = options;
	const { engine, done } = madeEngine(events, groups, persons);
	cleanups.push(done);
	return { ...libraryProject(sql, { engine, build: LOCAL, ...rest }), sql };
}

const names = (body: Json, list: "events" | "properties") =>
	(body[list] as Array<{ name: string }>).map((one) => one.name);

/** Every page of a list, by its cursor: the names on each page. */
async function pages(
	call: ReturnType<typeof deployment>["call"],
	path: string,
	list: "events" | "properties",
): Promise<string[][]> {
	const out: string[][] = [];
	let cursor: string | null = null;
	do {
		const joint = path.includes("?") ? "&" : "?";
		const { status, body } = await call(
			"GET",
			cursor === null ? path : `${path}${joint}cursor=${cursor}`,
		);
		expect(status, JSON.stringify(body)).toBe(200);
		out.push(names(body, list));
		cursor = body.next_cursor as string | null;
	} while (cursor !== null);
	return out;
}

// ---------------------------------------------------------------------------
// PostHog's event definition cases.

/** `test_event_definition.py`'s frozen day, and its definitions' last sightings as events. */
const EVENT_DAY = "2020-01-02T00:00:00Z";
const sighted = (event: string, at: string): Made => ({ person: "abc", event, at, properties: {} });
const SIGHTED: Made[] = [
	sighted("installed_app", "2020-01-01 00:00:00"),
	sighted("rated_app", "2019-12-21 00:00:00"),
	sighted("purchase", "2019-12-30 00:00:00"),
	sighted("entered_free_trial", "2020-01-01 23:00:00"),
	sighted("$pageview", "2020-01-01 22:56:00"),
];

/** Its six definitions: five the events made, and `watched_movie`, never seen, written. */
async function eventDefinitions(options: Deployed = {}) {
	const p = deployment(SIGHTED, { at: EVENT_DAY, ...options });
	const made = await p.call("PATCH", "/v0/events/watched_movie", {});
	expect(made.status, JSON.stringify(made.body)).toBe(200);
	return p;
}

describe("event definitions, PostHog's cases (test_event_definition.py)", () => {
	it("lists every definition, the written one not seen among them (test_list_event_definitions)", async () => {
		const p = await eventDefinitions();
		const { status, body } = await p.call("GET", "/v0/events");
		expect(status).toBe(200);
		expect(v.is(EventList, body)).toBe(true);
		expect(names(body, "events").sort()).toEqual(
			[
				"$pageview",
				"entered_free_trial",
				"installed_app",
				"purchase",
				"rated_app",
				"watched_movie",
			].sort(),
		);
		// PostHog's `last_seen_at` of one never ingested is null; here, of one not seen in 30 days.
		expect((body.events as Json[]).find((event) => event.name === "watched_movie")).toMatchObject({
			volume_30_day: 0,
			last_seen_at: null,
		});
		expect((body.events as Json[]).find((event) => event.name === "rated_app")).toMatchObject({
			volume_30_day: 1,
			last_seen_at: "2019-12-21T00:00:00Z",
		});
	});

	it("lists a project's own and never another's (test_list_event_definitions_scopes_by_project_across_environments)", async () => {
		const p = await eventDefinitions();
		const other = deployment(SIGHTED, { at: EVENT_DAY, id: "other" });
		await p.call("PATCH", "/v0/events/from_this_project", {});
		await other.call("PATCH", "/v0/events/from_other_project", {});
		const listed = names((await p.call("GET", "/v0/events")).body, "events");
		expect(listed).toContain("from_this_project");
		expect(listed).not.toContain("from_other_project");
		// The tables hold the other project's events too: each counts only its own.
		const own = (await p.call("GET", "/v0/events/installed_app")).body;
		expect(own.volume_30_day).toBe(1);
	});

	it("never shows another project's definitions, and refuses a project the deployment does not have (test_cant_see_event_definitions_for_another_team)", async () => {
		const p = await eventDefinitions();
		const other = deployment(SIGHTED, { at: EVENT_DAY, id: "other" });
		await other.call("PATCH", "/v0/events/should_be_invisible", {});
		const listed = names((await p.call("GET", "/v0/events")).body, "events");
		expect(listed.filter((name) => name.includes("should_be_invisible"))).toEqual([]);
		// PostHog's 403 for a project the user cannot reach; here a deployment of one has no other.
		const elsewhere = await p.call("GET", "/v0/events?project=other");
		expect(elsewhere.status).toBe(404);
	});

	it("keeps those carrying any of the tags asked, each once, a page at a time (test_list_event_definitions_filtered_by_tag_pages_in_sql)", async () => {
		const p = await eventDefinitions();
		for (const name of ["installed_app", "purchase"])
			await p.call("PATCH", `/v0/events/${name}`, { tags: ["billing"] });
		await p.call("PATCH", "/v0/events/installed_app", { tags: ["billing", "revenue"] });
		const first = await p.call("GET", "/v0/events?tags=billing&tags=revenue&limit=1");
		expect(first.status, JSON.stringify(first.body)).toBe(200);
		expect(names(first.body, "events")).toEqual(["installed_app"]);
		expect(
			(await pages(p.call, "/v0/events?tags=billing&tags=revenue&limit=1", "events")).flat(),
		).toEqual(["installed_app", "purchase"]);
	});

	it("forgets what was written on DELETE (test_delete_event_definition)", async () => {
		const p = await eventDefinitions();
		await p.call("PATCH", "/v0/events/test_event", { description: "a test" });
		expect((await p.call("GET", "/v0/events/test_event")).status).toBe(200);
		const deleted = await p.call("DELETE", "/v0/events/test_event");
		expect(deleted.status).toBe(204);
		expect((await p.call("GET", "/v0/events/test_event")).status).toBe(404);
		expect(names((await p.call("GET", "/v0/events")).body, "events")).not.toContain("test_event");
	});

	it("pages through them a hundred at a time, by its cursor (test_pagination_of_event_definitions)", async () => {
		const p = await eventDefinitions();
		for (let i = 1; i <= 300; i++)
			p.work.definitions.writeEvent(`z_event_${i}`, { by: "test", now: Date.parse(EVENT_DAY) });
		const listed = await pages(p.call, "/v0/events", "events");
		expect(listed.map((page) => page.length)).toEqual([100, 100, 100, 6]);
		expect(listed[0]?.slice(0, 2)).toEqual(["$pageview", "entered_free_trial"]);
		// PostHog's checkpoints: each later page starts where its name order says.
		expect(listed.slice(1).map((page) => page[0])).toEqual([
			"z_event_184",
			"z_event_274",
			"z_event_94",
		]);
	});

	it("searches every word, in any case (test_query_event_definitions)", async () => {
		const p = await eventDefinitions();
		const found = async (search: string) =>
			names((await p.call("GET", `/v0/events?search=${search}`)).body, "events");
		expect((await found("app")).sort()).toEqual(["installed_app", "rated_app"]);
		expect((await found("App")).sort()).toEqual(["installed_app", "rated_app"]);
		expect(await found("free tri")).toEqual(["entered_free_trial"]);
		expect(await found("free%20tri%20")).toEqual(["entered_free_trial"]);
		expect(await found("ed mov")).toEqual(["watched_movie"]);
	});

	it("reads a blank search as none (test_whitespace_search_does_not_change_default_ordering)", async () => {
		const p = await eventDefinitions();
		const plain = names((await p.call("GET", "/v0/events")).body, "events");
		expect(names((await p.call("GET", "/v0/events?search=%20%20")).body, "events")).toEqual(plain);
	});

	it("verifies one (test_update_event_definition_with_taxonomy_entitlement)", async () => {
		const p = await eventDefinitions();
		const { status, body } = await p.call("PATCH", "/v0/events/test_event", { verified: true });
		expect(status, JSON.stringify(body)).toBe(200);
		expect(v.is(EventDefinitionWritten, body)).toBe(true);
		expect(body.verified).toBe(true);
	});

	it("makes one before its first event, never seen (test_create_event_definition_basic)", async () => {
		const p = await eventDefinitions();
		const made = await p.call("PATCH", "/v0/events/my_custom_event", {});
		expect(made.status).toBe(200);
		expect(made.body.name).toBe("my_custom_event");
		const { status, body } = await p.call("GET", "/v0/events/my_custom_event");
		expect(status).toBe(200);
		expect(v.is(EventDefinition, body)).toBe(true);
		expect(body).toMatchObject({ name: "my_custom_event", volume_30_day: 0, last_seen_at: null });
	});

	it("makes one with its tags (test_create_event_definition_with_tags)", async () => {
		const p = await eventDefinitions();
		const made = await p.call("PATCH", "/v0/events/tagged_event", {
			tags: ["important", "production"],
		});
		expect(made.status).toBe(200);
		expect(made.body.name).toBe("tagged_event");
		expect((await p.call("GET", "/v0/events/tagged_event")).body.tags).toEqual([
			"important",
			"production",
		]);
	});

	it("finds one by its name (test_by_name_returns_event_definition)", async () => {
		const p = await eventDefinitions();
		const { status, body } = await p.call("GET", "/v0/events/installed_app");
		expect(status).toBe(200);
		expect(body.name).toBe("installed_app");
	});

	it("is 404 for a name neither seen nor written (test_by_name_not_found)", async () => {
		const p = await eventDefinitions();
		expect((await p.call("GET", "/v0/events/nonexistent")).status).toBe(404);
	});

	it("sets its primary property (test_update_event_definition_primary_property)", async () => {
		const p = await eventDefinitions();
		await p.call("PATCH", "/v0/events/checkout_started", {});
		const { status, body } = await p.call("PATCH", "/v0/events/checkout_started", {
			primary_property: "checkout_id",
		});
		expect(status).toBe(200);
		expect(body.primary_property).toBe("checkout_id");
		expect((await p.call("GET", "/v0/events/checkout_started")).body.primary_property).toBe(
			"checkout_id",
		);
	});

	it("clears its primary property with null (test_clear_event_definition_primary_property)", async () => {
		const p = await eventDefinitions();
		await p.call("PATCH", "/v0/events/checkout_started", { primary_property: "checkout_id" });
		const { status, body } = await p.call("PATCH", "/v0/events/checkout_started", {
			primary_property: null,
		});
		expect(status).toBe(200);
		expect(body.primary_property).toBeNull();
		expect((await p.call("GET", "/v0/events/checkout_started")).body.primary_property).toBeNull();
	});

	it("writes one in its own project alone (test_create_event_definition_cross_team_isolation)", async () => {
		const p = await eventDefinitions();
		const other = deployment(SIGHTED, { at: EVENT_DAY, id: "other" });
		expect((await p.call("PATCH", "/v0/events/team_specific_event", {})).status).toBe(200);
		expect((await p.call("GET", "/v0/events/team_specific_event")).status).toBe(200);
		expect((await other.call("GET", "/v0/events/team_specific_event")).status).toBe(404);
	});
});

// ---------------------------------------------------------------------------
// PostHog's property definition cases.

/** A day inside every property window here: the last seven days of `PROPERTY_DAY`. */
const PROPERTY_DAY = "2026-10-07T12:00:00Z";
const on = (event: string, properties: Record<string, unknown>, person = "p1"): Made => ({
	person,
	event,
	at: "2026-10-06 12:00:00",
	properties,
});

/**
 * `test_property_definition.py`'s `setUp`, as events: `$browser` and
 * `first_visit` seen with `$pageview`, `first_visit` with `another_event`
 * too (its `EventProperty` rows), the rest on an event of their own; and
 * `$initial_referrer` and `$session_entry_utm_source`, which it defines and
 * leaves out of event properties.
 */
const SET_UP: Made[] = [
	on("$pageview", { $browser: "Chrome", first_visit: "yes" }),
	on("another_event", { first_visit: "yes" }),
	on("other_event", {
		$current_url: "https://example.com/",
		$lib: "web",
		$browser_version: "120",
		is_first_movie: "no",
		app_rating: 4,
		plan: "free",
		purchase_value: 12.5,
		purchase: 1,
		$initial_referrer: "$direct",
		$session_entry_utm_source: "google",
	}),
];

/** Its `EXPECTED_PROPERTY_DEFINITIONS`. */
const EXPECTED_PROPERTIES = [
	{ name: "$browser", is_numerical: false },
	{ name: "$current_url", is_numerical: false },
	{ name: "$lib", is_numerical: false },
	{ name: "$browser_version", is_numerical: false },
	{ name: "is_first_movie", is_numerical: false },
	{ name: "app_rating", is_numerical: true },
	{ name: "plan", is_numerical: false },
	{ name: "purchase", is_numerical: true },
	{ name: "purchase_value", is_numerical: true },
	{ name: "first_visit", is_numerical: false },
];

const byName = (a: { name: string }, b: { name: string }) => (a.name < b.name ? -1 : 1);

/** Each property once, so that the list's order is the names', as PostHog's is. */
const ONCE_EACH: Made[] = [
	on("one_event", {
		$browser: "Chrome",
		first_visit: "yes",
		$current_url: "https://example.com/",
		$lib: "web",
		$browser_version: "120",
		is_first_movie: "no",
		app_rating: 4,
		plan: "free",
		purchase_value: 12.5,
		purchase: 1,
		$initial_referrer: "$direct",
		$session_entry_utm_source: "google",
	}),
];

function properties(events: Made[] = SET_UP, options: Deployed = {}) {
	return deployment(events, { at: PROPERTY_DAY, ...options });
}

describe("property definitions, PostHog's cases (test_property_definition.py)", () => {
	it("reads back a type written (test_individual_property_formats)", async () => {
		const p = properties();
		await p.call("PATCH", "/v0/properties/event/timestamp_property", { property_type: "DateTime" });
		const { status, body } = await p.call("GET", "/v0/properties/event/timestamp_property");
		expect(status, JSON.stringify(body)).toBe(200);
		expect(v.is(PropertyDefinition, body)).toBe(true);
		expect(body.property_type).toBe("DateTime");
	});

	it("lists the window's properties, what PostHog leaves out left out (test_list_property_definitions)", async () => {
		const p = properties();
		const { status, body } = await p.call("GET", "/v0/properties");
		expect(status).toBe(200);
		expect(v.is(PropertyList, body)).toBe(true);
		const listed = (body.properties as Array<{ name: string; is_numerical: boolean }>)
			.map(({ name, is_numerical }) => ({ name, is_numerical }))
			.sort(byName);
		expect(listed).toEqual([...EXPECTED_PROPERTIES].sort(byName));
	});

	it("lists every one, with no search (test_list_all_property_definitions_without_search)", async () => {
		const p = properties();
		expect(names((await p.call("GET", "/v0/properties")).body, "properties").sort()).toEqual(
			[
				"$browser",
				"$browser_version",
				"$current_url",
				"$lib",
				"app_rating",
				"first_visit",
				"is_first_movie",
				"plan",
				"purchase",
				"purchase_value",
			].sort(),
		);
	});

	it("leaves out the person property setters (test_list_property_definitions_omits_person_property_setters)", async () => {
		const p = properties([
			...SET_UP,
			on("$identify", { $set: { plan: "pro" }, $set_once: { first: "x" } }),
		]);
		const listed = names((await p.call("GET", "/v0/properties?search=set")).body, "properties");
		expect(listed).not.toContain("$set");
		expect(listed).not.toContain("$set_once");
	});

	it("lists the numerical alone (test_list_numerical_property_definitions)", async () => {
		const p = properties();
		const listed = names(
			(await p.call("GET", "/v0/properties?is_numerical=true")).body,
			"properties",
		);
		expect(listed.sort()).toEqual(["app_rating", "purchase", "purchase_value"]);
	});

	it("pages through them a hundred at a time, by its cursor (test_pagination_of_property_definitions)", async () => {
		const p = properties(ONCE_EACH);
		for (let i = 1; i <= 300; i++)
			p.work.definitions.writeProperty(
				{ type: "event", group_type_index: null },
				`z_property_${i}`,
				{
					by: "test",
					now: Date.parse(PROPERTY_DAY),
				},
			);
		const listed = await pages(p.call, "/v0/properties", "properties");
		expect(listed.map((page) => page.length)).toEqual([100, 100, 100, 10]);
		expect(listed[0]?.slice(0, 2)).toEqual(["$browser", "$browser_version"]);
		expect(listed.slice(1).map((page) => page[0])).toEqual([
			"z_property_180",
			"z_property_270",
			"z_property_90",
		]);
	});

	it("never lists another project's (test_cant_see_property_definitions_for_another_team)", async () => {
		const p = properties();
		const other = properties(SET_UP, { id: "other" });
		for (let i = 0; i < 5; i++)
			await other.call("PATCH", `/v0/properties/event/should_be_invisible_${i}`, {});
		const listed = names((await p.call("GET", "/v0/properties")).body, "properties");
		expect(listed.filter((name) => name.includes("should_be_invisible"))).toEqual([]);
		expect((await p.call("GET", "/v0/properties?project=other")).status).toBe(404);
	});

	it.each([
		["firs", ["first_visit", "is_first_movie"]],
		["p ting", ["app_rating"]],
		["brow ver", ["$browser_version"]],
		["$cur", ["$current_url"]],
		["hase ", ["purchase", "purchase_value"]],
		["brow", ["$browser", "$browser_version"]],
	])(
		"searches %j for its words (test_property_search_returns_expected_results)",
		async (search, expected) => {
			const p = properties();
			const { status, body } = await p.call(
				"GET",
				`/v0/properties?search=${encodeURIComponent(search)}`,
			);
			expect(status).toBe(200);
			expect(names(body, "properties")).toEqual(expected);
		},
	);

	it("reads a blank search as none (test_whitespace_search_does_not_change_default_ordering)", async () => {
		const p = properties();
		const plain = names((await p.call("GET", "/v0/properties")).body, "properties");
		expect(names((await p.call("GET", "/v0/properties?search=%20%20")).body, "properties")).toEqual(
			plain,
		);
	});

	it("narrows to those seen on the events asked about, with a search too (test_is_event_property_filter)", async () => {
		const p = properties();
		expect(names((await p.call("GET", "/v0/properties?search=firs")).body, "properties")).toEqual([
			"first_visit",
			"is_first_movie",
		]);
		// PostHog's `event_names` with `filter_by_event_names=true`.
		expect(
			names((await p.call("GET", "/v0/properties?event=%24pageview")).body, "properties").sort(),
		).toEqual(["$browser", "first_visit"]);
		expect(
			names(
				(await p.call("GET", "/v0/properties?search=firs&event=%24pageview")).body,
				"properties",
			),
		).toEqual(["first_visit"]);
	});

	/** `test_person_property_filters`' definitions, as people and an event. */
	const PERSON_FILTERS: Deployed = {
		persons: [
			{
				key: "p1",
				properties: {
					"person property": "x",
					$initial_referrer: "x",
					another: "x",
					$os: "x",
					$initial_os: "x",
					$browser: "x",
					$initial_browser: "x",
				},
			},
		],
	};

	it.each([
		[
			"type=person",
			[
				"$browser",
				"$initial_browser",
				"$initial_os",
				"$initial_referrer",
				"$os",
				"another",
				"person property",
			],
		],
		["type=person&search=prop", ["person property"]],
		["search=prop", ["event property"]],
		["type=person&search=initial%20os", ["$initial_os"]],
	])(
		"lists people's properties as asked, %s (test_person_property_filters)",
		async (query, expected) => {
			const p = properties([on("some_event", { "event property": "x" })], PERSON_FILTERS);
			const { status, body } = await p.call("GET", `/v0/properties?${query}`);
			expect(status, JSON.stringify(body)).toBe(200);
			expect(names(body, "properties")).toEqual(expected);
		},
	);

	it("finds `email` by `email a`, its words (test_person_property_search_matches_label_alias)", async () => {
		const p = properties([on("some_event", {})], {
			persons: [{ key: "p1", properties: { email: "a@example.com" } }],
		});
		const { body } = await p.call("GET", "/v0/properties?type=person&search=email%20a");
		expect(names(body, "properties")).toContain("email");
	});

	it("refuses a group's properties without its index (test_viewset_runs_query_serializer_validation)", async () => {
		const p = properties();
		const { status, body } = await p.call("GET", "/v0/properties?type=group");
		expect(status).toBe(400);
		expect(String(body.detail)).toContain("group_type_index");
	});

	/** `test_group_property_filter`'s definitions, as groups of types at indexes 1 and 2. */
	async function groupProperties() {
		const flags = new MemoryFlagStore();
		await flags.seeGroupTypes(["organization", "company", "project"], Date.parse(PROPERTY_DAY));
		return properties([on("some_event", {})], {
			flags,
			groups: [
				{
					type: "company",
					key: "c1",
					properties: { "group1 property": "x", "group1 another": "y" },
					at: "2026-10-01",
				},
				{ type: "project", key: "r1", properties: { "group2 property": "z" }, at: "2026-10-01" },
			],
		});
	}

	// PostHog appends `$group_key`, `$virt_revenue` and `$virt_mrr`: no virtual properties are appended here.
	it.each([
		["type=group&group_type_index=1", ["group1 another", "group1 property"]],
		["type=group&group_type_index=2", ["group2 property"]],
		["type=group&search=prop&group_type_index=1", ["group1 property"]],
	])(
		"lists a group type's properties, %s (test_group_property_filter)",
		async (query, expected) => {
			const p = await groupProperties();
			const { status, body } = await p.call("GET", `/v0/properties?${query}`);
			expect(status, JSON.stringify(body)).toBe(200);
			expect(names(body, "properties")).toEqual(expected);
		},
	);

	it("finds a flag's property beside its namesake (test_feature_flag_property_filter)", async () => {
		const p = properties([on("some_event", { plan: "free", "$feature/plan": "variant" })]);
		const listed = names((await p.call("GET", "/v0/properties?search=plan")).body, "properties");
		expect(listed.sort()).toEqual(["$feature/plan", "plan"]);
	});

	it("forgets what was written on DELETE (test_delete_property_definition)", async () => {
		const p = properties();
		await p.call("PATCH", "/v0/properties/event/test_property", { property_type: "String" });
		const deleted = await p.call("DELETE", "/v0/properties/event/test_property");
		expect(deleted.status).toBe(204);
		expect((await p.call("GET", "/v0/properties/event/test_property")).status).toBe(404);
	});

	it("types one Numeric, which `is_numerical` follows (test_update_property_definition_without_taxonomy_entitlement)", async () => {
		const p = properties();
		await p.call("PATCH", "/v0/properties/event/test_property", { property_type: "String" });
		const { status, body } = await p.call("PATCH", "/v0/properties/event/test_property", {
			property_type: "Numeric",
		});
		expect(status, JSON.stringify(body)).toBe(200);
		expect(v.is(PropertyDefinitionWritten, body)).toBe(true);
		expect(body.property_type).toBe("Numeric");
		expect((await p.call("GET", "/v0/properties/event/test_property")).body).toMatchObject({
			property_type: "Numeric",
			is_numerical: true,
		});
	});

	it("types one and verifies it in one write (test_update_property_definition_with_taxonomy_entitlement)", async () => {
		const p = properties();
		await p.call("PATCH", "/v0/properties/event/test_property", { property_type: "String" });
		const { status, body } = await p.call("PATCH", "/v0/properties/event/test_property", {
			property_type: "Numeric",
			verified: true,
		});
		expect(status).toBe(200);
		expect(body).toMatchObject({ property_type: "Numeric", verified: true });
		expect((await p.call("GET", "/v0/properties/event/test_property")).body).toMatchObject({
			is_numerical: true,
		});
	});

	/** `TestPropertyDefinitionQuerySerializer`, as the list reads its query: four group types to name. */
	async function validated(query: string): Promise<number> {
		const flags = new MemoryFlagStore();
		await flags.seeGroupTypes(["a", "b", "c", "d"], Date.parse(PROPERTY_DAY));
		const p = properties([on("some_event", {})], { flags });
		return (await p.call("GET", `/v0/properties${query}`)).status;
	}

	it.each([
		["defaults", ""],
		["event with event_names", "?type=event&event=foo&event=bar"],
		["person", "?type=person"],
		["group with valid index", "?type=group&group_type_index=3"],
	])(
		"takes a valid query: %s (TestPropertyDefinitionQuerySerializer.test_valid_query)",
		async (_, query) => {
			expect(await validated(query)).toBe(200);
		},
	);

	it.each([
		["event_names set for non-event type", "?type=person&event=foo&event=bar"],
		["group type without index", "?type=group"],
		["group_type_index above limit", "?type=group&group_type_index=77"],
		["negative group_type_index", "?type=group&group_type_index=-1"],
		["group_type_index set for non-group type", "?type=event&group_type_index=3"],
	])(
		"refuses an invalid query: %s (TestPropertyDefinitionQuerySerializer.test_invalid_query)",
		async (_, query) => {
			expect(await validated(query)).toBe(400);
		},
	);
});

describe("a tag, PostHog's MCP case (event-definition-tag-length.test.ts)", () => {
	it("is refused where lower case grows it past 255 characters", async () => {
		const p = properties();
		const expanding = "İ".repeat(200);
		expect(expanding.length).toBeLessThanOrEqual(255);
		expect(expanding.trim().toLowerCase().length).toBeGreaterThan(255);
		const { status, body } = await p.call("PATCH", "/v0/events/test_event", { tags: [expanding] });
		expect(status).toBe(400);
		expect(body).toMatchObject({ code: "max_length", attr: "tags[0]" });
		expect((await p.call("GET", "/v0/events/test_event")).status).toBe(404);
	});
});

// ---------------------------------------------------------------------------
// plovent's own.

describe("what is written, laid over the lists (plovent's)", () => {
	it("lists the window's events busiest first, then those written about and not seen, by name", async () => {
		const p = deployment([on("rare", {}), on("common", {}), on("common", {}, "p2")], {
			at: PROPERTY_DAY,
		});
		for (const name of ["zeta_planned", "alpha_planned"])
			await p.call("PATCH", `/v0/events/${name}`, { description: `${name}, not sent yet` });
		await p.call("PATCH", "/v0/events/rare", { description: "Rarely sent" });
		const { body } = await p.call("GET", "/v0/events");
		expect(names(body, "events")).toEqual(["common", "rare", "alpha_planned", "zeta_planned"]);
		expect((body.events as Json[])[1]).toMatchObject({
			name: "rare",
			volume_30_day: 1,
			description: "Rarely sent",
		});
		// A search matches the written ones too.
		expect(names((await p.call("GET", "/v0/events?search=planned")).body, "events")).toEqual([
			"alpha_planned",
			"zeta_planned",
		]);
		// Another window, `from` and `to`: its own counts, and a window without them none.
		const window = await p.call("GET", "/v0/events?from=2026-10-06&to=2026-10-06T23:59:59Z");
		expect((window.body.events as Json[])[0]).toMatchObject({ name: "common", volume_30_day: 2 });
		expect((window.body.meta as Json).window).toMatchObject({ from: "2026-10-06T00:00:00Z" });
		const before = await p.call("GET", "/v0/events?from=2026-10-01&to=2026-10-05");
		expect(names(before.body, "events")).toEqual(["alpha_planned", "rare", "zeta_planned"]);
	});

	it("keeps by verified, hidden and tags, on events and properties alike", async () => {
		const p = properties();
		await p.call("PATCH", "/v0/events/%24pageview", { verified: true, tags: ["web"] });
		await p.call("PATCH", "/v0/events/another_event", { hidden: true, tags: ["Web "] });
		const events = async (query: string) =>
			names((await p.call("GET", `/v0/events?${query}`)).body, "events");
		expect(await events("verified=true")).toEqual(["$pageview"]);
		expect((await events("verified=false")).sort()).toEqual(["another_event", "other_event"]);
		expect(await events("exclude_hidden=true")).not.toContain("another_event");
		expect(await events("exclude_hidden=false")).toContain("another_event");
		expect((await events("tags=WEB")).sort()).toEqual(["$pageview", "another_event"]);
		await p.call("PATCH", "/v0/properties/event/plan", { verified: true });
		await p.call("PATCH", "/v0/properties/event/first_visit", { hidden: true });
		const props = async (query: string) =>
			names((await p.call("GET", `/v0/properties?${query}`)).body, "properties");
		// The team's verified first, then the commonest.
		expect((await props(""))[0]).toBe("plan");
		expect(await props("verified=true")).toEqual(["plan"]);
		expect(await props("exclude_hidden=true")).not.toContain("first_visit");
		expect(await props("")).toContain("first_visit");
		expect((await p.call("GET", "/v0/events?verified=yes")).body).toMatchObject({
			code: "invalid_value",
			attr: "verified",
		});
	});

	it("lays a written type over the inferred one, `is_numerical` and its filter following it, until forgotten", async () => {
		const p = properties();
		const plan = async () => (await p.call("GET", "/v0/properties/event/plan")).body;
		expect(await plan()).toMatchObject({ property_type: "String", is_numerical: false });
		await p.call("PATCH", "/v0/properties/event/plan", { property_type: "Numeric" });
		expect(await plan()).toMatchObject({
			type: "event",
			group_type_index: null,
			property_type: "Numeric",
			is_numerical: true,
		});
		expect(
			names((await p.call("GET", "/v0/properties?is_numerical=true")).body, "properties"),
		).toContain("plan");
		expect(
			names((await p.call("GET", "/v0/properties?is_numerical=false")).body, "properties"),
		).not.toContain("plan");
		// `Duration` is PostHog's too: reported, not numerical.
		await p.call("PATCH", "/v0/properties/event/plan", { property_type: "Duration" });
		expect(await plan()).toMatchObject({ property_type: "Duration", is_numerical: false });
		await p.call("DELETE", "/v0/properties/event/plan");
		expect(await plan()).toMatchObject({ property_type: "String", updated_at: null });
	});

	it("types a property's values as PostHog's ingestion would: booleans as text among them", async () => {
		const p = properties([
			on("e", { flag: "TRUE", amount: 3, when: "2026-10-01T10:00:00Z", word: "True" }),
			on("e", { flag: " false ", amount: 4, when: "2026-10-02T10:00:00Z", word: "yes" }, "p2"),
		]);
		const listed = Object.fromEntries(
			((await p.call("GET", "/v0/properties")).body.properties as Json[]).map((one) => [
				one.name,
				one.property_type,
			]),
		);
		expect(listed).toMatchObject({
			flag: "Boolean",
			amount: "Numeric",
			when: "DateTime",
			word: "String",
		});
	});

	it("lists a property written about and not seen, unless `event` asks for those seen on events", async () => {
		const p = properties();
		await p.call("PATCH", "/v0/properties/event/planned_property", { description: "Coming" });
		expect(names((await p.call("GET", "/v0/properties")).body, "properties")).toContain(
			"planned_property",
		);
		expect(
			names((await p.call("GET", "/v0/properties?event=%24pageview")).body, "properties"),
		).not.toContain("planned_property");
		expect((await p.call("GET", "/v0/properties/event/planned_property")).body).toMatchObject({
			property_type: null,
			is_numerical: false,
			description: "Coming",
		});
	});

	it("keys a property by whose it is: a person's and each group type's apart from an event's", async () => {
		const flags = new MemoryFlagStore();
		await flags.seeGroupTypes(["company", "team"], Date.parse(PROPERTY_DAY));
		const p = properties(SET_UP, {
			flags,
			persons: [{ key: "p1", properties: { plan: "pro" } }],
			groups: [{ type: "company", key: "c1", properties: { plan: "big" }, at: "2026-10-01" }],
		});
		await p.call("PATCH", "/v0/properties/person/plan", { description: "a person's plan" });
		await p.call("PATCH", "/v0/properties/group/plan?group_type_index=0", {
			description: "a company's",
		});
		const described = async (path: string) => (await p.call("GET", path)).body.description;
		expect(await described("/v0/properties/event/plan")).toBeNull();
		expect(await described("/v0/properties/person/plan")).toBe("a person's plan");
		expect(await described("/v0/properties/group/plan?group_type_index=0")).toBe("a company's");
		const team = await p.call("GET", "/v0/properties?type=group&group_type_index=1");
		expect(names(team.body, "properties")).not.toContain("plan");
		const single = (await p.call("GET", "/v0/properties/group/plan?group_type_index=0")).body;
		expect(single).toMatchObject({ type: "group", group_type_index: 0 });
		expect((await p.call("GET", "/v0/properties/group/plan")).body).toMatchObject({
			code: "missing_field",
			attr: "group_type_index",
		});
		expect(
			(await p.call("PATCH", "/v0/properties/person/plan?group_type_index=0", {})).body,
		).toMatchObject({
			attr: "group_type_index",
		});
		expect((await p.call("GET", "/v0/properties/session/%24entry_url")).body).toMatchObject({
			code: "invalid_value",
			attr: "type",
		});
	});

	it("answers a hidden event property's values with none, reading nothing; a person's are not hidden", async () => {
		const p = properties([on("e", { plan: "free" })], {
			persons: [{ key: "p1", properties: { plan: "pro" } }],
		});
		await p.call("PATCH", "/v0/properties/event/plan", { hidden: true });
		await p.call("PATCH", "/v0/properties/person/plan", { hidden: true });
		const event = await p.call("GET", "/v0/properties/values?key=plan");
		expect(event.status, JSON.stringify(event.body)).toBe(200);
		expect(v.is(PropertyValues, event.body)).toBe(true);
		expect(event.body).toMatchObject({ values: [], hidden: true, meta: { scanned_bytes: 0 } });
		expect(event.body.meta).not.toHaveProperty("sql");
		const person = await p.call("GET", "/v0/properties/values?key=plan&type=person");
		expect(person.body).toMatchObject({ values: [{ value: "pro", count: 1 }] });
		expect(person.body).not.toHaveProperty("hidden");
		// Unhidden, they are counted again.
		await p.call("PATCH", "/v0/properties/event/plan", { hidden: false });
		expect((await p.call("GET", "/v0/properties/values?key=plan")).body).toMatchObject({
			values: [{ value: "free", count: 1 }],
		});
	});

	it("refuses what PostHog refuses, in its words, and the fields a write does not take, naming them", async () => {
		const p = properties();
		const refused = async (path: string, body: unknown) => (await p.call("PATCH", path, body)).body;
		expect(await refused("/v0/events/x", { hidden: true, verified: true })).toMatchObject({
			code: "invalid_value",
			detail: "An event cannot be both hidden and verified",
		});
		expect(await refused("/v0/properties/event/x", { hidden: true, verified: true })).toMatchObject(
			{ detail: "A property cannot be both hidden and verified" },
		);
		for (const [path, field] of [
			["/v0/events/x", "name"],
			["/v0/events/x", "enforcement_mode"],
			["/v0/events/x", "property_type"],
			["/v0/properties/event/x", "is_numerical"],
			["/v0/properties/event/x", "owner"],
		] as const) {
			expect(await refused(path, { [field]: true }), field).toMatchObject({
				code: "unknown_field",
				attr: field,
			});
		}
		expect(await refused("/v0/events/x", { primary_property: " " })).toMatchObject({
			code: "blank",
			attr: "primary_property",
		});
		expect(await refused("/v0/events/x", { owner: "o".repeat(201) })).toMatchObject({
			code: "max_length",
			attr: "owner",
		});
		expect(await refused("/v0/events/x", { description: "d".repeat(2001) })).toMatchObject({
			code: "max_length",
			attr: "description",
		});
		expect(await refused("/v0/properties/event/x", { property_type: "Date" })).toMatchObject({
			code: "invalid_choice",
			attr: "property_type",
		});
		expect(await refused("/v0/events/x", { tags: "a" })).toMatchObject({ attr: "tags" });
		// A body of JSON `null` is no object, as DRF answers; no body at all is a bare write.
		expect(await refused("/v0/events/x", null)).toMatchObject({ code: "invalid" });
		// Nothing was written by any of them.
		expect((await p.call("GET", "/v0/events/x")).status).toBe(404);
	});

	it("refuses a property discovery leaves out, or a question would, saying why", async () => {
		const p = properties();
		for (const [path, said] of [
			["/v0/properties/event/%24set", /person's properties/],
			["/v0/properties/event/%24session_entry_utm_source", /session/],
			["/v0/properties/event/distinct_id", /SDKs/],
			["/v0/properties/event/%24elements_chain", /column/],
			["/v0/properties/person/%24device_push_subscription_app", /push subscription/],
		] as const) {
			const { status, body } = await p.call("PATCH", path, { description: "x" });
			expect(status, path).toBe(400);
			expect(body, path).toMatchObject({ code: "invalid_value", attr: "key" });
			expect(String(body.detail), path).toMatch(said);
		}
		// A person's `$set` is a property like any other.
		expect((await p.call("PATCH", "/v0/properties/person/%24set", {})).status).toBe(200);
	});

	it("tags as PostHog keeps them: trimmed, in lower case, each once, blanks dropped", async () => {
		const p = properties();
		const { body } = await p.call("PATCH", "/v0/events/x", {
			tags: [" Growth ", "growth", "", "  ", "B2B"],
		});
		expect(body.tags).toEqual(["b2b", "growth"]);
	});

	it("verifies, stamping who and when, unhiding; hides, unverifying", async () => {
		const p = properties();
		const writer = await p.issue(["event_definition:write"]);
		const id = ((await p.call("GET", "/v0", undefined, writer)).body.token as Json).id;
		const verified = await p.call("PATCH", "/v0/events/%24pageview", { verified: true }, writer);
		expect(verified.body).toMatchObject({
			verified: true,
			verified_at: PROPERTY_DAY,
			verified_by: id,
			hidden: false,
			updated_by: id,
		});
		p.later(60_000);
		const hidden = await p.call("PATCH", "/v0/events/%24pageview", { hidden: true }, writer);
		expect(hidden.body).toMatchObject({
			hidden: true,
			verified: false,
			verified_at: null,
			verified_by: null,
		});
	});

	it("names an event in its path, percent-encoded: a slash, a space, a dollar", async () => {
		const p = properties([on("a/b c", {})]);
		const written = await p.call("PATCH", `/v0/events/${encodeURIComponent("a/b c")}`, {
			owner: "web team",
		});
		expect(written.status, JSON.stringify(written.body)).toBe(200);
		expect(written.body.name).toBe("a/b c");
		expect((await p.call("GET", `/v0/events/${encodeURIComponent("a/b c")}`)).body).toMatchObject({
			name: "a/b c",
			volume_30_day: 1,
			owner: "web team",
		});
		const property = await p.call("PATCH", `/v0/properties/event/${encodeURIComponent("values")}`, {
			description: "a property named values",
		});
		expect(property.body).toMatchObject({ name: "values", type: "event" });
		expect((await p.call("PATCH", `/v0/events/${"e".repeat(401)}`, {})).body).toMatchObject({
			attr: "name",
		});
	});

	it("is written with PostHog's scopes, and read with discovery's", async () => {
		const p = properties();
		const reader = await p.issue(["query:read"]);
		const events = await p.issue(["event_definition:write"]);
		const props = await p.issue(["property_definition:write"]);
		expect((await p.call("PATCH", "/v0/events/x", {}, reader)).body).toMatchObject({
			code: "missing_scope",
			extra: { scope: "event_definition:write" },
		});
		expect((await p.call("PATCH", "/v0/events/x", {}, props)).status).toBe(403);
		expect((await p.call("PATCH", "/v0/events/x", {}, events)).status).toBe(200);
		expect((await p.call("DELETE", "/v0/events/x", undefined, reader)).status).toBe(403);
		expect((await p.call("PATCH", "/v0/properties/event/x", {}, events)).body).toMatchObject({
			extra: { scope: "property_definition:write" },
		});
		expect((await p.call("PATCH", "/v0/properties/event/x", {}, props)).status).toBe(200);
		// A writer reads nothing it does not hold: discovery is `query:read`'s.
		expect((await p.call("GET", "/v0/events/x", undefined, events)).body).toMatchObject({
			extra: { scope: "query:read" },
		});
		expect((await p.call("GET", "/v0/events/x", undefined, reader)).status).toBe(200);
	});

	it("answers the lists without the library object, nothing written; refuses a write, saying why", async () => {
		const p = properties(SET_UP, { noLibrary: true });
		const listed = await p.call("GET", "/v0/events");
		expect(listed.status).toBe(200);
		expect((listed.body.events as Json[])[0]).toMatchObject({ verified: false, hidden: false });
		const written = await p.call("PATCH", "/v0/events/%24pageview", { verified: true });
		expect(written.status).toBe(404);
		expect(written.body).toMatchObject({ code: "not_configured" });
		expect(String(written.body.detail)).toContain("LIBRARY");
		expect((await p.call("DELETE", "/v0/properties/event/plan")).status).toBe(404);
	});

	it("is kept a minute by each location, a write seen at once where it was made", async () => {
		const here = properties(SET_UP, { definitionCache: memoryEndpointCache });
		const there = properties(SET_UP, { definitionCache: memoryEndpointCache, sql: here.sql });
		const described = async (p: typeof here) =>
			((await p.call("GET", "/v0/events")).body.events as Json[]).find(
				(event) => event.name === "$pageview",
			)?.description;
		expect(await described(here)).toBeNull();
		expect(await described(there)).toBeNull();
		await here.call("PATCH", "/v0/events/%24pageview", { description: "A page seen" });
		// Where it was written, at once; elsewhere, once that location's copy is a minute old.
		expect(await described(here)).toBe("A page seen");
		expect(await described(there)).toBeNull();
		there.later(61_000);
		expect(await described(there)).toBe("A page seen");
		// And properties the same way: seen at once where written, elsewhere within the minute.
		const shown = async (p: typeof here) =>
			names((await p.call("GET", "/v0/properties?exclude_hidden=true")).body, "properties");
		expect(await shown(here)).toContain("plan");
		await there.call("PATCH", "/v0/properties/event/plan", { hidden: true });
		expect(await shown(there)).not.toContain("plan");
		expect(await shown(here)).toContain("plan");
		here.later(61_000);
		expect(await shown(here)).not.toContain("plan");
	});
});
