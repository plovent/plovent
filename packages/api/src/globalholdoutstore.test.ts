// The global holdout kept in the project's settings and read into every
// copy of its flags (API.md §5.55), held to one set of cases twice: the
// project's FlagsDO, on Durable Object SQLite in workerd, and the in-memory
// store the API's own tests stand on. Its held people are shown every
// experiment's control by `/flags` and by a site's own feed alike; a ship in
// its round stays held, and is watched against it in its soak; a round
// started after the ship releases it.

import { env } from "cloudflare:workers";
import {
	type ActivityNote,
	answerFrom,
	answerLocally,
	changedHoldout,
	definitionsOf,
	type FlagStore,
	type FlagsAsk,
	forgetDefinitions,
	GLOBAL_HOLDOUT_SETTING,
	globalHoldoutSettingsOf,
	holdoutCohort,
	type Lifecycle,
	localFeed,
	MemoryFlagStore,
	objectFlagStore,
	readLocalFeed,
} from "@plovent/flags";
import { describe, expect, it } from "vitest";

let projects = 0;

const stores: [string, () => FlagStore][] = [
	["FlagsDO", () => objectFlagStore(env.FLAGS, `holdout${++projects}x${Math.random()}`)],
	["MemoryFlagStore", () => new MemoryFlagStore()],
];

const MINUTE = 60_000;
const DAY = 86_400_000;

const askOf = (distinctId: string): FlagsAsk => ({
	token: null,
	distinctId,
	personProperties: {},
	groups: {},
	groupProperties: {},
	disableFlags: false,
	geoipDisable: true,
});

const PERSON: ActivityNote = {
	principal: { id: "tok_a", label: "a person" },
	template: "editor",
	limited: false,
	via: "api",
};

const port = { person: async () => null, group: async () => null, timezone: "UTC", geoip: {} };

describe.each(stores)("%s", (_name, open) => {
	it("holds its people out of every experiment in /flags and a site's feed alike, through a ship, until a round after it", async () => {
		// Stores list by the wall clock: the round runs from a day ago.
		const start = Date.now() - DAY;
		const store = open();
		const made = await store.experiments({
			op: "create",
			fields: {
				name: "Pricing",
				feature_flag_key: "pricing",
				variants: [
					{ key: "control", rollout_percentage: 50 },
					{ key: "test", rollout_percentage: 50 },
				],
			},
			by: "tok_a",
			now: start,
			note: PERSON,
		});
		if (!("read" in made)) throw new Error(JSON.stringify(made));
		const id = made.read.experiment.id;
		const life = (change: Lifecycle, at: number) =>
			store.experiments({ op: "lifecycle", id, change, now: at, note: PERSON });
		await life({ action: "launch" }, start + MINUTE);
		const holdout = changedHoldout(null, { size: 10 }, start, "seed", "tok_a");
		await store.changeProjectSettings({ [GLOBAL_HOLDOUT_SETTING]: holdout }, start);
		expect(
			globalHoldoutSettingsOf((await store.projectSettings())[GLOBAL_HOLDOUT_SETTING]),
		).toEqual(holdout);

		const read = async (project: string, at: number) => {
			await forgetDefinitions(project);
			const listed = await definitionsOf(store, project, at);
			const feed = readLocalFeed(
				JSON.parse(
					JSON.stringify(
						localFeed(listed, {
							id: "p",
							timezone: "UTC",
							weekStart: "monday",
							consent: { required: false, unknown_country: false },
						}),
					),
				),
			);
			if (!feed) throw new Error("feed unread");
			const outcomes = [];
			for (let i = 0; i < 150; i++) {
				const ask = askOf(`visitor-${i}`);
				const served = (await answerFrom(ask, null, listed, port, at)).flags.get("pricing");
				const local = (await answerLocally(feed, ask, null, {}, at)).flags.get("pricing");
				expect(local?.outcome).toEqual(served?.outcome);
				outcomes.push({ id: ask.distinctId, outcome: served?.outcome });
			}
			return { listed, outcomes };
		};

		const project = `holdout-${Math.random()}`;
		const running = await read(project, Date.now());
		expect(running.listed.globalHoldout).toMatchObject({ round: 1, salt: "seed:1", size: 10 });
		let held = 0;
		for (const { id: visitor, outcome } of running.outcomes) {
			if (holdoutCohort({ salt: "seed:1", size: 10 }, visitor) === "holdout") {
				held++;
				expect(outcome).toMatchObject({
					reason: "global_holdout",
					variant_key: "control",
					round: 1,
				});
			} else expect(outcome?.reason).toBe("experiment_split");
		}
		expect(held).toBeGreaterThan(5);

		// Shipped in the round: everyone else is shown the winner, held people still the control.
		const shipped = await life(
			{ action: "ship_variant", variant_key: "test", release_to_everyone: true },
			start + 2 * MINUTE,
		);
		if (!shipped || !("read" in shipped)) throw new Error(JSON.stringify(shipped));
		const after = await read(project, Date.now());
		for (const { id: visitor, outcome } of after.outcomes) {
			const value = outcome && "value" in outcome ? outcome.value : null;
			expect(value).toBe(
				holdoutCohort({ salt: "seed:1", size: 10 }, visitor) === "holdout" ? "control" : "test",
			);
		}
		// Its soak is watched against the round, with no alert named.
		const status = await store.guardrails?.({
			op: "status",
			scope: "Experiment",
			item_id: String(id),
		});
		expect(status?.watch).toMatchObject({ phase: "soak", status: "watching" });

		// A round started after the ship releases it: everyone is shown the winner.
		const next = changedHoldout(holdout, { rotate: true }, Date.now() - MINUTE, "seed-2", "tok_a");
		await store.changeProjectSettings({ [GLOBAL_HOLDOUT_SETTING]: next }, Date.now());
		const released = await read(project, Date.now());
		expect(released.listed.globalHoldout).toMatchObject({ round: 2, released: [id] });
		for (const { outcome } of released.outcomes) {
			expect(outcome && "value" in outcome ? outcome.value : null).toBe("test");
		}
	});
});
