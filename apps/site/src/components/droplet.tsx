import type { Stage } from "../lib/stage.ts";

/** The droplet path, point up, in a 24 × 24 box. */
export const DROPLET_PATH =
	"M12 2.2c4.1 5 6.6 8.6 6.6 12.2a6.6 6.6 0 0 1-13.2 0c0-3.6 2.5-7.2 6.6-12.2Z";

const SIZES = {
	sm: "droplet size-3",
	md: "droplet size-3.5",
	lg: "droplet size-3.75",
	xl: "droplet size-4",
} as const;

export type DropletSize = keyof typeof SIZES;

/** An event's droplet, coloured by its stage: recorded, sent or landed. */
export function Droplet({ stage, size = "md" }: { stage: Stage; size?: DropletSize }) {
	return (
		<svg className={SIZES[size]} data-stage={stage} viewBox="0 0 24 24" aria-hidden="true">
			<path className="droplet-body" d={DROPLET_PATH} />
			<ellipse
				className="droplet-shine"
				cx="9.6"
				cy="11.4"
				rx="1.5"
				ry="2.6"
				transform="rotate(-22 9.6 11.4)"
			/>
		</svg>
	);
}

/** The same droplet, as a DOM node, for drops animated outside React. */
export const dropletElement = (stage: Stage, size: DropletSize = "md"): SVGSVGElement => {
	const ns = "http://www.w3.org/2000/svg";
	const svg = document.createElementNS(ns, "svg");
	svg.setAttribute("class", SIZES[size]);
	svg.setAttribute("viewBox", "0 0 24 24");
	svg.setAttribute("aria-hidden", "true");
	svg.dataset.stage = stage;
	const body = document.createElementNS(ns, "path");
	body.setAttribute("class", "droplet-body");
	body.setAttribute("d", DROPLET_PATH);
	const shine = document.createElementNS(ns, "ellipse");
	for (const [name, value] of Object.entries({
		class: "droplet-shine",
		cx: "9.6",
		cy: "11.4",
		rx: "1.5",
		ry: "2.6",
		transform: "rotate(-22 9.6 11.4)",
	})) {
		shine.setAttribute(name, value);
	}
	svg.append(body, shine);
	return svg;
};
