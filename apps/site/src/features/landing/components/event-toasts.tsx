import { useEffect, useState } from "react";

import { EventTip, EventToast, type EventView } from "../../../components/event.tsx";
import { Box } from "../../../components/ui/box.tsx";
import { live, type LiveEntry } from "../../../lib/live/live.ts";

const LINGER = 2600;
const LEAVE = 760;
const VISIBLE_TOASTS = 4;

interface Shown extends Omit<EventView, "status"> {
	readonly id: number;
	readonly batchSize?: number;
	/** Where a tip points, in viewport pixels; toasts have none. */
	readonly at?: { readonly x: number; readonly y: number };
}

const value = (v: unknown) => (typeof v === "string" ? `"${v}"` : (JSON.stringify(v) ?? ""));

/** The one or two properties worth showing for an event. */
const describe = (entry: LiveEntry): Array<readonly [string, string]> => {
	const p = entry.properties;
	if (entry.event === "$pageview") return [["$pathname", value(p.$pathname ?? "/")]];
	if (entry.event === "$pageleave") return [["$pathname", value(p.$pathname ?? "/")]];
	return Object.entries(p)
		.filter(([key]) => !key.startsWith("$") && key !== "token" && key !== "distinct_id")
		.slice(0, 2)
		.map(([key, v]) => [key, value(v)] as const);
};

const anchor = (entry: LiveEntry) => {
	if (!entry.from) return undefined;
	if (!(entry.from instanceof Element)) return entry.from;
	if (!entry.from.isConnected) return undefined;
	const r = entry.from.getBoundingClientRect();
	return { x: r.left + r.width / 2, y: r.top };
};

const stageLabel = (shown: Shown) =>
	shown.stage === "recorded"
		? "Recorded"
		: shown.stage === "landed"
			? "Landed"
			: shown.batchSize && shown.batchSize > 1
				? `Sent · batch of ${shown.batchSize}`
				: "Sent";

const view = (shown: Shown): EventView => ({ ...shown, status: stageLabel(shown) });

/**
 * Every event the page's client records, shown where it happened, updated in
 * place when its batch is answered, then gone. The droplet takes the stage's
 * colour as it moves on.
 */
export function EventToasts() {
	const [shown, setShown] = useState<Shown[]>([]);
	useEffect(() => {
		const timers = new Set<ReturnType<typeof setTimeout>>();
		const later = (fn: () => void, ms: number) => {
			const t = setTimeout(() => {
				timers.delete(t);
				fn();
			}, ms);
			timers.add(t);
		};
		const offRecorded = live.on("recorded", (entry) => {
			const at = anchor(entry);
			setShown((list) => [
				...list,
				{
					id: entry.id,
					event: entry.event,
					props: describe(entry),
					stage: entry.stage,
					...(at ? { at } : {}),
					leaving: false,
				},
			]);
			later(
				() =>
					setShown((list) => list.map((s) => (s.id === entry.id ? { ...s, leaving: true } : s))),
				LINGER + (at ? 0 : 1400),
			);
			later(
				() => setShown((list) => list.filter((s) => s.id !== entry.id)),
				LINGER + (at ? 0 : 1400) + LEAVE,
			);
		});
		const offSent = live.on("sent", ({ entries, size }) => {
			const ids = new Set(entries.map((e) => e.id));
			setShown((list) =>
				list.map((s) => (ids.has(s.id) ? { ...s, stage: "sent", batchSize: size } : s)),
			);
		});
		return () => {
			offRecorded();
			offSent();
			for (const t of timers) clearTimeout(t);
		};
	}, []);

	const toasts = shown.filter((s) => !s.at);
	return (
		<Box aria-live="polite">
			{shown.map((s) => s.at && <EventTip key={s.id} view={view(s)} at={s.at} />)}
			{toasts.map((s, i) => {
				const index = toasts.length - 1 - i;
				return (
					<EventToast key={s.id} view={view(s)} index={index} buried={index >= VISIBLE_TOASTS} />
				);
			})}
		</Box>
	);
}
