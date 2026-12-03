import { useEffect } from "react";

import { live } from "../../lib/live/live.ts";

/** Seconds of the page in sight at which the visitor counts as still reading. */
const ENGAGED = [10, 30, 60, 120, 300];
const DEPTHS = [25, 50, 75, 90];

/**
 * Records how the visitor reads the page, without anything to press: each
 * section as it comes into view, how far down they scroll, how long the page
 * has been in sight, leaving the tab and coming back, copying text (its
 * length, never the text), and the page's own Web Vitals. So the rack and your
 * agent have something to read from a visitor who never taps a thing.
 */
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
		for (const section of document.querySelectorAll("main section[id]")) sections.observe(section);

		// Read once a frame, when the browser lays the page out anyway: asked for
		// in the scroll event itself, the page's height forces a layout each time.
		const marks = [...DEPTHS];
		let frame = 0;
		const measure = () => {
			frame = 0;
			const depth =
				((window.scrollY + window.innerHeight) / document.documentElement.scrollHeight) * 100;
			while (marks.length && depth >= (marks[0] ?? Infinity))
				live.capture("scrolled", { depth: marks.shift() });
			if (!marks.length) window.removeEventListener("scroll", onScroll);
		};
		const onScroll = () => {
			frame ||= requestAnimationFrame(measure);
		};

		// Time in sight: counted only while the tab is showing.
		let shown = 0;
		let since = document.hidden ? 0 : performance.now();
		let hiddenAt = 0;
		let timer = 0;
		const left = [...ENGAGED];
		const engage = () => {
			clearTimeout(timer);
			if (document.hidden || !left.length) return;
			const total = shown + (performance.now() - since) / 1000;
			while (left.length && total >= (left[0] ?? Infinity))
				live.capture("page_engaged", { seconds: left.shift() });
			if (left.length) timer = window.setTimeout(engage, ((left[0] ?? 0) - total) * 1000 + 50);
		};
		const onVisibility = () => {
			const now = performance.now();
			if (document.hidden) {
				shown += (now - since) / 1000;
				hiddenAt = now;
				clearTimeout(timer);
				live.capture("tab_hidden");
				return;
			}
			since = now;
			if (hiddenAt)
				live.capture("tab_returned", { away_seconds: Math.round((now - hiddenAt) / 1000) });
			engage();
		};

		const onCopy = () => {
			const chars = document.getSelection()?.toString().length ?? 0;
			if (chars) live.capture("text_copied", { chars });
		};

		// Largest and first contentful paint, sent once the page has settled or the visitor acts.
		const vitals: Record<string, number> = {};
		const paints = new PerformanceObserver((list) => {
			for (const entry of list.getEntries()) {
				if (entry.entryType === "largest-contentful-paint")
					vitals.$web_vitals_LCP_value = Math.round(entry.startTime);
				else if (entry.name === "first-contentful-paint")
					vitals.$web_vitals_FCP_value = Math.round(entry.startTime);
			}
		});
		for (const type of ["largest-contentful-paint", "paint"])
			if (PerformanceObserver.supportedEntryTypes.includes(type))
				paints.observe({ type, buffered: true });
		let reported = false;
		const report = () => {
			if (reported) return;
			reported = true;
			paints.disconnect();
			if (Object.keys(vitals).length) live.capture("$web_vitals", vitals);
		};
		const settled = window.setTimeout(report, 6000);

		window.addEventListener("scroll", onScroll, { passive: true });
		window.addEventListener("pointerdown", report, { once: true });
		window.addEventListener("keydown", report, { once: true });
		document.addEventListener("visibilitychange", onVisibility);
		document.addEventListener("copy", onCopy);
		engage();
		return () => {
			sections.disconnect();
			paints.disconnect();
			cancelAnimationFrame(frame);
			clearTimeout(timer);
			clearTimeout(settled);
			window.removeEventListener("scroll", onScroll);
			window.removeEventListener("pointerdown", report);
			window.removeEventListener("keydown", report);
			document.removeEventListener("visibilitychange", onVisibility);
			document.removeEventListener("copy", onCopy);
		};
	}, []);
};
