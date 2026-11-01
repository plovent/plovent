/**
 * The group layer: where a `$groupidentify` goes.
 *
 * One cell per group, in its project's pools (do.ts), reached by the group's
 * id, and no cache in front of it. A person is looked up for every event,
 * which is why that layer has three tiers of cache; a group is only ever
 * *written* here, and only by `$groupidentify`, which is rare — a company is
 * identified when something about it changes, not when someone from it
 * clicks.
 */

import type { GroupResolver } from "@plovent/ingest";
import type { Properties } from "@plovent/schema";
import { groupIdFor } from "./pool.ts";

/** One group's cell, as the layer calls it. */
export interface GroupObject {
	identify(
		projectId: string,
		groupType: string,
		groupKey: string,
		setJson: string,
		timestamp: number,
	): Promise<boolean>;
}

/** The cell named by a group id, in its project's pools: `groupCell` over a namespace. */
export type GroupObjects = (projectId: string, groupId: string) => GroupObject;

export interface GroupLayerOptions {
	objects: GroupObjects;
}

export class GroupLayer implements GroupResolver {
	/** Cells reached, as `PersonResolver.touches` counts them. */
	touches = 0;
	private readonly objects: GroupObjects;

	constructor(options: GroupLayerOptions) {
		this.objects = options.objects;
	}

	async identify(
		projectId: string,
		groupType: string,
		groupKey: string,
		set: Properties,
		timestamp: number,
	): Promise<void> {
		this.touches++;
		const cell = this.objects(projectId, await groupIdFor(groupType, groupKey));
		await cell.identify(projectId, groupType, groupKey, JSON.stringify(set), timestamp);
	}
}
