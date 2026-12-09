/**
 * Local development, said where it changes what the pages show: a notice
 * above every page while the project's only events are a site tried on
 * `localhost` and left out as test traffic, so its pages are empty for want
 * of nothing it can see; and while local development is counted beside a
 * live site's visitors, which it would inflate. Each offers the change, as
 * the Install page's switch makes it, and hides for this browser.
 */

import { Banner } from "@cloudflare/kumo/components/banner";
import { InfoIcon } from "@phosphor-icons/react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { type ReactNode, useState } from "react";

import { changeTestAccounts, mayChange, type Settings } from "../lib/api.ts";
import { formatCount } from "../lib/format.ts";
import { countLocal, LOCAL_DAYS, leavesOutLocal, localNotice } from "../lib/local.ts";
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

/** The notice for a project, or null: the shell shows it above the page. */
export function useLocalNotice(project: string): ReactNode {
	const known = useQuery({ ...settings(project), retry: false, throwOnError: false });
	const events = useQuery({
		...localEvents(project),
		enabled: known.data !== undefined,
		throwOnError: false,
	});
	const [hidden, setHidden] = useState(() => readHidden());
	const counting = useCountLocal(project);
	if (!known.data || !events.data) return null;
	const leftOut = leavesOutLocal(known.data);
	const kind = localNotice(leftOut, events.data.local, events.data.others);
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
	const action = (
		<>
			{mayChange("project:write") && (
				<Banner.Action
					disabled={counting.isPending}
					onClick={() => counting.mutate({ known: known.data, count: kind === "only-local" })}
				>
					{kind === "only-local" ? "Count local development" : "Leave it out"}
				</Banner.Action>
			)}
			<Banner.Action onClick={hide}>Hide</Banner.Action>
		</>
	);
	return (
		<Banner
			variant={counting.isError ? "error" : "default"}
			icon={<InfoIcon weight="fill" />}
			title={
				counting.isError
					? "Not changed"
					: kind === "only-local"
						? "Only local development so far"
						: "Local development is counted"
			}
			description={
				counting.isError
					? counting.error.message
					: kind === "only-local"
						? `${local} events in the last ${LOCAL_DAYS} days came from ${LOCAL_HOSTS}, which every count leaves out as test traffic. Count them while you build, and leave them out again on the Install page before your site goes live.`
						: `${local} events in the last ${LOCAL_DAYS} days came from ${LOCAL_HOSTS}, and are counted beside your site's ${formatCount(events.data.others)}.`
			}
			action={action}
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
