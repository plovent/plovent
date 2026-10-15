import { lazy, Suspense, useEffect, useRef, useState } from "react";

import { DashboardPlaceholder } from "../../../components/dashboard/shell.tsx";
import { Box } from "../../../components/ui/box.tsx";

// Kumo arrives with the demo, only once it is near the screen.
const Demo = lazy(() => import("./demo.tsx"));

/**
 * The dashboard demo: sample data, with the visitor's own events mixed in as
 * they land. It is drawn in the browser, since its days and times are the
 * visitor's, and only when it is about to come into view: a visitor who never
 * scrolls never downloads it. Until then a placeholder of its size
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
				setNear(true);
				observer.disconnect();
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
