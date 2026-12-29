// What the Alerts page works out for itself (API.md §5.29): what is wrong
// with a live alert's draft before it is sent, what is sent for a new one
// and for a change, filters the form can't show kept as they are, its
// condition in a sentence, its state in a word, what its counter draws and
// where each destination sends.

import { describe, expect, it } from "vitest";

import type { AlertObject, LiveReadingObject } from "../../lib/api.ts";
import {
	byUrgency,
	conditionSentence,
	counterOf,
	destinationOf,
	destinationProblem,
	draftOf,
	EMPTY,
	editOf,
	inputOf,
	isPersonal,
	problemsOf,
	sendable,
	stateOf,
	whereOf,
} from "./alert.ts";

const ALERT: AlertObject = {
	id: "0193a0a0-0000-7000-8000-000000000001",
	created_by: "oauth:me",
	created_at: "2026-12-10T09:00:00Z",
	insight: null,
	insight_short_id: null,
	insight_display_name: null,
	name: "Signups surge",
	threshold: null,
	condition: null,
	state: "Not firing",
	enabled: true,
	last_notified_at: null,
	last_checked_at: null,
	schedule_start_time: null,
	next_check_at: null,
	config: null,
	detector_config: null,
	evaluation_delay_intervals: 0,
	calculation_interval: "live",
	snoozed_until: null,
	skip_weekend: false,
	schedule_restriction: null,
	last_value: null,
	live: {
		event: "signed_up",
		filters: {
			properties: [
				{ key: "$current_url", type: "event", operator: "icontains", value: "/pricing" },
				{ key: "id", type: "cohort", value: 4 },
			],
			filter_test_accounts: true,
		},
		condition: { kind: "count", window_minutes: 5, above: 40, of: "events" },
		halted: null,
	},
	notify_resolve: true,
	renotify_interval_minutes: 60,
};

describe("a live alert's draft", () => {
	it("asks for an event, and a property where a new value is watched, before it can be sent", () => {
		expect(sendable(EMPTY)).toBe(false);
		expect(sendable({ ...EMPTY, event: "purchase" })).toBe(true);
		expect(sendable({ ...EMPTY, event: "purchase", kind: "first_seen" })).toBe(false);
		expect(
			sendable({ ...EMPTY, event: "purchase", kind: "first_seen", property: "utm_campaign" }),
		).toBe(true);
	});

	it("says what's wrong with each field, as the API would refuse it", () => {
		const draft = { ...EMPTY, event: "$exception", window: "61", above: "0" };
		expect(problemsOf(draft)).toMatchObject({
			event: expect.stringContaining("Errors"),
			window: "A whole number of minutes, 1 to 60.",
			above: "A whole number, 1 or more.",
		});
		expect(problemsOf({ ...EMPTY, kind: "stopped", window: "4" }).window).toBe(
			"A whole number of minutes, 5 to 60.",
		);
		expect(problemsOf({ ...EMPTY, of: "visitors", above: "1001" }).above).toContain("1,000");
		expect(problemsOf({ ...EMPTY, kind: "spike", multiplier: "1" }).multiplier).toBeDefined();
		expect(problemsOf({ ...EMPTY, renotify: "" }).renotify).toBeUndefined();
		expect(problemsOf({ ...EMPTY, renotify: "10081" }).renotify).toBeDefined();
		expect(
			problemsOf({ ...EMPTY, filters: [{ type: "event", key: "", operator: "exact", value: "" }] })
				.filter,
		).toContain("Pick a property");
		expect(
			problemsOf({
				...EMPTY,
				filters: [{ type: "event", key: "plan", operator: "is_set", value: "" }],
			}).filter,
		).toBeUndefined();
	});

	it("never watches a property that names a person for a new value", () => {
		for (const name of ["$ip", "Email", "$initial_email", "phone_number", "distinct_id"]) {
			expect(isPersonal(name)).toBe(true);
		}
		expect(isPersonal("utm_campaign")).toBe(false);
		expect(problemsOf({ ...EMPTY, kind: "first_seen", property: "$ip" }).property).toBeDefined();
	});

	it("is sent whole for a new alert, named for what it watches where no name is given", () => {
		const draft = {
			...EMPTY,
			event: "purchase",
			filters: [{ type: "event" as const, key: "amount", operator: "gt" as const, value: "100" }],
			renotify: "",
		};
		expect(inputOf(draft)).toEqual({
			name: "10 or more purchase events in 5 minutes",
			calculation_interval: "live",
			live: {
				event: "purchase",
				filters: {
					properties: [{ key: "amount", type: "event", operator: "gt", value: 100 }],
					filter_test_accounts: true,
				},
				condition: { kind: "count", window_minutes: 5, above: 10, of: "events" },
			},
			notify_resolve: true,
			renotify_interval_minutes: null,
		});
	});

	it("reads back the alert, keeping a filter the form can't show, and sends only what changed", () => {
		const draft = draftOf(ALERT);
		expect(draft.filters).toEqual([
			{ type: "event", key: "$current_url", operator: "icontains", value: "/pricing" },
		]);
		expect(draft.kept).toEqual([{ key: "id", type: "cohort", value: 4 }]);
		expect(editOf(ALERT, draft)).toEqual({});
		expect(editOf(ALERT, { ...draft, name: "Surge" })).toEqual({ name: "Surge" });
		expect(editOf(ALERT, { ...draft, renotify: "" })).toEqual({ renotify_interval_minutes: null });
		// Its live block whole, the kept filter after the form's.
		expect(editOf(ALERT, { ...draft, window: "10" })).toEqual({
			live: {
				event: "signed_up",
				filters: {
					properties: [
						{ key: "$current_url", type: "event", operator: "icontains", value: "/pricing" },
						{ key: "id", type: "cohort", value: 4 },
					],
					filter_test_accounts: true,
				},
				condition: { kind: "count", window_minutes: 10, above: 40, of: "events" },
			},
		});
	});
});

