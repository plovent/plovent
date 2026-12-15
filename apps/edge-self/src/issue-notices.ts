/**
 * The notices issues shards send themselves (`@plovent/error-tracking`'s
 * outbox.ts), and those live alerts' library objects send (`@plovent/library`'s
 * live.ts, API.md §5.29), as the destinations' queue's consumer hands them
 * on: each to the project's internal destinations, as the Worker that linked
 * or observed would have.
 */

import { type InternalEvent, type InternalEvents, retryDelaySeconds } from "@plovent/destinations";

/** A notice an object sent: its project, and the internal event it is, with its uuid. */
interface NoticeMessage {
	project: string;
	event: InternalEvent;
}

/**
 * Each handed on, and acknowledged; one not handed on tried again by the
 * queue, after a wait that doubles as the destinations' own retries do
 * (`retryDelaySeconds`): its shard forgot it once the queue had it, so tries
 * at once, all meeting the same failure, would lose it. Without destinations
 * to hand them to, the queue keeps them a while. Handed on `once`: a notice
 * the queue delivers again, or one kept dead and queued again
 * (destination-dead-letters.ts), makes the invocations it made before, by
 * their ids, and the consumer runs each once.
 */
export async function sendIssueNotices(
	events: InternalEvents | undefined,
	messages: ReadonlyArray<Message<NoticeMessage>>,
): Promise<void> {
	if (!events) {
		for (const message of messages) message.retry({ delaySeconds: 300 });
		return;
	}
	await Promise.all(
		messages.map(async (message) => {
			try {
				await events.emit(message.body.project, message.body.event, { once: true });
				message.ack();
			} catch (error) {
				console.error("a notice its object sent was not handed on", error);
				message.retry({ delaySeconds: retryDelaySeconds(message.attempts) });
			}
		}),
	);
}
