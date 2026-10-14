/**
 * PostHog's tests of a logs alert's pure rules (`logs-alerts.ts`) and
 * notifications (`logs-notifications.ts`), at `019dfc5109`, each named as
 * PostHog names it:
 *
 * - `products/alerts_platform/backend/tests/test_grid_scheduling.py`, all
 *   40: the grid, the catch-up, the slot. Its Hypothesis properties are
 *   seeded loops of as many examples, its microseconds milliseconds.
 * - `products/alerts_platform/backend/tests/test_scheduling.py`: the minute
 *   path of `TestRecurrenceDispatch`. Its calendar units are the alerts
 *   platform's, which logs alerts have none of; the rest is
 *   `schedule.test.ts`'s.
 * - `products/logs/backend/test/test_logs_url_params.py`, all 12, this API's
 *   `filters` where PostHog has `filterGroup`.
 * - `test_due_alerts_q.py`, all 9, as the predicate; `test_shard_offset.py`,
 *   all 4, a project's id where PostHog has a team's.
 * - `test_alert_error_classifier.py`, all 15, onto this API's refusals:
 *   ClickHouse's errors are its statuses and codes here.
 * - `test_alert_destinations.py`, 3 of 5: the validation. Not Slack's body or
 *   Teams' text: those destinations are not served.
 * - `test_alerts_api.py`, the pure parts: a webhook destination's functions
 *   and its URL redacted (3), the state timeline (6), simulate's replay (8).
 *   Not its gap filling, which is the query's, its refusals, or anything
 *   that needs the database.
 * - `test_logs_alerting_activities.py`, the pure parts (42): a check from its
 *   counts to what is saved — breaches, N of M, cooldown, failures to broken,
 *   a notification no queue took rolled back, the event row, `next_check_at`
 *   on its grid and past quiet hours — and `_derive_breaches`' properties.
 *   Counts stand for the query's. Not its metrics, signals, cohorts,
 *   manifests, fallbacks, the checkpoint, quiet hours saved after an alert
 *   was read, or a broken filter group: the runner's, the query's, or this
 *   API's validation.
 *
 * Plovent's own tests, each said to be, pin what PostHog leaves to Python
 * (uuid5, `json.dumps` and `urlencode` byte for byte against CPython's,
 * `urlsplit`'s reading of a webhook's URL) and what it leaves untested
 * (quiet hours giving up, simulate's reasons, the daily budget's refusal).
 */

import { afterEach, describe, expect, it, vi } from "vitest";
import type { LifecycleState } from "./lifecycle.ts";
import {
	advanceNextCheckAt,
	classifyLogsAlertError,
	committedOutcome,
	computeShardOffsetSeconds,
	deriveBreaches,
	evaluateLogsAlert,
	isLogsAlertDue,
	LOGS_ALERT_AUTO_DISABLED,
	LOGS_ALERT_ERRORED,
	LOGS_ALERT_EVENTS,
	LOGS_ALERT_FIRING,
	LOGS_ALERT_RESOLVED,
	type LogsAlertEventRow,
	type LogsAlertRules,
	type LogsCheckEvaluation,
	type LogsSimulateParams,
	logsAlertShardOffsetSeconds,
	logsAlertStateTimeline,
	nextAllowedCheckAt,
	nextLogsCheckAt,
	simulateLogsAlert,
	uuid5,
	writesEventRow,
} from "./logs-alerts.ts";
import {
	logsAlertEvent,
	logsAlertWebhookFunctions,
	logsUrlParams,
	redactWebhookUrl,
	validateLogsAlertDestination,
} from "./logs-notifications.ts";

const at = (iso: string) => Date.parse(iso);

const SECOND = 1000;
const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
const DAY = 24 * HOUR;

/** A seeded generator (mulberry32): a property's examples, the same every run. */
function seeded(seed: number) {
	let state = seed >>> 0;
	const next = (): number => {
		state = (state + 0x6d2b79f5) >>> 0;
		let t = state;
		t = Math.imul(t ^ (t >>> 15), t | 1);
		t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
		return ((t ^ (t >>> 14)) >>> 0) / 4_294_967_296;
	};
	const int = (min: number, max: number): number => min + Math.floor(next() * (max - min + 1));
	return {
		int,
		pick: <T>(items: readonly T[]): T => items[int(0, items.length - 1)] as T,
		list: (min: number, max: number, minSize: number, maxSize: number): number[] =>
			Array.from({ length: int(minSize, maxSize) }, () => int(min, max)),
		/** `str(UUID(int=rng.getrandbits(128)))`. */
		uuid: (): string => {
			const hex = Array.from({ length: 4 }, () =>
				int(0, 0xffff_ffff).toString(16).padStart(8, "0"),
			).join("");
			return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
		},
	};
}

/** An API refusal, as `POST /v0/query` throws one. */
const refusal = (status: number, code: string, detail: string): Error =>
	Object.assign(new Error(detail), { status, body: { type: "invalid_request", code, detail } });

/** `_make_alert`: a threshold of 10 above, over five minutes, on one service. */
const logsAlert = (fields: Partial<LogsAlertRules> = {}): LogsAlertRules => ({
	id: "0193f3c6-2a4b-7d2e-8f00-3c1b5d7e9a10",
	name: "Test Alert",
	enabled: true,
	severity_levels: [],
	service_names: ["test-service"],
	filters: null,
	threshold_count: 10,
	threshold_operator: "above",
	window_minutes: 5,
	check_interval_minutes: 5,
	state: "not_firing",
	evaluation_periods: 1,
	datapoints_to_alarm: 1,
	cooldown_minutes: 0,
	snooze_until: null,
	schedule_restriction: null,
	next_check_at: null,
	last_notified_at: null,
	consecutive_failures: 0,
	...fields,
});

