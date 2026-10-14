import { useEffect, useRef, useState, useSyncExternalStore } from "react";

import { dropletElement } from "../../../components/droplet.tsx";
import {
	FlowDrop,
	FlowFoot,
	FlowNode,
	FlowPanel,
	FlowPipe,
	RollBar,
} from "../../../components/flow.tsx";
import { Morph } from "../../../components/morph.tsx";
import { Text } from "../../../components/ui/text.tsx";
import { live, ROLL_MS, type Stage } from "../../../lib/live/live.ts";

type Point = { readonly x: number; readonly y: number };

const MOVE = "cubic-bezier(0.77, 0, 0.175, 1)";
// Falling is gravity: it speeds up until it lands. That is the point of rain.
const FALL = "cubic-bezier(0.55, 0, 1, 0.45)";

const ICON = {
	fill: "none",
	stroke: "currentColor",
	strokeWidth: "1.6",
	strokeLinecap: "round",
} as const;

const BROWSER = (
	<svg viewBox="0 0 24 24" {...ICON}>
		<rect x="3" y="4.5" width="18" height="15" rx="2" />
		<path d="M3 9h18M6.5 6.8h.01M9 6.8h.01" />
	</svg>
);
const CLOUD = (
	<svg viewBox="0 0 24 24" {...ICON} strokeLinejoin="round">
		<path d="M7 18a4.5 4.5 0 1 1 .9-8.9A6 6 0 0 1 19.5 12 3 3 0 0 1 18 18Z" />
	</svg>
);
const STREAM = (
	<svg viewBox="0 0 24 24" {...ICON}>
		<path d="M4 8c2.7-2 5.3 2 8 0s5.3 2 8 0M4 13c2.7-2 5.3 2 8 0s5.3 2 8 0M4 18c2.7-2 5.3 2 8 0s5.3 2 8 0" />
	</svg>
);
const TABLE = (
	<svg viewBox="0 0 24 24" {...ICON}>
		<ellipse cx="12" cy="6" rx="7.5" ry="2.8" />
		<path d="M4.5 6v12c0 1.5 3.4 2.8 7.5 2.8s7.5-1.3 7.5-2.8V6M4.5 12c0 1.5 3.4 2.8 7.5 2.8s7.5-1.3 7.5-2.8" />
	</svg>
);

/** Seconds until the next roll, ticking; "0:20" before the client starts. */
const useCountdown = () => {
	const nextRollAt = useSyncExternalStore(
		live.subscribe,
		() => live.getSnapshot().nextRollAt,
		() => 0,
	);
	const [now, setNow] = useState(0);
	useEffect(() => {
		const timer = setInterval(() => setNow(Date.now()), 250);
		return () => clearInterval(timer);
	}, []);
	const left = nextRollAt && now ? Math.max(0, nextRollAt - now) : ROLL_MS;
	return { seconds: Math.ceil(left / 1000), progress: 1 - left / ROLL_MS };
};

/**
 * The water cycle: where the visitor's own events are right now, from this
 * browser to the table. A droplet's colour is its stage, so its progress shows.
 */
