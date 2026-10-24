/**
 * Text that changes in place (counters, status labels) rises into place
 * instead of snapping: a short blur-and-rise on the Web Animations API, from
 * the theme's ease-out. Reduced motion keeps a fade and drops the movement.
 *
 * On glass (`onGlass`), it rises and fades without the blur, on a layer of its
 * own from the start: Safari redraws a backdrop-filtered surface each time
 * something inside it gains or loses a composited filter, and the glass's edge
 * glow flickers when it does.
 */

import { useLayoutEffect, useRef } from "react";

/** Rises `el` into place, with a short blur unless `blur` is false. */
export const riseIn = (el: HTMLElement, blur = true) => {
	// A value that changes again mid-animation just updates: restarting from
	// zero on every change would flicker.
	if (el.getAnimations().some((a) => a.playState === "running")) return;
	const reduce = matchMedia("(prefers-reduced-motion: reduce)").matches;
	const easing =
		getComputedStyle(document.documentElement).getPropertyValue("--ease-out").trim() || "ease-out";
	el.animate(
		reduce
			? [{ opacity: 0.35 }, { opacity: 1 }]
			: [
					blur
						? { opacity: 0, transform: "translateY(40%)", filter: "blur(3px)" }
						: { opacity: 0, transform: "translateY(40%)" },
					blur
						? { opacity: 1, transform: "none", filter: "blur(0)" }
						: { opacity: 1, transform: "none" },
				],
		{ duration: reduce ? 160 : 240, easing },
	);
};

/** Renders `value`, animating each change after the first render. */
export function Morph({ value, onGlass = false }: { value: string | number; onGlass?: boolean }) {
	const ref = useRef<HTMLSpanElement>(null);
	const previous = useRef(value);
	useLayoutEffect(() => {
		if (previous.current === value) return;
		previous.current = value;
		if (ref.current) riseIn(ref.current, !onGlass);
	}, [value, onGlass]);
	return (
		<span ref={ref} className={onGlass ? "inline-block will-change-transform" : "inline-block"}>
			{value}
		</span>
	);
}