describe("test_grid_scheduling", () => {
	const ANCHOR = at("2026-03-19T12:00:00Z");
	const CADENCES = [1, 2, 3, 5, 7, 10, 11, 15, 30, 60];
	const DIVISORS_OF_60 = [1, 2, 3, 5, 6, 10, 12, 15, 20, 30, 60];
	/** Any second and millisecond within a minute. */
	const subminuteDrift = (rng: ReturnType<typeof seeded>) =>
		rng.int(0, 59) * SECOND + rng.int(0, 999);
	const minuteAligned = (instant: number) => instant % MINUTE === 0;

	describe("TestAdvanceNextCheckAt", () => {
		it.each([
			[
				// Schedule: :00, :05, :10. Ran at :07. Next future slot = :10 (not :12).
				"schedule_relative_not_execution_relative",
				"2026-03-19T12:00:00Z",
				5,
				"2026-03-19T12:07:00Z",
				"2026-03-19T12:10:00Z",
			],
			["first_run_uses_now_plus_interval", null, 1, "2026-03-19T12:00:00Z", "2026-03-19T12:01:00Z"],
			[
				"on_time_execution",
				"2026-03-19T12:00:00Z",
				1,
				"2026-03-19T12:00:30Z",
				"2026-03-19T12:01:00Z",
			],
			[
				"skip_forward_after_downtime",
				"2026-03-19T12:00:00Z",
				1,
				"2026-03-19T12:10:00Z",
				"2026-03-19T12:11:00Z",
			],
			[
				"5_minute_interval",
				"2026-03-19T12:00:00Z",
				5,
				"2026-03-19T12:03:00Z",
				"2026-03-19T12:05:00Z",
			],
			[
				"5_minute_interval_skip_forward",
				"2026-03-19T12:00:00Z",
				5,
				"2026-03-19T12:12:00Z",
				"2026-03-19T12:15:00Z",
			],
			[
				// A first run that landed at :30 of a minute: back onto the 5-minute grid, not on to 12:11.
				"drifted_nca_self_heals_to_canonical_grid",
				"2026-03-19T12:05:30Z",
				5,
				"2026-03-19T12:06:00Z",
				"2026-03-19T12:10:00Z",
			],
			[
				// The floor lands on `now` itself, so one more interval.
				"cadence_change_self_heals",
				"2026-03-19T12:15:30Z",
				1,
				"2026-03-19T12:16:00Z",
				"2026-03-19T12:17:00Z",
			],
			[
				"subsecond_drift_snaps_down",
				"2026-03-19T12:00:00.500Z",
				1,
				"2026-03-19T12:00:30Z",
				"2026-03-19T12:01:00Z",
			],
			[
				// After catching up, 12:10:30 floors to 12:10, which is `now`: on to 12:11.
				"skip_forward_with_drifted_input_self_heals",
				"2026-03-19T12:00:30Z",
				1,
				"2026-03-19T12:10:00Z",
				"2026-03-19T12:11:00Z",
			],
			[
				"first_run_with_drifted_now_lands_on_canonical_grid",
				null,
				5,
				"2026-03-19T12:00:23.456Z",
				"2026-03-19T12:05:00Z",
			],
			[
				// Bumped by the whole interval, so it stays on the grid; a minute would leave it off forever.
				"floor_at_now_bumps_by_full_interval_not_one_minute",
				"2026-03-19T12:00:30Z",
				5,
				"2026-03-19T12:05:00Z",
				"2026-03-19T12:10:00Z",
			],
			[
				// 13:03 floors to 13:00 across the hour.
				"minute_drifted_nca_heals_across_hour_boundary",
				"2026-03-19T12:58:00Z",
				5,
				"2026-03-19T12:58:30Z",
				"2026-03-19T13:00:00Z",
			],
		] as const)("test_advance_next_check_at %s", (_name, current, interval, now, expected) => {
			expect(advanceNextCheckAt(current === null ? null : at(current), interval, at(now))).toBe(
				at(expected),
			);
		});
	});

	describe("TestAdvanceNextCheckAtProperties", () => {
		it("test_result_is_minute_aligned_and_strictly_future", () => {
			const rng = seeded(1);
			for (let example = 0; example < 500; example++) {
				const cadence = rng.pick(CADENCES);
				const current = ANCHOR + subminuteDrift(rng);
				const now = current + rng.int(0, 3 * 3600) * SECOND;
				const result = advanceNextCheckAt(current, cadence, now);
				expect(minuteAligned(result), `unaligned: ${result}`).toBe(true);
				expect(result, `cadence=${cadence} now=${now}`).toBeGreaterThan(now);
			}
		});

		it("test_first_run_result_is_minute_aligned_and_strictly_future", () => {
			const rng = seeded(2);
			for (let example = 0; example < 300; example++) {
				const cadence = rng.pick(CADENCES);
				const now = ANCHOR + rng.int(0, 3 * 3600) * SECOND;
				const result = advanceNextCheckAt(null, cadence, now);
				expect(minuteAligned(result), `unaligned: ${result}`).toBe(true);
				expect(result).toBeGreaterThan(now);
			}
		});

		it("test_subminute_lag_on_aligned_current_does_not_compound", () => {
			// On the grid, jitter within the minute must not move the next check.
			const rng = seeded(3);
			for (let example = 0; example < 300; example++) {
				const cadence = rng.pick(CADENCES);
				const nowA = ANCHOR + rng.int(0, 55) * SECOND;
				const nowB = ANCHOR + rng.int(0, 55) * SECOND;
				expect(advanceNextCheckAt(ANCHOR, cadence, nowA), `cadence=${cadence}`).toBe(
					advanceNextCheckAt(ANCHOR, cadence, nowB),
				);
			}
		});

		it("test_steady_state_gap_equals_cadence_after_first_heal", () => {
			const rng = seeded(4);
			for (let example = 0; example < 300; example++) {
				const cadence = rng.pick(DIVISORS_OF_60);
				const drifted = ANCHOR + subminuteDrift(rng);
				let current = advanceNextCheckAt(drifted, cadence, drifted + SECOND);
				for (let step = 0; step < 15; step++) {
					const next = advanceNextCheckAt(current, cadence, current);
					expect(next - current, `cadence=${cadence} at ${current}`).toBe(cadence * MINUTE);
					current = next;
				}
			}
		});

		it("test_divisor_cadences_land_on_canonical_grid_after_one_heal", () => {
			const rng = seeded(5);
			for (let example = 0; example < 500; example++) {
				const cadence = rng.pick(DIVISORS_OF_60);
				const startingMinute = rng.int(0, 59);
				const current = ANCHOR + startingMinute * MINUTE + subminuteDrift(rng);
				const result = advanceNextCheckAt(current, cadence, current + SECOND);
				expect(
					new Date(result).getUTCMinutes() % cadence,
					`cadence=${cadence} starting_minute=${startingMinute}`,
				).toBe(0);
			}
		});

		it("test_long_downtime_catch_up_lands_within_one_cadence_of_now", () => {
			const rng = seeded(6);
			for (let example = 0; example < 200; example++) {
				const cadence = rng.pick(CADENCES);
				const current = ANCHOR + subminuteDrift(rng);
				const now = current + rng.int(1, 180) * MINUTE;
				const result = advanceNextCheckAt(current, cadence, now);
				expect(result).toBeGreaterThan(now);
				expect(result, `cadence=${cadence}`).toBeLessThanOrEqual(now + (cadence + 1) * MINUTE);
			}
		});

		it("test_next_check_is_always_in_the_future", () => {
			const now = at("2026-03-19T12:00:00Z");
			expect(advanceNextCheckAt(now, 1, now)).toBeGreaterThan(now);
		});

		it.each([0, -1, -5])("test_rejects_non_positive_interval %s", (interval) => {
			const now = at("2026-03-19T12:00:00Z");
			expect(() => advanceNextCheckAt(now, interval, now)).toThrow(/must be positive/);
		});

		it("test_long_downtime_skips_correctly", () => {
			const scheduled = at("2026-03-19T12:00:00Z");
			const now = scheduled + 2 * HOUR;
			const result = advanceNextCheckAt(scheduled, 1, now);
			expect(result).toBeGreaterThan(now);
			expect(result).toBeLessThanOrEqual(now + MINUTE);
		});
	});

	describe("TestComputeShardOffsetSeconds", () => {
		it("test_offset_is_deterministic_for_same_id_and_cadence", () => {
			const alertId = "019dec00-0000-0000-0000-000000000001";
			expect(computeShardOffsetSeconds(alertId, 5)).toBe(computeShardOffsetSeconds(alertId, 5));
		});

		it("test_cadence_at_or_below_schedule_interval_returns_zero", () => {
			expect(computeShardOffsetSeconds("019dec00-0000-0000-0000-000000000001", 1)).toBe(0);
		});

		it.each([1, 5, 10, 15, 30, 60])(
			"test_offset_is_minute_aligned_and_within_cadence %s",
			(cadence) => {
				const offset = computeShardOffsetSeconds("019dec00-0000-0000-0000-000000000042", cadence);
				expect(offset % 60).toBe(0);
				expect(offset).toBeGreaterThanOrEqual(0);
				expect(offset).toBeLessThan(cadence * 60);
			},
		);

		it("test_distribution_across_many_alerts_is_roughly_uniform", () => {
			// 1,000 ids at a 5-minute cadence: about 200 a slot, seeded so a draw cannot flake.
			const rng = seeded(0);
			const counts = new Map([0, 60, 120, 180, 240].map((offset) => [offset, 0]));
			for (let alert = 0; alert < 1000; alert++) {
				const offset = computeShardOffsetSeconds(rng.uuid(), 5);
				counts.set(offset, (counts.get(offset) ?? 0) + 1);
			}
			expect(counts.size).toBe(5);
			for (const [offset, count] of counts) {
				expect(count, `shard ${offset}`).toBeGreaterThanOrEqual(160);
				expect(count, `shard ${offset}`).toBeLessThanOrEqual(240);
			}
		});

		it("test_different_cadences_produce_different_shard_counts", () => {
			const alertId = "019dec00-0000-0000-0000-00000000abcd";
			const offsets = new Set(
				[5, 10, 15, 30, 60].map((c) => computeShardOffsetSeconds(alertId, c)),
			);
			expect(offsets.size).toBeGreaterThanOrEqual(2);
		});
	});

	describe("TestAdvanceNextCheckAtWithShard", () => {
		it.each([
			// A 5-minute alert in the 2-minute slot: :02, :07, :12, …
			[
				"shard_120_lands_on_shifted_grid",
				"2026-03-19T12:07:00Z",
				5,
				"2026-03-19T12:07:30Z",
				120,
				"2026-03-19T12:12:00Z",
			],
			[
				"drifted_to_canonical_self_heals_to_shard",
				"2026-03-19T12:05:00Z",
				5,
				"2026-03-19T12:06:00Z",
				120,
				"2026-03-19T12:12:00Z",
			],
			[
				"no_shard_keeps_canonical_grid",
				"2026-03-19T12:00:00Z",
				5,
				"2026-03-19T12:03:00Z",
				0,
				"2026-03-19T12:05:00Z",
			],
			[
				"first_run_shard_240_lands_at_shifted_first_slot",
				null,
				5,
				"2026-03-19T12:00:00Z",
				240,
				"2026-03-19T12:09:00Z",
			],
		] as const)(
			"test_shard_offset_shifts_grid %s",
			(_name, current, cadence, now, shardOffset, expected) => {
				expect(
					advanceNextCheckAt(current === null ? null : at(current), cadence, at(now), shardOffset),
				).toBe(at(expected));
			},
		);

		it("test_steady_state_gap_equals_cadence_with_shard", () => {
			const rng = seeded(7);
			for (let example = 0; example < 200; example++) {
				const cadence = rng.pick([2, 3, 5, 7, 10, 11, 15, 30, 60]);
				const shardCount = Math.max(1, Math.floor((cadence * 60) / 60));
				const offset = (rng.int(0, 10) % shardCount) * 60;
				let current = advanceNextCheckAt(ANCHOR, cadence, ANCHOR + SECOND, offset);
				for (let step = 0; step < 10; step++) {
					const next = advanceNextCheckAt(current, cadence, current, offset);
					expect(next - current, `cadence=${cadence} offset=${offset}`).toBe(cadence * MINUTE);
					current = next;
				}
			}
		});

		it("test_cadence_change_self_heals_to_new_shard_grid", () => {
			// From 5 minutes in the 2-minute slot to 10 in the 5-minute one: 12:10 on the new grid, plus 5.
			const now = at("2026-03-19T12:07:30Z");
			const result = advanceNextCheckAt(at("2026-03-19T12:07:00Z"), 10, now, 300);
			expect(result).toBe(at("2026-03-19T12:15:00Z"));
			expect(advanceNextCheckAt(result, 10, result, 300) - result).toBe(10 * MINUTE);
		});
	});
});

describe("test_scheduling", () => {
	describe("TestRecurrenceDispatch", () => {
		it("test_no_unit_keeps_the_minute_arithmetic", () => {
			// PostHog compares with the minute arithmetic itself; here, what it answers: 21:05
			// floors to 21:00, which is now, so one interval on.
			expect(advanceNextCheckAt(at("2026-09-30T20:55:00Z"), 10, at("2026-09-30T21:00:00Z"))).toBe(
				at("2026-09-30T21:10:00Z"),
			);
		});
	});
});

