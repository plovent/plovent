/*
 * Events kept on the device until they are sent. The core's delivery holds
 * its queue in memory, as a page can send what is left as it closes; an app
 * is suspended or ended without a word. So the queue, what is waiting and
 * what is being sent, is written to its own store as it changes and after
 * each attempt, and put back at the head of the queue when the client next
 * starts, as posthog-react-native's queue is. An event sent but written as
 * waiting before the app ended is sent again and dropped by the deployment,
 * which keeps one event a uuid.
 */

import {
	type AnalyticsDeliveryFactory,
	type AnalyticsMessage,
	createAnalyticsDelivery,
	type EventBuffer,
} from "./core.ts";
import type { DeviceStore } from "./storage.ts";

const QUEUE = "queue";

type Saved = [message: AnalyticsMessage, bytes: number];

/** What is waiting and what is being sent, oldest first. */
const pending = (buffer: EventBuffer<AnalyticsMessage>): Saved[] =>
	[...(buffer._activeEntries ?? []), ...buffer._queue].map(([, message, bytes]) => [
		message,
		bytes,
	]);

const isMessage = (value: unknown): value is AnalyticsMessage => {
	if (!value || typeof value !== "object") return false;
	const message = value as Record<string, unknown>;
	return (
		typeof message.event === "string" &&
		typeof message.uuid === "string" &&
		typeof message.distinct_id === "string" &&
		typeof message.timestamp === "string" &&
		!!message.properties &&
		typeof message.properties === "object"
	);
};

/** The events saved by an earlier run, those that read as events. */
export function savedEvents(store: DeviceStore): Saved[] {
	try {
		const parsed: unknown = JSON.parse(store.getItem(QUEUE) ?? "[]");
		if (!Array.isArray(parsed)) return [];
		return parsed.filter(
			(entry): entry is Saved =>
				Array.isArray(entry) && isMessage(entry[0]) && Number.isFinite(entry[1]),
		);
	} catch {
		return [];
	}
}

/**
 * The core's delivery, with its queue kept in `store`: what an earlier run
 * left is queued first, and the queue is written whenever it changes or an
 * attempt to send ends.
 */
export function persistedDelivery(
	store: DeviceStore,
	deliver: AnalyticsDeliveryFactory = createAnalyticsDelivery,
): AnalyticsDeliveryFactory {
	return (buffer, client, host, options) => {
		let restoring = true;
		let stopped = false;
		const save = () => {
			if (!restoring && !stopped) store.setLater(QUEUE, () => JSON.stringify(pending(buffer)));
		};
		const driver = deliver(
			buffer,
			client,
			{
				...host,
				onAvailable() {
					host.onAvailable();
					save();
				},
			},
			options,
		);
		// The lane listens to its buffer; the store listens after it.
		const lane = buffer.onChange;
		buffer.onChange = (change) => {
			lane?.(change);
			save();
		};
		for (const [message, bytes] of savedEvents(store)) buffer.enqueue(message, bytes);
		restoring = false;
		save();
		return {
			...driver,
			// Stopping empties the buffer; what it held when the client stopped is what is kept.
			dispose() {
				store.setItem(QUEUE, JSON.stringify(pending(buffer)));
				stopped = true;
				return driver.dispose();
			},
		};
	};
}
