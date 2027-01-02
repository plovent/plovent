import { Banner } from "@cloudflare/kumo/components/banner";
import {
	BellIcon,
	BugIcon,
	ChartLineUpIcon,
	FlaskIcon,
	FunnelIcon,
	GaugeIcon,
	EnvelopeSimpleIcon,
	PlugIcon,
	ToggleRightIcon,
	WarningIcon,
	UsersIcon,
	PlayCircleIcon,
	UsersThreeIcon,
	ArrowsClockwiseIcon,
	BookmarksIcon,
	DatabaseIcon,
	PathIcon,
	SquaresFourIcon,
	TrendUpIcon,
	SealCheckIcon,
	PencilSimpleIcon,
	BrowserIcon,
	ShareNetworkIcon,
	LinkSimpleIcon,
	GoogleLogoIcon,
	type Icon,
	PlugsConnectedIcon,
} from "@phosphor-icons/react";
import type { QueryClient } from "@tanstack/react-query";
import { useQuery, useSuspenseQuery } from "@tanstack/react-query";
import {
	createRootRouteWithContext,
	Outlet,
	useLocation,
	useNavigate,
} from "@tanstack/react-router";
import { useState } from "react";

import { productNames } from "../features/products/catalog.ts";
import type { ProductName } from "../lib/api.ts";
import { Commands } from "../components/command-palette.tsx";
import { useLocalNotice } from "../components/local-development.tsx";
import { AppFrame } from "../components/shell.tsx";
import { Failed } from "../components/states.tsx";
import { ACCOUNT, DEPLOYMENT } from "../lib/api.ts";
import { discovery, waysIn } from "../lib/queries.ts";
import { Search, useProject } from "../lib/search.ts";

/** A screen: the letter after `g` that goes to it, and what the deployment must keep for it to be offered. */
interface NavScreen {
	href: string;
	label: string;
	key: string;
	icon: Icon;
	needs?: readonly Feature[];
}

type Feature = ProductName | "attribution" | "library" | "links" | "search_console" | "ad_accounts";

/**
 * Every screen, by what a person comes for. One the deployment keeps nothing
 * for (`needs`, any of them) has no entry, rather than its refusal.
 */
const NAV: ReadonlyArray<{ label?: string; items: readonly NavScreen[] }> = [
	{
		items: [
			{ href: "/", label: "Overview", key: "o", icon: ChartLineUpIcon },
			{
				href: "/products",
				label: "Products",
				key: "1",
				icon: SquaresFourIcon,
				needs: productNames,
			},
			{ href: "/errors", label: "Errors", key: "e", icon: BugIcon },
			{ href: "/alerts", label: "Alerts", key: "z", icon: BellIcon, needs: ["library"] },
		],
	},
	{
		label: "Analyze",
		items: [
			{ href: "/trends", label: "Trends", key: "t", icon: TrendUpIcon },
			{ href: "/funnels", label: "Funnels", key: "n", icon: FunnelIcon },
			{ href: "/retention", label: "Retention", key: "k", icon: ArrowsClockwiseIcon },
			{ href: "/paths", label: "Paths", key: "j", icon: PathIcon },
			{ href: "/sql", label: "SQL", key: "s", icon: DatabaseIcon },
			{ href: "/insights", label: "Insights", key: "l", icon: BookmarksIcon },
			{ href: "/dashboards", label: "Dashboards", key: "d", icon: SquaresFourIcon },
		],
	},
	{
		label: "People",
		items: [
			{ href: "/people", label: "People", key: "p", icon: UsersIcon },
			{ href: "/replays", label: "Replays", key: "r", icon: PlayCircleIcon },
			{ href: "/cohorts", label: "Cohorts", key: "c", icon: UsersThreeIcon },
		],
	},
	{
		label: "Acquire",
		items: [
			{
				href: "/attribution",
				label: "Attribution",
				key: "b",
				icon: ShareNetworkIcon,
				needs: ["attribution"],
			},
			{
				href: "/search",
				label: "Search",
				key: "q",
				icon: GoogleLogoIcon,
				needs: ["search_console"],
			},
			{ href: "/links", label: "Links", key: "y", icon: LinkSimpleIcon, needs: ["links"] },
			{ href: "/forms", label: "Forms", key: "m", icon: EnvelopeSimpleIcon },
		],
	},
	{
		label: "Change",
		items: [
			{ href: "/flags", label: "Flags", key: "f", icon: ToggleRightIcon },
			{ href: "/experiments", label: "Experiments", key: "x", icon: FlaskIcon },
			{ href: "/slots", label: "Slots", key: "v", icon: PencilSimpleIcon },
			{ href: "/pages", label: "Pages", key: "w", icon: BrowserIcon },
			{ href: "/approvals", label: "Approvals", key: "a", icon: SealCheckIcon },
		],
	},
	{
		label: "Set up",
		items: [
			{ href: "/install", label: "Install", key: "i", icon: PlugIcon },
			{
				href: "/connections",
				label: "Connections",
				key: "h",
				icon: PlugsConnectedIcon,
				needs: ["search_console", "ad_accounts"],
			},
			{ href: "/usage", label: "Usage", key: "u", icon: GaugeIcon },
		],
	},
];