describe("test_logs_url_params", () => {
	type Scope = Pick<LogsAlertRules, "severity_levels" | "service_names" | "filters">;
	const scope = (fields: Partial<Scope> = {}): Scope => ({
		severity_levels: [],
		service_names: [],
		filters: null,
		...fields,
	});
	/** `urllib.parse.parse_qs`. */
	const parseQs = (query: string): Record<string, string[]> => {
		const params: Record<string, string[]> = {};
		for (const [key, value] of new URLSearchParams(query)) (params[key] ??= []).push(value);
		return params;
	};

	describe("TestBuildLogsUrlParams", () => {
		it.each([
			["empty_filters", scope()],
			["empty_lists", scope({ filters: [] })],
		])("test_returns_empty_string %s", (_name, filters) => {
			expect(logsUrlParams(filters)).toBe("");
		});

		it.each([
			[
				"severity_levels",
				scope({ severity_levels: ["error", "warn"] }),
				"severityLevels",
				'["error", "warn"]',
			],
			[
				"service_names",
				scope({ service_names: ["api", "worker"] }),
				"serviceNames",
				'["api", "worker"]',
			],
		])("test_filter_encoded_as_json_array %s", (_name, filters, key, expected) => {
			expect(parseQs(logsUrlParams(filters))[key]).toEqual([expected]);
		});

		it.each([
			[
				"combined",
				scope({ severity_levels: ["error"], service_names: ["api"] }),
				["severityLevels", "serviceNames"],
			],
			[
				"with_filter_group",
				scope({
					filters: [{ type: "log", key: "message", operator: "icontains", value: "error" }],
				}),
				["filters"],
			],
		])("test_expected_params_present %s", (_name, filters, keys) => {
			const params = parseQs(logsUrlParams(filters));
			for (const key of keys) expect(params).toHaveProperty(key);
		});

		it.each([
			["no_filter_group_key", scope({ severity_levels: ["error"] })],
			["empty_filter_group_values", scope({ filters: [{ any: [] }] })],
		])("test_empty_filter_group_omitted %s", (_name, filters) => {
			expect(parseQs(logsUrlParams(filters))).not.toHaveProperty("filters");
		});

		it.each([
			[
				"both_timestamps",
				"2026-04-06T14:50:00Z",
				"2026-04-06T15:00:00Z",
				{ date_from: "2026-04-06T14:50:00+00:00", date_to: "2026-04-06T15:00:00+00:00" },
			],
			["only_date_from", "2026-04-06T14:50:00Z", null, { date_from: "2026-04-06T14:50:00+00:00" }],
			["only_date_to", null, "2026-04-06T15:00:00Z", { date_to: "2026-04-06T15:00:00+00:00" }],
		])("test_date_range %s", (_name, dateFrom, dateTo, expected) => {
			const params = parseQs(
				logsUrlParams(
					scope(),
					dateFrom === null ? undefined : at(dateFrom),
					dateTo === null ? undefined : at(dateTo),
				),
			);
			expect(JSON.parse(params.dateRange?.[0] ?? "null")).toEqual(expected);
		});

		it("test_no_date_range_when_no_timestamps", () => {
			expect(parseQs(logsUrlParams(scope({ severity_levels: ["error"] })))).not.toHaveProperty(
				"dateRange",
			);
		});

		// Plovent's own: CPython's `urlencode` of `json.dumps` output, byte for byte.
		it("test_matches_python_urlencode_byte_for_byte", () => {
			expect(
				logsUrlParams(
					scope({ severity_levels: ["error", "warn"], service_names: ["api-server", "wörker ✓"] }),
					at("2024-12-31T23:51:00Z"),
					at("2025-01-01T00:01:00Z"),
				),
			).toBe(
				"severityLevels=%5B%22error%22%2C+%22warn%22%5D&serviceNames=%5B%22api-server%22%2C+%22w%5Cu00f6rker+%5Cu2713%22%5D&dateRange=%7B%22date_from%22%3A+%222024-12-31T23%3A51%3A00%2B00%3A00%22%2C+%22date_to%22%3A+%222025-01-01T00%3A01%3A00%2B00%3A00%22%7D",
			);
			const filters = [
				{ type: "log", key: "message", operator: "icontains", value: "error ~!*'()" },
				{
					any: [
						{ type: "log_attribute", key: "status", operator: "gt", value: 500 },
						{ type: "log_attribute", key: "ratio", operator: "lt", value: 0.25 },
						{ type: "log_resource_attribute", key: "k8s.pod", operator: "is_set", value: null },
						{
							type: "log_attribute",
							key: "ok",
							operator: "exact",
							value: [true, false, 7, 1.5e-7, '🚀\n"\\\u007f'],
						},
					],
				},
			];
			expect(logsUrlParams(scope({ filters }))).toBe(
				"filters=%5B%7B%22type%22%3A+%22log%22%2C+%22key%22%3A+%22message%22%2C+%22operator%22%3A+%22icontains%22%2C+%22value%22%3A+%22error+~%21%2A%27%28%29%22%7D%2C+%7B%22any%22%3A+%5B%7B%22type%22%3A+%22log_attribute%22%2C+%22key%22%3A+%22status%22%2C+%22operator%22%3A+%22gt%22%2C+%22value%22%3A+500%7D%2C+%7B%22type%22%3A+%22log_attribute%22%2C+%22key%22%3A+%22ratio%22%2C+%22operator%22%3A+%22lt%22%2C+%22value%22%3A+0.25%7D%2C+%7B%22type%22%3A+%22log_resource_attribute%22%2C+%22key%22%3A+%22k8s.pod%22%2C+%22operator%22%3A+%22is_set%22%2C+%22value%22%3A+null%7D%2C+%7B%22type%22%3A+%22log_attribute%22%2C+%22key%22%3A+%22ok%22%2C+%22operator%22%3A+%22exact%22%2C+%22value%22%3A+%5Btrue%2C+false%2C+7%2C+1.5e-07%2C+%22%5Cud83d%5Cude80%5Cn%5C%22%5C%5C%5Cu007f%22%5D%7D%5D%7D%5D",
			);
		});
	});
});

describe("test_due_alerts_q", () => {
	const NOW = at("2026-03-19T12:00:00Z");
	const PAST = NOW - 5 * MINUTE;
	const FUTURE = NOW + 5 * MINUTE;

	describe("TestDueAlertsQ", () => {
		it.each([
			["due_past_next_check", { next_check_at: PAST }, true],
			["due_never_checked", { next_check_at: null }, true],
			["not_due_future_next_check", { next_check_at: FUTURE }, false],
			["disabled", { enabled: false }, false],
			["broken", { state: "broken" }, false],
			["snoozed_state_active_snooze", { state: "snoozed", snooze_until: FUTURE }, false],
			["snoozed_state_expired_snooze", { state: "snoozed", snooze_until: PAST }, true],
			["snoozed_state_null_snooze", { state: "snoozed", snooze_until: null }, true],
			["non_snoozed_state_ignores_snooze_until", { state: "firing", snooze_until: FUTURE }, true],
		] as const)("test_due_alerts_q %s", (_name, overrides, expected) => {
			const alert = {
				enabled: true,
				next_check_at: PAST as number | null,
				state: "not_firing" as LifecycleState,
				snooze_until: null as number | null,
				...overrides,
			};
			expect(isLogsAlertDue(alert, NOW)).toBe(expected);
		});
	});
});

describe("test_shard_offset", () => {
	const NAMESPACE = "4f2c9a1e-5b7d-4e8a-9c3f-6d1b2a7e8f90";

	describe("TestComputeShardOffsetSeconds", () => {
		it.each([1, 5, 15, 60])(
			"test_team_offsets_cover_every_minute_slot_of_the_cadence %s",
			(cadence) => {
				const offsets = new Set(
					Array.from({ length: 2000 }, (_, i) =>
						logsAlertShardOffsetSeconds(String(i + 1), cadence),
					),
				);
				expect(offsets).toEqual(new Set(Array.from({ length: cadence }, (_, slot) => slot * 60)));
			},
		);
	});

	// Plovent's own: CPython's `uuid.uuid5`, across one SHA-1 block and several.
	it.each([
		[NAMESPACE, "1", "e00f6e59-eeb5-533a-acb6-6242b990782c"],
		[NAMESPACE, "2", "6b11ac11-629e-5fbc-9511-7237b500e4ec"],
		[NAMESPACE, "42", "cc4f76f3-84f0-52e1-ae43-a229df00a66d"],
		[NAMESPACE, "proj_abc", "484976ad-9bf0-5055-b0bd-1b24c22861ac"],
		[NAMESPACE, "", "6bdb29c4-66cc-5174-8042-0d2ea0acee34"],
		[NAMESPACE, "ünïcødé ✓ 🚀", "8ca89c25-6cc6-5f10-b1fe-356cbbc72a68"],
		[NAMESPACE, "y".repeat(55), "9e02cccc-496f-5aba-a04f-51e5a2d3b2cf"],
		[NAMESPACE, "y".repeat(56), "29dc316b-e10e-5a0a-9401-f3eb4fb3b8a3"],
		[NAMESPACE, "y".repeat(64), "bf079c4a-7ae0-56db-8337-496adc6644d6"],
		[NAMESPACE, "x".repeat(1000), "36a61c86-9bf5-5ecd-bda1-a57db9ba9b24"],
		[
			"6ba7b811-9dad-11d1-80b4-00c04fd430c8",
			"https://example.com",
			"4fd35a71-71ef-5a55-a9d9-aa75c889a6d0",
		],
		["6ba7b810-9dad-11d1-80b4-00c04fd430c8", "python.org", "886313e1-3b8a-5372-9b90-0c9aee199e5d"],
	])("test_uuid5_matches_python %#", (namespace, name, expected) => {
		expect(uuid5(namespace, name)).toBe(expected);
	});

	// Plovent's own: a project's slot, from CPython's `uuid5(namespace, id).int`.
	it.each([
		["1", 5, 240],
		["1", 15, 840],
		["42", 60, 2700],
		["proj_abc", 15, 420],
		["proj_abc", 1, 0],
	] as const)("test_project_slot_matches_python %s at %s minutes", (project, cadence, expected) => {
		expect(logsAlertShardOffsetSeconds(project, cadence)).toBe(expected);
	});
});

