// A bandit's contextual policy kept and trained (API.md §5.59's contextual;
// `@plovent/flags`' `contextual.ts`), held to one set of cases twice: the
// project's FlagsDO, on Durable Object SQLite in workerd, and the in-memory
// store the API's own tests stand on. A draft takes its settings and
// refuses what it cannot learn; its update asks for the policy's cells and
// reads the plain bandit's arms without the policy's own split; under its
// gate it says so and writes nothing; past it a version is written, which
// `/flags` and a site's own feed score alike, none in a strict-consent
// country where the project counts by country before an answer; a reset
// drops its versions.

import { env } from "cloudflare:workers";
import { idPrefixOf } from "@plovent/query";
import {
	type ActivityNote,
	answerFrom,
	answerLocally,
	definitionsOf,
	type FlagStore,
	type FlagsAsk,
	forgetDefinitions,
	localFeed,
	MemoryFlagStore,
	objectFlagStore,
	type PointSteps,
	readLocalFeed,
	requestPropertiesOf,
	runPoints,
} from "@plovent/flags";
import { describe, expect, it } from "vitest";

let projects = 0;

const stores: [string, () => FlagStore][] = [
	["FlagsDO", () => objectFlagStore(env.FLAGS, `contextual${++projects}x${Math.random()}`)],
	["MemoryFlagStore", () => new MemoryFlagStore()],
];

const HOUR = 3_600_000;
const DAY = 24 * HOUR;
const START = Date.parse("2026-11-02T00:00:00Z");

const PERSON: ActivityNote = {
	principal: { id: "tok_a", label: "a person" },
	template: "editor",
	limited: false,
	via: "api",
};

const steps: PointSteps = { do: (_name, _config, run) => run() };

/** A UUIDv7 made at `ms`. */
const idAt = (ms: number, n: number) =>
	`${idPrefixOf(ms)}-7000-8000-${n.toString(16).padStart(12, "0")}`;

const IPHONE =
	"Mozilla/5.0 (iPhone; CPU iPhone OS 17_0 like Mac OS X) AppleWebKit/605.1.15 Mobile/15E148";

/** A visitor's ask, with the request properties the deployment reads of their request. */
const askOf = (distinctId: string, country: string): FlagsAsk => ({
	token: null,
	distinctId,
	personProperties: {},
	groups: {},
	groupProperties: {},
	disableFlags: false,
	geoipDisable: true,
	request: requestPropertiesOf({
		headers: new Headers({ "user-agent": IPHONE }),
		place: { country },
		page: { url: "https://shop.example/?utm_source=google&utm_medium=cpc&gclid=x" },
	}),
});

const port = { person: async () => null, group: async () => null, timezone: "UTC", geoip: {} };

/** Each arm's cells, a phone from a paid click in both halves, `conversions` each, `uniform`'s. */
const cellsWith = (conversions: number) =>
	["control", "a", "b"].flatMap((variant, i) =>
		[0, 1].map((fold) => ({
			allocation: "uniform",
			context: "110000001",
			variant,
			fold,
			n: conversions * 5,
			y: conversions / 2 + (i === 1 ? 20 : 0),
			sw: conversions * 5 * 3,
			swy: (conversions / 2) * 3,
			sww: conversions * 5 * 9,
			swwy: (conversions / 2) * 9,
		})),
	);

/** The answer an update's question gets: the plain bandit's arms, and the policy's cells. */
const answerWith = (conversions: number) => ({
	kind: "experiment",
	results: {
		bandit: {
			arms: ["control", "a", "b"].map((key) => ({
				key,
				units: 50,
				draws: 50,
				stratified: 0.1,
				variance: 0.0018,
				pooled: 0.1,
			})),
		},
		contextual: { cells: cellsWith(conversions), most: 20_000, truncated: false },
	},
});

function kitOf(answer: unknown, asked: unknown[] = []) {
	return {
		ask: async (question: unknown) => {
			asked.push(question);
			return answer;
		},
		price: async () => 0,
		emit: async () => undefined,
		dailyBytes: 1e12,
		zone: "UTC",
	};
}

