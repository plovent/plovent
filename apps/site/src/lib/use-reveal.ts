import { useEffect, useRef } from "react";

/**
 * A box whose contents arrive as it is scrolled to, once: packages/ui's `reveal` effect draws
 * it, and this says when. Only a box still below the fold when the page wakes is made to wait,
 * so nothing on screen blinks, a page opened part-way down has what is above it, and a page
 * with no script has everything. It is shown when its top is an eighth of the way up the
 * window, and never hidden again: scrolling back finds the page as it was left.
 */
export function useReveal() {
	const ref = useRef<HTMLElement>(null);
	useEffect(() => {
		const box = ref.current;
		if (!box || typeof IntersectionObserver === "undefined") return;
		if (box.getBoundingClientRect().top < innerHeight) return;
		box.dataset.reveal = "waiting";
		const observer = new IntersectionObserver(
			(entries) => {
				if (!entries.some((entry) => entry.isIntersecting)) return;
				box.dataset.reveal = "shown";
				observer.disconnect();
			},
			{ rootMargin: "0px 0px -12% 0px" },
		);
		observer.observe(box);
		return () => {
			observer.disconnect();
			delete box.dataset.reveal;
		};
	}, []);
	return ref;
}
