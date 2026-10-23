/**
 * What an install makes, as an isometric scene across the page
 * (scripts/install-scene.mjs writes the drawing): the events' path left to
 * right, what serves beside it in front, each piece with Cloudflare's own
 * product icon on top, all on plovent's ground, the sites outside it, and
 * the events' lights crossing in. The labels are the page's, laid over the
 * drawing, so the names follow what is typed, the deployment's own part of
 * each in the accent.
 */

import { type ReactNode, useEffect, useRef } from "react";

import { cx } from "../../lib/cx.ts";
import { SVG } from "./art.gen.ts";
import { GROUND, HEIGHT, LABELS, WIDTH } from "./data.gen.ts";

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
			style={
				{ "--x": `${(x / WIDTH) * 100}%`, "--y": `${(y / HEIGHT) * 100}%` } as React.CSSProperties
			}
		>
			<span className="font-mono text-micro font-medium uppercase tracking-label text-muted">
				{kind}
			</span>
			{children}
		</span>
	);
}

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
							"--x": `${(GROUND.x / WIDTH) * 100}%`,
							"--y": `${(GROUND.y / HEIGHT) * 100}%`,
							"--w": `${(GROUND.w / WIDTH) * 100}%`,
							"--h": `${(GROUND.h / HEIGHT) * 100}%`,
						} as React.CSSProperties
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
			</div>
			<figcaption className="mt-space-s flex justify-center">
				<span className="scene-credit font-mono text-micro text-muted">
					Product icons from Cloudflare&apos;s docs, CC BY 4.0
				</span>
			</figcaption>
		</figure>
	);
}
