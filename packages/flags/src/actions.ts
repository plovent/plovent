/**
 * PostHog's actions (`products/actions/backend/models/action.py` at
 * 6e7cc9f): a named set of steps, kept with the project's flags and cohorts.
 * Questions read them (`@plovent/query`'s `actions.ts`); flags do not, so a
 * change to one leaves the flags' revision alone.
 */

import type { ActionStep, FilterNode } from "@plovent/query";
import type { NamedAction } from "./types.ts";

export type ActionMatching = "contains" | "regex" | "exact";

/** A step as sent and kept: PostHog's `ActionStepJSON`. */
export interface ActionStepFields {
	event?: string | null;
	url?: string | null;
	url_matching?: ActionMatching | null;
	tag_name?: string | null;
	text?: string | null;
	text_matching?: ActionMatching | null;
	href?: string | null;
	href_matching?: ActionMatching | null;
	selector?: string | null;
	/** PostHog's property filters, as sent: the API checked them. */
	properties?: unknown[] | null;
}

/** What an action is made from, or changed by. */
export interface ActionFields {
	name?: string;
	description?: string;
	steps?: ActionStepFields[];
	/** Its tags, as PostHog's `tagify` leaves them: trimmed, lower case, each once. */
	tags?: string[];
	/** Pinned, from now unless it is already; or not. */
	pinned?: boolean;
}

export interface StoredAction {
	id: number;
	name: string;
	description: string;
	steps: ActionStepFields[];
	tags: string[];
	/** When it was pinned, or null. */
	pinned_at: number | null;
	deleted: boolean;
	version: number;
	created_at: number;
	updated_at: number;
	created_by: string;
}

/**
 * An action a cohort's condition names, as a filter on any event: each
 * step's property filters read by `read`, as the asker reads a filter.
 */
export function actionLeaf(
	action: NamedAction,
	read: (filter: Record<string, unknown>, attr: string) => FilterNode,
	attr: string,
): FilterNode {
	return {
		type: "action",
		action: {
			id: action.id,
			steps: action.steps.map((step): ActionStep => {
				const { properties, ...rest } = step;
				const nodes = (properties ?? []).map((filter) =>
					read(filter as Record<string, unknown>, attr),
				);
				return {
					...rest,
					...(nodes.length > 0
						? { properties: nodes.length === 1 ? (nodes[0] as FilterNode) : { all: nodes } }
						: {}),
				};
			}),
		},
	};
}
