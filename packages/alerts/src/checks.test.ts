/**
 * PostHog's tests of recording checks and their notifications: the cadence
 * and receipt tests of `posthog/tasks/alerts/test/test_utils.py`, and
 * `posthog/tasks/alerts/test/test_alert_check_helpers.py`, at `6e7cc9f`. The
 * cadence order; the next check two minutes on; the firing event's
 * properties; a receipt per destination, none when handing the event over
 * failed; a skipped check keeping `Firing` without notifying; firing,
 * not firing and erring checks recorded; no receipts, nothing recorded;
 * receipts written as PostHog writes them.
 *
 * plovent sends no email, so the email tests are left out, and so is the
 * legacy `users` list, which only ever held email addresses; the firing
 * path's receipt is a destination's. Left out too: the AI detector's verdict
 * fields, the delivery SLO and the Slack chart.
 */

import { describe, expect, it } from "vitest";
import {
	addAlertCheck,
	type AlertDelivery,
	type CheckedAlert,
	deliveryReceipts,
	firingEventProperties,
	recordAlertDelivery,
} from "./checks.ts";
import { calculationIntervalToOrder, nextCheckTime } from "./schedule.ts";

const at = (iso: string) => Date.parse(iso);

describe("TestAlertUtils", () => {
	it("test_calculation_interval_to_order_ranks_real_time_first", () => {
		expect(calculationIntervalToOrder("real_time")).toBeLessThan(
			calculationIntervalToOrder("every_15_minutes"),
		);
	});

	it("test_next_check_time_advances_by_2_minutes", () => {
		const alert = {
			id: "0193f3c6-2a4b-7d2e-8f00-3c1b5d7e9a10",
			calculation_interval: "real_time",
			next_check_at: at("2026-04-06T14:00:00Z"),
			timezone: "UTC",
			schedule_start_time: null,
			schedule_restriction: null,
			skip_weekend: false,
		};
		expect(nextCheckTime(alert, at("2026-04-06T14:00:00Z"))).toBe(at("2026-04-06T14:02:00Z"));
	});

	it.each([
		["threshold", null, { alert_mode: "threshold", detector_type: null, ensemble_operator: null }],
		[
			"detector",
			{ type: "zscore", threshold: 0.95, window: 30 },
			{ alert_mode: "detector", detector_type: "zscore", ensemble_operator: null },
		],
		[
			"ensemble",
			{
				type: "ensemble",
				operator: "AND",
				detectors: [
					{ type: "zscore", threshold: 0.95, window: 30 },
					{ type: "mad", threshold: 0.95, window: 30 },
				],
			},
			{ alert_mode: "detector", detector_type: "ensemble", ensemble_operator: "AND" },
		],
	] as const)(
		"test_trigger_alert_hog_functions_uses_shared_delivery %s",
		(_name, detectorConfig, expected) => {
			const properties = firingEventProperties(
				{
					alert: {
						id: "00000000-0000-0000-0000-000000000001",
						name: "test alert",
						state: "Firing",
						last_checked_at: null,
						detector_config: detectorConfig,
					},
					projectName: "test project",
					insight: { name: "test insight", short_id: "abcd1234" },
				},
				{ breaches: "test breach" },
			);
			expect(properties).toMatchObject(expected);
			expect(properties.breaches).toBe("test breach");
			expect(properties.insight_id).toBe("abcd1234");
		},
	);

	it("test_trigger_alert_hog_functions_ignores_enqueue_failure", () => {
		expect(() => deliveryReceipts([], { at: Date.now(), accepted: false })).not.toThrow();
	});

	it("test_trigger_hog_functions_returns_receipt_per_destination", () => {
		const receipts = deliveryReceipts(
			[{ id: "hf-1", name: "#eng-alerts", destination_type: "slack" }],
			{ at: at("2026-08-11T00:00:00Z"), accepted: true },
		);
		expect(
			receipts.map((receipt) => [
				receipt.channel,
				receipt.target,
				receipt.target_id,
				receipt.template,
				receipt.status,
			]),
		).toEqual([["hog_function", "#eng-alerts", "hf-1", "slack", "accepted"]]);
	});

	it("test_trigger_hog_functions_returns_empty_on_produce_failure", () => {
		expect(
			deliveryReceipts([{ id: "hf-1", name: "#eng-alerts", destination_type: "slack" }], {
				at: Date.now(),
				accepted: false,
			}),
		).toEqual([]);
	});
});

