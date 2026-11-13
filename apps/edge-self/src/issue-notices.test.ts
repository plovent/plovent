/**
 * A shard's notices, handed on by the destinations' queue's consumer
 * (`issue-notices.ts`): each to the project's internal destinations, and
 * acknowledged; tried again by the queue where that failed, or where there
 * are no destinations to hand them to.
 */

import type { InternalEvent, InternalEvents } from "@plovent/destinations";
import { ISSUE_NOTICE_MESSAGE, type IssueNoticeMessage } from "@plovent/error-tracking";
import { describe, expect, it, vi } from "vitest";
import { sendIssueNotices } from "./issue-notices.ts";

function message(uuid: string) {
	const said: string[] = [];
	const body: IssueNoticeMessage = {
		kind: ISSUE_NOTICE_MESSAGE,
		project: "shop",
		event: {
			event: "$error_tracking_issue_created",
			uuid,
			distinct_id: "issue",
			timestamp: "2026-11-06T12:00:00.000Z",
			properties: { delivered_late: true },
		},
	};
	return {
		said,
		message: {
			id: uuid,
			timestamp: new Date(),
			attempts: 1,
			body,
			ack: () => said.push("ack"),
			retry: (options?: { delaySeconds?: number }) =>
				said.push(`retry${options?.delaySeconds ? ` ${options.delaySeconds}` : ""}`),
		} as unknown as Message<IssueNoticeMessage>,
	};
}

describe("a shard's notices, handed on", () => {
	it("each to the project's internal destinations, then acknowledged; one that failed tried again after a wait", async () => {
		const heard: Array<{ project: string; event: InternalEvent }> = [];
		const told: unknown[] = [];
		const events: InternalEvents = {
			emit: async (project, event, options) => {
				if (event.uuid === "refused") throw new Error("Queue send failed");
				heard.push({ project, event });
				told.push(options);
				return [];
			},
		};
		const [sent, refused] = [message("sent"), message("refused")];
		const quiet = vi.spyOn(console, "error").mockImplementation(() => {});
		await sendIssueNotices(events, [sent.message, refused.message]);
		quiet.mockRestore();
		expect(heard).toEqual([{ project: "shop", event: sent.message.body.event }]);
		// Once: delivered again, or kept dead and queued again, it makes the same invocations.
		expect(told).toEqual([{ once: true }]);
		// Its first delivery: half a minute before its second, never at once.
		expect([sent.said, refused.said]).toEqual([["ack"], ["retry 30"]]);
	});

	it("kept by the queue a while where there are no destinations", async () => {
		const one = message("waiting");
		await sendIssueNotices(undefined, [one.message]);
		expect(one.said).toEqual(["retry 300"]);
	});
});
