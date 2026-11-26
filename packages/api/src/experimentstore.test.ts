// Saved experiments in the flags object (API.md §5.39), held to one set of
// cases twice: the project's FlagsDO, on Durable Object SQLite in workerd,
// and the in-memory store the API's own tests stand on. Then the object's
// own: web experiments kept before moved in, and its alarm starting points.

import { runInDurableObject } from "cloudflare:test";
import { env } from "cloudflare:workers";
import {
	type ExperimentRead,
	type ExperimentWritten,
	type FlagsDO,
	type FlagStore,
	MemoryFlagStore,
	objectFlagStore,
	type PointParams,
} from "@plovent/flags";
import { describe, expect, it } from "vitest";

let projects = 0;

const stores: [string, () => FlagStore][] = [
	["FlagsDO", () => objectFlagStore(env.FLAGS, `experiments${++projects}x${Math.random()}`)],
	["MemoryFlagStore", () => new MemoryFlagStore()],
];

const DAY = 86_400_000;

function readOf(written: ExperimentWritten | null): ExperimentRead {
	if (!written || !("read" in written)) throw new Error(JSON.stringify(written));
	return written.read;
}

describe.each(stores)("%s", (_name, open) => {
	it("makes an experiment and its flag in one write, off; launched, the flag on and its rule unpaused", async () => {
		const store = open();
		const made = readOf(
			await store.experiments({
				op: "create",
				fields: { name: "Checkout", feature_flag_key: "checkout" },
				by: "admin",
				now: 1000,
			}),
		);
		expect([
			made.experiment.id,
			made.experiment.start_date,
			made.flag?.key,
			made.flag?.active,
		]).toEqual([1, null, "checkout", false]);
		const rule = made.flag?.filters.rules[0];
		expect(rule).toMatchObject({
			rule_type: "experiment",
			experiment_id: 1,
			id: made.experiment.flag_rule_id,
		});
		expect((await store.get("checkout"))?.id).toBe(made.flag?.id);

		const launched = readOf(
			await store.experiments({ op: "lifecycle", id: 1, change: { action: "launch" }, now: 2000 }),
		);
		expect([launched.experiment.start_date, launched.flag?.active]).toEqual([2000, true]);
		expect(launched.flag?.filters.rules[0]).toMatchObject({
			rule_type: "experiment",
			paused: false,
		});
		expect(launched.experiment.snapshot?.variants.map((variant) => variant.key)).toEqual([
			"control",
			"test",
		]);
		// Paused, its rule gives everyone the default; the flag stays on.
		const paused = readOf(
			await store.experiments({ op: "lifecycle", id: 1, change: { action: "pause" }, now: 3000 }),
		);
		expect([
			paused.flag?.active,
			paused.flag?.filters.rules[0]?.rule_type === "experiment" &&
				paused.flag.filters.rules[0].paused,
		]).toEqual([true, true]);
	});

	it("holds a flag's write to the experiment it was judged with: one changed since, its flag as it was, refuses it", async () => {
		const store = open();
		const made = readOf(
			await store.experiments({
				op: "create",
				fields: { name: "Checkout", feature_flag_key: "checkout" },
				by: "admin",
				now: 1000,
			}),
		);
		const launched = readOf(
			await store.experiments({ op: "lifecycle", id: 1, change: { action: "launch" }, now: 2000 }),
		);
		const flag = launched.flag as NonNullable<ExperimentRead["flag"]>;
		const widened = {
			filters: {
				...flag.filters,
				rules: flag.filters.rules.map((rule) => ({ ...rule, rollout_percentage: 5 })),
			},
		} as Parameters<FlagStore["update"]>[1];
		// Ended: the experiment's version moves, its flag's stays.
		const ended = readOf(
			await store.experiments({ op: "lifecycle", id: 1, change: { action: "end" }, now: 3000 }),
		);
		expect(ended.experiment.version).toBe(launched.experiment.version + 1);
		expect((await store.get("checkout"))?.version).toBe(flag.version);
		const held = {
			ifVersion: flag.version,
			ifExperiment: { id: 1, version: launched.experiment.version },
		};
		const refused = await store.update("checkout", widened, 4000, held);
		expect(refused).toMatchObject({
			refused: {
				status: 409,
				extra: {
					current_version: flag.version,
					experiment_id: 1,
					current_experiment_version: ended.experiment.version,
				},
			},
		});
		expect((await store.get("checkout"))?.version).toBe(flag.version);
		// One that is gone is no experiment to have been judged with.
		expect(
			await store.update("checkout", widened, 4000, {
				ifVersion: flag.version,
				ifExperiment: { id: 99, version: 1 },
			}),
		).toMatchObject({ refused: { status: 409, extra: { current_experiment_version: null } } });
		// As read now, it is written; and a write naming no experiment is held to none.
		const written = await store.update("checkout", widened, 4000, {
			ifVersion: flag.version,
			ifExperiment: { id: 1, version: ended.experiment.version },
		});
		expect(written).toMatchObject({ flag: { version: flag.version + 1 } });
		expect(made.experiment.version).toBeLessThan(ended.experiment.version);
		expect(
			await store.update("checkout", { name: "Checkout's flag" }, 5000, {
				ifVersion: flag.version + 1,
			}),
		).toMatchObject({ flag: { version: flag.version + 2 } });
	});

	it("a refused write leaves nothing behind: no flag, no experiment, no id used", async () => {
		const store = open();
		const refused = await store.experiments({
			op: "create",
			fields: {
				name: "Too many",
				feature_flag_key: "too-many",
				variants: Array.from({ length: 21 }, (_, i) => ({ key: `v${i}` })),
			},
			by: "admin",
			now: 1000,
		});
		expect(refused).toHaveProperty("refused");
		expect((await store.list()).flags.map((flag) => flag.key)).toEqual([]);
		expect((await store.experiments({ op: "list" })).experiments).toEqual([]);
		const made = readOf(
			await store.experiments({
				op: "create",
				fields: { name: "Fine", feature_flag_key: "fine" },
				by: "admin",
				now: 1000,
			}),
		);
		expect(made.experiment.id).toBe(1);
	});

	it("keeps a shared metric live: an experiment linking it reads its change, and a delete unlinks it", async () => {
		const store = open();
		const shared = await store.experiments({
			op: "saved_metric_create",
			fields: { name: "Purchases", metric: { type: "mean", source: { event: "purchase" } } },
			by: "admin",
			now: 1000,
		});
		if (!("metric" in shared)) throw new Error(JSON.stringify(shared));
		const made = readOf(
			await store.experiments({
				op: "create",
				fields: {
					name: "Linked",
					feature_flag_key: "linked",
					saved_metrics: [{ id: shared.metric.id, type: "primary" }],
				},
				by: "admin",
				now: 1000,
			}),
		);
		expect(made.saved.map((metric) => metric.name)).toEqual(["Purchases"]);
		await store.experiments({
			op: "saved_metric_update",
			id: shared.metric.id,
			fields: { metric: { type: "mean", source: { event: "checkout" } } },
			now: 2000,
		});
		const read = await store.experiments({ op: "get", id: made.experiment.id });
		expect(read?.saved[0]?.metric).toMatchObject({
			source: { event: "checkout" },
			uuid: shared.metric.metric.uuid,
		});
		expect(
			await store.experiments({ op: "saved_metric_delete", id: shared.metric.id, now: 3000 }),
		).toBe(true);
		expect(
			(await store.experiments({ op: "get", id: made.experiment.id }))?.experiment.saved_metrics,
		).toEqual([]);
	});
});

