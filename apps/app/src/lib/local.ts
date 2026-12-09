/**
 * Local development, as a project's questions count it: left out by
 * default, as test traffic (API.md §5.16), so a site tried on `localhost`
 * shows no visitors. The pages say so where that is all there is, and the
 * Install page's switch counts it or leaves it out again.
 */

import { isLocalDevelopmentFilter, LOCAL_DEVELOPMENT_FILTER } from "@plovent/api/test-accounts";

import type { Question, TestAccountsChange } from "./api.ts";

/** The settings that say it, as read or as a change would send them. */
interface TestAccounts {
	test_account_filters?: readonly unknown[];
	test_account_filters_default_checked?: boolean;
}

/** Whether the project's questions leave local development out, as they do until told otherwise. */
export const leavesOutLocal = (settings: TestAccounts): boolean =>
	settings.test_account_filters_default_checked !== false &&
	(settings.test_account_filters ?? []).some(isLocalDevelopmentFilter);

/**
 * The change that counts local development, or leaves it out again: the
 * local filter taken out of the project's test account filters or put back,
 * its others kept. Left out, the default is on again too, where it was off,
 * or the filter would leave nothing out.
 */
export function countLocal(settings: TestAccounts, count: boolean): TestAccountsChange {
	const others = (settings.test_account_filters ?? []).filter(
		(filter) => !isLocalDevelopmentFilter(filter),
	) as NonNullable<TestAccountsChange["test_account_filters"]>;
	if (count) return { test_account_filters: others };
	return {
		test_account_filters: [...others, { ...LOCAL_DEVELOPMENT_FILTER }],
		...(settings.test_account_filters_default_checked === false
			? { test_account_filters_default_checked: true }
			: {}),
	};
}

/** The days the notice looks back over. */
export const LOCAL_DAYS = 7;

/**
 * Every event of the last week, local development's and the rest, whatever
 * the project leaves out: the first series is local development's hosts,
 * the second every other event (one without a host among them, as the
 * filter keeps it).
 */
export const localTraffic: Question<"trend"> = {
	kind: "trend",
	series: [
		{
			event: null,
			math: "total",
			filters: [
				{
					type: "event",
					key: LOCAL_DEVELOPMENT_FILTER.key,
					operator: "regex",
					value: LOCAL_DEVELOPMENT_FILTER.value,
				},
			],
		},
		{ event: null, math: "total", filters: [{ ...LOCAL_DEVELOPMENT_FILTER }] },
	],
	interval: "day",
	window: { from: `-${LOCAL_DAYS}d` },
	filter_test_accounts: false,
};

/** What the notice says, if anything: local development alone and left out, or counted beside a live site's. */
export function localNotice(
	leftOut: boolean,
	local: number,
	others: number,
): "only-local" | "counted" | null {
	if (local === 0) return null;
	if (leftOut && others === 0) return "only-local";
	if (!leftOut && others > 0) return "counted";
	return null;
}
