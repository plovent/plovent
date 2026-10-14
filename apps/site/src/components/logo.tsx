import { useEffect, useRef } from "react";

import { mountWeatherScene } from "../lib/weather-scene.ts";
import { HEIGHT, LETTERS, ORB, VIEWBOX, WIDTH } from "./wordmark.gen.ts";

/**
 * The wordmark: Plovent in Inter Tight, its o a glass orb showing local weather.
 * The SVG sunset stays visible until the worker draws, and remains the favicon.
 * The letters take the text's colour and the type's size.
 */
export function Wordmark() {
	const { cx, cy, r } = ORB;
	return (
		<svg
			className="logo-wordmark flex-none overflow-visible"
			viewBox={VIEWBOX}
			width={WIDTH}
			height={HEIGHT}
			aria-hidden="true"
		>
			<path d={LETTERS} fill="currentColor" />
			{/* The orb's colour holds the o's place until the picture paints over it. */}
			<g className="logo-poster">
				<circle className="fill-orb" cx={cx} cy={cy} r={r} />
				<image href="/mark.svg" x={cx - r} y={cy - r} width={2 * r} height={2 * r} />
			</g>
			<foreignObject x={cx - r} y={cy - r} width={2 * r} height={2 * r}>
				<WeatherOrb />
			</foreignObject>
		</svg>
	);
}

function WeatherOrb() {
	const root = useRef<HTMLSpanElement>(null);
	useEffect(() => {
		const scene = root.current;
		if (!scene) return;
		// A fresh canvas on each mount also supports React's effect replay: an
		// OffscreenCanvas can only be transferred once.
		const canvas = document.createElement("canvas");
		canvas.setAttribute("aria-hidden", "true");
		scene.append(canvas);
		const dispose = mountWeatherScene(scene, canvas);
		return () => {
			dispose();
			canvas.remove();
		};
	}, []);
	return <span ref={root} className="logo-orb" aria-hidden="true" />;
}

/** Attribution for the weather rendered in the logo. */
export function WeatherCredit() {
	return (
		<p className="text-small">
			<a href="https://open-meteo.com/" className="text-muted hover:text-ink">
				Weather by Open-Meteo
			</a>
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
			className={`inline-flex text-hero-ink no-underline ${SIZES[size]}`}
			href="/"
			aria-label="Plovent home"
		>
			<Wordmark />
		</a>
	);
}