describe("an alert in words", () => {
	it("says each condition in a sentence", () => {
		const said = (condition: Record<string, unknown>) =>
			conditionSentence({ event: "purchase", condition });
		expect(said({ kind: "count", window_minutes: 1, above: 1000, of: "visitors" })).toBe(
			"1,000 or more visitors doing purchase in 1 minute",
		);
		expect(said({ kind: "stopped", window_minutes: 30 })).toBe("No purchase events for 30 minutes");
		expect(said({ kind: "spike", min_count: 50, multiplier: 5 })).toBe(
			"purchase spikes: 50 or more in 5 minutes, over 5× the hour before",
		);
		expect(said({ kind: "first_seen", property: "utm_campaign" })).toBe(
			"A new utm_campaign on purchase",
		);
	});

	it("says an alert that's off as off, whatever it last decided, and lists firing ones first", () => {
		expect(stateOf({ enabled: false, state: "Firing" }).label).toBe("Off");
		expect(stateOf({ enabled: true, state: "Firing" })).toEqual({ label: "Firing", tone: "error" });
		const list = [
			{ ...ALERT, id: "a", state: "Not firing" as const },
			{ ...ALERT, id: "b", enabled: false, state: "Firing" as const },
			{ ...ALERT, id: "c", state: "Errored" as const },
			{ ...ALERT, id: "d", state: "Firing" as const },
		];
		expect(byUrgency(list).map((one) => one.id)).toEqual(["d", "c", "a", "b"]);
	});

	it("says where a destination sends, and refuses an address its kind won't take", () => {
		const group = {
			hog_function_ids: ["1"],
			type: "slack" as const,
			enabled: true,
			status: "healthy" as const,
		};
		expect(whereOf({ ...group, slack_workspace_id: 42, slack_channel_id: "C01" })).toBe(
			"Workspace 42 · C01",
		);
		expect(whereOf({ ...group, webhook_url: "https://hooks.slack.com" })).toBe("hooks.slack.com");
		expect(
			whereOf({ ...group, type: "email", email_addresses: ["a@example.com", "b@example.com"] }),
		).toBe("a@example.com, b@example.com");
		expect(destinationProblem("slack", "https://example.com/hook")).toContain("hooks.slack.com");
		expect(destinationProblem("slack", "https://hooks.slack.com/services/T0/B0/x")).toBeUndefined();
		expect(destinationProblem("webhook", "http://example.com")).toBe("An https:// address.");
		expect(destinationProblem("email", "a@example.com, nope")).toBe("nope isn't an email address.");
		expect(destinationOf("email", " a@example.com, b@example.com ")).toEqual({
			type: "email",
			email_addresses: ["a@example.com", "b@example.com"],
		});
	});
});

describe("a live alert's counter", () => {
	const reading = (condition: Record<string, unknown>, counts: number[], more = {}) =>
		({
			alert_id: ALERT.id,
			state: "Not firing",
			condition,
			last_value: null,
			last_checked_at: null,
			observing_since: "2026-12-15T00:00:00Z",
			halted: null,
			minutes: counts.map((count, i) => ({ minute: `2026-12-15T00:0${i}:00Z`, count })),
			notices: [],
			drift: { checked_through: null, hours: [] },
			provisional: true,
			...more,
		}) as LiveReadingObject;

	it("draws a count's sum over its window at each minute, against what fires it", () => {
		const drawn = counterOf(
			reading({ kind: "count", window_minutes: 3, above: 5, of: "events" }, [1, 2, 3, 4], {
				threshold: 5,
			}),
		);
		expect(drawn).toMatchObject({ values: [1, 3, 6, 9], line: 5, unit: "in 3 minutes" });
	});

	it("draws each minute's visitors, unsummed and with no line, where it counts visitors", () => {
		const drawn = counterOf({
			...reading({ kind: "count", window_minutes: 3, above: 5, of: "visitors" }, [9, 9]),
			minutes: [
				{ minute: "2026-12-15T00:00:00Z", count: 9, visitors: 2 },
				{ minute: "2026-12-15T00:01:00Z", count: 9, visitors: 3 },
			],
		});
		expect(drawn).toMatchObject({ values: [2, 3], line: null });
	});

	it("draws a stop against what its window expects, and no line before it has read", () => {
		expect(
			counterOf(reading({ kind: "stopped", window_minutes: 2 }, [1, 1, 0], { expected: 4 })),
		).toMatchObject({ values: [1, 2, 1], line: 4, lineLabel: "expected" });
		expect(counterOf(reading({ kind: "stopped", window_minutes: 2 }, [1]))).toMatchObject({
			line: null,
		});
	});

	it("draws a spike's five-minute spans, against what the newest must pass", () => {
		// 62 minutes: the oldest two dropped, then 12 spans of 5.
		const counts = [9, 9, ...Array(55).fill(2), 50, 50, 50, 50, 50];
		const drawn = counterOf(reading({ kind: "spike", min_count: 20, multiplier: 5 }, counts));
		expect(drawn.values).toHaveLength(12);
		expect(drawn.values.at(-1)).toBe(250);
		// The 11 spans before: 10 each, so over 50 spikes; 20 at least.
		expect(drawn.line).toBe(51);
	});
});