/**
 * What the URL names of one project's own things: the saved insight a page
 * opened, by its id, and the flag a new experiment is on, by its key. Left
 * behind when the project changes: another project's insight of that id is
 * another insight, which the page's Save would then write over.
 */
const OF_ONE_PROJECT = { insight: undefined, flag: undefined } as const;

export const Route = createRootRouteWithContext<{ queryClient: QueryClient }>()({
	validateSearch: Search,
	loader: ({ context }) => context.queryClient.query(discovery()),
	component: Root,
	errorComponent: ({ error, reset }) => (
		<Failed error={error instanceof Error ? error : new Error(String(error))} retry={reset} />
	),
});

function Root() {
	const { data } = useSuspenseQuery(discovery());
	const project = useProject();
	const navigate = useNavigate();
	const { pathname } = useLocation();
	const { data: noWayIn } = useQuery(waysIn());
	// Local development left out where it is all there is, or counted beside a live site's.
	const local = useLocalNotice(project.id);
	const projects = data.projects ?? [{ id: project.id, name: project.name ?? project.id }];
	const [finding, setFinding] = useState(false);
	const offered = ({ needs }: NavScreen) => !needs || needs.some((one) => data.features[one]);
	const under = (path: string) => pathname === path || pathname.startsWith(`${path}/`);
	const chooseProject = (id: string) => {
		void navigate({
			to: ".",
			search: (previous) => ({
				...previous,
				project: id,
				...(id === project.id ? {} : OF_ONE_PROJECT),
			}),
		});
	};
	return (
		<AppFrame
			deployment={new URL(DEPLOYMENT).host}
			projects={projects.map((p) => ({ id: p.id, name: p.name ?? p.id }))}
			project={project.id}
			onProjectChange={chooseProject}
			nav={NAV.map(({ label, items }) => ({
				...(label ? { label } : {}),
				items: items.filter(offered).map(({ href, label: name, icon }) => ({
					href,
					label: name,
					icon,
					active: href === "/" ? pathname === "/" : under(href),
				})),
			}))}
			onFind={() => setFinding(true)}
			account={ACCOUNT}
			notice={
				// On the overview, the first steps say it.
				noWayIn && ACCOUNT && pathname !== "/" ? (
					<Banner
						variant="alert"
						icon={<WarningIcon weight="fill" />}
						title="You can't sign in again yet"
						description="Add a passkey or a password before this session ends."
						action={
							<Banner.Action onClick={() => location.assign(ACCOUNT as string)}>
								Add one
							</Banner.Action>
						}
					/>
				) : (
					local
				)
			}
		>
			{/*
				A page is one project's, at one address: made anew for another, so nothing a person
				left open on it, a form's draft of this project's flag, is there to save over the other
				project's of the same key or id.
			*/}
			<Outlet key={`${project.id} ${pathname}`} />
			<Commands
				open={finding}
				onOpen={setFinding}
				screens={NAV.flatMap((group) => group.items).filter(offered)}
				project={project.id}
				projects={projects.map((p) => ({ id: p.id, name: p.name ?? p.id }))}
				onProject={chooseProject}
			/>
		</AppFrame>
	);
}
