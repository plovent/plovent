/**
 * What an install makes, as an isometric scene across the page
 * (scripts/install-scene.mjs writes the drawing): the events' path left to
 * right, what serves beside it in front, each piece with Cloudflare's own
 * product icon on top, all on plovent's ground, the sites outside it, and
 * the events' lights going round the loop from them and back. The labels
 * are the page's, laid over the drawing, so the names follow what is typed,
 * the deployment's own part of each in the accent; hovering a piece says
 * what it does.
 */

import { Tooltip } from "@base-ui/react/tooltip";
import { type CSSProperties, type ReactNode, useEffect, useRef } from "react";

import { cx } from "../../lib/cx.ts";
import { SVG } from "./art.gen.ts";
import { GROUND, HEIGHT, HITS, LABELS, WIDTH } from "./data.gen.ts";
import "./pulse.gen.css";

/** What each piece does, in a line, shown on hover or focus. */
const EXPLAINED: Record<keyof typeof HITS, string> = {
	sites: "Your website. A small script reports what visitors do.",
	worker: "Takes in what visitors do, and answers your sites' feature flags.",
	streams: "Batches events up on their way to storage.",
	bucket: "Keeps every event, as tables in your own storage.",
	daily: "Tidies the tables once a day, so questions stay fast.",
	queue: "Passes events and alerts on to your other tools.",
	auth: "Your dashboard and its sign-in. D1 remembers who's allowed in.",
	token: "Lets plovent update itself, and nothing else.",
};

/** A length in the drawing's units, as a percentage of its width or height. */
const across = (x: number) => `${(x / WIDTH) * 100}%`;
const down = (y: number) => `${(y / HEIGHT) * 100}%`;

/** Hovering or focusing a piece, with its label, says what it does. */
function Explain({ id, kind }: { id: keyof typeof HITS; kind: string }) {
	return (
		<Tooltip.Root>
			<Tooltip.Trigger
				render={<button type="button" aria-label={`${kind}: ${EXPLAINED[id]}`} />}
				className="scene-hit"
				style={
					{
						"--x": across(HITS[id].x),
						"--y": down(HITS[id].y),
						"--w": across(HITS[id].w),
						"--h": down(HITS[id].h),
					} as CSSProperties
				}
			/>
			<Tooltip.Portal>
				<Tooltip.Positioner sideOffset={4} className="z-50">
					<Tooltip.Popup className="scene-tip max-w-64 rounded-corner border border-line-strong bg-page px-space-s py-space-xs text-small text-ink shadow-tip">
						{EXPLAINED[id]}
					</Tooltip.Popup>
				</Tooltip.Positioner>
			</Tooltip.Portal>
		</Tooltip.Root>
	);
}

/** The pieces' names, as features/start/install.ts's partsOf makes them. */
export interface SceneParts {
	worker: string;
	auth: string;
	streams: string;
	bucket: string;
	queue: string;
	daily: string;
	token: string;
}

/** A name, its prefix in the accent and the rest as it is. */
function Named({ name, prefix }: { name: string; prefix: string }) {
	const own = prefix !== "" && name.startsWith(prefix);
	return (
		<span className="font-mono text-label text-ink">
			{own ? (
				<>
					<span className="text-accent-ink">{prefix}</span>
					{name.slice(prefix.length)}
				</>
			) : (
				name
			)}
		</span>
	);
}

function Label({
	id,
	kind,
	children,
}: {
	id: keyof typeof LABELS;
	kind: string;
	children?: ReactNode;
}) {
	const { x, y, side } = LABELS[id];
	return (
		<span
			className={cx("scene-label", side === "above" ? "scene-label-above" : "scene-label-below")}
			style={{ "--x": across(x), "--y": down(y) } as CSSProperties}
		>
			<span className="font-mono text-micro font-medium uppercase tracking-label text-muted">
				{kind}
			</span>
			{children}
		</span>
	);
}

/** Each piece's kind, as its label and its explanation name it. */
const KINDS: ReadonlyArray<readonly [keyof typeof HITS, string]> = [
	["sites", "Your sites"],
	["worker", "Worker"],
	["streams", "Pipelines"],
	["bucket", "R2 bucket"],
	["daily", "Container"],
	["queue", "Queue"],
	["auth", "Worker and D1"],
	["token", "API token"],
];

export function InstallScene({ prefix, parts }: { prefix: string; parts: SceneParts }) {
	const drawing = useRef<SVGSVGElement>(null);
	// The drawing is static markup a script wrote: set once, after the page, as the hero's rack is.
	useEffect(() => {
		if (drawing.current) drawing.current.innerHTML = SVG;
	}, []);
	const streamsPrefix = prefix.replaceAll("-", "_");
	return (
		<figure
			className="install-scene m-0 max-split:hidden"
			aria-label={`What installing ${prefix} makes`}
		>
			<div className="relative">
				<div
					className="scene-ground"
					style={
						{
							"--x": across(GROUND.x),
							"--y": down(GROUND.y),
							"--w": across(GROUND.w),
							"--h": down(GROUND.h),
						} as CSSProperties
					}
				>
					<span className="scene-ground-name font-mono text-label font-medium text-accent-ink">
						plovent
					</span>
				</div>
				<svg
					ref={drawing}
					className="drawing"
					viewBox={`0 0 ${WIDTH} ${HEIGHT}`}
					aria-hidden="true"
					focusable="false"
				/>
				<Label id="sites" kind="Your sites" />
				<Label id="worker" kind="Worker">
					<Named name={parts.worker} prefix={prefix} />
				</Label>
				<Label id="streams" kind="Pipelines">
					<Named name={`${parts.streams}, …`} prefix={streamsPrefix} />
				</Label>
				<Label id="bucket" kind="R2 bucket">
					<Named name={parts.bucket} prefix={prefix} />
				</Label>
				<Label id="auth" kind="Worker and D1">
					<Named name={parts.auth} prefix={prefix} />
				</Label>
				<Label id="queue" kind="Queue">
					<Named name={parts.queue} prefix={prefix} />
				</Label>
				<Label id="daily" kind="Container">
					<Named name={parts.daily} prefix={prefix} />
				</Label>
				<Label id="token" kind="API token">
					<Named name={parts.token} prefix={prefix} />
				</Label>
				<Tooltip.Provider delay={250}>
					{KINDS.map(([id, kind]) => (
						<Explain key={id} id={id} kind={kind} />
					))}
				</Tooltip.Provider>
			</div>
		</figure>
	);
}
