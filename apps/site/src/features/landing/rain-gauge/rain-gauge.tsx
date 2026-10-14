import { createIsomorphicFn } from "@tanstack/react-start";
import { type PointerEvent, useEffect, useRef, useState } from "react";

import { Drawing, DrawingPlate } from "../../../components/drawing.tsx";
import { Droplet } from "../../../components/droplet.tsx";
import { FlowPanel } from "../../../components/flow.tsx";
import { Morph } from "../../../components/morph.tsx";
import { Text } from "../../../components/ui/text.tsx";
import { live } from "../../../lib/live/live.ts";
import { reportError } from "../../../lib/report.ts";
import type { Stage } from "../../../lib/stage.ts";
import { SVG } from "./art.gen.ts";
import { DATA, HEIGHT, WIDTH } from "./data.gen.ts";
import { type GaugeCounts, mountGauge, NO_COUNTS } from "./gauge.ts";
import { iso } from "./geometry.ts";

/**
 * The drawing, in the server's HTML only, so it paints with the page and never
 * ships twice. A page the browser renders itself fetches its own copy.
 */
const serverArt = createIsomorphicFn()
	.server(() => SVG)
	.client(() => "");

const DESCRIPTION =
	"A rain gauge on a bench. Rain falls into a collector on a mast; a tipping bucket under it tips each batch into a tray that drains down a pipe, through a meter whose register counts every drop, into a graduated glass tube. A timer on the bench comes round every 20 seconds, and a flap under the tube drops what has gathered into a bucket on its own plinth.";

/** The pipeline's stages, each a group of the drawing's parts (`data-group`). */
const KEYS: ReadonlyArray<{
	id: "browser" | "edge" | "stream" | "table";
	count: keyof GaugeCounts;
	stage: Stage;
	label: string;
	unit: string;
}> = [
	{ id: "browser", count: "recorded", stage: "recorded", label: "This browser", unit: "recorded" },
	{ id: "edge", count: "ok", stage: "sent", label: "Nearest Cloudflare location", unit: "ok" },
	{ id: "stream", count: "waiting", stage: "sent", label: "Pipelines stream", unit: "waiting" },
	{
		id: "table",
		count: "landed",
		stage: "landed",
		label: "Iceberg table in your R2",
		unit: "landed",
	},
];
const STAGES = new Set<string>(KEYS.map(({ id }) => id));

/** Just over the collector's rim, where a tapped event's label shows as its drop falls in. */
const RIM = iso(
	[DATA.collector.at[0], DATA.collector.at[1], DATA.collector.rim + 8],
	DATA.projection,
);

/**
 * Where the visitor's own events are right now, as a machine: a rain gauge
 * whose collector is this browser and whose bucket is the table in your R2.
 * Tap it, and the event you make falls in.
 */
export function RainGauge() {
	const svg = useRef<SVGSVGElement>(null);
	const [art] = useState(serverArt);
	const [counts, setCounts] = useState<GaugeCounts>(NO_COUNTS);
	const [readout, setReadout] = useState("next roll 0:20");
	const [focus, setFocus] = useState<string | null>(null);
	const [said, setSaid] = useState("");

	useEffect(() => {
		const root = svg.current;
		if (!root) return;
		let stop: (() => void) | undefined;
		let gone = false;
		const start = () => {
			stop = mountGauge(root, { onCounts: setCounts, onReadout: setReadout, onSay: setSaid });
		};
		if (root.firstElementChild) start();
		else
			import("./art.gen.ts")
				.then(({ SVG: markup }) => {
					if (gone) return;
					root.innerHTML = markup;
					start();
				})
				.catch((error: unknown) => reportError("[rain-gauge] the drawing did not load", error));
		return () => {
			gone = true;
			stop?.();
		};
	}, []);

	// A tap anywhere sends an event; its label shows over the collector, where its drop falls in.
	const send = () => {
		const box = svg.current?.getBoundingClientRect();
		live.capture(
			"gauge_tapped",
			{},
			box
				? {
						x: box.left + (RIM[0] / WIDTH) * box.width,
						y: box.top + (RIM[1] / HEIGHT) * box.height,
					}
				: null,
		);
	};
	// Pointing at a part lights its stage, and its line in the key.
	const onPoint = (event: PointerEvent<SVGSVGElement>) => {
		if (event.pointerType !== "mouse" || !(event.target instanceof Element)) return;
		const group = event.target.closest("[data-group]")?.getAttribute("data-group") ?? "";
		setFocus(STAGES.has(group) ? group : null);
	};

	return (
		<FlowPanel label="Where your events are right now" roll={0} enter={240}>
			<DrawingPlate
				fig="Fig. 1"
				title="Rain gauge"
				hint="Tap it to send an event"
				readout={readout}
				drawing={
					<Drawing
						ref={svg}
						markup={art}
						width={WIDTH}
						height={HEIGHT}
						label={DESCRIPTION}
						action="Send an event: it falls into the gauge"
						focus={focus}
						onSend={send}
						onPoint={onPoint}
						onLeave={() => setFocus(null)}
					/>
				}
				items={KEYS.map(({ id, count, stage, label, unit }) => ({
					id,
					swatch: <Droplet stage={stage} size="sm" />,
					label,
					value: (
						<>
							<Morph value={counts[count]} /> <Text tone="muted">{unit}</Text>
						</>
					),
				}))}
				focus={focus}
				onFocus={setFocus}
				status={said}
				foot="In this preview the page answers its own requests; deployed, they go to your Worker."
			/>
		</FlowPanel>
	);
}
