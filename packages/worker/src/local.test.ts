/**
 * A page's flags decided in the site's own server from the local flags feed
 * (`local.ts`) are what `/flags` answers the same request: over random
 * flags, rollouts, experiments and visitors, the records are the same, bit
 * for bit. What needs the stored person, and what depends on it, is left
 * out, never answered differently. A carried visit opens as `/flags` opens
 * it, under the project's key.
 */

import {
	carryKeyFor,
	consentRuleOf,
	cookielessDistinctId,
	encodeCarryKey,
	MemoryCookielessStore,
	projectSaltsFor,
	sealCarry,
} from "@plovent/cookieless/portable";
import { v3Records } from "@plovent/edge/records";
import {
	answerFlags,
	type Definitions,
	type FlagsAsk,
	geoipProperties,
	localFeed,
	type Predicate,
	type Rule,
	runtimeOf,
	type StoredFlag,
} from "@plovent/flags";
import { describe, expect, it } from "vitest";
import {
	cookielessIdOf,
	countingOf,
	isBotRequest,
	localFlags,
	pageFactsOf,
	pagesOf,
	readLocalFeed,
	requestPropertiesOf,
	requiredFor,
	shownExperiments,
	strictlyHeld,
	visitOf,
} from "./local.ts";
import { variantVector } from "./index.ts";

