/**
 * Text that changes in place (counters, status labels) rises into place
 * instead of snapping: a short blur-and-rise on the Web Animations API, from
 * the theme's ease-out. Reduced motion keeps a fade and drops the movement.
 */

import { useLayoutEffect, useRef } from "react";

const animateIn = (el: HTMLElement) => {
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
					{ opacity: 0, transform: "translateY(40%)", filter: "blur(3px)" },
					{ opacity: 1, transform: "none", filter: "blur(0)" },
				],
		{ duration: reduce ? 160 : 240, easing },
	);
};

/** Renders `value`, animating each change after the first render. */
export function Morph({ value }: { value: string | number }) {
	const ref = useRef<HTMLSpanElement>(null);
	const previous = useRef(value);
	useLayoutEffect(() => {
		if (previous.current === value) return;
		previous.current = value;
		if (ref.current) animateIn(ref.current);
	}, [value]);
	return (
		<span ref={ref} className="inline-block">
			{value}
		</span>
	);
}
