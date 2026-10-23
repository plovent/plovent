import { useEffect, useState } from "react";

import { EventTip, EventToast, type EventView, type Size } from "../../../components/event.tsx";
import { Box } from "../../../components/ui/box.tsx";
import { live, type LiveEntry } from "../../../lib/live/live.ts";

const LINGER = 2600;
const LEAVE = 760;
/** How many of a stack show, in depth behind its front: Sonner's three. */
const VISIBLE_TOASTS = 3;
const VISIBLE_TIPS = 3;
/** How near a new tip's point must be to a showing one's, in px, to join its stack. */
const NEAR = { x: 120, y: 56 };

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
	// Each one's own size, so those behind a stack's front can take its size.
	const [sizes, setSizes] = useState<ReadonlyMap<number, Size>>(new Map());
	const measured = (id: number, size: Size) =>
		setSizes((was) => {
			const old = was.get(id);
			if (old && old.w === size.w && old.h === size.h) return was;
			return new Map(was).set(id, size);
		});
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
			const point = anchor(entry);
			setShown((list) => {
				// Near a tip still showing, it joins that tip's stack, at its point.
				const near =
					point &&
					list.find(
						(s) =>
							s.at &&
							!s.leaving &&
							Math.abs(s.at.x - point.x) < NEAR.x &&
							Math.abs(s.at.y - point.y) < NEAR.y,
					)?.at;
				const at = near ?? point;
				return [
					...list,
					{
						id: entry.id,
						event: entry.event,
						props: describe(entry),
						stage: entry.stage,
						...(at ? { at } : {}),
						leaving: false,
					},
				];
			});
			later(
				() =>
					setShown((list) => list.map((s) => (s.id === entry.id ? { ...s, leaving: true } : s))),
				LINGER + (point ? 0 : 1400),
			);
			later(
				() => {
					setShown((list) => list.filter((s) => s.id !== entry.id));
					setSizes((was) => {
						const next = new Map(was);
						next.delete(entry.id);
						return next;
					});
				},
				LINGER + (point ? 0 : 1400) + LEAVE,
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
	/** A tip's place in its stack: how many from the same point came after it. */
	const stackOf = (tip: Shown) => shown.filter((s) => s.at === tip.at && s.id > tip.id).length;
	/** The newest tip from a point: the front of its stack. */
	const frontOf = (tip: Shown) =>
		shown.filter((s) => s.at === tip.at).reduce((a, b) => (b.id > a.id ? b : a), tip);
	const frontToast = toasts.at(-1);
	return (
		<Box aria-live="polite">
			{shown.map((s) => {
				if (!s.at) return null;
				const stack = stackOf(s);
				return (
					<EventTip
						key={s.id}
						view={view(s)}
						at={s.at}
						stack={stack}
						buried={stack >= VISIBLE_TIPS}
						front={sizes.get(frontOf(s).id)}
						id={s.id}
						onSize={measured}
					/>
				);
			})}
			{toasts.map((s, i) => {
				const index = toasts.length - 1 - i;
				return (
					<EventToast
						key={s.id}
						view={view(s)}
						index={index}
						buried={index >= VISIBLE_TOASTS}
						front={frontToast ? sizes.get(frontToast.id) : undefined}
						id={s.id}
						onSize={measured}
					/>
				);
			})}
		</Box>
	);
}