describe("test_alert_error_classifier", () => {
	const UNKNOWN = "Alert check failed unexpectedly. It will retry automatically.";
	const CATEGORIES = [
		["RATE_LIMITED", refusal(429, "rate_limited", "Too many requests"), "server_busy", true],
		[
			"QUERY_PERFORMANCE_ERROR",
			refusal(422, "over_budget", "The question would read 12 GB, over the 10 GB limit"),
			"query_performance",
			false,
		],
		["CANCELLED", new DOMException("The operation was aborted.", "AbortError"), "cancelled", true],
		["ERROR", new Error("whatever"), "unknown", true],
	] as const;

	describe("TestClassifyAlertError", () => {
		it.each(CATEGORIES)("test_category_maps_to_expected_code %s", (_category, error, code) => {
			const result = classifyLogsAlertError(error);
			expect(result.code).toBe(code);
			expect(result.message, "the message must never be empty").not.toBe("");
		});

		it("test_user_error_from_exposed_ch_error_surfaces_sanitized_text", () => {
			// Basin SQL's refusal, as the API words it for the person: surfaced as it is.
			const result = classifyLogsAlertError(
				refusal(422, "engine_refused", "Unknown identifier 'foo'"),
			);
			expect(result.code).toBe("invalid_query");
			expect(result.message).toContain("Unknown identifier 'foo'");
		});

		it("test_user_error_from_exposed_hogql_error_surfaces_its_message", () => {
			const result = classifyLogsAlertError(
				refusal(400, "invalid_input", "Alert filter has an invalid property"),
			);
			expect(result.code).toBe("invalid_query");
			expect(result.message).toBe("Alert filter has an invalid property");
		});

		it("test_user_error_from_internal_ch_error_falls_back_to_unknown", () => {
			// A server's failure may carry its internals: never surfaced.
			const result = classifyLogsAlertError(
				refusal(
					500,
					"internal_error",
					"Code: 62. DB::Exception: Syntax error near token 'from' at position 412 (Stack trace: ...)",
				),
			);
			expect(result.code).toBe("unknown");
			expect(result.message).not.toContain("DB::Exception");
			expect(result.message).not.toContain("Syntax error");
			expect(result.message).toBe(UNKNOWN);
		});

		it("test_user_error_message_is_truncated", () => {
			const result = classifyLogsAlertError(refusal(400, "invalid_input", "x".repeat(5000)));
			expect(result.message).toHaveLength(500);
		});

		it("test_unknown_message_mentions_posthog", () => {
			// Deliberately different: PostHog's says PostHog has been notified. Nothing here is
			// told, and an unknown failure is transient, so the next check tries again.
			expect(classifyLogsAlertError(new RangeError("something unexpected")).message).toBe(UNKNOWN);
		});
	});

	describe("TestIsTransient", () => {
		it.each(CATEGORIES)(
			"test_is_transient_matches_transient_error_codes %s",
			(_category, error, _code, transient) => {
				expect(classifyLogsAlertError(error).transient).toBe(transient);
			},
		);

		it("test_is_transient_false_for_invalid_query", () => {
			const result = classifyLogsAlertError(refusal(400, "invalid_input", "Unknown identifier"));
			expect(result.code).toBe("invalid_query");
			expect(result.transient).toBe(false);
		});

		it("test_transient_error_codes_covers_all_transient_categories", () => {
			for (const [category, error, , transient] of CATEGORIES) {
				if (transient) expect(classifyLogsAlertError(error).transient, category).toBe(true);
			}
		});
	});

	// Plovent's own: the day's budget for alert checks names itself, transient, in its own words.
	it("test_daily_budget_refusal_keeps_its_own_reason", () => {
		const detail = "The project's alert checks have read their 100 GB for the day";
		expect(classifyLogsAlertError(refusal(429, "daily_budget", detail))).toEqual({
			code: "server_busy",
			message: detail,
			transient: true,
		});
		expect(classifyLogsAlertError(refusal(429, "rate_limited", detail)).message).toBe(
			"Plovent is temporarily busy. The alert check will retry automatically.",
		);
	});

	// Plovent's own: a refusal kept by a Workflow step is a plain object, not an Error.
	it("test_plain_refusal_is_read_as_the_api_refuses", () => {
		expect(
			classifyLogsAlertError({ status: 422, body: { code: "over_budget", detail: "Over budget" } }),
		).toEqual({
			code: "query_performance",
			message: "Query is too expensive. Try narrower filters or a shorter window.",
			transient: false,
		});
		expect(classifyLogsAlertError({ status: 503, body: { code: "unavailable" } }).code).toBe(
			"unknown",
		);
	});
});

describe("test_alert_destinations", () => {
	describe("TestDestinationValidation", () => {
		it.each([
			[
				"multiple_slack_fields",
				{ type: "slack" },
				null,
				"Slack destinations require slack_workspace_id and slack_channel_id.",
			],
			[
				"teams_webhook_url",
				{ type: "teams" },
				"webhook_url",
				"webhook_url is required for Microsoft Teams destinations.",
			],
		])("test_reports_missing_destination_fields %s", (_name, data, field, message) => {
			expect(validateLogsAlertDestination(data)).toEqual({ field, message });
		});

		it("test_reports_unsupported_destination_type", () => {
			expect(validateLogsAlertDestination({ type: "email" })).toEqual({
				field: "type",
				message:
					"Choose a supported destination type: Slack (slack), Webhook (webhook), Microsoft Teams (teams).",
			});
		});
	});
});

describe("test_alerts_api", () => {
	describe("TestLogsAlertAPI", () => {
		// --- Webhook destinations ---

		it("test_create_webhook_destination_creates_one_hog_function_per_event_kind", () => {
			const functions = logsAlertWebhookFunctions(
				{ id: "alert-1", name: "Checkout errors" },
				"https://example.com/hook",
			);
			expect(functions).toHaveLength(4); // firing + resolved + broken + errored
			for (const fn of functions) {
				expect(fn.template_id).toBe("template-webhook");
				expect(fn.inputs.url?.value).toBe("https://example.com/hook");
				expect([
					"logs_alert.firing",
					"logs_alert.resolved",
					"logs_alert.auto_disabled",
					"logs_alert.errored",
				]).toContain((fn.inputs.body?.value as { type?: string } | undefined)?.type);
			}
		});

		it("test_reading_an_alert_groups_its_destinations_and_strips_webhook_credentials", () => {
			// Host and port survive, so two webhooks can be told apart; the secret does not.
			const redacted = redactWebhookUrl(
				"https://user:password@example.com:8443/hooks/credential?token=secret",
			);
			expect(redacted).toBe("https://example.com:8443");
			expect(redacted).not.toContain("password");
			expect(redacted).not.toContain("token=secret");
		});

		it("test_reading_an_alert_redacts_a_malformed_stored_webhook_url", () => {
			expect(redactWebhookUrl("https://[broken/path")).toBe("<redacted>");
		});

		// --- State timeline ---

		const NOW = at("2025-12-16T10:30:00Z");
		const WINDOW = { start: NOW - 24 * HOUR, end: NOW };
		const ALERT = { state: "not_firing", enabled: true };
		const eventAt = (iso: string, fields: Partial<LogsAlertEventRow> = {}): LogsAlertEventRow => ({
			kind: "check",
			created_at: at(iso),
			state_before: "not_firing",
			state_after: "not_firing",
			...fields,
		});

		it("test_state_timeline_single_interval_for_empty_alert", () => {
			const timeline = logsAlertStateTimeline([], ALERT, WINDOW, null);
			expect(timeline).toHaveLength(1);
			const [interval] = timeline;
			expect(interval?.state).toBe("not_firing");
			expect(interval?.enabled).toBe(true);
			// 24 hours, ending now.
			expect((interval?.end ?? 0) - (interval?.start ?? 0)).toBe(24 * HOUR);
			expect(interval?.end).toBe(NOW);
		});

		it("test_state_timeline_splits_on_state_transitions", () => {
			const timeline = logsAlertStateTimeline(
				[
					eventAt("2025-12-16T07:15:00Z", { state_before: "not_firing", state_after: "firing" }),
					eventAt("2025-12-16T08:30:00Z", { state_before: "firing", state_after: "not_firing" }),
				],
				ALERT,
				WINDOW,
				null,
			);
			expect(timeline.map((interval) => interval.state)).toEqual([
				"not_firing",
				"firing",
				"not_firing",
			]);
			expect(timeline.every((interval) => interval.enabled)).toBe(true);
			expect(timeline[0]?.end).toBe(at("2025-12-16T07:15:00Z"));
			expect(timeline[1]?.end).toBe(at("2025-12-16T08:30:00Z"));
		});

		it("test_state_timeline_collapses_same_state_checks", () => {
			// Three checks, all not firing: one interval.
			const timeline = logsAlertStateTimeline(
				[7, 8, 9].map((hour) => eventAt(`2025-12-16T0${hour}:00:00Z`)),
				ALERT,
				WINDOW,
				null,
			);
			expect(timeline).toHaveLength(1);
			expect(timeline[0]?.state).toBe("not_firing");
			expect(timeline[0]?.enabled).toBe(true);
		});

		it("test_state_timeline_tracks_enable_disable_toggles", () => {
			const timeline = logsAlertStateTimeline(
				[
					eventAt("2025-12-16T08:00:00Z", { kind: "disable" }),
					eventAt("2025-12-16T09:30:00Z", { kind: "enable" }),
				],
				ALERT,
				WINDOW,
				null,
			);
			// Seeded from the first toggle in the window, a disable: enabled before it.
			expect(timeline.map((interval) => interval.enabled)).toEqual([true, false, true]);
			expect(timeline.every((interval) => interval.state === "not_firing")).toBe(true);
		});

		it("test_state_timeline_seeds_enabled_from_pre_window_toggle", () => {
			// A disable 30 hours ago, none in the window.
			const timeline = logsAlertStateTimeline([], ALERT, WINDOW, "disable");
			expect(timeline).toHaveLength(1);
			expect(timeline[0]?.enabled).toBe(false);
		});

		it("test_state_timeline_excludes_events_older_than_24h", () => {
			// A check 30 hours ago that left the alert firing is outside the window, and not a
			// toggle: the alert's own state seeds it.
			const timeline = logsAlertStateTimeline([], ALERT, WINDOW, null);
			expect(timeline).toHaveLength(1);
			expect(timeline[0]?.state).toBe("not_firing");
		});

		// --- Simulate ---

		const BASE = at("2025-12-16T10:00:00Z");
		const simulateParams = (fields: Partial<LogsSimulateParams> = {}): LogsSimulateParams => ({
			threshold_count: 100,
			threshold_operator: "above",
			window_minutes: 5,
			check_interval_minutes: 5,
			evaluation_periods: 1,
			datapoints_to_alarm: 1,
			cooldown_minutes: 0,
			...fields,
		});
		/** Five-minute buckets from `from` to now, gaps filled: zero but where `counts` (minutes after 10:00) say. */
		const buckets = (counts: [number, number][], from = NOW - DAY) => {
			const byStart = new Map(counts.map(([minutes, count]) => [BASE + minutes * MINUTE, count]));
			const filled: { start: number; count: number }[] = [];
			for (let start = from; start <= NOW; start += 5 * MINUTE) {
				filled.push({ start, count: byStart.get(start) ?? 0 });
			}
			return filled;
		};

		it("test_simulate_returns_response_shape", () => {
			const data = simulateLogsAlert(
				buckets([
					[0, 50],
					[5, 20],
				]),
				simulateParams(),
			);
			expect(data).toHaveProperty("buckets");
			expect(data).toHaveProperty("fire_count");
			expect(data).toHaveProperty("resolve_count");
			expect(data.total_buckets).toBeGreaterThan(0);
			const [bucket] = data.buckets;
			expect(bucket).toHaveProperty("threshold_breached");
			expect(bucket).toHaveProperty("state");
			expect(bucket).toHaveProperty("notification");
		});

		it.each([
			// A bucket over the threshold fires once.
			["fires", [[0, 150]], { min_fire_count: 1, min_resolve_count: 0 }],
			// Over at 0, nothing at 5: resolves.
			[
				"fires_and_resolves",
				[
					[0, 150],
					[5, 0],
				],
				{ min_fire_count: 1, min_resolve_count: 1 },
			],
		] as [string, [number, number][], { min_fire_count: number; min_resolve_count: number }][])(
			"test_simulate_rolling_window %s",
			(_name, counts, expected) => {
				const data = simulateLogsAlert(buckets(counts), simulateParams());
				expect(data.fire_count).toBeGreaterThanOrEqual(expected.min_fire_count);
				expect(data.resolve_count).toBeGreaterThanOrEqual(expected.min_resolve_count);
			},
		);

		it("test_simulate_n_of_m_delays_firing", () => {
			// 2 of 3: the first check over the threshold waits, the second fires.
			const data = simulateLogsAlert(
				buckets([
					[0, 150],
					[5, 150],
				]),
				simulateParams({ evaluation_periods: 3, datapoints_to_alarm: 2 }),
			);
			const withData = data.buckets.filter((bucket) => bucket.count > 0);
			expect(withData[0]?.state).toBe("not_firing");
			expect(withData[1]?.state).toBe("firing");
			expect(withData[1]?.notification).toBe("fire");
		});

		it("test_simulate_cooldown_suppresses_renotification", () => {
			// Fires, resolves as the spike leaves the window, and fires again within 15 minutes of
			// the first: that fire is held back.
			const data = simulateLogsAlert(
				buckets([
					[0, 200],
					[10, 200],
				]),
				simulateParams({ cooldown_minutes: 15 }),
			);
			const withData = data.buckets.filter((bucket) => bucket.count > 0);
			expect(withData[0]?.notification).toBe("fire");
			expect(withData[1]?.state).toBe("firing");
			expect(withData[1]?.notification).toBe("none");
			expect(data.fire_count).toBe(1);
		});

		it("test_simulate_empty_results", () => {
			const data = simulateLogsAlert(buckets([]), simulateParams());
			expect(data.fire_count).toBe(0);
			expect(data.resolve_count).toBe(0);
			for (const bucket of data.buckets) expect(bucket.count).toBe(0);
		});

		it("test_simulate_echoes_threshold_config", () => {
			const data = simulateLogsAlert(
				buckets([[0, 10]]),
				simulateParams({ threshold_count: 42, threshold_operator: "below" }),
			);
			expect(data.threshold_count).toBe(42);
			expect(data.threshold_operator).toBe("below");
		});

		it("test_simulate_rolling_window_excludes_current_bucket", () => {
			// A check at T counts `[T - window, T)`: the bucket starting at T is the future.
			const data = simulateLogsAlert(
				buckets(
					[
						[0, 0],
						[5, 100],
						[10, 0],
						[15, 0],
						[20, 0],
					],
					NOW - HOUR,
				),
				simulateParams({ window_minutes: 10, threshold_count: 50 }),
			);
			const rollingByOffset = new Map(
				data.buckets.map((bucket) => [
					(Date.parse(bucket.timestamp) - BASE) / MINUTE,
					bucket.count,
				]),
			);
			for (const [offset, expected] of [
				[0, 0],
				[5, 0],
				[10, 100],
				[15, 100],
				[20, 0],
			] as const) {
				expect(rollingByOffset.get(offset), `offset=${offset}min`).toBe(expected);
			}
		});

		// Plovent's own: each check's reason, as `_build_reason` writes it.
		it("test_simulate_reasons", () => {
			const reasons = (counts: [number, number][], fields: Partial<LogsSimulateParams> = {}) =>
				simulateLogsAlert(buckets(counts, BASE), simulateParams(fields))
					.buckets.slice(0, 7)
					.map((bucket) => `${bucket.state}/${bucket.notification}: ${bucket.reason}`);
			expect(
				reasons([
					[0, 150],
					[5, 150],
				]),
			).toEqual([
				"not_firing/none: 0 ≤ 100 — OK",
				"firing/fire: 150 > 100 — fired",
				"firing/none: 150 > 100 — still firing",
				"not_firing/resolve: 0 ≤ 100 — resolved",
				"not_firing/none: 0 ≤ 100 — OK",
				"not_firing/none: 0 ≤ 100 — OK",
				"not_firing/none: 0 ≤ 100 — OK",
			]);
			expect(
				reasons(
					[
						[0, 150],
						[10, 150],
					],
					{ evaluation_periods: 3, datapoints_to_alarm: 2 },
				),
			).toEqual([
				"not_firing/none: 0 ≤ 100 — OK",
				"not_firing/none: 150 > 100, 1 of last 2 checks breached (need 2 of 3) — waiting",
				"not_firing/none: 0 ≤ 100 — OK",
				"firing/fire: 150 > 100, 2 of last 3 checks breached (need 2 of 3) — fired",
				"not_firing/resolve: 0 ≤ 100 — resolved",
				"not_firing/none: 0 ≤ 100 — OK",
				"not_firing/none: 0 ≤ 100 — OK",
			]);
			expect(
				reasons([[0, 5]], { threshold_count: 10, threshold_operator: "below" }).slice(0, 3),
			).toEqual([
				"firing/fire: 0 < 10 — fired",
				"firing/none: 5 < 10 — still firing",
				"firing/none: 0 < 10 — still firing",
			]);
			// A resolve held back by the cooldown reads as resolved, without PostHog's note: its
			// test for a held notification is never true of a resolve under logs alerts' machine.
			expect(reasons([[0, 150]], { cooldown_minutes: 60 }).slice(0, 3)).toEqual([
				"not_firing/none: 0 ≤ 100 — OK",
				"firing/fire: 150 > 100 — fired",
				"not_firing/none: 0 ≤ 100 — resolved",
			]);
		});
	});
});

