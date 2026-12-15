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
	MagnifyingGlassIcon,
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

import { Commands } from "../components/command-palette.tsx";
import { useLocalNotice } from "../components/local-development.tsx";
import { AppFrame } from "../components/shell.tsx";
import { Failed } from "../components/states.tsx";
import { ACCOUNT, DEPLOYMENT } from "../lib/api.ts";
import { discovery, waysIn } from "../lib/queries.ts";
import { Search, useProject } from "../lib/search.ts";

/** Each screen, and the letter after `g` that goes to it. */
const SCREENS = [
	{ href: "/", label: "Overview", key: "o" },
	{ href: "/errors", label: "Errors", key: "e" },
	{ href: "/alerts", label: "Alerts", key: "z" },
	{ href: "/funnels", label: "Funnels", key: "n" },
	{ href: "/trends", label: "Trends", key: "t" },
	{ href: "/retention", label: "Retention", key: "k" },
	{ href: "/paths", label: "Paths", key: "j" },
	{ href: "/attribution", label: "Attribution", key: "b" },
	{ href: "/links", label: "Links", key: "y" },
	{ href: "/search", label: "Search", key: "q" },
	{ href: "/sql", label: "SQL", key: "s" },
	{ href: "/insights", label: "Insights", key: "l" },
	{ href: "/dashboards", label: "Dashboards", key: "d" },
	{ href: "/flags", label: "Flags", key: "f" },
	{ href: "/experiments", label: "Experiments", key: "x" },
	{ href: "/forms", label: "Forms", key: "m" },
	{ href: "/slots", label: "Slots", key: "v" },
	{ href: "/pages", label: "Pages", key: "w" },
	{ href: "/usage", label: "Usage", key: "u" },
	{ href: "/install", label: "Install", key: "i" },
	{ href: "/connections", label: "Connections", key: "h" },
	{ href: "/people", label: "People", key: "p" },
	{ href: "/replays", label: "Replays", key: "r" },
	{ href: "/cohorts", label: "Cohorts", key: "c" },
	{ href: "/approvals", label: "Approvals", key: "a" },
] as const;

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
			nav={[
				{ href: "/", label: "Overview", icon: ChartLineUpIcon, active: pathname === "/" },
				{ href: "/errors", label: "Errors", icon: BugIcon, active: under("/errors") },
				// Where the deployment keeps alerts (a library object): no entry elsewhere.
				...(data.features.library
					? [{ href: "/alerts", label: "Alerts", icon: BellIcon, active: under("/alerts") }]
					: []),
				{ href: "/funnels", label: "Funnels", icon: FunnelIcon, active: pathname === "/funnels" },
				{ href: "/trends", label: "Trends", icon: TrendUpIcon, active: pathname === "/trends" },
				{
					href: "/retention",
					label: "Retention",
					icon: ArrowsClockwiseIcon,
					active: pathname === "/retention",
				},
				{ href: "/paths", label: "Paths", icon: PathIcon, active: pathname === "/paths" },
				// A deployment from before the question has none to ask: no entry, rather than its refusal.
				...(data.features.attribution
					? [
							{
								href: "/attribution",
								label: "Attribution",
								icon: ShareNetworkIcon,
								active: pathname === "/attribution",
							},
						]
					: []),
				// Where the deployment keeps links (a library object): no entry elsewhere.
				...(data.features.links
					? [
							{
								href: "/links",
								label: "Links",
								icon: LinkSimpleIcon,
								active: pathname === "/links",
							},
						]
					: []),
				// Where the deployment keeps Search Console's connections (the ADS object): no entry elsewhere.
				...(data.features.search_console
					? [
							{
								href: "/search",
								label: "Search",
								icon: MagnifyingGlassIcon,
								active: pathname === "/search",
							},
						]
					: []),
				{ href: "/sql", label: "SQL", icon: DatabaseIcon, active: pathname === "/sql" },
				{ href: "/insights", label: "Insights", icon: BookmarksIcon, active: under("/insights") },
				{
					href: "/dashboards",
					label: "Dashboards",
					icon: SquaresFourIcon,
					active: under("/dashboards"),
				},
				{ href: "/flags", label: "Flags", icon: ToggleRightIcon, active: under("/flags") },
				{
					href: "/experiments",
					label: "Experiments",
					icon: FlaskIcon,
					active: under("/experiments"),
				},
				{
					href: "/forms",
					label: "Forms",
					icon: EnvelopeSimpleIcon,
					active: pathname === "/forms",
				},
				{ href: "/slots", label: "Slots", icon: PencilSimpleIcon, active: under("/slots") },
				{ href: "/pages", label: "Pages", icon: BrowserIcon, active: under("/pages") },
				{ href: "/usage", label: "Usage", icon: GaugeIcon, active: pathname === "/usage" },
				{ href: "/install", label: "Install", icon: PlugIcon, active: pathname === "/install" },
				...(data.features.search_console || data.features.ad_accounts
					? [
							{
								href: "/connections",
								label: "Connections",
								icon: PlugsConnectedIcon,
								active: pathname === "/connections",
							},
						]
					: []),
				{ href: "/people", label: "People", icon: UsersIcon, active: under("/people") },
				{ href: "/replays", label: "Replays", icon: PlayCircleIcon, active: under("/replays") },
				{ href: "/cohorts", label: "Cohorts", icon: UsersThreeIcon, active: under("/cohorts") },
				{
					href: "/approvals",
					label: "Approvals",
					icon: SealCheckIcon,
					active: under("/approvals"),
				},
			]}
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
				screens={SCREENS.filter(
					(screen) =>
						(screen.href !== "/attribution" || data.features.attribution) &&
						(screen.href !== "/alerts" || data.features.library) &&
						(screen.href !== "/links" || data.features.links) &&
						(screen.href !== "/search" || data.features.search_console) &&
						(screen.href !== "/connections" ||
							data.features.search_console ||
							data.features.ad_accounts),
				)}
				project={project.id}
				projects={projects.map((p) => ({ id: p.id, name: p.name ?? p.id }))}
				onProject={chooseProject}
			/>
		</AppFrame>
	);
}
