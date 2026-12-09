/**
 * Local development, said where it changes what the pages show: a notice
 * above every page while the project's only events are a site tried on
 * `localhost` and left out as test traffic, so its pages are empty for want
 * of nothing it can see, offering to show them in this tab alone, and
 * saying so while it does; and while the project counts local development
 * beside a live site's visitors, which it would inflate, offering to leave
 * it out as the Install page's switch does. Either hides for this browser.
 */

import { Banner } from "@cloudflare/kumo/components/banner";
import { InfoIcon } from "@phosphor-icons/react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { type ReactNode, useState, useSyncExternalStore } from "react";

import { changeTestAccounts, mayChange, type Settings } from "../lib/api.ts";
import { formatCount } from "../lib/format.ts";
import {
	countLocal,
	LOCAL_DAYS,
	leavesOutLocal,
	localNotice,
	localShown,
	onLocalShown,
	showLocal,
} from "../lib/local.ts";
import { localEvents, settings } from "../lib/queries.ts";

const HIDDEN = "plovent.local-development-hidden";

/** The hosts local development is, as the notice and the switch name them. */
export const LOCAL_HOSTS = "localhost, *.localhost, *.test, 127.0.0.1 or ::1";

/** Local development counted or left out, and every answer asked again with it. */
export function useCountLocal(project: string) {
	const queryClient = useQueryClient();
	return useMutation({
		mutationKey: ["count-local", project],
		mutationFn: ({ known, count }: { known: Settings; count: boolean }) =>
			changeTestAccounts(project, countLocal(known, count)),
		onSuccess: async (changed) => {
			queryClient.setQueryData(settings(project).queryKey, changed);
			await queryClient.invalidateQueries({ queryKey: ["answer", project] });
		},
	});
}

/** Whether this tab shows the project's local development, kept in step with the choice. */
export function useLocalShown(project: string): boolean {
	return useSyncExternalStore(onLocalShown, () => localShown(project));
}

/** The notice for a project, or null: the shell shows it above the page. */
export function useLocalNotice(project: string): ReactNode {
	const queryClient = useQueryClient();
	const known = useQuery({ ...settings(project), retry: false, throwOnError: false });
	const events = useQuery({
		...localEvents(project),
		enabled: known.data !== undefined,
		throwOnError: false,
	});
	const shownHere = useLocalShown(project);
	const [hidden, setHidden] = useState(() => readHidden());
	const counting = useCountLocal(project);

	// Shown here, or not, and every answer on screen asked again as this tab now asks it.
	const show = (on: boolean) => {
		showLocal(project, on);
		void queryClient.invalidateQueries({ queryKey: ["answer", project] });
	};
	if (shownHere) {
		return (
			<Banner
				icon={<InfoIcon weight="fill" />}
				title="Local development shown in this tab"
				description={`Counts here include events from ${LOCAL_HOSTS}. Nobody else's do: the project still leaves them out.`}
				action={<Banner.Action onClick={() => show(false)}>Stop showing</Banner.Action>}
			/>
		);
	}

	if (!known.data || !events.data) return null;
	const kind = localNotice(leavesOutLocal(known.data), events.data.local, events.data.others);
	if (kind === null || hidden.includes(`${project} ${kind}`)) return null;
	const hide = () => {
		const next = [...hidden, `${project} ${kind}`];
		setHidden(next);
		try {
			localStorage.setItem(HIDDEN, JSON.stringify(next));
		} catch {
			// Storage refused: hidden until the page is loaded again.
		}
	};
	const local = formatCount(events.data.local);
	const hideAction = <Banner.Action onClick={hide}>Hide</Banner.Action>;

	if (kind === "only-local") {
		return (
			<Banner
				icon={<InfoIcon weight="fill" />}
				title="Only local development so far"
				description={`${local} events in the last ${LOCAL_DAYS} days came from ${LOCAL_HOSTS}, which every count leaves out as test traffic. Show them in this tab, or count them for the whole project on the Install page.`}
				action={
					<>
						<Banner.Action onClick={() => show(true)}>Show them here</Banner.Action>
						{hideAction}
					</>
				}
			/>
		);
	}
	return (
		<Banner
			variant={counting.isError ? "error" : "default"}
			icon={<InfoIcon weight="fill" />}
			title={counting.isError ? "Not changed" : "Local development is counted"}
			description={
				counting.isError
					? counting.error.message
					: `${local} events in the last ${LOCAL_DAYS} days came from ${LOCAL_HOSTS}, and the project counts them beside your site's ${formatCount(events.data.others)}.`
			}
			action={
				<>
					{mayChange("project:write") && (
						<Banner.Action
							disabled={counting.isPending}
							onClick={() => counting.mutate({ known: known.data, count: false })}
						>
							Leave it out
						</Banner.Action>
					)}
					{hideAction}
				</>
			}
		/>
	);
}

function readHidden(): string[] {
	try {
		const kept: unknown = JSON.parse(localStorage.getItem(HIDDEN) ?? "[]");
		return Array.isArray(kept) ? kept.filter((one): one is string => typeof one === "string") : [];
	} catch {
		return [];
	}
}
