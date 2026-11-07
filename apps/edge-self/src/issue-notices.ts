/**
 * The notices issues shards send themselves (`@plovent/error-tracking`'s
 * outbox.ts), as the destinations' queue's consumer hands them on: each to
 * the project's internal destinations, as the Worker that linked would have.
 */

import type { InternalEvents } from "@plovent/destinations";
import type { IssueNoticeMessage } from "@plovent/error-tracking";

/**
 * Each handed on, and acknowledged; one not handed on tried again by the
 * queue. Without destinations to hand them to, the queue keeps them a while.
 */
export async function sendIssueNotices(
	events: InternalEvents | undefined,
	messages: ReadonlyArray<Message<IssueNoticeMessage>>,
): Promise<void> {
	if (!events) {
		for (const message of messages) message.retry({ delaySeconds: 300 });
		return;
	}
	await Promise.all(
		messages.map(async (message) => {
			try {
				await events.emit(message.body.project, message.body.event);
				message.ack();
			} catch (error) {
				console.error("an issue notice its shard sent was not handed on", error);
				message.retry();
			}
		}),
	);
}
