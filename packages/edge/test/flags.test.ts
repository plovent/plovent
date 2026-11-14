/**
 * `/flags` as a PostHog SDK meets it (FLAGS.md §3): the router, a project's
 * flags in memory, and a person store that counts its reads. The v3 records
 * are held to the Rules v2 contract's producer schemas, vendored in
 * `conformance/flag-rules`, and those checks to the contract's own 150
 * response fixtures first; the v2 records to its typed corpus's legacy
 * rendering.
 */

import { type Schema, Validator } from "@cfworker/json-schema";
import { StaticTenantResolver } from "@plovent/adapters";
import type {
	Config,
	Definitions,
	FlagsPort,
	Predicate,
	Rule,
	StoredCohort,
	StoredFlag,
} from "@plovent/flags";
import type { IngestDeps } from "@plovent/ingest";
import { describe, expect, it } from "vitest";
import values from "../../../conformance/flag-rules/corpus/v2_value_evaluation.json";
import responses from "../../../conformance/flag-rules/fixtures/wire/responses.json";
import producer from "../../../conformance/flag-rules/schemas/flags_response_v3.schema.json";
import presence from "../../../conformance/flag-rules/schemas/flags_response_v3_presence.schema.json";
import { type BotOptions, handleRequest } from "../src/router.ts";

const TOKEN = "phc_flags_test";
const ORIGIN = "https://ingest.example.test/posthog";

