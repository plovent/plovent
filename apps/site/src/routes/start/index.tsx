import { createFileRoute, redirect } from "@tanstack/react-router";

import { AccountsScreen, SignInScreen } from "../../features/start/components/screens.tsx";
import { loadStart } from "../../features/start/server.ts";

/** Sign in, then choose an account; one account goes straight on. */
export const Route = createFileRoute("/start/")({
	codeSplitGroupings: [["loader"], ["component"]],
	validateSearch: (search: Record<string, unknown>): { error?: string } =>
		typeof search.error === "string" ? { error: search.error } : {},
	loader: async () => {
		const data = await loadStart();
		const [only, ...others] = data.signedIn ? data.accounts : [];
		if (only && others.length === 0)
			throw redirect({ to: "/start/$account", params: { account: only.id } });
		return data;
	},
	head: () => ({ meta: [{ title: "Get started · Plovent" }] }),
	component: Start,
});

function Start() {
	const data = Route.useLoaderData();
	const { error } = Route.useSearch();
	return data.signedIn ? (
		<AccountsScreen person={data.person} accounts={data.accounts} />
	) : (
		<SignInScreen available={data.available} error={error} />
	);
}
