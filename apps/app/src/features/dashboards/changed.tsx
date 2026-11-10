/**
 * A dashboard's changes, as one: each kept under one mutation key, so the
 * page says what the last one answered where it changed nothing (waiting
 * for approval, or why not), and each read afresh after.
 */

import { Banner } from "@cloudflare/kumo/components/banner";
import { useMutationState, useQueryClient } from "@tanstack/react-query";

import { isApprovalAsked } from "../../lib/api.ts";
import { useProject } from "../../lib/search.ts";
import { Approval } from "../errors/issue-actions.tsx";

/** The key a dashboard's changes are kept under. */
export const changeKey = (project: string, id: number) => ["dashboard-tiles", project, id];

/** The dashboards and the insights read afresh: a tile, a filter or a name changed. */
export function useRefresh() {
	const project = useProject();
	const queryClient = useQueryClient();
	return () =>
		Promise.all([
			queryClient.invalidateQueries({ queryKey: ["dashboards", project.id] }),
			queryClient.invalidateQueries({ queryKey: ["insights", project.id] }),
		]);
}

/** What the last change answered, where it changed nothing: waiting for approval, or why not. */
export function Changed({ dashboard }: { dashboard: number }) {
	const project = useProject();
	const state = useMutationState({
		filters: { mutationKey: changeKey(project.id, dashboard) },
		select: (mutation) => mutation.state,
	}).at(-1);
	if (!state) return null;
	if (state.status === "success" && isApprovalAsked(state.data)) {
		return <Approval asked={state.data} />;
	}
	if (state.status === "error" && state.error) {
		return <Banner variant="error" title="Not changed" description={state.error.message} />;
	}
	return null;
}
