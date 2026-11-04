import { createFileRoute } from "@tanstack/react-router";

import { InstallScreen } from "../../../../features/start/components/screens.tsx";
import { loadInstall } from "../../../../features/start/server.ts";

/**
 * An install's progress, asked for again every second until it ends. Not
 * within the account's route, whose loader asks Cloudflare with the sign-in
 * an install lets go of when it stops.
 */
export const Route = createFileRoute("/start/$account_/install/$install")({
	codeSplitGroupings: [["loader"], ["component"]],
	validateSearch: (search: Record<string, unknown>): { error?: string } =>
		typeof search.error === "string" ? { error: search.error } : {},
	loader: ({ params }) =>
		loadInstall({ data: { accountId: params.account, installId: params.install } }),
	head: ({ loaderData }) => ({
		meta: [
			{
				title: `${
					loaderData?.install.removal
						? "Removing"
						: loaderData?.install.update
							? "Updating"
							: "Installing"
				} ${loaderData?.install.name ?? "Plovent"} · Plovent`,
			},
		],
	}),
	component: Installing,
});

function Installing() {
	const { install, person } = Route.useLoaderData();
	const { error } = Route.useSearch();
	return <InstallScreen person={person} install={install} error={error} />;
}
