import { useEffect, useRef } from "react";

import { live } from "../lib/live/live.ts";
import { mountWeatherScene } from "../lib/weather-scene.ts";

/** Local sky and weather behind the hero, with taps feeding the analytics demo. */
export function WeatherHero({ titled = true }: { titled?: boolean } = {}) {
	const ref = useRef<HTMLDivElement>(null);
	useEffect(() => {
		const root = ref.current;
		if (!root) return;
		const canvas = document.createElement("canvas");
		canvas.setAttribute("aria-hidden", "true");
		root.append(canvas);
		// The local weather, once: the analytics demo reads it like any event.
		let told = false;
		const dispose = mountWeatherScene(root, canvas, "hero", titled, (label) => {
			if (told) return;
			told = true;
			live.capture("weather_shown", { weather: label });
		});
		return () => {
			dispose();
			canvas.remove();
		};
	}, [titled]);
	return (
		<div
			ref={ref}
			className="weather-hero absolute inset-0 -z-2 size-full cursor-crosshair bg-page"
			aria-hidden="true"
			onPointerDown={(event) => {
				const box = event.currentTarget.getBoundingClientRect();
				live.capture(
					"glass_tapped",
					{
						x: Math.round(event.clientX - box.left),
						y: Math.round(event.clientY - box.top),
					},
					{ x: event.clientX, y: event.clientY },
				);
			}}
		/>
	);
}
