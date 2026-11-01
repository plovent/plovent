// Test-only entrypoint: exists so the Workers test pool has a Worker to host
// PersonDO. The real entrypoints are in apps/edge-self and apps/edge-hosted.
import type { IngestionWarning } from "@plovent/schema";
import { type IngestionWarningSink, PersonDO } from "../src/do.ts";
import { ErasureDO, type Wipeable } from "../src/queue.ts";

export { PersonDO };
export { ErasureDO };

/**
 * A person's object given somewhere for its ingestion warnings, as a
 * deployment gives one: here a list on the object, which tests read. A
 * project named `failing…` stands for a store that refuses them.
 */
export class WarnedPersonDO extends PersonDO {
	readonly received: Array<{ project: string; warnings: IngestionWarning[] }> = [];

	protected override warnings(): IngestionWarningSink {
		return {
			record: async (project, warnings) => {
				if (project.startsWith("failing")) throw new Error("the warnings' store is down");
				this.received.push({ project, warnings });
			},
		};
	}
}

/**
 * The erasure queue with its alarm's wipes counted, each alarm's apart, and
 * stood in for: a person's objects are only counted, as sixty thousand made
 * for real would be as many databases. `failing` ids' wipes fail.
 */
export class CountedErasureDO extends ErasureDO {
	/** Each alarm's wipes, the calls it made, in the order the alarms ran. */
	readonly alarms: number[] = [];
	/** How many times each object was wiped. */
	readonly wipes = new Map<string, number>();
	readonly failing = new Set<string>();
	private calls = 0;

	override async alarm(): Promise<void> {
		this.calls = 0;
		await super.alarm();
		this.alarms.push(this.calls);
	}

	protected override objectOf(_projectId: string, personId: string): Wipeable {
		return {
			erase: async () => {
				this.calls++;
				if (this.failing.has(personId)) throw new Error("the object is overloaded");
				this.wipes.set(personId, (this.wipes.get(personId) ?? 0) + 1);
			},
		};
	}
}

export default {
	fetch(): Response {
		return new Response("Plovent person test worker", { status: 200 });
	},
};