export function Pipeline() {
	const figure = useRef<HTMLElement>(null);
	const [counts, setCounts] = useState({ recorded: 0, sent: 0, landed: 0 });
	const [outbox, setOutbox] = useState<number[]>([]);
	const [pool, setPool] = useState<number[]>([]);
	// The pool is read when a roll comes, outside render, so it lives in a ref too.
	const poolRef = useRef<number[]>([]);
	const { seconds, progress } = useCountdown();

	useEffect(() => {
		const root = figure.current;
		if (!root) return;
		const reduce = matchMedia("(prefers-reduced-motion: reduce)");
		const node = (name: string) => root.querySelector<HTMLElement>(`[data-node="${name}"]`);
		const center = (el: Element | null): Point => {
			const f = root.getBoundingClientRect();
			const r = (el ?? root).getBoundingClientRect();
			return { x: r.left - f.left + r.width / 2, y: r.top - f.top + r.height / 2 };
		};
		const dropAt = (id: number) => root.querySelector(`[data-drop="${id}"]`);
		const count = (key: keyof typeof counts) => setCounts((c) => ({ ...c, [key]: c[key] + 1 }));
		const updatePool = (next: (ids: number[]) => number[]) => {
			poolRef.current = next(poolRef.current);
			setPool(poolRef.current);
		};

		// A droplet flies between two points, taking on `arrive`'s colour when it gets there.
		const fly = (
			from: Point,
			to: Point,
			depart: Stage,
			arrive: Stage,
			easing = MOVE,
			duration = 560,
			arc = 0,
		) =>
			new Promise<void>((resolve) => {
				if (reduce.matches) return resolve();
				const flight = document.createElement("span");
				flight.className = "flight";
				flight.style.left = `${from.x}px`;
				flight.style.top = `${from.y}px`;
				const drop = dropletElement(depart, "sm");
				flight.append(drop);
				root.append(flight);
				const dx = to.x - from.x;
				const dy = to.y - from.y;
				flight.animate(
					[
						{ transform: "translate(0, 0)" },
						{ transform: `translate(${dx * 0.5 + arc}px, ${dy * 0.5}px)`, offset: 0.5 },
						{ transform: `translate(${dx}px, ${dy}px)` },
					],
					{ duration, easing },
				).onfinish = () => {
					drop.dataset.stage = arrive;
					setTimeout(() => {
						flight.remove();
						resolve();
					}, 120);
				};
			});

		const splash = (at: Point) => {
			if (reduce.matches) return;
			const ring = document.createElement("span");
			ring.className = "splash";
			ring.style.left = `${at.x}px`;
			ring.style.top = `${at.y}px`;
			root.append(ring);
			ring.animate(
				[
					{ transform: "scale(0.3)", opacity: 1 },
					{ transform: "scale(1.6)", opacity: 0 },
				],
				{ duration: 520, easing: "cubic-bezier(0.16, 1, 0.3, 1)" },
			).onfinish = () => ring.remove();
		};

		const land = async (from: Point) => {
			const table = node("table")?.getBoundingClientRect();
			const f = root.getBoundingClientRect();
			const to = table
				? {
						x: table.left - f.left + 60 + Math.random() * Math.max(0, table.width - 120),
						y: table.top - f.top + 8,
					}
				: center(node("table"));
			await fly(from, to, "sent", "landed", FALL, 640 + Math.random() * 160);
			count("landed");
			splash(to);
		};

		const offRecorded = live.on("recorded", (entry) => {
			count("recorded");
			setOutbox((ids) => [...ids, entry.id].slice(-24));
		});

		const offSent = live.on("sent", ({ entries }) => {
			const edge = center(node("edge"));
			entries.forEach((entry, i) => {
				const from = center(dropAt(entry.id) ?? node("browser"));
				setOutbox((ids) => ids.filter((id) => id !== entry.id));
				const travel = async () => {
					await fly(from, edge, "recorded", "sent", MOVE, 560, (i % 2 ? -1 : 1) * 18);
					count("sent");
					const stream = center(node("stream"));
					await fly(edge, stream, "sent", "sent", MOVE, 520);
					// The roll came while it was in flight: straight down into the table.
					if (live.getSnapshot().entries.find((e) => e.id === entry.id)?.stage === "landed")
						await land(stream);
					else updatePool((ids) => [...ids, entry.id]);
				};
				setTimeout(() => void travel(), i * 90);
			});
		});

		// The roll: everything waiting falls at once, the way rain does.
		const offRoll = live.on("roll", () => {
			const starts = poolRef.current.map((id) => center(dropAt(id)));
			updatePool(() => []);
			starts.forEach((from, i) => setTimeout(() => void land(from), i * 40 + Math.random() * 120));
		});

		return () => {
			offRecorded();
			offSent();
			offRoll();
		};
	}, []);

	return (
		<FlowPanel ref={figure} label="Where your events are right now" roll={progress} enter={240}>
			<FlowNode
				name="browser"
				icon={BROWSER}
				title="This browser"
				subtitle="@plovent/browser · recorded"
				count={<Morph value={counts.recorded} />}
				unit="events"
				drops={outbox.map((id) => (
					<FlowDrop key={id} id={id} stage="recorded" />
				))}
			/>
			<FlowPipe>Capture V1 · one request per batch</FlowPipe>
			<FlowNode
				name="edge"
				tone="accent"
				icon={CLOUD}
				title="Nearest Cloudflare location"
				subtitle="ingest Worker · answers per event"
				count={<Morph value={counts.sent} />}
				unit="ok"
			/>
			<FlowPipe>Pipelines stream</FlowPipe>
			<FlowNode
				name="stream"
				tone="compute"
				icon={STREAM}
				title="Stream, waiting for the roll"
				subtitle={
					<>
						next roll in <Text as="b">0:{String(seconds).padStart(2, "0")}</Text>
						<RollBar />
					</>
				}
				count={<Morph value={pool.length} />}
				unit="waiting"
				drops={pool.map((id) => (
					<FlowDrop key={id} id={id} stage="sent" />
				))}
			/>
			<FlowPipe long>Roll · every 5 min, 20 s here</FlowPipe>
			<FlowNode
				name="table"
				tone="storage"
				icon={TABLE}
				title="Iceberg table in your R2"
				subtitle="queryable · yours, in an open format"
				count={<Morph value={counts.landed} />}
				unit="landed"
			/>
			<FlowFoot>
				In this preview the page answers its own requests; deployed, they go to your Worker.
			</FlowFoot>
		</FlowPanel>
	);
}
