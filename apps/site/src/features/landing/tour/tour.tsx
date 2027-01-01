import {
	Bell,
	BellRing,
	Bot,
	Bug,
	ChartColumn,
	ChartLine,
	ChartNoAxesCombined,
	CircleDollarSign,
	Flag,
	FlaskConical,
	GitCommitHorizontal,
	type IconNode,
	Network,
	Play,
	Rewind,
	ScanSearch,
	Search,
	Sparkles,
	Wrench,
} from "lucide";
import { lazy, type ReactNode, useEffect, useRef, useState } from "react";

import { Section } from "../../../components/section.tsx";
import { FormWorkflow } from "../../../components/form-workflow.tsx";
import { TourPanel, TourTabs } from "../../../components/tour-tabs.tsx";
import { Box } from "@plovent/ui";
import { live } from "../../../lib/live/live.ts";

type Load = () => Promise<{ default: () => ReactNode }>;

const load = {
	analytics: () => import("./panels/analytics.tsx"),
	revenue: () => import("./panels/revenue.tsx"),
	"ai-visibility": () => import("./panels/ai-visibility.tsx"),
	"ai-observability": () => import("./panels/ai-observability.tsx"),
	errors: () => import("./panels/errors.tsx"),
	replay: () => import("./panels/replay.tsx"),
	flags: () => import("./panels/flags.tsx"),
	alerts: () => import("./panels/alerts.tsx"),
	agent: () => import("./panels/agent.tsx"),
} satisfies Record<string, Load>;

// Each made once, here: a component made during render would start over each time.
const Analytics = lazy(load.analytics);
const Revenue = lazy(load.revenue);
const AiVisibility = lazy(load["ai-visibility"]);
const AiObservability = lazy(load["ai-observability"]);
const Errors = lazy(load.errors);
const Replay = lazy(load.replay);
const Flags = lazy(load.flags);
const Alerts = lazy(load.alerts);
const Agent = lazy(load.agent);

/**
 * A tour of Plovent workflows. The panels that count this visit label
 * their live data, and the others label their examples.
 */
const STOPS: ReadonlyArray<{
	id: keyof typeof load;
	tab: string;
	title: string;
	line: string;
	/** Its glyph at rest, and the one it morphs to when chosen. */
	icon: { rest: IconNode; hover: IconNode };
	panel: ReactNode;
}> = [
	{
		id: "analytics",
		icon: { rest: ChartColumn, hover: ChartLine },
		tab: "Analytics",
		title: "Web and product analytics",
		line: "Visitors, sources and pages, then trends, funnels, retention and paths. Ask in the dashboard, over the API, or in SQL.",
		panel: <Analytics />,
	},
	{
		id: "revenue",
		icon: { rest: CircleDollarSign, hover: ChartNoAxesCombined },
		tab: "Revenue",
		title: "Connect signups to revenue",
		line: "Follow a landing page signup through a Stripe payment, then compare what each campaign earned.",
		panel: <Revenue />,
	},
	{
		id: "ai-visibility",
		icon: { rest: Search, hover: ScanSearch },
		tab: "AI Visibility",
		title: "See how AI assistants find you",
		line: "Check which pages answer engines cite, then see the visits and signups each assistant sends.",
		panel: <AiVisibility />,
	},
	{
		id: "ai-observability",
		icon: { rest: Network, hover: Sparkles },
		tab: "AI Observability",
		title: "See what changed in your AI app",
		line: "Inspect one model request from start to finish and compare how prompt versions score.",
		panel: <AiObservability />,
	},
	{
		id: "errors",
		icon: { rest: Bug, hover: GitCommitHorizontal },
		tab: "Errors",
		title: "Errors, with the release behind them",
		line: "Browser errors, source-mapped to your code and tied to the release that shipped them.",
		panel: <Errors />,
	},
	{
		id: "replay",
		icon: { rest: Play, hover: Rewind },
		tab: "Replay",
		title: "Session replay",
		line: "Watch what led up to an error or a drop-off. The recorder loads only when it records, and waits for consent where the law asks for it.",
		panel: <Replay />,
	},
	{
		id: "flags",
		icon: { rest: Flag, hover: FlaskConical },
		tab: "Flags & experiments",
		title: "Flags and experiments",
		line: "Roll out in steps, run A/B tests, and roll back on their own when a guardrail metric drops.",
		panel: <Flags />,
	},
	{
		id: "alerts",
		icon: { rest: Bell, hover: BellRing },
		tab: "Alerts",
		title: "Told when it moves",
		line: "Alerts on any insight, delivered by webhook, and deploys marked on your charts, so a change and its effect sit side by side.",
		panel: <Alerts />,
	},
	{
		id: "agent",
		icon: { rest: Bot, hover: Wrench },
		tab: "Your agent",
		title: "Your agent, within limits",
		line: "An MCP server gives your coding agent the view you have. It widens a rollout a step at a time, up to the cap you set, and every change it makes is recorded and can be undone.",
		panel: <Agent />,
	},
];

/** Fetches a panel's code ahead of its tab being chosen; a failure is left to the tab's own load. */
const warm = (index: number) => {
	const stop = STOPS[index];
	if (stop) void load[stop.id]().catch(() => {});
};

/** Once the browser has nothing else to do, or after three seconds of never being idle. */
const idle = (run: () => void) =>
	typeof requestIdleCallback === "function"
		? requestIdleCallback(run, { timeout: 3000 })
		: setTimeout(run, 400);

/**
 * The tour: a row of tabs and the chosen one's panel. None of the panels'
 * code is in the page's first load: the first one's is fetched once the page
 * has loaded and the browser is idle, so it is there before a visitor scrolls
 * to it, and drawn as the tour nears the screen; the others' as a tab is
 * pointed at or chosen.
 */
export function Tour() {
	const [chosen, setChosen] = useState(0);
	const [near, setNear] = useState(false);
	const root = useRef<HTMLElement>(null);

	useEffect(() => {
		const fetchFirst = () => idle(() => warm(0));
		if (document.readyState === "complete") fetchFirst();
		else addEventListener("load", fetchFirst, { once: true });
		return () => removeEventListener("load", fetchFirst);
	}, []);

	useEffect(() => {
		const el = root.current;
		if (!el) return;
		const observer = new IntersectionObserver(
			([entry]) => {
				if (!entry?.isIntersecting) return;
				setNear(true);
				observer.disconnect();
			},
			{ rootMargin: "400px 0px" },
		);
		observer.observe(el);
		return () => observer.disconnect();
	}, []);

	const stop = STOPS[chosen] ?? STOPS[0];
	if (!stop) return null;
	return (
		<Section id="features" title="What it does">
			<Box ref={root}>
				<TourTabs
					label="What Plovent does"
					tabs={STOPS}
					chosen={chosen}
					onChoose={(index, tab) => {
						setChosen(index);
						live.capture("tour_tab", { tab: STOPS[index]?.id ?? "" }, tab);
					}}
					onWarm={warm}
				/>
				<TourPanel id={stop.id} title={stop.title} line={stop.line}>
					{near ? stop.panel : null}
				</TourPanel>
			</Box>
			<FormWorkflow />
		</Section>
	);
}
