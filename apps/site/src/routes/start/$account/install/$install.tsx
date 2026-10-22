import { createFileRoute } from "@tanstack/react-router";

import { InstallScreen } from "../../../../features/start/components/screens.tsx";
import { loadInstall } from "../../../../features/start/server.ts";
import { Route as AccountRoute } from "../../$account.tsx";

/** An install's progress, asked for again every second until it ends. */
export const Route = createFileRoute("/start/$account/install/$install")({
	codeSplitGroupings: [["loader"], ["component"]],
	validateSearch: (search: Record<string, unknown>): { error?: string } =>
		typeof search.error === "string" ? { error: search.error } : {},
	loader: ({ params }) =>
		loadInstall({ data: { accountId: params.account, installId: params.install } }),
	head: ({ loaderData }) => ({
		meta: [{ title: `Installing ${loaderData?.name ?? "plovent"} · plovent` }],
	}),
	component: Installing,
});

function Installing() {
	const install = Route.useLoaderData();
	const { person } = AccountRoute.useLoaderData();
	const { error } = Route.useSearch();
	return <InstallScreen person={person} install={install} error={error} />;
}