describe("test_logs_alerting_activities", () => {
	const PROJECT = "1";
	const QUIET = { blocked_windows: [{ start: "22:00", end: "07:00" }] };
	const TOO_EXPENSIVE = refusal(
		422,
		"over_budget",
		"Code: 160. DB::Exception: Estimated query execution time is too long",
	);
	const QUERY_IS_TOO_EXPENSIVE =
		"Query is too expensive. Try narrower filters or a shorter window.";
	const KINDS = {
		fire: "firing",
		resolve: "resolved",
		error: "errored",
		broken: "auto_disabled",
	} as const;

	interface Checked {
		/** Quiet hours had begun when it was dispatched: nothing sent or saved but `next_check_at`. */
		suppressed: boolean;
		evaluation: LogsCheckEvaluation | null;
		/** The internal event handed over, whether or not a queue took it. */
		notified: { event: string; properties: Record<string, unknown> } | null;
		eventRow: Record<string, unknown> | null;
		/** The alert as saved. */
		alert: LogsAlertRules;
	}

	/**
	 * `_evaluate_and_save_one`, pure: quiet hours checked at dispatch; the check
	 * evaluated from its windows' counts, oldest first, or the error that stood
	 * for them; its notification handed over, which a queue took unless
	 * `delivered` is false; and what is saved.
	 */
	const evaluateAndSaveOne = (
		alert: LogsAlertRules,
		counts: readonly number[] | { error: unknown },
		now: number,
		delivered = true,
	): Checked => {
		const allowed = nextAllowedCheckAt(now, "UTC", alert.schedule_restriction);
		if (allowed > now) {
			const alertAfter = { ...alert, next_check_at: allowed };
			return {
				suppressed: true,
				evaluation: null,
				notified: null,
				eventRow: null,
				alert: alertAfter,
			};
		}
		const evaluation = evaluateLogsAlert(alert, counts, now);
		const { outcome } = evaluation;
		const dateTo = alert.next_check_at ?? now;
		const lookback =
			alert.window_minutes + (alert.evaluation_periods - 1) * alert.check_interval_minutes;
		const notified =
			outcome.notification === "none"
				? null
				: logsAlertEvent(KINDS[outcome.notification], alert, {
						project: PROJECT,
						now,
						result_count: evaluation.result_count,
						consecutive_failures: outcome.consecutive_failures,
						error_message: outcome.error_message,
						date_from: dateTo - lookback * MINUTE,
						date_to: dateTo,
					});
		const committed = committedOutcome(alert, outcome, delivered);
		return {
			suppressed: false,
			evaluation,
			notified,
			eventRow: writesEventRow(alert.state, committed)
				? {
						result_count: evaluation.result_count,
						threshold_breached: evaluation.threshold_breached,
						state_before: alert.state,
						state_after: committed.new_state,
						error_message: outcome.error_message,
					}
				: null,
			alert: {
				...alert,
				state: committed.new_state,
				consecutive_failures: committed.consecutive_failures,
				next_check_at: nextLogsCheckAt(alert, PROJECT, "UTC", now),
				last_notified_at: committed.update_last_notified_at ? now : alert.last_notified_at,
			},
		};
	};

	describe("TestEvaluateSingleAlert", () => {
		const NOW = at("2025-01-01T00:01:00Z");

		it("test_threshold_breached_transitions_to_firing", () => {
			const checked = evaluateAndSaveOne(logsAlert(), [50], NOW);
			expect(checked.alert.state).toBe("firing");
			expect(checked.notified?.event).toBe(LOGS_ALERT_FIRING);
		});

		it("test_threshold_not_breached_stays_not_firing", () => {
			const checked = evaluateAndSaveOne(logsAlert(), [5], NOW);
			expect(checked.alert.state).toBe("not_firing");
			expect(checked.notified).toBeNull();
		});

		it("test_steady_state_writes_no_alert_event", () => {
			expect(evaluateAndSaveOne(logsAlert(), [5], NOW).eventRow).toBeNull();
		});

		it("test_creates_event_row", () => {
			expect(evaluateAndSaveOne(logsAlert(), [50], NOW).eventRow).toEqual({
				result_count: 50,
				threshold_breached: true,
				state_before: "not_firing",
				state_after: "firing",
				error_message: null,
			});
		});

		it("test_advances_next_check_at", () => {
			// Sharded by project, not alert: every alert of a project lands in its slot.
			const nextChecks = new Set(
				Array.from(
					{ length: 6 },
					(_, i) =>
						evaluateAndSaveOne(
							logsAlert({ id: `alert-${i}`, next_check_at: at("2025-01-01T00:00:00Z") }),
							[5],
							NOW,
						).alert.next_check_at,
				),
			);
			expect(nextChecks.size).toBe(1);
			const [nextCheckAt] = nextChecks;
			expect(nextCheckAt).toBeGreaterThan(NOW);
			// Plovent's own: 00:05 on the grid, then project 1's slot, 4 minutes (CPython's uuid5).
			expect(nextCheckAt).toBe(at("2025-01-01T00:09:00Z"));
		});

		it("test_advances_next_check_at_past_quiet_hours", () => {
			const checked = evaluateAndSaveOne(
				logsAlert({ next_check_at: at("2025-01-01T21:55:00Z"), schedule_restriction: QUIET }),
				[5],
				at("2025-01-01T21:58:00Z"),
			);
			expect(checked.suppressed).toBe(false);
			expect(checked.alert.next_check_at).toBe(at("2025-01-02T07:00:00Z"));
		});

		it("test_suppresses_notification_when_quiet_hours_start_after_evaluation", () => {
			const alert = logsAlert({ next_check_at: at("2025-01-01T21:55:00Z") });
			const evaluation = evaluateLogsAlert(alert, [50], at("2025-01-01T21:58:00Z"));
			expect(evaluation.outcome.notification).toBe("fire");
			// Quiet hours saved since: at dispatch, 23:00 is inside them, so nothing is sent and the
			// alert waits for their end.
			const dispatchedAt = at("2025-01-01T23:00:00Z");
			const allowed = nextAllowedCheckAt(dispatchedAt, "UTC", QUIET);
			expect(allowed).toBeGreaterThan(dispatchedAt);
			expect(allowed).toBe(at("2025-01-02T07:00:00Z"));
		});

		it("test_advances_last_quiet_hours_check_to_the_window_end", () => {
			const checked = evaluateAndSaveOne(
				logsAlert({ next_check_at: at("2025-01-02T06:55:00Z"), schedule_restriction: QUIET }),
				[5],
				at("2025-01-02T06:56:00Z"),
			);
			expect(checked.suppressed).toBe(true);
			expect(checked.alert.next_check_at).toBe(at("2025-01-02T07:00:00Z"));
		});

		it("test_clickhouse_failure_creates_error_event_row", () => {
			const checked = evaluateAndSaveOne(logsAlert(), { error: TOO_EXPENSIVE }, NOW);
			expect(checked.eventRow).toMatchObject({
				result_count: null,
				threshold_breached: false,
				error_message: QUERY_IS_TOO_EXPENSIVE,
			});
			expect(checked.eventRow?.error_message).not.toContain("DB::Exception");
		});

		it("test_emit_event_uses_the_alert_team", () => {
			expect(evaluateAndSaveOne(logsAlert(), [50], NOW).notified?.properties.team_id).toBe(PROJECT);
		});

		it("test_last_notified_at_set_after_kafka_success", () => {
			expect(evaluateAndSaveOne(logsAlert(), [50], NOW).alert.last_notified_at).toBe(NOW);
		});

		it("test_last_notified_at_not_set_on_kafka_failure", () => {
			expect(evaluateAndSaveOne(logsAlert(), [50], NOW, false).alert.last_notified_at).toBeNull();
		});

		it.each([
			["above_breached", "above", 50, true],
			["above_not_breached", "above", 5, false],
			["below_breached", "below", 5, true],
			["below_not_breached", "below", 50, false],
		] as const)("test_threshold_operators %s", (_name, operator, count, shouldFire) => {
			const checked = evaluateAndSaveOne(
				logsAlert({ threshold_operator: operator, threshold_count: 10 }),
				[count],
				NOW,
			);
			expect(checked.alert.state).toBe(shouldFire ? "firing" : "not_firing");
			expect(checked.notified?.event === LOGS_ALERT_FIRING).toBe(shouldFire);
		});

		it("test_resolution_emits_resolved_event", () => {
			const firing = evaluateAndSaveOne(
				logsAlert({ state: "firing" }),
				[50],
				at("2025-01-01T00:00:00Z"),
			);
			const checked = evaluateAndSaveOne(firing.alert, [0], NOW);
			expect(checked.alert.state).toBe("not_firing");
			expect(checked.notified?.event).toBe(LOGS_ALERT_RESOLVED);
		});

		it("test_cooldown_suppresses_notification", () => {
			// A minute after the last notification, within a 60-minute cooldown.
			const checked = evaluateAndSaveOne(
				logsAlert({
					state: "firing",
					cooldown_minutes: 60,
					last_notified_at: at("2025-01-01T00:00:00Z"),
				}),
				[50],
				NOW,
			);
			expect(checked.alert.state).toBe("firing");
			expect(checked.notified).toBeNull();
		});

		it("test_n_of_m_requires_multiple_breaches_to_fire", () => {
			// Oldest first; the check reads them newest first.
			let alert = logsAlert({ evaluation_periods: 3, datapoints_to_alarm: 2 });
			// 1 of 3, the newest: not enough.
			let checked = evaluateAndSaveOne(alert, [0, 0, 50], at("2025-01-01T00:00:00Z"));
			expect(checked.alert.state).toBe("not_firing");
			alert = checked.alert;
			// 1 of 3, the oldest: not enough.
			checked = evaluateAndSaveOne(alert, [50, 0, 0], at("2025-01-01T00:01:00Z"));
			expect(checked.alert.state).toBe("not_firing");
			alert = checked.alert;
			// 2 of 3: fires.
			checked = evaluateAndSaveOne(alert, [0, 50, 50], at("2025-01-01T00:02:00Z"));
			expect(checked.alert.state).toBe("firing");
			expect(checked.notified?.event).toBe(LOGS_ALERT_FIRING);
		});

		it("test_event_properties_include_logs_url_params", () => {
			const checked = evaluateAndSaveOne(
				logsAlert({
					threshold_count: 5,
					severity_levels: ["error"],
					service_names: ["api-server"],
				}),
				[10],
				NOW,
			);
			const properties = checked.notified?.properties ?? {};
			expect(properties.logs_url_params).toContain("severityLevels");
			expect(properties.logs_url_params).toContain("api-server");
			expect(properties.service_names).toEqual(["api-server"]);
			expect(properties.severity_levels).toEqual(["error"]);
			expect(properties.triggered_at).toBe("2025-01-01T00:01:00+00:00");
		});

		it("test_logs_url_params_includes_absolute_date_range", () => {
			const checked = evaluateAndSaveOne(
				logsAlert({ threshold_count: 5, window_minutes: 10, severity_levels: ["error"] }),
				[10],
				NOW,
			);
			const params = String(checked.notified?.properties.logs_url_params);
			expect(params).toContain("dateRange");
			// A 10-minute window to 00:01: from 23:51 the day before.
			expect(params).toContain("2024-12-31T23%3A51%3A00");
			expect(params).toContain("2025-01-01T00%3A01%3A00");
		});

		it("test_resolution_within_cooldown_suppresses_resolved_event", () => {
			const checked = evaluateAndSaveOne(
				logsAlert({
					state: "firing",
					cooldown_minutes: 60,
					last_notified_at: at("2025-01-01T00:00:00Z"),
				}),
				[0],
				NOW,
			);
			// Resolved whatever the cooldown, but not announced.
			expect(checked.alert.state).toBe("not_firing");
			expect(checked.notified).toBeNull();
		});

		it.each([
			["hits_threshold", 4, "not_firing", "broken", 5, 1],
			["below_threshold", 3, "not_firing", "not_firing", 4, 0],
			["already_broken", 5, "broken", "broken", 5, 0],
		] as const)(
			"test_break_on_consecutive_failures %s",
			(_name, failures, state, expectedState, expectedFailures, expectedEvents) => {
				const checked = evaluateAndSaveOne(
					logsAlert({ threshold_count: 5, consecutive_failures: failures, state }),
					{ error: TOO_EXPENSIVE },
					NOW,
				);
				expect(checked.alert.state).toBe(expectedState);
				expect(checked.alert.consecutive_failures).toBe(expectedFailures);
				const autoDisabled = [checked.notified].filter(
					(notified) => notified?.event === LOGS_ALERT_AUTO_DISABLED,
				);
				expect(autoDisabled).toHaveLength(expectedEvents);
				if (expectedEvents > 0) {
					const properties = autoDisabled[0]?.properties ?? {};
					expect(properties.consecutive_failures).toBe(expectedFailures);
					// The classified message, never the raw one.
					expect(properties.last_error_message).toBe(QUERY_IS_TOO_EXPENSIVE);
					expect(properties.last_error_message).not.toContain("DB::Exception");
				}
			},
		);

		it("test_errored_notification_emitted_on_first_error", () => {
			const checked = evaluateAndSaveOne(logsAlert(), { error: TOO_EXPENSIVE }, NOW);
			expect(checked.alert.state).toBe("not_firing");
			expect(checked.alert.consecutive_failures).toBe(1);
			expect(checked.notified?.event).toBe(LOGS_ALERT_ERRORED);
			expect(checked.notified?.properties.consecutive_failures).toBe(1);
		});

		it("test_errored_notification_retried_after_kafka_failure", () => {
			const first = evaluateAndSaveOne(logsAlert(), { error: TOO_EXPENSIVE }, NOW, false);
			const second = evaluateAndSaveOne(
				first.alert,
				{ error: TOO_EXPENSIVE },
				at("2025-01-01T00:06:00Z"),
			);
			expect(second.notified?.event).toBe(LOGS_ALERT_ERRORED);
		});

		it("test_enqueue_failure_keeps_successful_checks_counter_reset", () => {
			const first = evaluateAndSaveOne(
				logsAlert({ state: "errored", consecutive_failures: 3 }),
				[50],
				NOW,
				false,
			);
			// The recovery stands though its notification was not taken.
			expect(first.alert.consecutive_failures).toBe(0);
			const second = evaluateAndSaveOne(
				first.alert,
				{ error: TOO_EXPENSIVE },
				at("2025-01-01T00:06:00Z"),
			);
			expect(second.notified?.event).toBe(LOGS_ALERT_ERRORED);
		});

		it("test_broken_notification_retried_after_kafka_failure", () => {
			const first = evaluateAndSaveOne(
				logsAlert({ state: "errored", consecutive_failures: 4 }),
				{ error: TOO_EXPENSIVE },
				NOW,
				false,
			);
			const second = evaluateAndSaveOne(
				first.alert,
				{ error: TOO_EXPENSIVE },
				at("2025-01-01T00:06:00Z"),
			);
			expect(second.notified?.event).toBe(LOGS_ALERT_AUTO_DISABLED);
		});

		// Plovent's own: quiet hours that leave no free minute, tried again a day on, then given up
		// a day on, to the minute (`next_allowed_check_at`'s last branch).
		describe("next_allowed_check_at giving up", () => {
			afterEach(() => vi.restoreAllMocks());

			it("test_quiet_hours_without_a_free_minute_give_up_a_day_on", () => {
				const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
				const error = vi.spyOn(console, "error").mockImplementation(() => undefined);
				const allDay = {
					blocked_windows: [
						{ start: "00:00", end: "12:00" },
						{ start: "12:00", end: "00:00" },
					],
				};
				const candidate = at("2025-01-01T21:58:30.250Z");
				expect(nextAllowedCheckAt(candidate, "UTC", allDay)).toBe(at("2025-01-02T21:58:00Z"));
				expect(warn).toHaveBeenCalledTimes(1);
				expect(error).toHaveBeenCalledTimes(1);
			});

			it("test_invalid_quiet_hours_are_refused_and_ignored_on_save", () => {
				const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
				const invalid = { blocked_windows: [{ start: "invalid", end: "07:00" }] };
				expect(() => nextAllowedCheckAt(NOW, "UTC", invalid)).toThrow();
				// `_stage_alert_for_save` keeps the grid's time.
				expect(
					nextLogsCheckAt(
						{ next_check_at: null, check_interval_minutes: 5, schedule_restriction: invalid },
						PROJECT,
						"UTC",
						NOW,
					),
				).toBe(at("2025-01-01T00:09:00Z"));
				expect(warn).toHaveBeenCalledTimes(1);
			});
		});
	});

	describe("TestDeriveBreachesProperties", () => {
		it("test_length_preserved_when_no_padding_needed", () => {
			const rng = seeded(11);
			for (let example = 0; example < 500; example++) {
				const counts = rng.list(0, 10_000, 0, 10);
				const result = deriveBreaches(
					counts,
					rng.int(1, 5000),
					rng.pick(["above", "below"] as const),
					counts.length,
				);
				expect(result).toHaveLength(counts.length);
			}
		});

		it("test_newest_first_ordering", () => {
			const rng = seeded(12);
			for (let example = 0; example < 500; example++) {
				const counts = rng.list(0, 10_000, 1, 10);
				const threshold = rng.int(1, 5000);
				const operator = rng.pick(["above", "below"] as const);
				const newest = counts.at(-1) ?? 0;
				expect(deriveBreaches(counts, threshold, operator, counts.length)[0]).toBe(
					operator === "above" ? newest > threshold : newest < threshold,
				);
			}
		});

		it("test_breach_count_matches_threshold_predicate_when_no_padding", () => {
			const rng = seeded(13);
			for (let example = 0; example < 500; example++) {
				const counts = rng.list(0, 10_000, 1, 10);
				const threshold = rng.int(1, 5000);
				const operator = rng.pick(["above", "below"] as const);
				const result = deriveBreaches(counts, threshold, operator, counts.length);
				const expected = counts.filter((count) =>
					operator === "above" ? count > threshold : count < threshold,
				).length;
				expect(result.filter(Boolean)).toHaveLength(expected);
			}
		});

		it("test_above_and_below_are_complementary_at_strict_inequality", () => {
			const rng = seeded(14);
			for (let example = 0; example < 300; example++) {
				const counts = rng.list(1, 10_000, 1, 10);
				const threshold = rng.int(1, 10_000);
				const above = deriveBreaches(counts, threshold, "above", counts.length);
				const below = deriveBreaches(counts, threshold, "below", counts.length);
				const notEqual = counts.filter((count) => count !== threshold).length;
				expect(above.filter(Boolean).length + below.filter(Boolean).length).toBe(notEqual);
			}
		});

		it("test_padding_fills_to_evaluation_periods_with_correct_implicit_breach", () => {
			const rng = seeded(15);
			for (let example = 0; example < 300; example++) {
				const counts = rng.list(0, 10_000, 0, 5);
				const threshold = rng.int(1, 5000);
				const extra = rng.int(1, 8);
				const m = counts.length + extra;
				const above = deriveBreaches(counts, threshold, "above", m);
				const below = deriveBreaches(counts, threshold, "below", m);
				expect(above).toHaveLength(m);
				expect(below).toHaveLength(m);
				// A window with no data counted nothing: under the threshold, never over it.
				expect(above.slice(counts.length)).toEqual(Array(extra).fill(false));
				expect(below.slice(counts.length)).toEqual(Array(extra).fill(true));
			}
		});
	});

	describe("TestEvaluateSingleAlertEndToEnd", () => {
		// Counts stand for what the query over PostHog's seeded rows returns.
		const e2eAlert = (fields: Partial<LogsAlertRules> = {}) =>
			logsAlert({ name: "E2E Test Alert", threshold_count: 2, ...fields });

		it("test_breach_against_real_clickhouse_fires_alert", () => {
			// Five logs at 10:30 in the window [10:28, 10:33).
			const checked = evaluateAndSaveOne(
				e2eAlert({ next_check_at: at("2025-12-16T10:33:00Z") }),
				[5],
				at("2025-12-16T10:33:00Z"),
			);
			expect(checked.alert.state).toBe("firing");
			expect(checked.notified?.event).toBe(LOGS_ALERT_FIRING);
		});

		it("test_n_of_m_progression_across_consecutive_evals", () => {
			// 2 of 3 over 5-minute windows of 50, 50, 200, 200, 50, 50 from 10:00, threshold 100:
			// one breached window does not resolve a firing alert; two clear ones do.
			let alert = e2eAlert({ threshold_count: 100, evaluation_periods: 3, datapoints_to_alarm: 2 });
			for (const [due, counts, expected] of [
				["2025-12-16T10:15:00Z", [50, 50, 200], "not_firing"],
				["2025-12-16T10:20:00Z", [50, 200, 200], "firing"],
				["2025-12-16T10:25:00Z", [200, 200, 50], "firing"],
				["2025-12-16T10:30:00Z", [200, 50, 50], "not_firing"],
			] as const) {
				alert = evaluateAndSaveOne({ ...alert, next_check_at: at(due) }, counts, at(due)).alert;
				expect(alert.state, due).toBe(expected);
			}
		});

		it("test_cooldown_suppresses_resolve_notification_within_window", () => {
			const fired = evaluateAndSaveOne(
				e2eAlert({ cooldown_minutes: 30, next_check_at: at("2025-12-16T10:20:00Z") }),
				[10],
				at("2025-12-16T10:20:00Z"),
			);
			expect(fired.alert.state).toBe("firing");
			expect(fired.notified?.event).toBe(LOGS_ALERT_FIRING);
			// No logs in [10:20, 10:25): resolved, but 5 minutes into a 30-minute cooldown.
			const resolved = evaluateAndSaveOne(
				{ ...fired.alert, next_check_at: at("2025-12-16T10:25:00Z") },
				[0],
				at("2025-12-16T10:25:00Z"),
			);
			expect(resolved.alert.state).toBe("not_firing");
			expect(resolved.notified).toBeNull();
		});

		it("test_below_operator_fires_on_truly_silent_service", () => {
			// A window with no logs counts 0, and 0 < 1.
			const alert = e2eAlert({
				threshold_count: 1,
				threshold_operator: "below",
				next_check_at: at("2025-12-16T10:33:00Z"),
			});
			expect(evaluateAndSaveOne(alert, [0], at("2025-12-16T10:33:00Z")).alert.state).toBe("firing");
			// Plovent's own: no counts at all reads the same, padded as `_derive_breaches` pads.
			expect(evaluateAndSaveOne(alert, [], at("2025-12-16T10:33:00Z")).alert.state).toBe("firing");
		});

		it("test_first_run_with_null_nca_anchors_on_now", () => {
			const now = at("2025-12-16T10:33:00Z");
			const checked = evaluateAndSaveOne(e2eAlert({ next_check_at: null }), [5], now);
			expect(checked.alert.state).toBe("firing");
			expect(checked.alert.next_check_at).not.toBeNull();
			expect(checked.alert.next_check_at).toBeGreaterThan(now);
		});
	});

	describe("TestDiscoverCohortsActivity", () => {
		const NOW = at("2026-05-05T23:00:00Z");

		it("test_skips_alert_with_invalid_quiet_hours_and_discovers_healthy_alerts", () => {
			const invalid = logsAlert({
				next_check_at: at("2026-05-05T21:55:00Z"),
				schedule_restriction: { blocked_windows: [{ start: "invalid", end: "07:00" }] },
			});
			const healthy = logsAlert({ next_check_at: at("2026-05-05T21:55:00Z") });
			expect(isLogsAlertDue(invalid, NOW)).toBe(true);
			expect(isLogsAlertDue(healthy, NOW)).toBe(true);
			// The invalid one's quiet hours cannot be read: it is skipped; the healthy one is checked now.
			expect(() => nextAllowedCheckAt(NOW, "UTC", invalid.schedule_restriction)).toThrow();
			expect(nextAllowedCheckAt(NOW, "UTC", healthy.schedule_restriction)).toBe(NOW);
		});

		it("test_reschedules_due_alert_during_quiet_hours_before_evaluation", () => {
			const alert = logsAlert({
				next_check_at: at("2026-05-05T21:55:00Z"),
				schedule_restriction: QUIET,
			});
			expect(isLogsAlertDue(alert, NOW)).toBe(true);
			expect(nextAllowedCheckAt(NOW, "UTC", alert.schedule_restriction)).toBe(
				at("2026-05-06T07:00:00Z"),
			);
		});
	});

	describe("TestEvaluateCohortBatchActivity", () => {
		it("test_undelivered_notification_rolls_back_state_before_save", () => {
			// A fire was attempted, and no queue took it: the alert is saved as it was, so the next
			// check fires again; its schedule still moves on.
			const checked = evaluateAndSaveOne(
				logsAlert({ next_check_at: null }),
				[50],
				at("2025-01-01T00:01:00Z"),
				false,
			);
			expect(checked.notified?.event).toBe(LOGS_ALERT_FIRING);
			expect(checked.alert.state).toBe("not_firing");
			expect(checked.alert.last_notified_at).toBeNull();
			expect(checked.alert.next_check_at).not.toBeNull();
		});
	});
});

