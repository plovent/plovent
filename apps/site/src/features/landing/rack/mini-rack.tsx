import { type PointerEvent, type ReactNode, useEffect, useRef, useState } from "react";

import { Drawing, DrawingPlate } from "../../../components/drawing.tsx";
import { Droplet } from "../../../components/droplet.tsx";
import { Morph } from "../../../components/morph.tsx";
import { Text } from "../../../components/ui/text.tsx";
import { live } from "../../../lib/live/live.ts";
import { reportError } from "../../../lib/report.ts";
import { HEIGHT, WIDTH } from "./data.gen.ts";
import type { Rack, RackCounts } from "./rack.ts";

const DESCRIPTION =
	"A laptop, or on a touch screen a phone on a stand, its terminal listing the events this page records, beside a ten-unit desktop rack with two antennas on top: an edge server at the top, a queue with an LED bar and a countdown to the roll, a fan, a storage shelf of four drive sleds, a vent and a power strip. Patch cables run down the rack's front from the edge server to the queue and from the queue to the storage shelf, and a third from the storage shelf to your agent, a small box on the desk in front of the rack with a ring of lights on its top.";

/** Your agent's swatch: the ring of lights on its top. */
const Ring = () => (
	<svg className="size-3 flex-none" viewBox="0 0 12 12" aria-hidden="true">
		<circle cx="6" cy="6" r="4.2" fill="none" stroke="var(--agent-change)" strokeWidth="2.4" />
	</svg>
);

/** The pipeline's stages, and your agent at its end, each a group of the drawing's parts (`data-group`). */
const KEYS: ReadonlyArray<{
	id: "browser" | "edge" | "stream" | "table" | "agent";
	count: keyof RackCounts;
	swatch: ReactNode;
	label: string;
	/** What the count counts: one word, or a singular and a plural. */
	unit: string | readonly [one: string, many: string];
}> = [
	{
		id: "browser",
		count: "recorded",
		swatch: <Droplet stage="recorded" size="sm" />,
		label: "This browser",
		unit: "recorded",
	},
	{
		id: "edge",
		count: "ok",
		swatch: <Droplet stage="sent" size="sm" />,
		label: "Nearest Cloudflare location",
		unit: "ok",
	},
	{
		id: "stream",
		count: "waiting",
		swatch: <Droplet stage="sent" size="sm" />,
		label: "Pipelines stream",
		unit: "waiting",
	},
	{
		id: "table",
		count: "landed",
		swatch: <Droplet stage="landed" size="sm" />,
		label: "Iceberg table in your R2",
		unit: "landed",
	},
	{
		id: "agent",
		count: "changes",
		swatch: <Ring />,
		label: "Your agent",
		unit: ["tweak", "tweaks"],
	},
];
const STAGES = new Set<string>(KEYS.map(({ id }) => id));

/** Runs `run` when the browser is next idle, or after `timeout` ms at the latest. Returns a cancel. */
const whenIdle = (run: () => void, timeout: number) => {
	if (typeof requestIdleCallback === "function") {
		const id = requestIdleCallback(run, { timeout });
		return () => cancelIdleCallback(id);
	}
	const id = setTimeout(run, 200);
	return () => clearTimeout(id);
};

/** Settles once the entrance animations playing in `scene` (not the endless ones) have finished. */
const entranceOf = (scene: Element) =>
	Promise.allSettled(
		scene
			.getAnimations({ subtree: true })
			.filter((animation) => animation.effect?.getComputedTiming().endTime !== Infinity)
			.map((animation) => animation.finished),
	);

/**
 * Where the visitor's own events are right now, as hardware: a laptop, or a
 * phone on a touch screen, that is this browser, beside a desktop rack whose
 * storage shelf is the table in your R2, and your agent on the desk, which
 * reads what lands there and sends the site a change. Tap it, and the event
 * you make shows on the device's screen.
 *
 * The page doesn't wait for it: the panel and its key come with the page, and
 * the drawing and the code that moves it load once the panel is near the
 * screen, the hero has made its entrance and the browser is idle, so nothing
 * of it competes with the page's first or largest paint.
 */
export function MiniRack() {
	const svg = useRef<SVGSVGElement>(null);
	const rack = useRef<Rack | null>(null);
	const [counts, setCounts] = useState<RackCounts | null>(null);
	const [focus, setFocus] = useState<string | null>(null);
	const [said, setSaid] = useState("");

	useEffect(() => {
		const root = svg.current;
		if (!root) return;
		let gone = false;
		let cancel = () => {};
		const load = () => {
			Promise.all([import("./art.gen.ts"), import("./rack.ts")])
				.then(([{ SVG }, { mountRack }]) => {
					if (gone) return;
					root.innerHTML = SVG;
					rack.current = mountRack(root, { onCounts: setCounts, onSay: setSaid });
					root.dataset.ready = "";
				})
				.catch((error: unknown) => reportError("[rack] the drawing did not load", error));
		};
		const entrance = entranceOf(root.closest("section") ?? root);
		const near = new IntersectionObserver(
			(entries) => {
				if (!entries.some((entry) => entry.isIntersecting)) return;
				near.disconnect();
				void entrance.then(() => {
					if (!gone) cancel = whenIdle(load, 1500);
				});
			},
			{ rootMargin: "300px 0px" },
		);
		near.observe(root);
		return () => {
			gone = true;
			near.disconnect();
			cancel();
			rack.current?.stop();
			rack.current = null;
		};
	}, []);

	// A tap anywhere sends an event; its label shows over the device, where it is logged.
	const send = () => live.capture("rack_tapped", {}, rack.current?.display() ?? svg.current);
	// Pointing at a part lights its stage, and its line in the key.
	const onPoint = (event: PointerEvent<SVGSVGElement>) => {
		if (event.pointerType !== "mouse" || !(event.target instanceof Element)) return;
		const group = event.target.closest("[data-group]")?.getAttribute("data-group") ?? "";
		setFocus(STAGES.has(group) ? group : null);
	};

	return (
		<DrawingPlate
			label="Where your events are right now"
			enter={240}
			drawing={
				<Drawing
					ref={svg}
					width={WIDTH}
					height={HEIGHT}
					label={DESCRIPTION}
					action="Send an event: it shows on the screen and travels to the rack"
					focus={focus}
					onSend={send}
					onPoint={onPoint}
					onLeave={() => setFocus(null)}
				/>
			}
			items={KEYS.map(({ id, count, swatch, label, unit }) => ({
				id,
				swatch,
				label,
				value: (
					<>
						<Morph value={counts?.[count] ?? 0} onGlass />{" "}
						<Text tone="muted">
							{typeof unit === "string" ? unit : (counts?.[count] ?? 0) === 1 ? unit[0] : unit[1]}
						</Text>
					</>
				),
			}))}
			focus={focus}
			onFocus={setFocus}
			status={said}
		/>
	);
}