/**
 * The object's alarm run now; then, while `until` is not so, a few
 * milliseconds more, for one that fired on its own to finish.
 */
async function alarmed(
	stub: DurableObjectStub<FlagsDO>,
	until: () => boolean,
	tries = 100,
): Promise<void> {
	await runInDurableObject(stub, (object) => object.alarm());
	for (let i = 0; i < tries && !until(); i++)
		await new Promise((resolve) => setTimeout(resolve, 10));
}

describe("FlagsDO", () => {
	it("moves the web experiments kept before saved experiments in, their ids and sequence with them", async () => {
		const project = `moved${Math.random()}`;
		const stub = env.FLAGS.getByName(`flags:${project}`);
		await runInDurableObject(stub, (_object, state) => {
			const { sql } = state.storage;
			sql.exec(
				"CREATE TABLE IF NOT EXISTS web_experiments (id INTEGER PRIMARY KEY, doc TEXT NOT NULL, created_at INTEGER NOT NULL)",
			);
			sql.exec(
				"CREATE TABLE IF NOT EXISTS web_experiment_ids (one INTEGER PRIMARY KEY CHECK (one = 1), last INTEGER NOT NULL)",
			);
			const web = {
				id: 4,
				name: "Hero",
				variants: {
					control: { rollout_percentage: 50 },
					test: { rollout_percentage: 50, transforms: [{ selector: "h1", text: "Hello" }] },
				},
				feature_flag_id: 9,
				feature_flag_key: "hero",
				start_date: null,
				end_date: null,
				created_at: 100,
				created_by: "admin",
			};
			sql.exec(
				"INSERT INTO web_experiments (id, doc, created_at) VALUES (?, ?, ?)",
				4,
				JSON.stringify(web),
				100,
			);
			sql.exec("INSERT INTO web_experiment_ids (one, last) VALUES (1, 6)");
		});
		const store = objectFlagStore(env.FLAGS, project);
		const listed = await store.experiments({ op: "list" });
		expect(
			listed.experiments.map((one) => [
				one.id,
				one.type,
				one.name,
				one.feature_flag_key,
				one.web_variants,
			]),
		).toEqual([
			[
				4,
				"web",
				"Hero",
				"hero",
				{
					control: { rollout_percentage: 50 },
					test: { rollout_percentage: 50, transforms: [{ selector: "h1", text: "Hello" }] },
				},
			],
		]);
		// Served as a web experiment still, by its id.
		expect((await store.getWebExperiment(4))?.name).toBe("Hero");
		// Its sequence moved with it: the next is past every id it gave.
		const made = readOf(
			await store.experiments({
				op: "create",
				fields: { name: "Next", feature_flag_key: "next" },
				by: "admin",
				now: 200,
			}),
		);
		expect(made.experiment.id).toBe(7);
		const left = await runInDurableObject(
			stub,
			(_object, state) =>
				state.storage.sql.exec<{ n: number }>("SELECT COUNT(*) AS n FROM web_experiments").one().n,
		);
		expect(left).toBe(0);
	});

	it("starts each experiment-day due as a Workflow instance on its alarm, once", async () => {
		const project = `alarmed${Math.random()}`;
		const stub = env.FLAGS.getByName(`flags:${project}`);
		const started: Array<{ id: string; params: PointParams }> = [];
		await runInDurableObject(stub, (object) => {
			Object.assign(object as object, {
				experimentPoints: () => ({
					project,
					workflow: {
						create: async (options: { id: string; params: PointParams }) => {
							if (started.some((one) => one.id === options.id))
								throw new Error("instance already exists");
							started.push(options);
						},
					},
				}),
			});
		});
		const store = objectFlagStore(env.FLAGS, project);
		const now = Date.now();
		// Made ended: its end's point, a day ago, is due now, and nothing else ever is.
		const end = now - DAY;
		const made = readOf(
			await store.experiments({
				op: "create",
				fields: {
					name: "Dated",
					feature_flag_key: "dated",
					start_date: now - 3 * DAY,
					end_date: end,
					metrics: [{ type: "mean", source: { event: "purchase" } }],
				},
				by: "admin",
				now: now - 3 * DAY,
			}),
		);
		// The alarm is set for it, due at once: whichever runs it, it runs once.
		await alarmed(stub, () => started.length > 0);
		expect(started).toEqual([
			{
				id: expect.stringMatching(
					new RegExp(
						`^xp-[0-9a-f]{16}-${made.experiment.id}-${new Date(end).toISOString().slice(0, 10)}-[0-9a-f]{8}$`,
					),
				),
				params: {
					project,
					experimentId: made.experiment.id,
					day: new Date(end).toISOString().slice(0, 10),
					as_of: end,
				},
			},
		]);
		// Started, it is not started again.
		await alarmed(stub, () => false, 5);
		expect(started).toHaveLength(1);
		// Its end moved, its day is taken again, as of the new end, by another instance.
		const moved = end - 60_000;
		readOf(
			await store.experiments({
				op: "update",
				id: made.experiment.id,
				fields: { end_date: moved },
				now,
			}),
		);
		await alarmed(stub, () => started.length > 1);
		expect(started.map((one) => one.params.as_of)).toEqual([end, moved]);
		expect(new Set(started.map((one) => one.id)).size).toBe(2);
	});
});