// Plovent's own: what PostHog's rules leave to Python and to its own builders.
describe("plovent", () => {
	it("names the four internal events", () => {
		expect(LOGS_ALERT_EVENTS).toEqual([
			"$logs_alert_firing",
			"$logs_alert_resolved",
			"$logs_alert_errored",
			"$logs_alert_auto_disabled",
		]);
	});

	it("builds PostHog's webhook function for each kind", () => {
		const [firing, resolved, broken, errored] = logsAlertWebhookFunctions(
			{ id: "alert-1", name: "Checkout errors" },
			"https://Hooks.Example.com/abc?token=secret",
		);
		const fireResolveData = {
			alert_id: "{event.properties.alert_id}",
			alert_name: "{event.properties.alert_name}",
			result_count: "{event.properties.result_count}",
			threshold_count: "{event.properties.threshold_count}",
			threshold_operator: "{event.properties.threshold_operator}",
			window_minutes: "{event.properties.window_minutes}",
			service_names: "{event.properties.service_names}",
			severity_levels: "{event.properties.severity_levels}",
			logs_url: "{project.url}/logs?{event.properties.logs_url_params}",
			alert_url: "{project.url}/logs/alerts/{event.properties.alert_id}",
		};
		expect(firing).toStrictEqual({
			type: "internal_destination",
			enabled: true,
			filters: {
				source: "internal-events",
				events: [{ id: "$logs_alert_firing", type: "events" }],
				properties: [{ key: "alert_id", value: "alert-1", operator: "exact", type: "event" }],
			},
			name: "Logs alert — Checkout errors (firing) → Webhook hooks.example.com",
			description: 'Sends firing notifications for logs alert "Checkout errors".',
			template_id: "template-webhook",
			inputs: {
				body: {
					value: {
						id: "{event.uuid}",
						type: "logs_alert.firing",
						timestamp: "{event.properties.triggered_at}",
						data: fireResolveData,
					},
				},
				url: { value: "https://Hooks.Example.com/abc?token=secret" },
				headers: {
					value: { "Content-Type": "application/json", "X-PostHog-Webhook-Version": "1" },
				},
			},
		});
		expect(Object.keys(firing ?? {})).toEqual([
			"type",
			"enabled",
			"filters",
			"name",
			"description",
			"template_id",
			"inputs",
		]);
		expect(resolved?.name).toBe(
			"Logs alert — Checkout errors (resolved) → Webhook hooks.example.com",
		);
		expect(resolved?.inputs.body?.value).toEqual({
			id: "{event.uuid}",
			type: "logs_alert.resolved",
			timestamp: "{event.properties.triggered_at}",
			data: fireResolveData,
		});
		const failureData = {
			alert_id: "{event.properties.alert_id}",
			alert_name: "{event.properties.alert_name}",
			consecutive_failures: "{event.properties.consecutive_failures}",
			service_names: "{event.properties.service_names}",
			severity_levels: "{event.properties.severity_levels}",
			alert_url: "{project.url}/logs/alerts/{event.properties.alert_id}",
		};
		expect(broken?.filters).toEqual({
			source: "internal-events",
			events: [{ id: "$logs_alert_auto_disabled", type: "events" }],
			properties: [{ key: "alert_id", value: "alert-1", operator: "exact", type: "event" }],
		});
		expect(broken?.name).toBe(
			"Logs alert — Checkout errors (auto-disabled) → Webhook hooks.example.com",
		);
		expect(broken?.description).toBe(
			'Sends auto-disabled notifications for logs alert "Checkout errors".',
		);
		expect(broken?.inputs.body?.value).toEqual({
			id: "{event.uuid}",
			type: "logs_alert.auto_disabled",
			timestamp: "{event.properties.triggered_at}",
			data: { ...failureData, last_error_message: "{event.properties.last_error_message}" },
		});
		expect(errored?.filters.events).toEqual([{ id: "$logs_alert_errored", type: "events" }]);
		expect(errored?.inputs.body?.value).toEqual({
			id: "{event.uuid}",
			type: "logs_alert.errored",
			timestamp: "{event.properties.triggered_at}",
			data: { ...failureData, error_message: "{event.properties.error_message}" },
		});
	});

	it("clips a function's name to 400 characters, as Python counts them", () => {
		const [firing] = logsAlertWebhookFunctions(
			{ id: "a", name: "🚀".repeat(450) },
			"https://example.com/x",
		);
		const characters = Array.from(firing?.name ?? "");
		expect(characters).toHaveLength(400);
		expect(characters.at(-1)).toBe("…");
		expect(characters.at(-2)).toBe("🚀");
	});

	it.each([
		["https://Example.COM/hook?x=1", "https://example.com", "example.com"],
		["HTTPS://example.com", "https://example.com", "example.com"],
		// A default port is kept, as `urlsplit` keeps it and WHATWG's URL does not.
		["https://example.com:443/x", "https://example.com:443", "example.com"],
		["https://example.com:/x", "https://example.com", "example.com"],
		["http://[::1]:8080/x", "http://::1:8080", "::1"],
		["https://[fe80::1%25eth0]/x", "https://fe80::1%25eth0", "fe80::1%25eth0"],
		["https://[v1.fe]/x", "https://v1.fe", "v1.fe"],
		["  https://example.com/\tx", "https://example.com", "example.com"],
		["https://exämple.com/x", "https://exämple.com", "exämple.com"],
		["https://example.com:99999/x", "<redacted>", "example.com"],
		["https://example.com:abc/x", "<redacted>", "example.com"],
		["https://[::1]:80:90/y", "<redacted>", "::1"],
		["https://[1.2.3.4]/x", "<redacted>", "destination"],
		["https://a]b/x", "<redacted>", "destination"],
		["https://x[::1]/y", "<redacted>", "destination"],
		["https://[::1]x/y", "<redacted>", "destination"],
		["not-a-url", "<redacted>", "destination"],
		["mailto:someone@example.com", "<redacted>", "destination"],
		["//example.com/x", "<redacted>", "example.com"],
	])("reads %s as CPython's urlsplit does", (url, redacted, hostname) => {
		expect(redactWebhookUrl(url)).toBe(redacted);
		const [firing] = logsAlertWebhookFunctions({ id: "a", name: "n" }, url);
		expect(firing?.name).toBe(`Logs alert — n (firing) → Webhook ${hostname}`);
	});

	it("reads a webhook destination's fields as Python's truthiness does", () => {
		expect(validateLogsAlertDestination({ type: "webhook" })).toEqual({
			field: "webhook_url",
			message: "webhook_url is required for Webhook destinations.",
		});
		expect(validateLogsAlertDestination({ type: "webhook", webhook_url: "" })?.field).toBe(
			"webhook_url",
		);
		expect(
			validateLogsAlertDestination({
				type: "slack",
				slack_workspace_id: 0,
				slack_channel_id: "C1",
			}),
		).toEqual({
			field: "slack_workspace_id",
			message: "slack_workspace_id is required for Slack destinations.",
		});
		expect(
			validateLogsAlertDestination({ type: "webhook", webhook_url: "https://example.com/x" }),
		).toBeNull();
		expect(
			validateLogsAlertDestination({
				type: "slack",
				slack_workspace_id: 1,
				slack_channel_id: "C1",
			}),
		).toBeNull();
	});

	it("writes PostHog's properties for each internal event", () => {
		const alert: LogsAlertRules = {
			id: "alert-1",
			name: "Checkout errors",
			enabled: true,
			severity_levels: ["error"],
			service_names: ["api"],
			filters: [{ type: "log_attribute", key: "path", operator: "exact", value: ["/checkout"] }],
			threshold_count: 100,
			threshold_operator: "above",
			window_minutes: 10,
			check_interval_minutes: 5,
			state: "not_firing",
			evaluation_periods: 1,
			datapoints_to_alarm: 1,
			cooldown_minutes: 0,
			snooze_until: null,
			schedule_restriction: null,
			next_check_at: null,
			last_notified_at: null,
			consecutive_failures: 2,
		};
		const now = at("2025-01-01T00:01:00.123Z");
		const firing = logsAlertEvent("firing", alert, {
			project: "proj_1",
			now,
			result_count: 150,
			date_from: at("2024-12-31T23:51:00Z"),
			date_to: at("2025-01-01T00:01:00Z"),
		});
		expect(firing.event).toBe("$logs_alert_firing");
		expect(Object.keys(firing.properties)).toEqual([
			"alert_id",
			"alert_name",
			"team_id",
			"threshold_count",
			"threshold_operator",
			"window_minutes",
			"result_count",
			"filters",
			"service_names",
			"severity_levels",
			"logs_url_params",
			"triggered_at",
		]);
		expect(firing.properties).toMatchObject({
			team_id: "proj_1",
			result_count: 150,
			filters: alert.filters,
			triggered_at: "2025-01-01T00:01:00.123000+00:00",
			logs_url_params: logsUrlParams(alert, at("2024-12-31T23:51:00Z"), at("2025-01-01T00:01:00Z")),
		});
		expect(
			logsAlertEvent("resolved", alert, { project: "proj_1", now }).properties.result_count,
		).toBeNull();
		expect(
			logsAlertEvent("errored", alert, {
				project: "proj_1",
				now,
				consecutive_failures: 3,
				error_message: "Boom",
			}),
		).toEqual({
			event: "$logs_alert_errored",
			properties: {
				alert_id: "alert-1",
				alert_name: "Checkout errors",
				team_id: "proj_1",
				consecutive_failures: 3,
				service_names: ["api"],
				severity_levels: ["error"],
				triggered_at: "2025-01-01T00:01:00.123000+00:00",
				error_message: "Boom",
			},
		});
		// The alert's own count where the outcome's is not given; an empty message where none is.
		expect(logsAlertEvent("auto_disabled", alert, { project: "proj_1", now })).toEqual({
			event: "$logs_alert_auto_disabled",
			properties: {
				alert_id: "alert-1",
				alert_name: "Checkout errors",
				team_id: "proj_1",
				consecutive_failures: 2,
				service_names: ["api"],
				severity_levels: ["error"],
				triggered_at: "2025-01-01T00:01:00.123000+00:00",
				last_error_message: "",
			},
		});
	});

	it("commits an outcome as PostHog's save does", () => {
		const fire = evaluateLogsAlert(logsAlert(), [50], at("2025-01-01T00:01:00Z")).outcome;
		expect(fire.notification).toBe("fire");
		// Taken: as decided.
		expect(committedOutcome({ state: "not_firing", consecutive_failures: 0 }, fire, true)).toBe(
			fire,
		);
		// Not taken: the state as it was, the lesser count, and no `last_notified_at`.
		expect(
			committedOutcome({ state: "not_firing", consecutive_failures: 0 }, fire, false),
		).toMatchObject({
			new_state: "not_firing",
			consecutive_failures: 0,
			notification: "fire",
			update_last_notified_at: false,
		});
		// Nothing to send is never a failed send.
		const quiet = { ...fire, notification: "none" as const, new_state: "firing" as const };
		expect(committedOutcome({ state: "not_firing", consecutive_failures: 0 }, quiet, false)).toBe(
			quiet,
		);
		// A row for a change of state or an error, none for a quiet check.
		expect(writesEventRow("not_firing", fire)).toBe(true);
		expect(writesEventRow("firing", { ...fire, new_state: "firing" })).toBe(false);
		expect(writesEventRow("firing", { ...fire, new_state: "firing", error_message: "Boom" })).toBe(
			true,
		);
	});
});
