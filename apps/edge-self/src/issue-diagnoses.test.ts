// Alerts of the site's own code start a diagnosis each, once (API.md §5.22).

import { describe, expect, it } from "vitest";
import { startAlertDiagnoses, startAskedDiagnosis } from "./issue-diagnoses.ts";

/** A Workflow binding that keeps what it was asked, and refuses an id it made already. */
function workflow() {
	const made = new Map<string, unknown>();
	const create = async (options?: { id?: string; params?: unknown }) => {
		const id = options?.id ?? crypto.randomUUID();
		if (made.has(id)) throw new Error(`instance.already_exists: ${id}`);
		made.set(id, options?.params);
		return { id } as WorkflowInstance;
	};
	return {
		made,
		binding: {
			create,
			createBatch: async (batch: Array<{ id?: string; params?: unknown }>) => {
				if (batch.some((one) => one.id && made.has(one.id))) {
					throw new Error("instance.already_exists");
				}
				return Promise.all(batch.map(create));
			},
			get: async () => {
				throw new Error("not here");
			},
		} as unknown as Workflow,
	};
}

const alert = (uuid: string, firstParty: boolean) => ({
	uuid,
	properties: {
		issue_id: `issue-${uuid}`,
		first_party: firstParty,
		exception_props: { $lib: "web" },
	},
});

describe("diagnoses started by alerts", () => {
	it("starts one for each alert of the site's own code, named by the alert, and none twice", async () => {
		const { made, binding } = workflow();
		await startAlertDiagnoses(binding, "default", [alert("a", true), alert("b", false)]);
		expect([...made.keys()]).toEqual(["alert-a"]);
		expect(made.get("alert-a")).toMatchObject({
			project: "default",
			issue_id: "issue-a",
			by: "incident",
			alert: { first_party: true },
		});
		// The shard's late send of the same alert, with a new one beside it.
		await startAlertDiagnoses(binding, "default", [alert("a", true), alert("c", true)]);
		expect([...made.keys()]).toEqual(["alert-a", "alert-c"]);
	});

	it("keeps each alert's exception for its issue, the site's own code's or not", async () => {
		const { binding } = workflow();
		const kept: Record<string, unknown>[][] = [];
		await startAlertDiagnoses(binding, "default", [alert("a", true), alert("b", false)], {
			keepAlertExceptions: async (alerts) => {
				kept.push([...alerts]);
			},
		});
		expect(kept).toEqual([[alert("a", true).properties, alert("b", false).properties]]);
		// Not kept is no reason to start none.
		const { made, binding: other } = workflow();
		await startAlertDiagnoses(other, "default", [alert("d", true)], {
			keepAlertExceptions: async () => {
				throw new Error("the object is away");
			},
		});
		expect([...made.keys()]).toEqual(["alert-d"]);
	});

	it("starts a person's ask as one already claimed", async () => {
		const { made, binding } = workflow();
		await startAskedDiagnosis(binding, "default", "issue-x");
		expect([...made.values()]).toEqual([
			{ project: "default", issue_id: "issue-x", by: "person", again: true, claimed: true },
		]);
	});
});
