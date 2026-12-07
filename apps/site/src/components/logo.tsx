import { type CSSProperties, type ReactNode, useEffect, useRef } from "react";

import { MARK_ACROSS } from "../lib/mark.ts";
import { mountWeatherScene } from "../lib/weather-scene.ts";
import { HEIGHT, LETTERS, ORB, ORB_BOX, VIEWBOX, WIDTH } from "./wordmark.gen.ts";

/** Where the live mark lies over the letters. */
const PLACE = {
	"--orb-left": `${ORB_BOX.left}%`,
	"--orb-top": `${ORB_BOX.top}%`,
	"--orb-width": `${ORB_BOX.width}%`,
	"--orb-height": `${ORB_BOX.height}%`,
} as CSSProperties;

/**
 * The wordmark: Plovent in Inter Tight, its o the mark, an orange orb of cloud turning slowly
 * (lib/mark.ts). Its picture stays visible until the worker draws, and is the favicon.
 * The letters take the text's colour and the type's size.
 */
export function Wordmark() {
	const { cx, cy, r } = ORB;
	return (
		<span className="logo-wordmark inline-flex flex-none">
			<svg
				className="overflow-visible"
				viewBox={VIEWBOX}
				width={WIDTH}
				height={HEIGHT}
				aria-hidden="true"
			>
				<path d={LETTERS} fill="currentColor" />
				{/* The orb's colour holds the o's place until the picture paints over it. */}
				<g className="logo-poster">
					<circle className="fill-orb" cx={cx} cy={cy} r={r} />
					<image href="/mark.png" x={cx - r} y={cy - r} width={2 * r} height={2 * r} />
				</g>
			</svg>
			{/* Over the SVG, not in a foreignObject: Safari paints no canvas there. */}
			<MarkOrb variant="wordmark" />
		</span>
	);
}

/** Where the mark's canvas goes: over the wordmark's o, or large in the hero. */
const VARIANTS = {
	wordmark: { className: "logo-orb", style: PLACE },
	hero: {
		className: "hero-orb max-split:hidden",
		style: { "--mark-across": `${MARK_ACROSS * 100}%` } as CSSProperties,
	},
} as const;

/** The mark, live: a canvas the worker draws, over what shows until it has. */
function MarkOrb({ variant, children }: { variant: keyof typeof VARIANTS; children?: ReactNode }) {
	const root = useRef<HTMLSpanElement>(null);
	useEffect(() => {
		const scene = root.current;
		if (!scene) return;
		// A fresh canvas on each mount also supports React's effect replay: an
		// OffscreenCanvas can only be transferred once.
		const canvas = document.createElement("canvas");
		canvas.setAttribute("aria-hidden", "true");
		scene.append(canvas);
		// Untitled: it is the logo, and says nothing of the sky.
		const dispose = mountWeatherScene(scene, canvas, "orb", false);
		return () => {
			dispose();
			canvas.remove();
		};
	}, []);
	return (
		<span ref={root} {...VARIANTS[variant]} aria-hidden="true">
			{children}
		</span>
	);
}

/**
 * The mark, large, in the clear of the hero's sky: on the right, where the sky's own sun would
 * have stood, its glow behind it (lib/orb-weather.ts's heroConfig). Its picture shows until the
 * worker draws, and where it never does. Not on a narrow hero, where the type has the width.
 */
export function HeroOrb() {
	return (
		<MarkOrb variant="hero">
			<img src="/mark-512.webp" alt="" width={512} height={512} loading="lazy" decoding="async" />
		</MarkOrb>
	);
}

/** Attribution for the weather drawn in the hero's sky. */
export function WeatherCredit() {
	return (
		<p className="text-small">
			<a href="https://www.met.no/en" className="text-muted hover:text-ink">
				Weather by MET Norway
			</a>
			<span className="text-muted">
				,{" "}
				<a href="https://creativecommons.org/licenses/by/4.0/" className="hover:text-ink">
					CC BY 4.0
				</a>
			</span>
		</p>
	);
}

const SIZES = {
	regular: "text-logo",
	small: "text-body",
} as const;

/** The wordmark, linking home. */
export function Logo({ size = "regular" }: { size?: keyof typeof SIZES }) {
	return (
		<a
			className={`-m-3 inline-flex p-3 text-hero-ink no-underline ${SIZES[size]}`}
			href="/"
			aria-label="Plovent home"
		>
			<Wordmark />
		</a>
	);
}
