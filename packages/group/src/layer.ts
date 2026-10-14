/**
 * The group layer: where a `$groupidentify` goes.
 *
 * One object per group, reached by name, and no cache in front of it. A person
 * is looked up for every event, which is why that layer has three tiers of
 * cache; a group is only ever *written*, and only by `$groupidentify`, which
 * is rare — a company is identified when something about it changes, not when
 * someone from it clicks.
 */

import type { GroupResolver } from "@plovent/ingest";
import type { Properties } from "@plovent/schema";
import { groupNameFor } from "./do.ts";

/** One group's object, as the layer calls it. */
export interface GroupObject {
	identify(
		projectId: string,
		groupType: string,
		groupKey: string,
		setJson: string,
		timestamp: number,
	): Promise<boolean>;
}

export interface GroupLayerOptions {
	objects: (name: string) => GroupObject;
}

export class GroupLayer implements GroupResolver {
	/** Objects reached, as `PersonResolver.touches` counts them. */
	touches = 0;
	private readonly objects: (name: string) => GroupObject;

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
		const object = this.objects(groupNameFor(projectId, groupType, groupKey));
		await object.identify(projectId, groupType, groupKey, JSON.stringify(set), timestamp);
	}
}