describe("TestRunAlertCheck", () => {
	const NOW = at("2026-08-11T10:00:00Z");

	/** The alert PostHog's test creates: a daily trends alert, an absolute upper bound of 1, not firing. */
	const alert = (overrides: Partial<CheckedAlert> = {}): CheckedAlert => ({
		id: "0193f3c6-2a4b-7d2e-8f00-3c1b5d7e9a10",
		state: "Not firing",
		snoozed_until: null,
		condition: { type: "absolute_value" },
		calculation_interval: "daily",
		next_check_at: null,
		schedule_start_time: null,
		schedule_restriction: null,
		timezone: "UTC",
		...overrides,
	});

	const receipt: AlertDelivery = {
		channel: "hog_function",
		target: "Slack #eng",
		target_id: "hf-1",
		template: "slack",
		status: "accepted",
		at: "2026-08-11T00:00:00+00:00",
	};

	it("test_skipped_check_preserves_firing_state_without_notification", () => {
		const added = addAlertCheck(
			alert({ state: "Firing" }),
			{ value: null, breaches: [], skippedReason: "Not enough completed intervals" },
			null,
			NOW,
		);
		expect(added.alert.state).toBeUndefined();
		expect(added.check.state).toBe("Firing");
		expect(added.notify).toBe(false);
		expect(added.check.calculated_value).toBeNull();
		expect(added.check.triggered_metadata?.skipped_reason).toBe("Not enough completed intervals");
		expect(added.alert.next_check_at).not.toBeNull();
	});

	it("test_firing_path_unpacks_tuple_and_records_delivery", () => {
		const added = addAlertCheck(alert(), { value: 5, breaches: ["breach_message"] }, null, NOW);
		expect(added.check.state).toBe("Firing");
		expect(added.check.calculated_value).toBe(5);
		expect(added.notify).toBe(true);
		const recorded = recordAlertDelivery([receipt], NOW);
		expect(recorded?.check.targets_notified).toEqual({ destinations: [receipt] });
		expect(recorded?.check.notification_sent_at).toBe(NOW);
	});

	it("test_not_firing_path_records_check_without_notifying", () => {
		const added = addAlertCheck(alert(), { value: 0.5, breaches: null }, null, NOW);
		expect(added.check.state).toBe("Not firing");
		expect(added.check.targets_notified).toEqual({});
		expect(added.notify).toBe(false);
	});

	it("test_errored_path_records_error_without_delivery", () => {
		const added = addAlertCheck(
			alert(),
			null,
			{ message: "boom", traceback: "Traceback (most recent call last): …" },
			NOW,
		);
		expect(added.check.state).toBe("Errored");
		expect(added.check.error?.message).toContain("boom");
		expect(added.check.targets_notified).toEqual({});
		// The first error of a streak is announced; nothing taking it, nothing is recorded.
		expect(added.notify).toBe(true);
		expect(recordAlertDelivery([], NOW)).toBeNull();
	});

	it("test_record_alert_delivery_noops_on_empty_receipts", () => {
		expect(recordAlertDelivery([], NOW)).toBeNull();
	});

	it("test_record_alert_delivery_writes_legacy_map_and_receipts", () => {
		const recorded = recordAlertDelivery([receipt], NOW);
		expect(recorded?.check.targets_notified).toEqual({
			destinations: [
				{
					channel: "hog_function",
					target: "Slack #eng",
					target_id: "hf-1",
					template: "slack",
					status: "accepted",
					at: "2026-08-11T00:00:00+00:00",
				},
			],
		});
		expect(recorded?.check.notification_sent_at).not.toBeNull();
		expect(recorded?.alert.last_notified_at).toBe(NOW);
	});
});