const ruleId = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, "0")}`;

const person = (key: string, operator: string, value: unknown): Predicate =>
	({ type: "person", key, operator, value }) as Predicate;

const release = (n: number, value: boolean | string, properties: Predicate[] = []): Rule => ({
	id: ruleId(n),
	rule_type: "targeted_release",
	targeting: { properties },
	value,
});

const experiment = (
	n: number,
	fields: Partial<Extract<Rule, { rule_type: "experiment" }>> = {},
): Rule => ({
	id: ruleId(n),
	rule_type: "experiment",
	targeting: { properties: [] },
	experiment_id: 301,
	paused: false,
	rollout_percentage: 100,
	on_rollout_miss: "return_default",
	assignment_algorithm: "sha1_60_v1",
	seed: `seed-${n}`,
	variants: [
		{ key: "control", weight: 0, value: "standard" },
		{ key: "compact", weight: 100, value: "compact" },
	],
	...fields,
});

const config = (rules: Rule[], fields: Partial<Config> = {}): Config => ({
	version: 2,
	return_type: "boolean",
	default_value: false,
	rules,
	...fields,
});

function stored(
	flag: Partial<StoredFlag> & Pick<StoredFlag, "id" | "key" | "filters">,
): StoredFlag {
	return {
		name: "",
		active: true,
		deleted: false,
		version: 1,
		evaluation_runtime: "all",
		evaluation_contexts: [],
		created_at: 0,
		updated_at: 0,
		created_by: "admin",
		...flag,
	};
}

const ENTERPRISE = stored({
	id: 1,
	key: "beta-search",
	filters: config([release(1, true, [person("plan", "exact", "enterprise")])]),
});

function project(
	flags: StoredFlag[],
	stored?: Record<string, unknown> | "fails",
	extra: {
		cohorts?: StoredCohort[];
		static_cohorts?: number[];
		groupTypes?: Record<string, string>;
		groups?: Record<string, Record<string, unknown> | "fails">;
	} = {},
) {
	const reads: string[] = [];
	const port: FlagsPort = {
		definitions: async (now): Promise<Definitions> => ({
			flags,
			cohorts: extra.cohorts ?? [],
			tallies: [],
			tallyZone: "UTC",
			surveys: [],
			surveysOptIn: false,
			groupTypes: extra.groupTypes ?? {},
			revision: 1,
			read_at: now,
		}),
		person: async (distinctId) => {
			reads.push(distinctId);
			if (stored === "fails") throw new Error("the object is away");
			return stored
				? {
						properties: stored,
						...(extra.static_cohorts ? { static_cohorts: extra.static_cohorts } : {}),
					}
				: null;
		},
		group: async (type, key) => {
			reads.push(`${type}:${key}`);
			const found = extra.groups?.[`${type}:${key}`];
			if (found === "fails") throw new Error("the object is away");
			return found ?? null;
		},
		timezone: "UTC",
		geoip: { $geoip_country_code: "DE", $geoip_country_name: "Germany" },
	};
	const ask = (
		body: unknown,
		init: {
			query?: string;
			headers?: Record<string, string>;
			method?: string;
			bots?: BotOptions;
		} = {},
	) =>
		handleRequest(
			new Request(`${ORIGIN}/flags/${init.query ?? ""}`, {
				method: init.method ?? "POST",
				headers: { "content-type": "application/json", ...init.headers },
				...(init.method === "GET" ? {} : { body: JSON.stringify(body) }),
			}),
			{
				deps: { tenants: new StaticTenantResolver(TOKEN, "p1") } as unknown as IngestDeps,
				flags: () => port,
				...(init.bots ? { bots: init.bots } : {}),
			},
		);
	return { ask, reads };
}

/** An answer, read as far as the tests read it. */
interface Answer {
	flags: Record<
		string,
		{
			enabled?: boolean;
			variant?: string | null;
			value?: unknown;
			failed?: boolean;
			reason: { code: string; condition_index: number | null; description?: string };
			metadata: Record<string, unknown>;
		}
	>;
	errorsWhileComputingFlags: boolean;
	[field: string]: unknown;
}

const json = async (response: Response) => (await response.json()) as Answer;

// The contract's producer checks for a v3 response: both schemas, map keys, and no seeds.

// The files are the contract's as vendored; `packages/flags/src/corpus.test.ts` checks their digests.
const validator = new Validator(presence as Schema, "2020-12", false);
validator.addSchema(producer as Schema);

/**
 * Keys naming an assignment seed, anywhere but among the flag keys: `seed`
 * or a name ending in it, in any case or separator, as the harness's own scan
 * reads them (`assignmentSeed`, `holdout-seed`).
 */
function seedsIn(value: unknown, path: string, flagKeys: boolean): string[] {
	if (Array.isArray(value)) return value.flatMap((item, i) => seedsIn(item, `${path}/${i}`, false));
	if (value === null || typeof value !== "object") return [];
	const named = (key: string) =>
		/(?:^|_)seed$/.test(
			key
				.replace(/^\$/, "")
				.replace(/([a-z0-9])([A-Z])/g, "$1_$2")
				.replaceAll("-", "_")
				.toLowerCase(),
		);
	return Object.entries(value).flatMap(([key, item]) => [
		...(!flagKeys && named(key) ? [`${path}/${key}`] : []),
		...seedsIn(item, `${path}/${key}`, path === "" && key === "flags"),
	]);
}

function v3Problems(body: unknown): string[] {
	const problems = validator.validate(body).errors.map((e) => `${e.instanceLocation}: ${e.error}`);
	const flags = (body as { flags?: Record<string, { key?: unknown }> }).flags ?? {};
	for (const [key, record] of Object.entries(flags)) {
		if (record?.key !== key) problems.push(`/flags/${key}/key: not the map key`);
	}
	return [...problems, ...seedsIn(body, "", false).map((path) => `${path}: an assignment seed`)];
}

/** A JSON Pointer's parent and last token. */
function pointer(root: unknown, path: string): [Record<string, unknown>, string] {
	const tokens = path
		.slice(1)
		.split("/")
		.map((t) => t.replaceAll("~1", "/").replaceAll("~0", "~"));
	const last = tokens.pop() as string;
	let parent = root as Record<string, unknown>;
	for (const token of tokens) parent = parent[token] as Record<string, unknown>;
	return [parent, last];
}

describe("the contract's v3 producer checks", () => {
	const fixtures = responses as unknown as {
		templates: Record<string, unknown>;
		cases: {
			id: string;
			template: string;
			remove?: string[];
			set?: Record<string, unknown>;
			expected: string;
		}[];
	};

	it("find a seed however it is spelled, but never in a flag's key", () => {
		const record = { key: "seed", value: true, reason: {}, metadata: {} };
		expect(seedsIn({ flags: { seed: record } }, "", false)).toEqual([]);
		for (const key of ["seed", "holdout_seed", "assignmentSeed", "holdout-seed", "Seed", "$seed"]) {
			expect(seedsIn({ flags: {}, extra: { [key]: "x" } }, "", false), key).toEqual([
				`/extra/${key}`,
			]);
		}
		expect(seedsIn({ seed: "x" }, "", false)).toEqual(["/seed"]);
	});

	it("agree with each of the contract's 150 response fixtures", () => {
		expect(fixtures.cases.length).toBe(150);
		const disagreements: string[] = [];
		for (const c of fixtures.cases) {
			const body = structuredClone(fixtures.templates[c.template]);
			for (const path of c.remove ?? []) {
				const [parent, last] = pointer(body, path);
				delete parent[last];
			}
			for (const [path, value] of Object.entries(c.set ?? {})) {
				const [parent, last] = pointer(body, path);
				parent[last] = value;
			}
			const valid = v3Problems(body).length === 0;
			if (valid !== (c.expected === "valid")) disagreements.push(c.id);
		}
		expect(disagreements).toEqual([]);
	});
});

describe("/flags", () => {
	it("answers v3 when no version is asked: the Rules v2 record, and the rule that decided it", async () => {
		const { ask, reads } = project([ENTERPRISE]);
		const response = await ask(
			{ token: TOKEN, distinct_id: "ada", person_properties: { plan: "enterprise" } },
			{ headers: { "x-request-id": "0b7e9b5a-4a5e-4c1f-9c55-8e7c0d2d7f61" } },
		);
		expect(response.status).toBe(200);
		const body = await json(response);
		expect(v3Problems(body)).toEqual([]);
		expect(body).toEqual({
			errorsWhileComputingFlags: false,
			requestId: "0b7e9b5a-4a5e-4c1f-9c55-8e7c0d2d7f61",
			evaluatedAt: expect.any(Number),
			flags: {
				"beta-search": {
					key: "beta-search",
					value: true,
					reason: { code: "targeting_match", condition_index: 0, description: "Matched rule 1" },
					metadata: {
						id: 1,
						version: 1,
						config_version: 2,
						description: null,
						payload: null,
						has_experiment: false,
						rule_type: "targeted_release",
						rule_id: ruleId(1),
					},
				},
			},
		});
		// Every property the flag reads was sent: the person is not read.
		expect(reads).toEqual([]);
		// Asked for by name, v3 and later versions are the same record.
		for (const query of ["?v=3", "?v=4"]) {
			const named = await json(
				await ask(
					{ token: TOKEN, distinct_id: "ada", person_properties: { plan: "enterprise" } },
					{ query },
				),
			);
			expect(named.flags).toEqual(body.flags);
		}
	});

	it("takes an empty version for none, as PostHog does", async () => {
		const { ask } = project([ENTERPRISE]);
		for (const query of ["?v=", "?version="]) {
			const body = await json(
				await ask(
					{ token: TOKEN, distinct_id: "ada", person_properties: { plan: "enterprise" } },
					{ query },
				),
			);
			expect(body.flags["beta-search"], query).toMatchObject({ value: true });
		}
	});

	it("evaluates only surveys' targeting flags when posthog-js asks for those alone", async () => {
		const survey = stored({
			id: 20,
			key: "survey-targeting-abc123",
			filters: config([release(1, true)]),
		});
		const { ask } = project([ENTERPRISE, survey]);
		const only = await json(
			await ask(
				{ token: TOKEN, distinct_id: "ada", person_properties: { plan: "enterprise" } },
				{ query: "?only_evaluate_survey_feature_flags=true" },
			),
		);
		expect(Object.keys(only.flags)).toEqual(["survey-targeting-abc123"]);
		const all = await json(
			await ask(
				{ token: TOKEN, distinct_id: "ada", person_properties: { plan: "enterprise" } },
				{ query: "?only_evaluate_survey_feature_flags=false" },
			),
		);
		expect(Object.keys(all.flags).sort()).toEqual(["beta-search", "survey-targeting-abc123"]);
	});

	it("folds remote config in only when asked", async () => {
		const { ask } = project([ENTERPRISE]);
		const plain = await json(await ask({ token: TOKEN, distinct_id: "ada" }));
		expect(plain.supportedCompression).toBeUndefined();
		const configured = await json(
			await ask({ token: TOKEN, distinct_id: "ada" }, { query: "?config=true" }),
		);
		expect(configured.hasFeatureFlags).toBe(true);
		expect(configured.supportedCompression).toContain("gzip-js");
		expect(v3Problems(configured)).toEqual([]);
	});

	it("gives a string flag's value, and leaves a default of null to the SDK caller", async () => {
		const layout = stored({
			id: 2,
			key: "layout",
			filters: config([release(1, "compact", [person("plan", "exact", "pro")])], {
				return_type: "string",
				default_value: null,
			}),
		});
		const { ask } = project([layout]);
		const pro = await json(
			await ask({ token: TOKEN, distinct_id: "ada", person_properties: { plan: "pro" } }),
		);
		const free = await json(
			await ask({ token: TOKEN, distinct_id: "bo", person_properties: { plan: "free" } }),
		);
		expect(v3Problems(pro)).toEqual([]);
		expect(v3Problems(free)).toEqual([]);
		expect(pro.flags.layout).toMatchObject({
			value: "compact",
			reason: { code: "targeting_match" },
		});
		expect(free.flags.layout).toMatchObject({
			value: null,
			reason: { code: "no_rule_match", condition_index: null },
		});
		expect(free.flags.layout).not.toHaveProperty("failed");
	});

	it("splits an experiment, holds people out, pauses, and misses, each with its rule", async () => {
		const flag = (key: string, id: number, rule: Rule) =>
			stored({
				id,
				key,
				filters: config([rule], { return_type: "string", default_value: "standard" }),
			});
		const { ask } = project([
			flag("split", 3, experiment(1)),
			flag(
				"held",
				4,
				experiment(1, { holdout: { id: 401, seed: "holdout-", exclusion_percentage: 100 } }),
			),
			flag("paused", 5, experiment(1, { paused: true })),
			flag("missed", 6, experiment(1, { rollout_percentage: 0 })),
		]);
		const body = await json(await ask({ token: TOKEN, distinct_id: "ada" }));
		expect(v3Problems(body)).toEqual([]);
		const common = { rule_type: "experiment", rule_id: ruleId(1), experiment_id: 301 };
		expect(body.flags.split).toMatchObject({
			value: "compact",
			reason: { code: "experiment_split", condition_index: 0 },
			metadata: { ...common, variant_key: "compact", has_experiment: true },
		});
		expect(body.flags.held).toMatchObject({
			value: "standard",
			reason: { code: "holdout" },
			metadata: { ...common, holdout_id: 401 },
		});
		expect(body.flags.paused).toMatchObject({
			value: "standard",
			reason: { code: "experiment_paused" },
		});
		expect(body.flags.missed).toMatchObject({
			value: "standard",
			reason: { code: "rollout_miss" },
		});
		expect(body.flags.missed?.metadata).not.toHaveProperty("variant_key");
	});

	it("gives a boolean experiment's arms their booleans, each with its key", async () => {
		const arm = (key: string, id: number, weights: [number, number]) =>
			stored({
				id,
				key,
				filters: config([
					experiment(1, {
						variants: [
							{ key: "control", weight: weights[0], value: false },
							{ key: "test", weight: weights[1], value: true },
						],
					}),
				]),
			});
		const { ask } = project([arm("in-control", 16, [100, 0]), arm("in-test", 17, [0, 100])]);
		const body = await json(await ask({ token: TOKEN, distinct_id: "ada" }));
		expect(v3Problems(body)).toEqual([]);
		expect(body.flags["in-control"]).toMatchObject({
			value: false,
			reason: { code: "experiment_split" },
			metadata: { experiment_id: 301, variant_key: "control" },
		});
		expect(body.flags["in-test"]).toMatchObject({ value: true, metadata: { variant_key: "test" } });
	});

	it("leaves a paused experiment's or a holdout's null default to the SDK caller, not failed", async () => {
		const unset = (key: string, id: number, rule: Rule) =>
			stored({ id, key, filters: config([rule], { default_value: null }) });
		const { ask } = project([
			unset(
				"held",
				18,
				experiment(1, { holdout: { id: 401, seed: "holdout-", exclusion_percentage: 100 } }),
			),
			unset("paused", 19, experiment(1, { paused: true })),
		]);
		const body = await json(await ask({ token: TOKEN, distinct_id: "ada" }));
		expect(v3Problems(body)).toEqual([]);
		expect(body.flags.held).toMatchObject({ value: null, reason: { code: "holdout" } });
		expect(body.flags.held).not.toHaveProperty("failed");
		expect(body.flags.paused).toMatchObject({ value: null, reason: { code: "experiment_paused" } });
	});

	it("reads the stored person only for a property the request did not send", async () => {
		const { ask, reads } = project([ENTERPRISE], { plan: "enterprise" });
		const body = await json(await ask({ token: TOKEN, distinct_id: "ada" }));
		expect(body.flags["beta-search"]?.value).toBe(true);
		expect(reads).toEqual(["ada"]);
	});

	it("fails the flags that needed the person when the person cannot be read", async () => {
		const dependent = stored({
			id: 15,
			key: "after-beta-search",
			filters: config([
				release(1, true, [
					{ type: "flag", key: "beta-search", operator: "flag_evaluates_to", value: false },
				]),
			]),
		});
		const { ask } = project([ENTERPRISE, dependent], "fails");
		const body = await json(await ask({ token: TOKEN, distinct_id: "ada" }));
		expect(v3Problems(body)).toEqual([]);
		expect(body.errorsWhileComputingFlags).toBe(true);
		expect(body.flags["beta-search"]).toMatchObject({
			value: null,
			failed: true,
			reason: { code: "error", condition_index: null },
		});
		// What depends on it has no value to read, rather than a false one.
		expect(body.flags["after-beta-search"]).toMatchObject({
			value: null,
			failed: true,
			reason: { code: "dependency_error" },
		});
	});

	it("fails a flag whose rule reaches a pattern that cannot run, where v1 said false", async () => {
		const broken = stored({
			id: 7,
			key: "broken",
			filters: config([release(1, true, [person("email", "regex", "[")]), release(2, true)]),
		});
		const { ask } = project([broken]);
		const body = await json(
			await ask({ token: TOKEN, distinct_id: "ada", person_properties: { email: "a@b.c" } }),
		);
		expect(v3Problems(body)).toEqual([]);
		expect(body.errorsWhileComputingFlags).toBe(true);
		expect(body.flags.broken).toMatchObject({
			value: null,
			failed: true,
			reason: { code: "error", condition_index: null },
		});
	});

	it("evaluates only the flags asked for, and what they depend on", async () => {
		const dependent = stored({
			id: 8,
			key: "beta-search-suggestions",
			filters: config([
				release(1, true, [
					{ type: "flag", key: "beta-search", operator: "flag_evaluates_to", value: true },
				]),
			]),
		});
		const other = stored({ id: 9, key: "unrelated", filters: config([release(1, true)]) });
		const { ask } = project([ENTERPRISE, dependent, other]);
		const body = await json(
			await ask({
				token: TOKEN,
				distinct_id: "ada",
				person_properties: { plan: "enterprise" },
				flag_keys: ["beta-search-suggestions"],
			}),
		);
		expect(Object.keys(body.flags).sort()).toEqual(["beta-search", "beta-search-suggestions"]);
		expect(body.flags["beta-search-suggestions"]?.value).toBe(true);
	});

	it("fails a flag that depends on one that is gone", async () => {
		const orphan = stored({
			id: 10,
			key: "orphan",
			filters: config([
				release(1, true, [
					{ type: "flag", key: "gone", operator: "flag_evaluates_to", value: true },
				]),
			]),
		});
		const { ask } = project([orphan]);
		const body = await json(await ask({ token: TOKEN, distinct_id: "ada" }));
		expect(v3Problems(body)).toEqual([]);
		expect(body.flags.orphan).toMatchObject({
			value: null,
			failed: true,
			reason: { code: "dependency_error", condition_index: null },
		});
	});

	it("targets a cohort's people: a dynamic one's from the stored person, a static one's from their object", async () => {
		const cohort = (fields: Partial<StoredCohort> & Pick<StoredCohort, "id">): StoredCohort => ({
			name: "",
			description: "",
			is_static: false,
			filters: null,
			version: 1,
			deleted: false,
			count: null,
			created_at: 0,
			updated_at: 0,
			created_by: "admin",
			...fields,
		});
		const cohorts = [
			cohort({
				id: 1,
				filters: {
					properties: {
						type: "AND",
						values: [{ type: "person", key: "plan", operator: "exact", value: "pro" }],
					},
				},
			}),
			cohort({ id: 2, is_static: true, count: 1 }),
		];
		const inCohort = (id: number, operator: "in" | "not_in" = "in"): Predicate => ({
			type: "cohort",
			key: "id",
			value: id,
			operator,
		});
		const flags = [
			stored({ id: 20, key: "pro", filters: config([release(1, true, [inCohort(1)])]) }),
			stored({
				id: 21,
				key: "not-pro",
				filters: config([release(1, true, [inCohort(1, "not_in")])]),
			}),
			stored({ id: 22, key: "beta", filters: config([release(1, true, [inCohort(2)])]) }),
			stored({ id: 23, key: "orphan", filters: config([release(1, true, [inCohort(3)])]) }),
		];
		const { ask, reads } = project(flags, { plan: "pro" }, { cohorts, static_cohorts: [2] });
		// The stored person is read though the request sent `plan`: membership reads every
		// property. What the request sends still wins over what is stored, as for any flag.
		const body = await json(
			await ask({ token: TOKEN, distinct_id: "ada", person_properties: { plan: "free" } }),
		);
		expect(v3Problems(body)).toEqual([]);
		expect(reads).toEqual(["ada"]);
		expect(body.flags.pro).toMatchObject({ value: false, reason: { code: "no_rule_match" } });
		expect(body.flags["not-pro"]).toMatchObject({
			value: true,
			reason: { code: "targeting_match", condition_index: 0 },
		});
		expect(body.flags.beta).toMatchObject({ value: true, reason: { code: "targeting_match" } });
		expect(body.flags.orphan).toMatchObject({
			value: null,
			failed: true,
			reason: {
				code: "dependency_error",
				description: "A flag or cohort this one depends on is missing, in a cycle, or failed",
			},
		});
		const stranger = project(flags, { plan: "pro" }, { cohorts });
		const strangers = await json(await stranger.ask({ token: TOKEN, distinct_id: "grace" }));
		expect(strangers.flags.pro).toMatchObject({ value: true });
		expect(strangers.flags.beta).toMatchObject({ value: false, reason: { code: "no_rule_match" } });
	});

	it("assigns a group flag's group by the key the request names, and says when it names none", async () => {
		const companies = (rules: Rule[]): Config => ({
			...config(rules),
			aggregation_group_type_index: 0,
		});
		const pro: Predicate = {
			type: "group",
			key: "plan",
			operator: "exact",
			value: "pro",
			group_type_index: 0,
		};
		const flags = [
			stored({ id: 30, key: "company-pro", filters: companies([release(1, true, [pro])]) }),
			stored({ id: 31, key: "company-all", filters: companies([release(1, true)]) }),
		];
		const { ask, reads } = project(flags, undefined, {
			groupTypes: { "0": "company" },
			groups: { "company:acme": { plan: "pro" }, "company:globex": "fails" },
		});
		const acme = await json(
			await ask({ token: TOKEN, distinct_id: "ada", groups: { company: "acme" } }),
		);
		expect(v3Problems(acme)).toEqual([]);
		expect(acme.flags["company-pro"]).toMatchObject({
			value: true,
			reason: { code: "targeting_match", condition_index: 0 },
		});
		expect(reads).toEqual(["company:acme"]);

		const none = await json(await ask({ token: TOKEN, distinct_id: "ada" }));
		expect(v3Problems(none)).toEqual([]);
		expect(none.errorsWhileComputingFlags).toBe(false);
		expect(none.flags["company-all"]).toEqual({
			key: "company-all",
			value: null,
			reason: {
				code: "missing_group_key",
				condition_index: null,
				description: "The request names no group of the flag's group type",
			},
			metadata: {
				id: 31,
				version: 1,
				config_version: 2,
				description: null,
				payload: null,
				has_experiment: false,
			},
		});
		const legacy = await json(await ask({ token: TOKEN, distinct_id: "ada" }, { query: "?v=2" }));
		expect(legacy.flags["company-all"]).toMatchObject({
			enabled: false,
			reason: { code: "no_group_type", condition_index: null, description: "No group type" },
		});

		const away = await json(
			await ask({ token: TOKEN, distinct_id: "ada", groups: { company: "globex" } }),
		);
		expect(v3Problems(away)).toEqual([]);
		expect(away.flags["company-pro"]).toMatchObject({
			value: null,
			failed: true,
			reason: { code: "error", description: "The group's stored properties could not be read" },
		});
		expect(away.flags["company-all"]).toMatchObject({ value: true });
	});

	it("reads a group for a person flag's group property: PostHog's mixed targeting", async () => {
		const inProCompany = stored({
			id: 32,
			key: "in-a-pro-company",
			filters: config([
				release(1, true, [
					{ type: "group", key: "plan", operator: "exact", value: "pro", group_type_index: 0 },
				]),
			]),
		});
		const { ask, reads } = project([inProCompany], undefined, {
			groupTypes: { "0": "company" },
			groups: { "company:acme": { plan: "pro" } },
		});
		const member = await json(
			await ask({ token: TOKEN, distinct_id: "ada", groups: { company: "acme" } }),
		);
		expect(v3Problems(member)).toEqual([]);
		expect(member.flags["in-a-pro-company"]).toMatchObject({
			value: true,
			reason: { code: "targeting_match", condition_index: 0 },
		});
		expect(reads).toEqual(["company:acme"]);
		// A person flag assigns the person: naming no company, they are in none, and it is off.
		const alone = await json(await ask({ token: TOKEN, distinct_id: "ada" }));
		expect(alone.flags["in-a-pro-company"]).toMatchObject({
			value: false,
			reason: { code: "no_rule_match" },
		});
	});

	it("gives a number or an object as its value, zero and the empty object too", async () => {
		const flags = [
			stored({
				id: 40,
				key: "seat-limit",
				filters: { ...config([release(1, 0 as never)]), return_type: "number", default_value: 5 },
			}),
			stored({
				id: 41,
				key: "layout",
				filters: {
					...config([release(1, { theme: "dark", columns: [1, 2] } as never)]),
					return_type: "object",
					default_value: {},
				},
			}),
		];
		const { ask } = project(flags);
		const body = await json(await ask({ token: TOKEN, distinct_id: "ada" }));
		expect(v3Problems(body)).toEqual([]);
		expect(body.flags["seat-limit"]).toMatchObject({ value: 0, metadata: { payload: null } });
		expect(body.flags.layout).toMatchObject({ value: { theme: "dark", columns: [1, 2] } });

		// PostHog's SDKs read them over v=2: on, no variant, the value as the payload.
		const legacy = await json(await ask({ token: TOKEN, distinct_id: "ada" }, { query: "?v=2" }));
		expect(legacy.flags["seat-limit"]).toMatchObject({
			enabled: true,
			variant: null,
			metadata: { payload: "0" },
		});
		expect(legacy.flags.layout).toMatchObject({ enabled: true, variant: null });
		expect(JSON.parse(String(legacy.flags.layout?.metadata.payload))).toEqual({
			theme: "dark",
			columns: [1, 2],
		});
	});

	it("keeps a server-only flag from a browser, and gives it to a server SDK", async () => {
		const server = stored({
			id: 11,
			key: "server-only",
			evaluation_runtime: "server",
			filters: config([release(1, true)]),
		});
		const { ask } = project([server]);
		const browser = await json(
			await ask(
				{ token: TOKEN, distinct_id: "ada" },
				{ headers: { "user-agent": "Mozilla/5.0 (Macintosh) Chrome/140.0" } },
			),
		);
		expect(browser.flags).toEqual({});
		const node = await json(
			await ask(
				{ token: TOKEN, distinct_id: "ada" },
				{ headers: { "user-agent": "posthog-node/5.52.4" } },
			),
		);
		expect(node.flags["server-only"]?.value).toBe(true);
	});

	it("fills the location from the request, unless it is told not to", async () => {
		const german = stored({
			id: 12,
			key: "german",
			filters: config([release(1, true, [person("$geoip_country_code", "exact", "DE")])]),
		});
		const { ask } = project([german], {});
		expect((await json(await ask({ token: TOKEN, distinct_id: "ada" }))).flags.german?.value).toBe(
			true,
		);
		const off = await json(await ask({ token: TOKEN, distinct_id: "ada", geoip_disable: true }));
		expect(off.flags.german?.value).toBe(false);
	});

	it("leaves out inactive flags, which count as false to what depends on them", async () => {
		const retired = stored({
			id: 13,
			key: "retired",
			active: false,
			filters: config([release(1, true)]),
		});
		const dependent = stored({
			id: 14,
			key: "needs-retired",
			filters: config([
				release(1, true, [
					{ type: "flag", key: "retired", operator: "flag_evaluates_to", value: false },
				]),
			]),
		});
		const { ask } = project([retired, dependent]);
		const body = await json(await ask({ token: TOKEN, distinct_id: "ada" }));
		expect(Object.keys(body.flags)).toEqual(["needs-retired"]);
		expect(body.flags["needs-retired"]?.value).toBe(true);
	});

	it("answers as PostHog's service does what it will not evaluate", async () => {
		const { ask } = project([ENTERPRISE]);
		expect((await ask({ distinct_id: "ada" })).status).toBe(401);
		expect(await json(await ask({ distinct_id: "ada" }))).toMatchObject({
			code: "not_authenticated",
		});
		expect(await json(await ask({ token: "phc_someone_else", distinct_id: "ada" }))).toMatchObject({
			code: "authentication_failed",
		});
		expect((await ask({ token: TOKEN })).status).toBe(400);
		for (const query of ["?v=1", "?v=legacy"]) {
			expect((await ask({ token: TOKEN, distinct_id: "ada" }, { query })).status, query).toBe(400);
		}
		expect((await json(await ask({ token: TOKEN, disable_flags: true }))).flags).toEqual({});
		const get = await ask(null, { method: "GET" });
		expect(get.status).toBe(200);
		expect((await json(get)).flags).toEqual({});
	});

	it("tells SDKs through remote config whether there are flags to ask for", async () => {
		const remoteConfig = async (flags: StoredFlag[]) =>
			json(
				await handleRequest(new Request(`${ORIGIN}/array/${TOKEN}/config`), {
					deps: { tenants: new StaticTenantResolver(TOKEN, "p1") } as unknown as IngestDeps,
					flags: () => ({
						definitions: async (now) => ({
							flags,
							cohorts: [],
							tallies: [],
							tallyZone: "UTC",
							surveys: [],
							surveysOptIn: false,
							groupTypes: {},
							revision: 1,
							read_at: now,
						}),
						person: async () => null,
						timezone: "UTC",
						geoip: {},
					}),
				}),
			);
		expect((await remoteConfig([ENTERPRISE])).hasFeatureFlags).toBe(true);
		expect((await remoteConfig([{ ...ENTERPRISE, active: false }])).hasFeatureFlags).toBe(false);
		expect((await remoteConfig([])).hasFeatureFlags).toBe(false);
	});
});

/**
 * The legacy v2 projection, for PostHog's SDKs, which all still ask for
 * `v=2`. Delete this block with it, once they ask for v3.
 */
describe("/flags?v=2, the legacy projection", () => {
	const V2 = { query: "?v=2" };

	it("answers in PostHog's v2 shape, from the properties the request sends", async () => {
		const { ask } = project([ENTERPRISE]);
		const body = await json(
			await ask(
				{ token: TOKEN, distinct_id: "ada", person_properties: { plan: "enterprise" } },
				V2,
			),
		);
		expect(body.flags).toEqual({
			"beta-search": {
				key: "beta-search",
				enabled: true,
				variant: null,
				reason: {
					code: "condition_match",
					condition_index: 0,
					description: "Matched condition set 1",
				},
				metadata: { id: 1, version: 1, description: null, payload: null, has_experiment: false },
			},
		});
	});

	it("gives a string as the variant, and a default of null as off", async () => {
		const layout = stored({
			id: 2,
			key: "layout",
			filters: config([release(1, "compact", [person("plan", "exact", "pro")])], {
				return_type: "string",
				default_value: null,
			}),
		});
		const { ask } = project([layout]);
		const pro = { token: TOKEN, distinct_id: "ada", person_properties: { plan: "pro" } };
		const free = { token: TOKEN, distinct_id: "bo", person_properties: { plan: "free" } };
		expect((await json(await ask(pro, V2))).flags.layout).toMatchObject({
			enabled: true,
			variant: "compact",
		});
		expect((await json(await ask(free, V2))).flags.layout).toMatchObject({
			enabled: false,
			variant: null,
			reason: { code: "no_condition_match", condition_index: null },
		});
	});

	it("renders every value of the contract's typed corpus as the corpus does", async () => {
		const rows = values.cases.filter((c) => c.legacy);
		expect(rows.length).toBe(38);
		for (const c of rows) {
			const flag = stored({ id: 1, key: c.flag.key, filters: c.config as unknown as Config });
			const { ask } = project([flag]);
			const request = {
				token: TOKEN,
				distinct_id: c.context.identifier,
				person_properties: c.context.properties,
			};
			const record = (await json(await ask(request, V2))).flags[c.flag.key];
			const payload = record?.metadata.payload;
			// The corpus decodes the payload, and a record without a value is
			// read as `variant ?? enabled`, as PostHog's SDKs read one.
			expect(
				{
					enabled: record?.enabled,
					variant: record?.variant,
					value: record?.variant ?? record?.enabled,
					payload: typeof payload === "string" ? JSON.parse(payload) : payload,
				},
				c.id,
			).toEqual(c.legacy);
		}
	});

	it("gives an experiment's value, with Rules v1's reasons or the v2 ones it has no word for", async () => {
		const flag = (key: string, id: number, rule: Rule, fields: Partial<Config> = {}) =>
			stored({
				id,
				key,
				filters: config([rule], { return_type: "string", default_value: "standard", ...fields }),
			});
		const { ask } = project([
			flag("split", 3, experiment(1)),
			flag(
				"held",
				4,
				experiment(1, { holdout: { id: 401, seed: "holdout-", exclusion_percentage: 100 } }),
			),
			flag("paused", 5, experiment(1, { paused: true })),
			flag("missed", 6, experiment(1, { rollout_percentage: 0 })),
			flag("unset", 7, experiment(1, { paused: true }), { default_value: null }),
		]);
		const body = await json(await ask({ token: TOKEN, distinct_id: "ada" }, V2));
		expect(body.flags.split).toMatchObject({
			enabled: true,
			variant: "compact",
			reason: { code: "condition_match", condition_index: 0 },
			metadata: { has_experiment: true },
		});
		expect(body.flags.held).toMatchObject({
			variant: "standard",
			reason: { code: "holdout_condition_value" },
		});
		expect(body.flags.paused).toMatchObject({
			variant: "standard",
			reason: { code: "experiment_paused" },
		});
		expect(body.flags.missed).toMatchObject({
			variant: "standard",
			reason: { code: "out_of_rollout_bound" },
		});
		expect(body.flags.unset).toMatchObject({ enabled: false, variant: null });
	});

	it("gives a boolean arm its boolean as enabled: control is off, with no word for the arm", async () => {
		const arm = (key: string, id: number, weights: [number, number]) =>
			stored({
				id,
				key,
				filters: config([
					experiment(1, {
						variants: [
							{ key: "control", weight: weights[0], value: false },
							{ key: "test", weight: weights[1], value: true },
						],
					}),
				]),
			});
		const { ask } = project([arm("in-control", 16, [100, 0]), arm("in-test", 17, [0, 100])]);
		const body = await json(await ask({ token: TOKEN, distinct_id: "ada" }, V2));
		expect(body.flags["in-control"]).toMatchObject({
			enabled: false,
			variant: null,
			reason: { code: "condition_match", condition_index: 0 },
			metadata: { has_experiment: true },
		});
		expect(body.flags["in-test"]).toMatchObject({ enabled: true, variant: null });
	});

	it("names failures as PostHog's v2 records do", async () => {
		const broken = stored({
			id: 7,
			key: "broken",
			filters: config([release(1, true, [person("email", "regex", "[")])]),
		});
		const { ask } = project([ENTERPRISE, broken], "fails");
		// The request sends the email, so only the plan needs the unreadable person.
		const body = await json(
			await ask({ token: TOKEN, distinct_id: "ada", person_properties: { email: "a@b.c" } }, V2),
		);
		expect(body.errorsWhileComputingFlags).toBe(true);
		expect(body.flags["beta-search"]).toMatchObject({
			enabled: false,
			failed: true,
			reason: { code: "database_unavailable", condition_index: null },
		});
		expect(body.flags.broken).toMatchObject({
			enabled: false,
			failed: true,
			reason: { code: "flag_evaluation_error", condition_index: null },
		});
	});

	it("takes posthog-js's fallback: the body base64 in a form field", async () => {
		const body = JSON.stringify({
			token: TOKEN,
			distinct_id: "ada",
			person_properties: { plan: "enterprise" },
		});
		const response = await handleRequest(
			new Request(`${ORIGIN}/flags/?v=2`, {
				method: "POST",
				headers: { "content-type": "application/x-www-form-urlencoded" },
				body: `data=${encodeURIComponent(btoa(body))}`,
			}),
			{
				deps: { tenants: new StaticTenantResolver(TOKEN, "p1") } as unknown as IngestDeps,
				flags: () => ({
					definitions: async (now) => ({
						flags: [ENTERPRISE],
						cohorts: [],
						tallies: [],
						tallyZone: "UTC",
						surveys: [],
						surveysOptIn: false,
						groupTypes: {},
						revision: 1,
						read_at: now,
					}),
					person: async () => null,
					timezone: "UTC",
					geoip: {},
				}),
			},
		);
		expect((await json(response)).flags["beta-search"]?.enabled).toBe(true);
	});
});

describe("/flags for a bot", () => {
	const GOOGLEBOT =
		"Mozilla/5.0 AppleWebKit/537.36 (KHTML, like Gecko; compatible; Googlebot/2.1; +http://www.google.com/bot.html) Chrome/131.0.6778.204 Safari/537.36";
	const CHROME =
		"Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36";
	/** What a page's `fetch` sends beside its user agent. */
	const page = (userAgent: string) => ({
		"user-agent": userAgent,
		origin: "https://shop.example.test",
		"sec-fetch-mode": "cors",
		"sec-fetch-site": "cross-site",
	});
	const flags = () =>
		project([
			stored({
				id: 3,
				key: "checkout",
				filters: config([experiment(1)], { return_type: "string", default_value: "standard" }),
			}),
			stored({ id: 4, key: "new-nav", filters: config([release(2, true)]) }),
		]);
	const asked = { token: TOKEN, distinct_id: "ada" };

	it("is shown an experiment's control, unsplit, where a browser library's request names a crawler", async () => {
		const { ask } = flags();
		const body = await json(await ask(asked, { headers: page(GOOGLEBOT) }));
		expect(body.flags.checkout).toEqual({
			key: "checkout",
			value: "standard",
			reason: {
				code: "bot_control",
				condition_index: 0,
				description: "Rule 1 shows bots its control",
			},
			metadata: {
				id: 3,
				version: 1,
				config_version: 2,
				description: null,
				payload: null,
				has_experiment: true,
				rule_type: "experiment",
				rule_id: ruleId(1),
				experiment_id: 301,
				variant_key: "control",
			},
		});
		// A release decides for it as for anyone.
		expect(body.flags["new-nav"]).toMatchObject({
			value: true,
			reason: { code: "targeting_match" },
		});
	});

	it("is split as anyone where a person's browser asks", async () => {
		const { ask } = flags();
		const body = await json(await ask(asked, { headers: page(CHROME) }));
		expect(body.flags.checkout).toMatchObject({
			value: "compact",
			reason: { code: "experiment_split" },
			metadata: { variant_key: "compact" },
		});
	});

	it("is read for each certain sign in a browser's request: an AI agent, automation, Client Hints, an HTTP library", async () => {
		const { ask } = flags();
		for (const headers of [
			page(
				"Mozilla/5.0 AppleWebKit/537.36 (KHTML, like Gecko; compatible; GPTBot/1.2; +https://openai.com/gptbot)",
			),
			page(CHROME.replace("Chrome/", "HeadlessChrome/")),
			{ ...page(CHROME), "sec-ch-ua": '"HeadlessChrome";v="131"' },
			page("python-requests/2.32.3"),
		]) {
			const body = await json(await ask(asked, { headers }));
			expect(body.flags.checkout?.reason.code).toBe("bot_control");
		}
	});

	it("is split as anyone where only signs that add up say so", async () => {
		const { ask } = flags();
		// A user agent no browser sends, and a request with no languages: marked at capture, never certain.
		const body = await json(
			await ask(asked, {
				headers: page(
					"Mozilla/5.0 (Windows NT 10.0) AppleWebKit/537.36 Chrome/131.0.0.0 Safari/537.36",
				),
			}),
		);
		expect(body.flags.checkout?.reason.code).toBe("experiment_split");
	});

	it("never reads a server's or an app's SDK by its own user agent or headers", async () => {
		const { ask } = flags();
		for (const init of [
			// A server SDK says neither `Origin` nor `Sec-Fetch-*`.
			{ headers: { "user-agent": "python-requests/2.32.3" } },
			{ headers: { "user-agent": GOOGLEBOT } },
			// A PostHog library naming itself, whatever else it sends.
			{ headers: { ...page("posthog-node/5.1.0"), "user-agent": "posthog-node/5.1.0" } },
			// A request asking for the server's flags.
			{ headers: page(GOOGLEBOT), body: { evaluation_runtime: "server" } },
			// A site's own server through the `Site` entrypoint.
			{ headers: page(GOOGLEBOT), bots: { visitor: false } },
		]) {
			const body = await json(
				await ask(
					{ ...asked, ...("body" in init ? init.body : {}) },
					{
						headers: init.headers,
						...("bots" in init ? { bots: init.bots as BotOptions } : {}),
					},
				),
			);
			expect(body.flags.checkout?.reason.code).toBe("experiment_split");
		}
	});

	it("is shown the control where Cloudflare verified the bot its site passed on", async () => {
		const { ask } = flags();
		const verified = { visitor: true, cloudflare: { score: 1, verifiedBot: true } };
		const body = await json(await ask(asked, { headers: page(CHROME), bots: verified }));
		expect(body.flags.checkout?.reason.code).toBe("bot_control");
		const scored = { visitor: true, cloudflare: { score: 1, verifiedBot: false } };
		const person = await json(await ask(asked, { headers: page(CHROME), bots: scored }));
		expect(person.flags.checkout?.reason.code).toBe("experiment_split");
	});

	it("reads a proxied request by the name its user agent gives alone", async () => {
		const { ask } = flags();
		const proxied = (userAgent: string) => ({
			...page(userAgent),
			"x-forwarded-for": "203.0.113.9, 198.51.100.4",
			"cf-connecting-ip": "198.51.100.4",
		});
		const named = await json(await ask(asked, { headers: proxied(GOOGLEBOT) }));
		expect(named.flags.checkout?.reason.code).toBe("bot_control");
		// The proxy's own library, and Cloudflare's verdict on the proxy, are not the visitor's.
		const library = await json(
			await ask(asked, {
				headers: proxied("node-fetch/1.0"),
				bots: { visitor: true, cloudflare: { score: 1, verifiedBot: true } },
			}),
		);
		expect(library.flags.checkout?.reason.code).toBe("experiment_split");
	});

	it("is given the legacy projection's control, with the reason Rules v1 has no word for", async () => {
		const { ask } = flags();
		const body = await json(await ask(asked, { query: "?v=2", headers: page(GOOGLEBOT) }));
		expect(body.flags.checkout).toMatchObject({
			enabled: true,
			variant: "standard",
			reason: { code: "bot_control", condition_index: 0, description: "Bots shown the control" },
		});
	});
});

describe("/flags and the request's own properties, `$request.*`", () => {
	const CHROME =
		"Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36";
	const GOOGLEBOT =
		"Mozilla/5.0 AppleWebKit/537.36 (KHTML, like Gecko; compatible; Googlebot/2.1; +http://www.google.com/bot.html) Chrome/131.0.6778.204 Safari/537.36";
	/** What a page's `fetch` sends beside its user agent. */
	const browser = (userAgent = CHROME) => ({
		"user-agent": userAgent,
		"accept-language": "fr-CH, fr;q=0.9, en;q=0.8",
		origin: "https://shop.example.test",
		"sec-fetch-mode": "cors",
		"sec-fetch-site": "cross-site",
	});
	/** A flag per request property read of the visitor's own request, and one of the page's. */
	const flags = () =>
		project(
			[
				stored({
					id: 11,
					key: "visitor",
					filters: config([
						release(1, true, [
							person("$request.country", "exact", "DE"),
							person("$request.is_eu", "exact", true),
							person("$request.language", "exact", "fr"),
							person("$request.device", "exact", "desktop"),
							person("$request.bot", "exact", false),
						]),
					]),
				}),
				stored({
					id: 12,
					key: "spring",
					filters: config([
						release(2, true, [
							person("$request.utm_campaign", "exact", "spring"),
							person("$request.referrer_class", "exact", "search"),
						]),
					]),
				}),
				stored({
					id: 13,
					key: "crawler",
					filters: config([release(3, true, [person("$request.bot", "exact", true)])]),
				}),
			],
			// A person who once had them all, which no rule reads.
			{
				"$request.country": "DE",
				"$request.utm_campaign": "spring",
				"$request.referrer_class": "search",
			},
		);
	const asked = { token: TOKEN, distinct_id: "ada" };
	const landing = {
		page: {
			url: "https://shop.example.test/?utm_campaign=Spring",
			referrer: "https://www.google.de",
		},
	};

	it("reads a browser library's request's place, language, device and bot, never the person", async () => {
		const { ask, reads } = flags();
		const body = await json(await ask(asked, { headers: browser() }));
		expect(body.flags.visitor?.value).toBe(true);
		expect(body.flags.crawler?.value).toBe(false);
		expect(body.flags.spring?.value).toBe(false);
		expect(reads).toEqual([]);
	});

	it("reads the page the body names, from any caller", async () => {
		const { ask, reads } = flags();
		const fromBrowser = await json(await ask({ ...asked, ...landing }, { headers: browser() }));
		expect(fromBrowser.flags.spring?.value).toBe(true);
		const fromServer = await json(await ask({ ...asked, ...landing }));
		expect(fromServer.flags.spring?.value).toBe(true);
		expect(reads).toEqual([]);
	});

	it("says a bot is one", async () => {
		const { ask } = flags();
		const body = await json(await ask(asked, { headers: browser(GOOGLEBOT) }));
		expect(body.flags.crawler?.value).toBe(true);
		expect(body.flags.visitor?.value).toBe(false);
	});

	it("never reads a server's SDK's own headers or place: only what it sends counts", async () => {
		const { ask } = flags();
		for (const init of [
			// A server SDK says neither `Origin` nor `Sec-Fetch-*`.
			{ headers: { "user-agent": CHROME, "accept-language": "fr" } },
			// A request asking for the server's flags.
			{ headers: browser(), body: { evaluation_runtime: "server" } },
			// A PostHog library naming itself.
			{ headers: { ...browser(), "user-agent": "posthog-node/5.1.0" } },
			// A site's own server through the `Site` entrypoint.
			{ headers: browser(), bots: { visitor: false } },
		]) {
			const body = await json(
				await ask(
					{ ...asked, ...("body" in init ? init.body : {}) },
					{
						headers: init.headers,
						...("bots" in init ? { bots: init.bots as BotOptions } : {}),
					},
				),
			);
			expect(body.flags.visitor?.value).toBe(false);
			expect(body.flags.crawler?.value).toBe(false);
		}
		const sent = await json(
			await ask({
				...asked,
				person_properties: {
					"$request.country": "DE",
					"$request.is_eu": true,
					"$request.language": "fr",
					"$request.device": "desktop",
					"$request.bot": false,
				},
			}),
		);
		expect(sent.flags.visitor?.value).toBe(true);
	});

	it("takes what a browser's request sends itself over what was read of it", async () => {
		const { ask } = flags();
		const body = await json(
			await ask(
				{ ...asked, person_properties: { "$request.language": "de" } },
				{ headers: browser() },
			),
		);
		expect(body.flags.visitor?.value).toBe(false);
	});

	it("places no one where the request says `geoip_disable`", async () => {
		const { ask } = flags();
		const body = await json(await ask({ ...asked, geoip_disable: true }, { headers: browser() }));
		expect(body.flags.visitor?.value).toBe(false);
	});
});