const NOW = 1_760_000_000_000;
const ruleId = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, "0")}`;

/** A seeded generator, so a failure names its case. */
function random(seed: number) {
	let state = seed >>> 0;
	const next = () => {
		state = (state * 1_664_525 + 1_013_904_223) >>> 0;
		return state / 2 ** 32;
	};
	return {
		next,
		int: (below: number) => Math.floor(next() * below),
		pick: <T>(items: readonly T[]): T => items[Math.floor(next() * items.length)] as T,
	};
}

const stored = (id: number, key: string, filters: StoredFlag["filters"]): StoredFlag => ({
	id,
	key,
	name: "",
	active: true,
	deleted: false,
	version: 1,
	evaluation_runtime: "all",
	evaluation_contexts: [],
	created_at: 0,
	updated_at: 0,
	created_by: "admin",
	filters,
});

/** Flags of every kind the feed answers, and two it leaves to the browser. */
function flagsFor(seed: number): StoredFlag[] {
	const r = random(seed);
	const flags: StoredFlag[] = [];
	for (let n = 1; n <= 6; n++) {
		flags.push(
			stored(n, `rollout-${n}`, {
				version: 2,
				return_type: "boolean",
				default_value: false,
				rules: [
					{
						id: ruleId(n),
						rule_type: "percentage_rollout",
						targeting: { properties: [] },
						rollout_percentage: r.pick([0, 5, 10, 25, 50, 75, 100, 33.3]),
						on_rollout_miss: r.pick(["return_default", "continue"] as const),
						assignment_algorithm: "sha1_60_v1",
						seed: `seed-${seed}-${n}`,
						value: true,
					} as Rule,
				],
			}),
		);
	}
	for (let n = 7; n <= 9; n++) {
		const weights = r.pick([
			[50, 50],
			[34, 33, 33],
			[90, 10],
		]);
		flags.push(
			stored(n, `experiment-${n}`, {
				version: 2,
				return_type: "string",
				default_value: null,
				rules: [
					{
						id: ruleId(n),
						rule_type: "experiment",
						targeting: { properties: [] },
						experiment_id: 100 + n,
						paused: r.next() < 0.15,
						rollout_percentage: r.pick([100, 50, 80]),
						on_rollout_miss: "return_default",
						assignment_algorithm: "sha1_60_v1",
						seed: `exp-${seed}-${n}`,
						variants: weights.map((weight, i) => ({
							key: i === 0 ? "control" : `test-${i}`,
							weight,
							value: i === 0 ? "control" : `variant-${i}`,
						})),
					} as Rule,
				],
			}),
		);
	}
	const country = r.pick(["DE", "US", "FR"]);
	flags.push(
		stored(10, "by-country", {
			version: 2,
			return_type: "boolean",
			default_value: false,
			rules: [
				{
					id: ruleId(10),
					rule_type: "targeted_release",
					targeting: {
						properties: [
							{ type: "person", key: "$geoip_country_code", operator: "exact", value: country },
						] as Predicate[],
					},
					value: true,
				} as Rule,
			],
		}),
		stored(11, "depends-on-rollout", {
			version: 2,
			return_type: "boolean",
			default_value: false,
			rules: [
				{
					id: ruleId(11),
					rule_type: "targeted_release",
					targeting: {
						properties: [
							{ type: "flag", key: "rollout-1", operator: "flag_evaluates_to", value: true },
						] as Predicate[],
					},
					value: true,
				} as Rule,
			],
		}),
		// Only `/flags` has the person: left to the browser, and so is what depends on it.
		stored(12, "by-email", {
			version: 2,
			return_type: "boolean",
			default_value: false,
			rules: [
				{
					id: ruleId(12),
					rule_type: "targeted_release",
					targeting: {
						properties: [
							{ type: "person", key: "email", operator: "icontains", value: "@example.com" },
						] as Predicate[],
					},
					value: true,
				} as Rule,
			],
		}),
		stored(13, "depends-on-email", {
			version: 2,
			return_type: "boolean",
			default_value: false,
			rules: [
				{
					id: ruleId(13),
					rule_type: "targeted_release",
					targeting: {
						properties: [
							{ type: "flag", key: "by-email", operator: "flag_evaluates_to", value: true },
						] as Predicate[],
					},
					value: true,
				} as Rule,
			],
		}),
	);
	return flags;
}

const definitionsOf = (
	flags: StoredFlag[],
	cookielessExperiments: Definitions["cookielessExperiments"] = {},
): Definitions => ({
	flags,
	cohorts: [],
	tallies: [],
	tallyZone: "UTC",
	surveys: [],
	surveysOptIn: false,
	groupTypes: {},
	cookielessExperiments,
	revision: 1,
	read_at: NOW,
});

/** The ask the site's server would send `/flags` for a page, and `/flags`' records for it. */
async function server(
	definitions: Definitions,
	distinctId: string,
	cf: { country: string },
	carried?: { hashKey: string; held: number[] },
	bot = false,
) {
	const ask: FlagsAsk = {
		token: null,
		distinctId,
		personProperties: {},
		groups: {},
		groupProperties: {},
		runtime: "client",
		disableFlags: false,
		geoipDisable: false,
		...(carried ? { hashKey: carried.hashKey, held: carried.held } : {}),
		...(bot ? { bot: true } : {}),
	};
	const evaluation = await answerFlags(
		ask,
		runtimeOf("client", new Headers()),
		{
			definitions: async () => definitions,
			// Nobody stored: `/flags` reads them, and answers.
			person: async () => null,
			timezone: "UTC",
			geoip: geoipProperties(cf),
		},
		NOW,
	);
	return v3Records(evaluation.flags);
}

const feedOf = (
	definitions: Definitions,
	carryKey?: string,
	beforeAnswer: "hash" | "by_country" = "hash",
) =>
	readLocalFeed(
		JSON.parse(
			JSON.stringify(
				localFeed(definitions, {
					id: "site",
					timezone: "UTC",
					weekStart: "sunday",
					carryKey,
					consent: consentRuleOf(null, true, "count", null, null, null, beforeAnswer),
				}),
			),
		),
	);

describe("a page's flags, decided from the local flags feed", () => {
	it("are /flags' records for the same request, over random flags, rollouts and visitors", async () => {
		let compared = 0;
		for (let seed = 1; seed <= 12; seed++) {
			const definitions = definitionsOf(flagsFor(seed));
			const feed = feedOf(definitions);
			expect(feed).not.toBeNull();
			const r = random(seed * 7919);
			for (let visitor = 0; visitor < 40; visitor++) {
				const distinctId = `${r.int(1e9).toString(36)}-${visitor}`;
				const cf = { country: r.pick(["DE", "US", "FR", "JP"]) };
				const expected = await server(definitions, distinctId, cf);
				const local = await localFlags(
					feed as NonNullable<typeof feed>,
					{ distinctId },
					{
						cf,
						now: NOW,
					},
				);
				const answered = local.response.flags as Record<string, unknown>;
				// The person's flag and its dependant are the browser's; everything else is answered.
				expect(Object.keys(answered).sort()).toEqual(
					Object.keys(expected)
						.filter((key) => key !== "by-email" && key !== "depends-on-email")
						.sort(),
				);
				expect(local.unavailable).toBe(2);
				for (const [key, record] of Object.entries(answered)) {
					expect(record, `${key} for ${distinctId} (seed ${seed})`).toEqual(expected[key]);
					compared++;
				}
			}
		}
		expect(compared).toBeGreaterThan(5_000);
	});

	it("holds a carried visit as /flags does: its buckets, and the control of the experiments holding it", async () => {
		const deployment = crypto.getRandomValues(new Uint8Array(32));
		const key = await carryKeyFor(deployment, "site");
		const definitions = definitionsOf(flagsFor(3), {
			"107": { mode: "control", control: "control" },
			"108": { mode: "visit_days", control: "control" },
		});
		const feed = feedOf(definitions, encodeCarryKey(key)) as NonNullable<ReturnType<typeof feedOf>>;
		for (let n = 0; n < 30; n++) {
			const visit = { hash: `cookieless_day${n}`, held: n % 2 === 0 ? [107] : [] };
			const sealed = await sealCarry(key, "site", visit);
			const expected = await server(
				definitions,
				`stable-${n}`,
				{ country: "DE" },
				{
					hashKey: visit.hash,
					held: visit.held,
				},
			);
			const local = await localFlags(
				feed,
				{ distinctId: `stable-${n}`, cookielessCarry: sealed },
				{ cf: { country: "DE" }, now: NOW },
			);
			const answered = local.response.flags as Record<string, Record<string, unknown>>;
			for (const [flag, record] of Object.entries(answered)) expect(record).toEqual(expected[flag]);
			if (visit.held.length > 0) {
				expect(answered["experiment-7"]?.reason).toMatchObject({ code: "cookieless_control" });
			}
		}
		// A visit sealed for another project, or under another key, carries nothing.
		const foreign = await sealCarry(await carryKeyFor(deployment, "other"), "site", {
			hash: "cookieless_x",
			held: [107],
		});
		const plain = await localFlags(
			feed,
			{ distinctId: "stable-x", cookielessCarry: foreign },
			{
				cf: { country: "DE" },
				now: NOW,
			},
		);
		expect(plain.response.flags).toEqual(
			Object.fromEntries(
				Object.entries(await server(definitions, "stable-x", { country: "DE" })).filter(
					([flag]) => flag !== "by-email" && flag !== "depends-on-email",
				),
			),
		);
	});

	it("shows a bot every experiment's control, as /flags shows its browser", async () => {
		const definitions = definitionsOf(flagsFor(5), {
			"107": { mode: "visit_days", control: "control" },
		});
		const feed = feedOf(definitions) as NonNullable<ReturnType<typeof feedOf>>;
		let held = 0;
		for (let n = 0; n < 30; n++) {
			const expected = await server(definitions, `bot-${n}`, { country: "US" }, undefined, true);
			const local = await localFlags(
				feed,
				{ distinctId: `bot-${n}`, bot: true },
				{ cf: { country: "US" }, now: NOW },
			);
			const answered = local.response.flags as Record<
				string,
				{ reason: { code: string }; metadata: Record<string, unknown> }
			>;
			for (const [flag, record] of Object.entries(answered)) expect(record).toEqual(expected[flag]);
			for (const flag of ["experiment-7", "experiment-8", "experiment-9"]) {
				const record = answered[flag];
				if (record?.reason.code === "experiment_paused") continue;
				expect(record).toMatchObject({
					reason: { code: "bot_control" },
					metadata: { variant_key: "control" },
				});
				held++;
			}
		}
		expect(held).toBeGreaterThan(0);
	});

	it("holds out the global holdout's people as /flags does: every experiment's control, no variant named", async () => {
		const definitions: Definitions = {
			...definitionsOf(flagsFor(6), { "107": { mode: "control", control: "control" } }),
			globalHoldout: { round: 2, salt: "seed:2", size: 20, controls: { "107": "control" } },
		};
		const feed = feedOf(definitions) as NonNullable<ReturnType<typeof feedOf>>;
		let held = 0;
		for (let n = 0; n < 80; n++) {
			const distinctId = `held-${n}`;
			const expected = await server(definitions, distinctId, { country: "US" });
			const local = await localFlags(feed, { distinctId }, { cf: { country: "US" }, now: NOW });
			const answered = local.response.flags as Record<
				string,
				{ reason: { code: string }; metadata: { variant_key?: string } }
			>;
			for (const [flag, record] of Object.entries(answered)) expect(record).toEqual(expected[flag]);
			const holding = Object.entries(answered).filter(
				([, record]) => record.reason.code === "global_holdout",
			);
			if (holding.length > 0) {
				held++;
				// Held, their page is the control's: no variant names it apart.
				for (const [flag, record] of holding) {
					expect(record.metadata.variant_key).toBe("control");
					expect(local.variants[flag]).toBeUndefined();
				}
			}
		}
		// A fifth of visitors are held, each from every experiment that would split them.
		expect(held).toBeGreaterThan(5);
	});

	it("splits a bandit's visitors as /flags does: each by the version current when their id was made, kept as versions come", async () => {
		const DAY = 86_400_000;
		const bandit = stored(20, "bandit", {
			version: 2,
			return_type: "string",
			default_value: null,
			rules: [
				{
					id: ruleId(20),
					rule_type: "experiment",
					targeting: { properties: [] },
					experiment_id: 120,
					paused: false,
					rollout_percentage: 100,
					on_rollout_miss: "return_default",
					assignment_algorithm: "sha1_60_v1",
					seed: "bandit-seed",
					// The newest version's weights, as the rule keeps them.
					variants: [
						{ key: "control", weight: 20, value: "control" },
						{ key: "a", weight: 2, value: "a" },
						{ key: "b", weight: 78, value: "b" },
					],
				} as Rule,
			],
		});
		const keys = ["control", "a", "b"];
		const opening = { version: 1, from: null, weights: [20, 40, 40] };
		const later = { version: 2, from: NOW - DAY, weights: [20, 2, 78] };
		const at = (versions: (typeof opening | typeof later)[]): Definitions => ({
			...definitionsOf([bandit], { "120": { mode: "control", control: "control" } }),
			bandits: { "120": { keys, versions } },
		});
		const before = at([opening]);
		const after = at([opening, later]);
		const afterFeed = feedOf(after) as NonNullable<ReturnType<typeof feedOf>>;
		const beforeFeed = feedOf(before) as NonNullable<ReturnType<typeof feedOf>>;
		/** A UUIDv7 made at `ms`. */
		const idAt = (ms: number, n: number) => {
			const hex = ms.toString(16).padStart(12, "0");
			return `${hex.slice(0, 8)}-${hex.slice(8)}-7000-8000-${n.toString(16).padStart(12, "0")}`;
		};
		const variantOf = (records: Record<string, unknown>) =>
			(records.bandit as { metadata: { variant_key?: string } }).metadata.variant_key;
		let newB = 0;
		for (let n = 0; n < 150; n++) {
			const early = idAt(NOW - 3 * DAY, n);
			const fresh = idAt(NOW - DAY / 2, n);
			for (const distinctId of [early, fresh]) {
				const expected = await server(after, distinctId, { country: "US" });
				const local = await localFlags(
					afterFeed,
					{ distinctId },
					{ cf: { country: "US" }, now: NOW },
				);
				expect(local.response.flags.bandit).toEqual(expected.bandit);
			}
			// One made before the second version keeps the variant the first gave them.
			const was = await localFlags(
				beforeFeed,
				{ distinctId: early },
				{ cf: { country: "US" }, now: NOW },
			);
			const is = await localFlags(
				afterFeed,
				{ distinctId: early },
				{ cf: { country: "US" }, now: NOW },
			);
			expect(variantOf(is.response.flags)).toBe(variantOf(was.response.flags));
			const now = await localFlags(
				afterFeed,
				{ distinctId: fresh },
				{ cf: { country: "US" }, now: NOW },
			);
			if (variantOf(now.response.flags) === "b") newB++;
		}
		// Those made under the second version, by its weights: b for most.
		expect(newB).toBeGreaterThan(100);
	});

	it("names the experiments that split a visitor to a variant other than their control, and no other", async () => {
		const definitions = definitionsOf(flagsFor(3), {
			"107": { mode: "control", control: "control" },
			"108": { mode: "control", control: "control" },
			"109": { mode: "control", control: "control" },
		});
		const feed = feedOf(definitions) as NonNullable<ReturnType<typeof feedOf>>;
		let shown = 0;
		let control = 0;
		for (let n = 0; n < 60; n++) {
			const local = await localFlags(
				feed,
				{ distinctId: `v-${n}` },
				{ cf: { country: "US" }, now: NOW },
			);
			const records = local.response.flags as Record<
				string,
				{ reason: { code: string }; metadata: { variant_key?: string } }
			>;
			const expected: Record<string, string> = {};
			for (const [flag, record] of Object.entries(records)) {
				if (record.reason.code !== "experiment_split") continue;
				if (record.metadata.variant_key === "control") {
					control++;
					continue;
				}
				expected[flag] = record.metadata.variant_key as string;
			}
			expect(local.variants, `v-${n}`).toEqual(expected);
			shown += Object.keys(expected).length;
			// A bot is shown every control: no variant.
			const bot = await localFlags(feed, { distinctId: `v-${n}`, bot: true }, { now: NOW });
			expect(bot.variants).toEqual({});
		}
		expect(shown).toBeGreaterThan(0);
		expect(control).toBeGreaterThan(0);
	});

	it("decides a cookieless visitor's page as /flags decides their browser's: by the same daily hash", async () => {
		const store = new MemoryCookielessStore();
		const definitions = definitionsOf(flagsFor(4), {
			"107": { mode: "visit_days", control: "control" },
			"108": { mode: "control", control: "control" },
			"109": { mode: "visit_days", control: "control" },
		});
		// A project counting by country before an answer, Germany read strictly.
		const plain = feedOf(definitions, undefined, "by_country") as NonNullable<
			ReturnType<typeof feedOf>
		>;
		const feed = {
			...plain,
			cookieless: { mode: 2, salts: await projectSaltsFor(store, "site", NOW), strict: ["DE"] },
		} as typeof plain;
		const UA =
			"Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/141.0.0.0 Safari/537.36";
		let compared = 0;
		for (let n = 0; n < 25; n++) {
			const ip = `203.0.113.${n}`;
			const page = new Request("https://www.shop.example/landing", {
				headers: { "cf-connecting-ip": ip, "user-agent": UA },
			});
			Object.defineProperty(page, "cf", { value: { timezone: "Europe/Paris", asn: 3215 } });
			// Placed where no one is asked, so counted by the daily hash.
			const id = await cookielessIdOf(feed, page, NOW, "US");
			// Their browser's `/flags` request, from a page of the same site.
			const asked = await cookielessDistinctId(
				{
					distinctId: "$posthog_cookieless",
					project: "site",
					mode: 2,
					timezone: "UTC",
					ip,
					network: { asn: 3215, asOrganization: null },
					origin: "https://www.shop.example",
					userAgent: UA,
					eventTimeZone: "Europe/Paris",
					sentAt: null,
					now: NOW,
				},
				store,
			);
			expect(asked).toEqual({ distinctId: id });
			const local = await localFlags(
				feed,
				{ distinctId: id as string, cookieless: true },
				{ cf: { country: "FR" }, now: NOW },
			);
			const evaluation = await answerFlags(
				{
					token: null,
					distinctId: id as string,
					personProperties: {},
					groups: {},
					groupProperties: {},
					runtime: "client",
					disableFlags: false,
					geoipDisable: false,
					cookieless: true,
				},
				runtimeOf("client", new Headers()),
				{
					definitions: async () => definitions,
					person: async () => null,
					timezone: "UTC",
					geoip: geoipProperties({ country: "FR" }),
				},
				NOW,
			);
			const expected = v3Records(evaluation.flags);
			for (const [flag, record] of Object.entries(local.response.flags)) {
				expect(record).toEqual(expected[flag]);
				compared++;
			}
		}
		expect(compared).toBeGreaterThan(200);
		// Without the days' salts, none.
		expect(await cookielessIdOf(plain, new Request("https://www.shop.example/"), NOW)).toBeNull();
		// Held in every running experiment's control in a strict country; where no visitor is made
		// of them (page by page, or a count cookie they lack), in every one that keeps no visits.
		expect(strictlyHeld(feed, "DE").toSorted((a, b) => a - b)).toEqual([107, 108, 109]);
		expect(strictlyHeld(feed, "FR")).toEqual([]);
		expect(strictlyHeld(feed, "US")).toEqual([]);
		expect(strictlyHeld(feed, "BE").toSorted((a, b) => a - b)).toEqual([107, 108, 109]);
		expect(strictlyHeld(feed, null).toSorted((a, b) => a - b)).toEqual([107, 108, 109]);
		expect(strictlyHeld(feed, "GB").toSorted((a, b) => a - b)).toEqual([107, 108, 109]);
		expect(strictlyHeld(feed, "GB", "countcookie-00000001")).toEqual([]);
		expect(strictlyHeld(plain, "DE")).toEqual([]);
		// A project counting as PostHog's cookieless mode does, the default, holds no one for where
		// they are: its feed names no strict country, and everyone is a visitor by the hash.
		const hashed = {
			...(feedOf(definitions) as typeof plain),
			cookieless: { mode: 2, salts: await projectSaltsFor(store, "site", NOW), strict: [] },
		} as typeof plain;
		for (const country of ["DE", "FR", "US", "BE", "GB", null]) {
			expect(strictlyHeld(hashed, country), String(country)).toEqual([]);
		}
	});

	it("counts everyone by the whole address's daily hash where the project counts as PostHog's cookieless mode does, as ingest and /flags do", async () => {
		const store = new MemoryCookielessStore();
		const plain = feedOf(definitionsOf(flagsFor(1), {})) as NonNullable<ReturnType<typeof feedOf>>;
		const feed = {
			...plain,
			cookieless: { mode: 2, salts: await projectSaltsFor(store, "site", NOW), strict: [] },
		} as typeof plain;
		const UA = "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) Chrome/141.0.0.0 Safari/537.36";
		const page = (ip: string) => {
			const request = new Request("https://www.shop.example/", {
				headers: { "cf-connecting-ip": ip, "user-agent": UA },
			});
			Object.defineProperty(request, "cf", { value: { timezone: "UTC" } });
			return request;
		};
		const ingest = await cookielessDistinctId(
			{
				distinctId: "$posthog_cookieless",
				project: "site",
				mode: 2,
				timezone: "UTC",
				ip: "198.51.100.7",
				network: null,
				origin: "https://www.shop.example",
				userAgent: UA,
				eventTimeZone: "UTC",
				sentAt: null,
				now: NOW,
			},
			store,
		);
		for (const country of ["GB", "FR", "DE", "BE", "US", null]) {
			expect(countingOf(feed, country), String(country)).toEqual({
				counting: "hash",
				truncate: false,
			});
			const id = await cookielessIdOf(feed, page("198.51.100.7"), NOW, country);
			expect({ distinctId: id }, String(country)).toEqual(ingest);
			// The address whole: another on the same network is another visitor.
			expect(await cookielessIdOf(feed, page("198.51.100.200"), NOW, country)).not.toBe(id);
			// A count cookie's id from before changes nothing.
			expect(
				await cookielessIdOf(feed, page("198.51.100.7"), NOW, country, "countcookie-00000001"),
			).toBe(id);
		}
		// A feed from a deployment before the setting names none: by country, as that deployment counts.
		const { before_answer: _, ...before } = plain.consent as Record<string, unknown>;
		const older = { ...feed, consent: before } as typeof plain;
		expect(countingOf(older, "GB").counting).toBe("cookie");
		expect(countingOf(older, "FR")).toEqual({ counting: "hash", truncate: true });
		expect(countingOf(older, "BE").counting).toBe("pages");
	});

	it("counts a cookieless visitor as ingest and /flags do where the project counts by country: by the count cookie, the cut address, or none", async () => {
		const store = new MemoryCookielessStore();
		const plain = feedOf(definitionsOf(flagsFor(1), {}), undefined, "by_country") as NonNullable<
			ReturnType<typeof feedOf>
		>;
		const feed = {
			...plain,
			cookieless: { mode: 2, salts: await projectSaltsFor(store, "site", NOW), strict: ["DE"] },
		} as typeof plain;
		const UA = "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) Chrome/141.0.0.0 Safari/537.36";
		const page = (ip: string) => {
			const request = new Request("https://www.shop.example/", {
				headers: { "cf-connecting-ip": ip, "user-agent": UA },
			});
			Object.defineProperty(request, "cf", { value: { timezone: "UTC" } });
			return request;
		};
		const asked = async (input: Record<string, unknown>) => {
			const answer = await cookielessDistinctId(
				{
					distinctId: "$posthog_cookieless",
					project: "site",
					mode: 2,
					timezone: "UTC",
					ip: "198.51.100.7",
					network: null,
					origin: "https://www.shop.example",
					userAgent: UA,
					eventTimeZone: "UTC",
					sentAt: null,
					now: NOW,
					...input,
				},
				store,
			);
			return "distinctId" in answer ? answer.distinctId : null;
		};
		const COUNT = "countcookie-00000001";
		// By the count cookie in the UK: whatever the address, as /flags evaluates it.
		const gb = await cookielessIdOf(feed, page("198.51.100.7"), NOW, "GB", COUNT);
		expect(gb).toBe(await cookielessIdOf(feed, page("192.0.2.1"), NOW, "GB", COUNT));
		expect(gb).toBe(await asked({ counting: "cookie", countId: COUNT }));
		// In France by the cut address: one network, one visitor.
		const fr = await cookielessIdOf(feed, page("198.51.100.7"), NOW, "FR");
		expect(fr).toBe(await cookielessIdOf(feed, page("198.51.100.200"), NOW, "FR"));
		expect(fr).toBe(await asked({ truncate: true }));
		// Page by page, and in the UK without a count cookie: the sentinel, as /flags evaluates them.
		for (const country of ["BE", null, "GB", "DE"]) {
			expect(await cookielessIdOf(feed, page("198.51.100.7"), NOW, country)).toBe(
				"$posthog_cookieless",
			);
		}
	});

	it("keeps a cookieless visit where the project keeps visits, as /flags keeps their browser's", async () => {
		const definitions = definitionsOf(flagsFor(4), {
			"107": { mode: "visits", control: "control" },
			"108": { mode: "visits", control: "control" },
			"109": { mode: "visits", control: "control" },
		});
		const plain = feedOf(definitions) as NonNullable<ReturnType<typeof feedOf>>;
		const feed = {
			...plain,
			cookieless: { mode: 2, salts: {}, strict: ["DE"] },
		} as typeof plain;
		// The UK, France, the Netherlands and Switzerland by default; never a strict country.
		expect(visitOf(feed, "GB", undefined)).toEqual({ kept: {}, draw: true });
		expect(visitOf(feed, "FR", { "107": "test" })).toEqual({ kept: { "107": "test" }, draw: true });
		expect(visitOf(feed, "DE", undefined)).toBeUndefined();
		expect(visitOf(feed, "US", undefined)).toBeUndefined();
		expect(visitOf(feed, null, undefined)).toBeUndefined();
		expect(visitOf({ ...feed, consent: { ...feed.consent, visit: ["DE"] } }, "DE", undefined)).toBe(
			undefined,
		);
		// A feed from before `visit` keeps none.
		const { visit: _, ...before } = feed.consent;
		expect(visitOf({ ...feed, consent: before }, "GB", undefined)).toBeUndefined();

		// Drawn, and kept: what the page shows, its cookie told, and shown again from it.
		const drawn = await localFlags(
			feed,
			{ distinctId: "day-hash", cookieless: true, visit: { kept: {}, draw: true } },
			{ cf: { country: "GB" }, now: NOW },
		);
		expect(Object.keys(drawn.visit ?? {}).sort()).toEqual(["107", "108", "109"]);
		const again = await localFlags(
			feed,
			{
				distinctId: "another-day-hash",
				cookieless: true,
				visit: { kept: drawn.visit ?? {}, draw: true },
			},
			{ cf: { country: "GB" }, now: NOW },
		);
		expect(again.visit).toEqual(drawn.visit);
		const experiments = (flags: Record<string, unknown>) =>
			Object.fromEntries(Object.entries(flags).filter(([key]) => key.startsWith("experiment-")));
		expect(experiments(again.response.flags)).toEqual(experiments(drawn.response.flags));
		// Without a visit kept, held in every control, nothing to keep.
		const held = await localFlags(
			feed,
			{ distinctId: "day-hash", cookieless: true },
			{ cf: { country: "DE" }, now: NOW },
		);
		expect(held.visit).toBeUndefined();
		expect(held.variants).toEqual({});
	});

	it("carries a router's routes in links as /flags does: drawn on landing, shown again from the page address, never held", async () => {
		const router: StoredFlag = {
			id: 90,
			key: "router-hero",
			name: "",
			active: true,
			deleted: false,
			filters: {
				version: 2,
				return_type: "string",
				default_value: null,
				rules: [
					{
						id: ruleId(90),
						rule_type: "experiment",
						targeting: {
							properties: [
								{ type: "person", key: "$request.ad_group", operator: "exact", value: ["111"] },
							],
						},
						experiment_id: 40,
						paused: false,
						rollout_percentage: 100,
						on_rollout_miss: "return_default",
						assignment_algorithm: "sha1_60_v1",
						seed: "route-brand",
						metadata: { router: true, route: "brand" },
						variants: [
							{ key: "control", weight: 0, value: "standard" },
							{ key: "brand_hero", weight: 100, value: "brand" },
						],
					},
				],
			},
		} as unknown as StoredFlag;
		const definitions = definitionsOf([router], {
			"40": { mode: "links", control: "control" },
		});
		const plain = feedOf(definitions) as NonNullable<ReturnType<typeof feedOf>>;
		const feed = { ...plain, cookieless: { mode: 2, salts: {}, strict: ["DE"] } } as typeof plain;
		// Never held, in a strict country or where no visitor is made of them.
		expect(strictlyHeld(feed, "DE")).toEqual([]);
		expect(strictlyHeld(feed, null)).toEqual([]);
		const landed = await localFlags(
			feed,
			{ distinctId: "$posthog_cookieless", cookieless: true, links: { kept: {}, draw: true } },
			{
				request: new Request("https://www.shop.example/landing?plv_ag=111"),
				cf: { country: "DE" },
				now: NOW,
			},
		);
		expect(landed.response.links).toEqual({ "40": "brand.brand_hero" });
		expect(landed.variants).toEqual({ "router-hero": "brand_hero" });
		// A later page, its address carrying the route: shown again, as /flags shows its browser.
		const later = await localFlags(
			feed,
			{
				distinctId: "$posthog_cookieless",
				cookieless: true,
				links: { kept: landed.response.links ?? {}, draw: true },
			},
			{
				request: new Request("https://www.shop.example/pricing?plv_rt=40%3Dbrand.brand_hero"),
				cf: { country: "DE" },
				now: NOW,
			},
		);
		expect(later.variants).toEqual({ "router-hero": "brand_hero" });
		// Without links, held in its control.
		const held = await localFlags(
			feed,
			{ distinctId: "$posthog_cookieless", cookieless: true },
			{
				request: new Request("https://www.shop.example/landing?plv_ag=111"),
				cf: { country: "DE" },
				now: NOW,
			},
		);
		expect(held.response.links).toBeUndefined();
		expect(held.variants).toEqual({});
	});

	it("shows a person carried from a kept visit what it kept", async () => {
		const definitions = definitionsOf(flagsFor(4), {
			"107": { mode: "visits", control: "control" },
		});
		const deployment = crypto.getRandomValues(new Uint8Array(32));
		const key = await carryKeyFor(deployment, "site");
		const feed = feedOf(definitions, encodeCarryKey(key)) as NonNullable<ReturnType<typeof feedOf>>;
		const rule = flagsFor(4)
			.flatMap((flag) => flag.filters.rules)
			.find((one) => one.rule_type === "experiment" && one.experiment_id === 107);
		const variants = rule && rule.rule_type === "experiment" ? rule.variants.map((v) => v.key) : [];
		for (const kept of variants) {
			const token = await sealCarry(key, "site", {
				hash: "day-hash",
				held: [],
				kept: { "107": kept },
			});
			const answered = await localFlags(
				feed,
				{ distinctId: "person", cookielessCarry: token },
				{ cf: { country: "FR" }, now: NOW },
			);
			const shown = answered.response.flags["experiment-7"] as {
				reason: { code: string };
				metadata: { variant_key?: string };
			};
			// A paused rule shows its default, as it would anyone: else what the visit kept.
			if (shown.reason.code !== "experiment_paused") {
				expect(shown.metadata.variant_key).toBe(kept);
			}
			expect(answered.visit).toBeUndefined();
		}
	});

	it("reads the page's own request as /flags reads its browser's: $request.*, never a cache key", async () => {
		const on = (n: number, key: string, value: unknown) =>
			stored(n, `request-${n}`, {
				version: 2,
				return_type: "boolean",
				default_value: false,
				rules: [
					{
						id: ruleId(n),
						rule_type: "targeted_release",
						targeting: {
							properties: [{ type: "person", key, operator: "exact", value }] as Predicate[],
						},
						value: true,
					} as Rule,
				],
			});
		const flags = [
			on(1, "$request.utm_campaign", "spring"),
			on(2, "$request.returning", true),
			on(3, "$request.country", "FR"),
			on(4, "$request.referrer_host", "www.google.com"),
		];
		const feed = feedOf(definitionsOf(flags)) as NonNullable<ReturnType<typeof feedOf>>;
		const page = new Request("https://shop.example/landing?utm_campaign=spring&gclid=abc", {
			headers: { referer: "https://www.google.com/search?q=shoes", "user-agent": "Mozilla/5.0" },
		});
		const values = async (returning: boolean | undefined, request?: Request) => {
			const local = await localFlags(
				feed,
				{ distinctId: "v", returning },
				{ request, cf: { country: "FR" }, now: NOW },
			);
			return Object.fromEntries(
				Object.entries(local.response.flags as Record<string, { value: unknown }>).map(
					([key, record]) => [key, record.value],
				),
			);
		};
		expect(await values(true, page)).toEqual({
			"request-1": true,
			"request-2": true,
			"request-3": true,
			"request-4": true,
		});
		// A first visit is not returning; and without the page, nothing of it is read.
		expect((await values(false, page))["request-2"]).toBe(false);
		// Where the site's browser asks /flags with `geoip_disable`, its place is no rule's here either:
		// neither `$request.country` nor `$geoip_country_code`, as /flags leaves both out.
		const placed = [...flags, on(5, "$geoip_country_code", "FR")];
		const placedFeed = feedOf(definitionsOf(placed)) as NonNullable<ReturnType<typeof feedOf>>;
		const unplaced = await localFlags(
			placedFeed,
			{ distinctId: "v", returning: true },
			{ request: page, cf: { country: "FR" }, now: NOW, geoipDisable: true },
		);
		expect(unplaced.response.flags).toMatchObject({
			"request-1": { value: true },
			"request-3": { value: false },
		});
		// The place left out, a rule on `$geoip_*` reads the stored person: left to the browser.
		expect(unplaced.response.flags).not.toHaveProperty("request-5");
		const placedToo = await localFlags(
			placedFeed,
			{ distinctId: "v", returning: true },
			{ request: page, cf: { country: "FR" }, now: NOW },
		);
		expect(placedToo.response.flags).toMatchObject({
			"request-3": { value: true },
			"request-5": { value: true },
		});
		expect(await values(true)).toMatchObject({ "request-1": false, "request-4": false });
		// What is sent of the page is what the browser library sends: the click id by its name.
		expect(pageFactsOf(page, true)).toEqual({
			url: "https://shop.example/landing?utm_campaign=spring&gclid=1",
			referrer: "https://www.google.com",
			returning: true,
		});
		expect(pageFactsOf(new Request("https://shop.example/#top"))).toEqual({
			url: "https://shop.example/",
			referrer: "",
		});
	});

	it("shows the page's experiments as anyone shown its variants is shown them: a variant, else the control, by the vector alone", async () => {
		const definitions = definitionsOf(flagsFor(5), {
			"107": { mode: "control", control: "control" },
			"108": { mode: "control", control: "control" },
			"109": { mode: "control", control: "control" },
		});
		const feed = feedOf(definitions) as NonNullable<ReturnType<typeof feedOf>>;
		const running = feed.flags.filter((flag) =>
			flag.filters.rules.some((rule) => rule.rule_type === "experiment" && !rule.paused),
		);
		expect(running.length).toBeGreaterThan(0);
		const byVector = new Map<string, string>();
		let missed = 0;
		for (let n = 0; n < 80; n++) {
			const local = await localFlags(
				feed,
				{ distinctId: `v-${n}` },
				{ cf: { country: "US" }, now: NOW },
			);
			const shown = shownExperiments(feed, local.variants);
			// Every running experiment: the visitor's variant where it is one, else the control.
			expect(Object.keys(shown).sort(), `v-${n}`).toEqual(running.map((flag) => flag.key).sort());
			for (const flag of running) {
				const variant = local.variants[flag.key] ?? "control";
				const rule = flag.filters.rules[0] as { variants: Array<{ key: string; value: unknown }> };
				expect(shown[flag.key], `v-${n} ${flag.key}`).toEqual({
					variant,
					value: rule.variants.find((arm) => arm.key === variant)?.value,
					// The control said so, which a navigation in the browser shows a visitor in no arm.
					...(variant === "control" ? { control: true } : {}),
				});
				const record = (local.response.flags as Record<string, { reason: { code: string } }>)[
					flag.key
				];
				if (record?.reason.code !== "experiment_split") missed++;
			}
			// Nothing of the visitor's: two visitors shown the same variants are shown the same.
			const vector = variantVector(local.variants);
			const seen = byVector.get(vector);
			if (seen !== undefined) expect(JSON.stringify(shown), `v-${n}`).toBe(seen);
			byVector.set(vector, JSON.stringify(shown));
		}
		// Some were in no arm (a rollout's miss), and were shown the control all the same.
		expect(missed).toBeGreaterThan(0);
		expect(shownExperiments(feed, {}, ["rollout-1"])).toEqual({});
		const named = running[0]?.key as string;
		expect(Object.keys(shownExperiments(feed, {}, [named]))).toEqual([named]);
	});

	it("counts the pages a route's experiments can make, paused and inactive ones aside", () => {
		const flags = flagsFor(3);
		const feed = feedOf(definitionsOf(flags)) as NonNullable<ReturnType<typeof feedOf>>;
		const arms = (key: string) => {
			const flag = flags.find((one) => one.key === key);
			const rule = flag?.filters.rules[0] as { paused: boolean; variants: unknown[] };
			return rule.paused ? 1 : rule.variants.length;
		};
		const all = arms("experiment-7") * arms("experiment-8") * arms("experiment-9");
		expect(pagesOf(feed)).toBe(all);
		expect(pagesOf(feed, ["experiment-7", "rollout-1"])).toBe(arms("experiment-7"));
		expect(pagesOf(feed, ["rollout-1"])).toBe(1);
		const off = { ...feed, flags: feed.flags.map((flag) => ({ ...flag, active: false })) };
		expect(pagesOf(off)).toBe(1);
	});

	it("reads a page's request as a bot's only where it says so for certain", () => {
		const page = (headers: Record<string, string>, cf?: unknown) => {
			const request = new Request("https://shop.example.test/", { headers });
			if (cf !== undefined) Object.defineProperty(request, "cf", { value: cf });
			return request;
		};
		const chrome =
			"Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36";
		expect(isBotRequest(page({ "user-agent": chrome }))).toBe(false);
		expect(
			isBotRequest(
				page({
					"user-agent": "Mozilla/5.0 (compatible; Googlebot/2.1; +http://www.google.com/bot.html)",
				}),
			),
		).toBe(true);
		expect(isBotRequest(page({ "user-agent": "curl/8.7.1" }))).toBe(true);
		expect(
			isBotRequest(
				page({ "user-agent": chrome }, { botManagement: { score: 1, verifiedBot: true } }),
			),
		).toBe(true);
		// A low score is a sign, never certain.
		expect(
			isBotRequest(
				page({ "user-agent": chrome }, { botManagement: { score: 1, verifiedBot: false } }),
			),
		).toBe(false);
	});

	it("is read only in the version this reader knows, whole", () => {
		const feed = feedOf(definitionsOf(flagsFor(1)));
		expect(readLocalFeed({ ...feed, version: 2 })).toBeNull();
		expect(readLocalFeed({ ...feed, project: "" })).toBeNull();
		expect(readLocalFeed({ ...feed, weekStart: "friday" })).toBeNull();
		expect(readLocalFeed(null)).toBeNull();
	});

	it("decides consent by the project's rule as remote config does", () => {
		const rule = consentRuleOf(null, true);
		expect(requiredFor(rule, "DE")).toBe(true);
		expect(requiredFor(rule, "US")).toBe(false);
		expect(requiredFor(rule, null)).toBe(true);
		expect(requiredFor(consentRuleOf(["US"], false), null)).toBe(false);
		expect(requiredFor(consentRuleOf(true, false), "JP")).toBe(true);
	});
});

describe("a bandit's contextual policy, from the local flags feed", () => {
	it("scores each visitor as /flags does: the same arm, allocation, propensity and context, none in a strict country", async () => {
		const DAY = 86_400_000;
		const flag = stored(21, "policy", {
			version: 2,
			return_type: "string",
			default_value: null,
			rules: [
				{
					id: ruleId(21),
					rule_type: "experiment",
					targeting: { properties: [] },
					experiment_id: 121,
					paused: false,
					rollout_percentage: 100,
					on_rollout_miss: "return_default",
					assignment_algorithm: "sha1_60_v1",
					seed: "policy-seed",
					variants: [
						{ key: "control", weight: 20, value: "control" },
						{ key: "a", weight: 40, value: "a" },
						{ key: "b", weight: 40, value: "b" },
					],
				} as Rule,
			],
		});
		const keys = ["control", "a", "b"];
		const arm = (key: string, base: number, mobile: number, paid: number) => ({
			key,
			m: Array.from({ length: 34 }, (_, i) =>
				i === 0 ? base : i === 1 ? mobile : i === 4 ? paid : 0,
			),
			s: Array.from({ length: 34 }, () => 0.2),
		});
		const definitions: Definitions = {
			...definitionsOf([flag], { "121": { mode: "control", control: "control" } }),
			bandits: {
				"121": {
					keys,
					versions: [{ version: 1, from: null, weights: [20, 40, 40] }],
					contextual: {
						holdout: 5,
						uniform: 10,
						strict: ["DE"],
						versions: [
							{
								version: 4,
								from: NOW - 2 * DAY,
								at: NOW - 2 * DAY,
								arms: [arm("control", -2, 0, 0), arm("a", -2.2, 0.6, 0), arm("b", -2.3, 0, 0.7)],
							},
						],
					},
				},
			},
		};
		const feed = feedOf(definitions) as NonNullable<ReturnType<typeof feedOf>>;
		const idAt = (ms: number, n: number) => {
			const hex = ms.toString(16).padStart(12, "0");
			return `${hex.slice(0, 8)}-${hex.slice(8)}-7000-8000-${n.toString(16).padStart(12, "0")}`;
		};
		const agents = [
			"Mozilla/5.0 (iPhone; CPU iPhone OS 17_0 like Mac OS X) AppleWebKit/605.1.15 Mobile/15E148",
			"Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 Chrome/130.0",
		];
		const pages = [
			["https://site.example/?utm_source=google&utm_medium=cpc&gclid=x", "https://www.google.com/"],
			["https://site.example/pricing", ""],
		];
		const pick = random(121);
		const allocations: Record<string, number> = {};
		let strictSeen = 0;
		for (let n = 0; n < 160; n++) {
			const country = pick.pick(["US", "FR", "DE"]);
			const [url, referrer] = pick.pick(pages) as [string, string];
			const request = new Request(url, {
				headers: {
					"user-agent": pick.pick(agents),
					"accept-language": "en-US,en;q=0.9",
					...(referrer ? { referer: referrer } : {}),
				},
			});
			const distinctId = idAt(NOW - DAY + n * 1_000, n);
			const ask: FlagsAsk = {
				token: null,
				distinctId,
				personProperties: {},
				groups: {},
				groupProperties: {},
				runtime: "client",
				disableFlags: false,
				geoipDisable: false,
				request: requestPropertiesOf({
					headers: request.headers,
					place: { country },
					page: pageFactsOf(request, undefined),
					bot: false,
				}),
			};
			const evaluation = await answerFlags(
				ask,
				runtimeOf("client", new Headers()),
				{
					definitions: async () => definitions,
					person: async () => null,
					group: async () => null,
					timezone: "UTC",
					geoip: geoipProperties({ country }),
				},
				NOW,
			);
			const expected = v3Records(evaluation.flags);
			const local = await localFlags(feed, { distinctId }, { request, cf: { country }, now: NOW });
			expect(local.response.flags.policy).toEqual(expected.policy);
			const policy = (
				expected.policy as { metadata: { policy?: { allocation: string; context: string } } }
			).metadata.policy;
			if (country === "DE") {
				expect(policy).toBeUndefined();
				strictSeen++;
			} else {
				if (!policy) throw new Error("a policy's decision expected");
				allocations[policy.allocation] = (allocations[policy.allocation] ?? 0) + 1;
				expect(policy.context).toMatch(/^\d{9}$/u);
			}
		}
		expect(strictSeen).toBeGreaterThan(30);
		expect(Object.keys(allocations).sort()).toEqual(["holdout", "policy", "uniform"]);
	});
});

describe("a bandit's carried visitor, from the local flags feed", () => {
	it("splits them after their yes as their visit was, by its version, as /flags does", async () => {
		const DAY = 86_400_000;
		const deployment = crypto.getRandomValues(new Uint8Array(32));
		const key = await carryKeyFor(deployment, "site");
		const flag = stored(22, "bandit", {
			version: 2,
			return_type: "string",
			default_value: null,
			rules: [
				{
					id: ruleId(22),
					rule_type: "experiment",
					targeting: { properties: [] },
					experiment_id: 122,
					paused: false,
					rollout_percentage: 100,
					on_rollout_miss: "return_default",
					assignment_algorithm: "sha1_60_v1",
					seed: "bandit-seed",
					variants: [
						{ key: "control", weight: 20, value: "control" },
						{ key: "a", weight: 70, value: "a" },
						{ key: "b", weight: 10, value: "b" },
					],
				} as Rule,
			],
		});
		const definitions: Definitions = {
			...definitionsOf([flag], { "122": { mode: "visit_days", control: "control" } }),
			bandits: {
				"122": {
					keys: ["control", "a", "b"],
					versions: [
						{ version: 1, from: null, weights: [20, 40, 40] },
						{ version: 2, from: NOW - 3 * DAY, weights: [20, 70, 10] },
					],
				},
			},
		};
		const feed = feedOf(definitions, encodeCarryKey(key)) as NonNullable<ReturnType<typeof feedOf>>;
		const idAt = (ms: number, n: number) => {
			const hex = ms.toString(16).padStart(12, "0");
			return `${hex.slice(0, 8)}-${hex.slice(8)}-7000-8000-${n.toString(16).padStart(12, "0")}`;
		};
		for (let n = 0; n < 60; n++) {
			const visit = { hash: `cookieless_day${n}`, held: [] };
			// Their visit's own split, cookieless, by its daily hash.
			const during = await server(definitions, visit.hash, { country: "US" }, undefined);
			const distinctId = idAt(NOW, n);
			const expected = await server(
				definitions,
				distinctId,
				{ country: "US" },
				{
					hashKey: visit.hash,
					held: visit.held,
				},
			);
			const local = await localFlags(
				feed,
				{ distinctId, cookielessCarry: await sealCarry(key, "site", visit) },
				{ cf: { country: "US" }, now: NOW },
			);
			expect(local.response.flags.bandit).toEqual(expected.bandit);
			expect(expected.bandit?.metadata).toMatchObject({
				variant_key: during.bandit?.metadata.variant_key,
				weights_version: 1,
			});
		}
	});
});