async function madePolicy(store: FlagStore, contextual: Record<string, unknown> = {}, extra = {}) {
	const made = await store.experiments({
		op: "create",
		fields: {
			name: "Hero",
			feature_flag_key: "hero",
			variants: [
				{ key: "control", rollout_percentage: 34 },
				{ key: "a", rollout_percentage: 33 },
				{ key: "b", rollout_percentage: 33 },
			],
			metrics: [{ type: "funnel", steps: [{ event: "purchase" }] }],
			bandit: { contextual },
			...extra,
		},
		by: "tok_a",
		now: START,
		note: PERSON,
	});
	if (!("read" in made)) throw new Error(JSON.stringify(made));
	return made.read.experiment.id;
}

for (const [name, open] of stores) {
	describe(`a contextual policy, in ${name}`, () => {
		it("takes its settings as a draft, and refuses what it cannot learn", async () => {
			const store = open();
			const id = await madePolicy(store, { min_conversions: 100 });
			const read = await store.experiments({ op: "get", id });
			expect(read?.experiment.bandit?.contextual).toEqual({
				holdout_share: 5,
				uniform_share: 10,
				lookback_days: 14,
				min_conversions: 100,
				versions: [],
				version_count: 0,
				last: null,
			});
			const bad = await store.experiments({
				op: "update",
				id,
				fields: { bandit: { contextual: { holdout_share: 1 } } },
				now: START,
			});
			expect(bad).toMatchObject({
				refused: { problems: [{ attr: "bandit.contextual.holdout_share" }] },
			});
			const exposed = await store.experiments({
				op: "update",
				id,
				fields: { exposure: { event: "signup" } },
				now: START,
			});
			if (!exposed || !("read" in exposed)) throw new Error(JSON.stringify(exposed));
			// A custom exposure logs no context: its launch is refused.
			const launched = await store.experiments({
				op: "lifecycle",
				id,
				change: { action: "launch" },
				now: START,
				note: PERSON,
			});
			expect(launched).toMatchObject({ refused: { problems: [{ attr: "bandit.contextual" }] } });
			// Two steps are no one conversion.
			const two = await madePolicy(
				store,
				{},
				{
					feature_flag_key: "two",
					metrics: [{ type: "funnel", steps: [{ event: "cart" }, { event: "purchase" }] }],
				},
			);
			const refused = await store.experiments({
				op: "lifecycle",
				id: two,
				change: { action: "launch" },
				now: START,
				note: PERSON,
			});
			expect(refused).toMatchObject({ refused: { problems: [{ attr: "metrics" }] } });
		});

		it("says it is learning under its gate, then writes a version `/flags` and a site's feed score alike", async () => {
			const store = open();
			const id = await madePolicy(store, { min_conversions: 100 });
			await store.experiments({
				op: "lifecycle",
				id,
				change: { action: "launch" },
				now: START,
				note: PERSON,
			});
			const project = `policy-${Math.random()}`;
			const asked: unknown[] = [];
			const now = START + DAY + HOUR;
			await runPoints(
				steps,
				store,
				kitOf(answerWith(60), asked),
				{ project, experimentId: id, day: "", as_of: now, bandit: { at: now } },
				"c1",
				() => now,
			);
			// Its question asks for its cells, and reads the plain bandit's arms without its own split.
			expect(asked[0]).toMatchObject({
				contextual: { lookback_days: 14 },
				exposure: {
					event: "$feature_flag_called",
					filters: [
						{
							key: "$feature_flag_allocation",
							operator: "is_not",
							value: ["holdout", "uniform", "policy"],
						},
					],
				},
			});
			let read = await store.experiments({ op: "get", id });
			expect(read?.experiment.bandit?.contextual?.last).toMatchObject({
				status: "learning",
				conversions: { control: 60, a: 100, b: 60 },
			});
			expect(read?.experiment.bandit?.contextual?.last?.detail).toMatch(/^Plain bandit: /u);
			expect(read?.experiment.bandit?.contextual?.versions).toEqual([]);
			// Its gate passed: a version, applied to ids made after the bandit's lead, and the
			// definitions' revision moved so every copy, a site's feed among them, reads it.
			await forgetDefinitions(project);
			const before = (await definitionsOf(store, project, now + HOUR)).revision;
			const later = now + DAY;
			await runPoints(
				steps,
				store,
				kitOf(answerWith(200)),
				{ project, experimentId: id, day: "", as_of: later, bandit: { at: later } },
				"c2",
				() => later,
			);
			read = await store.experiments({ op: "get", id });
			const policy = read?.experiment.bandit?.contextual;
			expect(policy?.last?.status).toBe("active");
			expect(policy?.versions).toHaveLength(1);
			expect(policy?.versions[0]).toMatchObject({ version: 1, from: later + 15 * 60_000 });
			expect(policy?.versions[0]?.arms?.map((arm) => arm.key)).toEqual(["control", "a", "b"]);
			expect(policy?.last?.estimates?.best_arm).toBeTruthy();
			// No country is held apart while the project counts before an answer as PostHog's
			// cookieless mode does, the default: Germany is strict only where it counts by country.
			await forgetDefinitions(project);
			const hashed = await definitionsOf(store, project, later + HOUR);
			expect(hashed.bandits?.[String(id)]?.contextual?.strict).toEqual([]);
			await store.changeProjectSettings({ consent_before_answer: "by_country" }, later + HOUR);
			// Evaluation reads it: scored where it may, the plain split's logged before it, none in Germany.
			await forgetDefinitions(project);
			const definitions = await definitionsOf(store, project, later + HOUR);
			expect(definitions.revision).not.toBe(before);
			expect(definitions.bandits?.[String(id)]?.contextual).toMatchObject({
				holdout: 5,
				uniform: 10,
				strict: ["DE"],
			});
			const feed = readLocalFeed(
				JSON.parse(
					JSON.stringify(
						localFeed(definitions, {
							id: "p",
							timezone: "UTC",
							weekStart: "monday",
							consent: { required: false, unknown_country: false },
						}),
					),
				),
			);
			if (!feed) throw new Error("feed unread");
			const seen: Record<string, number> = {};
			for (let i = 0; i < 120; i++) {
				for (const [made, country] of [
					[later + HOUR, "US"],
					[START + HOUR, "US"],
					[later + HOUR, "DE"],
				] as const) {
					const ask = askOf(idAt(made, i), country);
					const served = (await answerFrom(ask, null, definitions, port, later + HOUR)).flags.get(
						"hero",
					);
					const local = (await answerLocally(feed, ask, null, {}, later + HOUR)).flags.get("hero");
					expect(local?.outcome).toEqual(served?.outcome);
					const outcome = served?.outcome;
					if (outcome?.reason !== "experiment_split") throw new Error(JSON.stringify(outcome));
					const allocation = outcome.policy?.allocation ?? "none";
					seen[`${country}@${made === START + HOUR ? "early" : "late"}:${allocation}`] =
						(seen[`${country}@${made === START + HOUR ? "early" : "late"}:${allocation}`] ?? 0) + 1;
				}
			}
			expect(seen["US@early:plain"]).toBe(120);
			expect(seen["DE@late:none"]).toBe(120);
			expect(
				(seen["US@late:policy"] ?? 0) +
					(seen["US@late:uniform"] ?? 0) +
					(seen["US@late:holdout"] ?? 0),
			).toBe(120);
			expect(seen["US@late:policy"]).toBeGreaterThan(80);
			// A project's own strict countries replace Germany.
			await store.changeProjectSettings({ consent_strict_countries: ["US"] }, later + HOUR);
			await forgetDefinitions(project);
			const strict = await definitionsOf(store, project, later + 2 * HOUR);
			expect(strict.bandits?.[String(id)]?.contextual?.strict).toEqual(["US"]);
			// A reset drops its versions and its last training.
			const reset = await store.experiments({
				op: "lifecycle",
				id,
				change: { action: "reset" },
				now: later + 2 * HOUR,
				note: PERSON,
			});
			if (!reset || !("read" in reset)) throw new Error(JSON.stringify(reset));
			expect(reset.read.experiment.bandit?.contextual).toMatchObject({
				versions: [],
				version_count: 0,
				last: null,
			});
		});
	});
}
