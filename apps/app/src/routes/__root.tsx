import { Banner } from "@cloudflare/kumo/components/banner";
import { ChartLineUpIcon, PlugIcon, WarningIcon } from "@phosphor-icons/react";
import type { QueryClient } from "@tanstack/react-query";
import { useQuery, useSuspenseQuery } from "@tanstack/react-query";
import {
	createRootRouteWithContext,
	Outlet,
	useLocation,
	useNavigate,
} from "@tanstack/react-router";

import { AppFrame } from "../components/shell.tsx";
import { Failed } from "../components/states.tsx";
import { ACCOUNT, DEPLOYMENT } from "../lib/api.ts";
import { discovery, waysIn } from "../lib/queries.ts";
import { Search, useProject } from "../lib/search.ts";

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
	const projects = data.projects ?? [{ id: project.id, name: project.name ?? project.id }];
	return (
		<AppFrame
			deployment={new URL(DEPLOYMENT).host}
			projects={projects.map((p) => ({ id: p.id, name: p.name ?? p.id }))}
			project={project.id}
			onProjectChange={(id) => {
				void navigate({ to: ".", search: (previous) => ({ ...previous, project: id }) });
			}}
			nav={[
				{ href: "/", label: "Overview", icon: ChartLineUpIcon, active: pathname === "/" },
				{ href: "/install", label: "Install", icon: PlugIcon, active: pathname === "/install" },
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
				) : null
			}
		>
			<Outlet />
		</AppFrame>
	);
}
