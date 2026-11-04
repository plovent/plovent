import { createFileRoute } from "@tanstack/react-router";

import { AccountScreen } from "../../features/start/components/screens.tsx";
import { loadAccount } from "../../features/start/server.ts";

/** One account, and the screen it leads to (journey.ts). */
export const Route = createFileRoute("/start/$account")({
	codeSplitGroupings: [["loader"], ["component"]],
	validateSearch: (
		search: Record<string, unknown>,
	): {
		error?: string;
		needs?: "workers-paid";
		name?: string;
		location?: string;
		taken?: string;
		served?: string;
		at?: string;
	} => ({
		...(typeof search.error === "string" ? { error: search.error } : {}),
		...(search.needs === "workers-paid" ? { needs: "workers-paid" as const } : {}),
		// The install form as it was left, back from Cloudflare's consent.
		...(typeof search.name === "string" ? { name: search.name } : {}),
		...(typeof search.location === "string" ? { location: search.location } : {}),
		// What held the names the install would give, as kinds the form has words for.
		...(typeof search.taken === "string" ? { taken: search.taken } : {}),
		// A deployment's capture just served from a domain, and where.
		...(typeof search.served === "string" ? { served: search.served } : {}),
		...(typeof search.at === "string" && /^https:\/\/[a-z0-9.-]+\/[a-z0-9_-]+$/u.test(search.at)
			? { at: search.at }
			: {}),
	}),
	loader: ({ params }) => loadAccount({ data: params.account }),
	head: ({ loaderData }) => ({
		meta: [{ title: `${loaderData?.account.name ?? "Account"} · Plovent` }],
	}),
	component: Account,
});

function Account() {
	const { person, account, branch, origin, near, unfinished, traffic } = Route.useLoaderData();
	const { error, needs, name, location, taken, served, at } = Route.useSearch();
	return (
		<AccountScreen
			person={person}
			account={account}
			branch={branch}
			origin={origin}
			error={error}
			needsWorkersPaid={needs === "workers-paid"}
			left={{ name, location, taken }}
			near={near}
			unfinished={unfinished}
			traffic={traffic}
			served={served && at ? { name: served, at } : undefined}
		/>
	);
}
