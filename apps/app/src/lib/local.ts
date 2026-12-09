/**
 * Local development, as a project's questions count it: left out by
 * default, as test traffic (API.md §5.16), so a site tried on `localhost`
 * shows no visitors. The pages say so where that is all there is, and offer
 * to show it in this tab alone, which changes no one else's counts; the
 * Install page's switch counts it for the whole project, or leaves it out
 * again.
 */

import {
	isLocalDevelopmentFilter,
	LOCAL_DEVELOPMENT_FILTER,
	TEST_FILTERED_KIND_NAMES,
} from "@plovent/api/test-accounts";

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

const SHOWN = "plovent.local-development-shown";
const TEST_FILTERED = new Set(TEST_FILTERED_KIND_NAMES);

/** The projects whose local development this tab shows: kept for the tab, as sessionStorage is. */
let shown: ReadonlySet<string> = readShown();
const listeners = new Set<() => void>();

function readShown(): ReadonlySet<string> {
	try {
		const kept: unknown = JSON.parse(sessionStorage.getItem(SHOWN) ?? "[]");
		return new Set(
			Array.isArray(kept) ? kept.filter((one): one is string => typeof one === "string") : [],
		);
	} catch {
		return new Set();
	}
}

/** Whether this tab shows the project's local development. */
export const localShown = (project: string): boolean => shown.has(project);

/** Local development shown in this tab, or not; the answers on screen are asked again by the caller. */
export function showLocal(project: string, on: boolean): void {
	const next = new Set(shown);
	if (on) next.add(project);
	else next.delete(project);
	shown = next;
	try {
		sessionStorage.setItem(SHOWN, JSON.stringify([...next]));
	} catch {
		// Storage refused: shown until the page is loaded again.
	}
	for (const listener of listeners) listener();
}

/** For useSyncExternalStore: told whenever a tab's choice changes. */
export function onLocalShown(listener: () => void): () => void {
	listeners.add(listener);
	return () => listeners.delete(listener);
}

/**
 * A question as this tab asks it: with local development, where the tab
 * shows it, its kind takes `filter_test_accounts` and the question says
 * nothing of it, as the project's default would otherwise leave it out.
 * One that says, a saved dashboard's filter, keeps its word.
 */
export function asShown<Q extends { kind: string }>(project: string, question: Q): Q {
	if (!localShown(project) || !TEST_FILTERED.has(question.kind)) return question;
	if ((question as { filter_test_accounts?: unknown }).filter_test_accounts !== undefined) {
		return question;
	}
	return { ...question, filter_test_accounts: false };
}
