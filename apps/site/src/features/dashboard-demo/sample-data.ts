/**
 * The example project behind the dashboard demo: a seeded week of traffic, so
 * it is the same every visit, and clearly labelled sample data on the page.
 * Built in the browser only, since "today" and the clock are the visitor's.
 */

const DAY = 86_400_000;

export interface Day {
	readonly date: Date;
	readonly views: number;
	readonly custom: number;
	readonly partial: boolean;
}

export const sampleWeek = (now = new Date()): Day[] => {
	let seed = 20260930;
	const rnd = () => (seed = (seed * 48271) % 2147483647) / 2147483647;
	const today = new Date(now);
	today.setHours(0, 0, 0, 0);
	// Today is still happening: count it up to the current hour.
	const elapsed = Math.max(0.08, (now.getTime() - today.getTime()) / DAY);
	return Array.from({ length: 7 }, (_, i) => {
		const date = new Date(today.getTime() - (6 - i) * DAY);
		const weekend = date.getDay() === 0 || date.getDay() === 6;
		const views = Math.round((weekend ? 11800 : 18400) * (0.92 + rnd() * 0.16));
		const custom = Math.round(views * (0.34 + rnd() * 0.06));
		const partial = i === 6;
		return {
			date,
			views: partial ? Math.round(views * elapsed) : views,
			custom: partial ? Math.round(custom * elapsed) : custom,
			partial,
		};
	});
};

export const SAMPLE_EVENTS: ReadonlyArray<readonly [event: string, path: string, city: string]> = [
	["$pageview", "/pricing", "Berlin"],
	["signed_up", "/signup", "Toronto"],
	["$pageview", "/docs/sdk/browser", "São Paulo"],
	["deploy_clicked", "/", "Singapore"],
	["$pageview", "/", "Lagos"],
	["docs_searched", "/docs", "Melbourne"],
	["$pageview", "/blog/iceberg-on-r2", "Paris"],
	["$identify", "/signup", "Austin"],
];

export const FUNNEL = [
	{ key: "viewed", label: "Viewed the landing page", share: 1 },
	{ key: "dashboard", label: "Reached the dashboard demo", share: 0.46 },
	{ key: "acted", label: "Copied the install or clicked Deploy", share: 0.083 },
] as const;

export const FUNNEL_BASE = 8240;
