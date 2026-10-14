import { useEffect } from "react";

import { live } from "../../lib/live/live.ts";

/** Records the visitor reaching the dashboard demo and how far down the page they read. */
export const useEngagement = () => {
	useEffect(() => {
		const seen = new Set<string>();
		const sections = new IntersectionObserver(
			(entries) => {
				for (const entry of entries) {
					if (!entry.isIntersecting || seen.has(entry.target.id)) continue;
					seen.add(entry.target.id);
					live.capture("section_viewed", { section: entry.target.id });
				}
			},
			{ threshold: 0.3 },
		);
		const dashboard = document.getElementById("dashboard");
		if (dashboard) sections.observe(dashboard);

		const marks = [50, 90];
		const onScroll = () => {
			const depth =
				((window.scrollY + window.innerHeight) / document.documentElement.scrollHeight) * 100;
			while (marks.length && depth >= (marks[0] ?? Infinity))
				live.capture("scrolled", { depth: marks.shift() });
		};
		window.addEventListener("scroll", onScroll, { passive: true });
		return () => {
			sections.disconnect();
			window.removeEventListener("scroll", onScroll);
		};
	}, []);
};
