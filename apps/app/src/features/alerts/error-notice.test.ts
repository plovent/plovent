/**
 * The Errors tab's pure parts (API.md §5.22): a coding agent's default
 * events, what's wrong with a draft, what a new channel and a change send,
 * and the threshold's numbers as typed.
 */

import { describe, expect, it } from "vitest";

import type { ErrorChannel } from "../../lib/api.ts";
import {
	changeOf,
	channelOf,
	defaultEvents,
	draftOf,
	draftProblems,
	heardOf,
	newDraft,
	numbersChange,
	THRESHOLD_FIELDS,
} from "./error-notice.ts";

const CHANNEL: ErrorChannel = {
	id: "f1",
	hog_function_ids: ["f1", "f2"],
	name: "Issues → Email",
	type: "email",
	template_id: "template-email",
	events: ["$error_tracking_issue_created", "$error_tracking_issue_threshold"],
	enabled: true,
	status: "healthy",
	email_addresses: ["team@example.com"],
};

describe("the Errors tab's drafts", () => {
	it("sends a Cursor preference as a boolean and preserves it on unrelated changes", () => {
		const draft = newDraft("cursor_agent");
		expect(channelOf(draft).inputs?.auto_create_pr).toBe(true);
		const channel = { ...CHANNEL, type: "cursor_agent" as const, auto_create_pr: false };
		expect(changeOf(channel, draftOf(channel))).toEqual({});
		expect(changeOf(channel, { ...draftOf(channel), autoCreatePR: true })).toEqual({
			inputs: { auto_create_pr: true },
		});
	});
	it("hears all four by default, a coding agent never a new issue", () => {
		expect(defaultEvents("slack")).toHaveLength(4);
		expect(defaultEvents("devin_session")).not.toContain("$error_tracking_issue_created");
		expect(heardOf(CHANNEL)).toBe("New, Past threshold");
	});

	it("says what's wrong before anything is sent", () => {
		expect(draftProblems({ ...newDraft("slack"), events: [] }, false)).toEqual({
			events: "Pick at least one.",
			address: "An address is needed.",
		});
		expect(
			draftProblems({ ...newDraft("email"), address: "team@example.com, nope" }, false),
		).toEqual({
			address: "nope isn't an email address.",
		});
		expect(draftProblems(newDraft("claude_code_routine"), false)).toEqual({
			routine_id: "Needed.",
			token: "Needed.",
		});
		// A change keeps where it sends unless typed, a secret unless typed.
		expect(draftProblems(draftOf(CHANNEL), true)).toEqual({});
	});

	it("sends a new channel whole, and a change only what differs", () => {
		expect(
			channelOf({
				...newDraft("claude_code_routine"),
				inputs: { routine_id: " trig_1 ", token: "tok", unused: "" },
			}),
		).toEqual({
			type: "claude_code_routine",
			events: [
				"$error_tracking_issue_reopened",
				"$error_tracking_issue_spiking",
				"$error_tracking_issue_threshold",
			],
			inputs: { routine_id: "trig_1", token: "tok" },
		});
		expect(changeOf(CHANNEL, draftOf(CHANNEL))).toEqual({});
		expect(
			changeOf(CHANNEL, {
				...draftOf(CHANNEL),
				address: "ops@example.com; oncall@example.com",
				events: ["$error_tracking_issue_threshold", "$error_tracking_issue_spiking"],
			}),
		).toEqual({
			events: ["$error_tracking_issue_spiking", "$error_tracking_issue_threshold"],
			email_addresses: ["ops@example.com", "oncall@example.com"],
		});
	});

	it("reads the threshold's numbers, each whole and within its bounds", () => {
		const kept = { occurrences: 5, visitors: 3, window_minutes: 60 };
		expect(
			numbersChange(
				THRESHOLD_FIELDS,
				{ occurrences: "1,000", visitors: "3", window_minutes: "0" },
				kept,
			),
		).toEqual({ change: { occurrences: 1000 }, problems: { window_minutes: "At least 1." } });
		expect(
			numbersChange(
				THRESHOLD_FIELDS,
				{ occurrences: "5", visitors: "101", window_minutes: "x" },
				kept,
			).problems,
		).toEqual({ visitors: "100 at most.", window_minutes: "A whole number." });
	});
});
