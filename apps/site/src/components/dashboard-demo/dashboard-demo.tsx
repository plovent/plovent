import { lazy, Suspense, useEffect, useRef, useState } from "react";

import { DashboardPlaceholder } from "../dashboard/shell.tsx";
import { Box } from "@plovent/ui";

// Kumo arrives with the demo, only once it is near the screen and the page has loaded.
const Demo = lazy(() => import("./demo.tsx"));

/**
 * Settles once the page has loaded and the browser is idle, or sooner if the
 * visitor scrolls, taps or types: so in the hero, where it is on screen from
 * the start, the demo's code never competes with the page's own first load.
 */
const settled = () =>
	new Promise<void>((resolve) => {
		const events = ["scroll", "pointerdown", "keydown"] as const;
		const done = () => {
			for (const event of events) removeEventListener(event, done);
			resolve();
		};
		for (const event of events) addEventListener(event, done, { once: true, passive: true });
		const idle = () =>
			typeof requestIdleCallback === "function"
				? requestIdleCallback(done, { timeout: 2000 })
				: setTimeout(done, 200);
		if (document.readyState === "complete") idle();
		else addEventListener("load", idle, { once: true });
	});

/**
 * The dashboard demo: sample data, with the visitor's own events mixed in as
 * they land. It is drawn in the browser, since its days and times are the
 * visitor's, and only when it is about to come into view and the page has
 * settled: below the fold, a visitor who never scrolls never downloads it. Until then a placeholder of its size
 * holds its place, on the server and in the browser alike.
 */
export function DashboardDemo() {
	const ref = useRef<HTMLElement>(null);
	const [near, setNear] = useState(false);
	useEffect(() => {
		const el = ref.current;
		if (!el) return;
		const observer = new IntersectionObserver(
			([entry]) => {
				if (!entry?.isIntersecting) return;
				observer.disconnect();
				void settled().then(() => setNear(true));
			},
			// Short of where it sits on a phone that hasn't scrolled, so the hero's first paint has the network to itself.
			{ rootMargin: "200px 0px" },
		);
		observer.observe(el);
		return () => observer.disconnect();
	}, []);
	return (
		<Box ref={ref}>
			{near ? (
				<Suspense fallback={<DashboardPlaceholder />}>
					<Demo />
				</Suspense>
			) : (
				<DashboardPlaceholder />
			)}
		</Box>
	);
}
