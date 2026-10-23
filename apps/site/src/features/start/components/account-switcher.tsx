/**
 * The account menu (components/account-menu.tsx) for the account route's
 * screens, from the route's own data, so any screen under it can show it.
 */

import { getRouteApi } from "@tanstack/react-router";

import { AccountMenu } from "../../../components/account-menu.tsx";

const route = getRouteApi("/start/$account");

export function AccountSwitcher() {
	const { account, accounts } = route.useLoaderData();
	return <AccountMenu account={account} accounts={accounts} />;
}
