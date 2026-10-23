import { createFileRoute, Outlet, useMatch } from "@tanstack/react-router";

import { AccountScreen } from "../../features/start/components/screens.tsx";
import { loadAccount } from "../../features/start/server.ts";

/** One account, and the screen it leads to (journey.ts). */
export const Route = createFileRoute("/start/$account")({
	codeSplitGroupings: [["loader"], ["component"]],
	validateSearch: (
		search: Record<string, unknown>,
	): { error?: string; needs?: "workers-paid"; name?: string; location?: string } => ({
		...(typeof search.error === "string" ? { error: search.error } : {}),
		...(search.needs === "workers-paid" ? { needs: "workers-paid" as const } : {}),
		// The install form as it was left, back from Cloudflare's consent.
		...(typeof search.name === "string" ? { name: search.name } : {}),
		...(typeof search.location === "string" ? { location: search.location } : {}),
	}),
	loader: ({ params }) => loadAccount({ data: params.account }),
	head: ({ loaderData }) => ({
		meta: [{ title: `${loaderData?.account.name ?? "Account"} · Plovent` }],
	}),
	component: Account,
});

function Account() {
	const { person, account, branch, origin, near } = Route.useLoaderData();
	const { error, needs, name, location } = Route.useSearch();
	const installing = useMatch({ from: "/start/$account/install/$install", shouldThrow: false });
	return installing ? (
		<Outlet />
	) : (
		<AccountScreen
			person={person}
			account={account}
			branch={branch}
			origin={origin}
			error={error}
			needsWorkersPaid={needs === "workers-paid"}
			left={{ name, location }}
			near={near}
		/>
	);
}
