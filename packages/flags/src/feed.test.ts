/**
 * The definitions feeds, held to the Rules v2 contract's feed and entry
 * schemas (vendored in `conformance/flag-rules`, each file checked against
 * the contract's checksum index by `corpus.test.ts`), and those schemas to the
 * contract's own 32 definitions fixtures first.
 */

import { readFileSync } from "node:fs";
import { type Schema, Validator } from "@cfworker/json-schema";
import { describe, expect, it } from "vitest";
import { definitionsFeed, legacyFeed } from "./feed.ts";
import { type CohortFields, MemoryFlagStore } from "./store.ts";

const vendored = (path: string) =>
	JSON.parse(
		readFileSync(
			new URL(`../../../conformance/flag-rules/${path}`, import.meta.url).pathname,
			"utf8",
		),
	) as Record<string, unknown>;

const SCHEMAS = ["definitions_v2", "definitions_entry", "config"].map(
	(name) => vendored(`schemas/${name}.schema.json`) as Schema,
);

/** A validator for one of the contract's schemas, with the others to resolve against. */
function validatorFor(root: string): Validator {
	const main = vendored(`schemas/${root}.schema.json`) as Schema;
	const validator = new Validator(main, "2020-12", false);
	for (const schema of SCHEMAS)
		if (schema !== main && schema.$id !== main.$id) validator.addSchema(schema);
	return validator;
}

const feedProblems = (feed: unknown) =>
	validatorFor("definitions_v2")
		.validate(feed)
		.errors.map((e) => `${e.instanceLocation}: ${e.error}`);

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

describe("the contract's definitions schemas", () => {
	for (const [file, root, count] of [
		["definitions", "definitions_entry", 23],
		["definitions_feed", "definitions_v2", 9],
	] as const) {
		it(`agree with each of its ${count} ${file} fixtures`, () => {
			const fixtures = vendored(`fixtures/wire/${file}.json`) as {
				templates: Record<string, unknown>;
				cases: {
					id: string;
					template: string;
					remove?: string[];
					set?: Record<string, unknown>;
					expected: string;
				}[];
			};
			expect(fixtures.cases.length).toBe(count);
			const validator = validatorFor(root);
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
				const valid = validator.validate(body).valid;
				if (valid !== (c.expected === "valid")) disagreements.push(c.id);
			}
			expect(disagreements).toEqual([]);
		});
	}
});

describe("the definitions feeds", () => {
	it("gives the v2 feed every flag not deleted, inactive ones too, each as the contract has it", async () => {
		let n = 0;
		const store = new MemoryFlagStore(
			() => `00000000-0000-4000-8000-${String(++n).padStart(12, "0")}`,
		);
		const person = { type: "person", key: "plan", operator: "exact", value: "pro" };
		const made = [
			await store.create(
				"beta",
				{
					filters: {
						version: 2,
						return_type: "boolean",
						default_value: false,
						rules: [
							{ rule_type: "targeted_release", targeting: { properties: [person] }, value: true },
							{
								rule_type: "percentage_rollout",
								targeting: { properties: [] },
								value: true,
								rollout_percentage: 25.5,
								on_rollout_miss: "continue",
							},
						],
					},
				},
				"admin",
				0,
			),
			await store.create(
				"layout",
				{
					active: false,
					evaluation_runtime: "server",
					filters: {
						version: 2,
						return_type: "string",
						default_value: null,
						rules: [
							{
								rule_type: "experiment",
								targeting: { properties: [] },
								experiment_id: 7,
								paused: false,
								rollout_percentage: 100,
								on_rollout_miss: "return_default",
								variants: [
									{ key: "control", weight: 50, value: "standard" },
									{ key: "test", weight: 50, value: "compact" },
								],
								holdout: { id: 3, exclusion_percentage: 10 },
							},
						],
					},
				},
				"admin",
				0,
			),
			await store.create("gone", {}, "admin", 0),
		];
		for (const written of made) expect(written).toHaveProperty("flag");
		await store.delete("gone", 1);

		const listed = await store.list();
		const feed = definitionsFeed(listed.flags, listed.cohorts, listed.groupTypes);
		expect(feedProblems(feed)).toEqual([]);
		expect(feed.flags.map((flag) => [flag.key, flag.active, flag.has_experiment])).toEqual([
			["beta", true, false],
			["layout", false, true],
		]);
		// Local evaluation assigns with the seeds, so the feed carries them.
		const [experiment] = feed.flags[1]?.filters.rules ?? [];
		expect(experiment).toMatchObject({
			seed: expect.any(String),
			holdout: { seed: expect.any(String) },
		});
	});

	it("carries each dynamic cohort the flags name, through other cohorts too, and no static one", async () => {
		const store = new MemoryFlagStore();
		const group = (values: unknown[]) => ({ properties: { type: "AND", values } });
		const plan = { type: "person", key: "plan", operator: "exact", value: "pro" };
		const cohort = async (fields: CohortFields) => {
			const written = await store.createCohort(fields, "admin", 0);
			if (!("cohort" in written)) throw new Error(JSON.stringify(written.refused));
			return written.cohort.id;
		};
		const pro = await cohort({ name: "Pro", filters: group([plan]) });
		const vips = await cohort({ name: "VIPs", is_static: true });
		const either = await cohort({
			name: "Pro or VIP",
			filters: {
				properties: {
					type: "OR",
					values: [
						{ type: "cohort", key: "id", value: pro },
						{ type: "cohort", key: "id", value: vips },
					],
				},
			},
		});
		await cohort({ name: "Unused", filters: group([plan]) });
		const made = await store.create(
			"pro-feature",
			{
				filters: {
					version: 2,
					return_type: "boolean",
					default_value: false,
					rules: [
						{
							rule_type: "targeted_release",
							targeting: { properties: [{ type: "cohort", key: "id", value: either }] },
							value: true,
						},
					],
				},
			},
			"admin",
			0,
		);
		expect(made).toHaveProperty("flag");

		const listed = await store.list();
		const feed = definitionsFeed(listed.flags, listed.cohorts, listed.groupTypes);
		expect(feedProblems(feed)).toEqual([]);
		expect(feed.cohorts).toEqual({
			[String(either)]: {
				type: "OR",
				values: [
					{ type: "cohort", key: "id", value: pro },
					{ type: "cohort", key: "id", value: vips },
				],
			},
			[String(pro)]: { type: "AND", values: [plan] },
		});
	});

	it("gives an SDK that names no version PostHog's feed, with no Rules v2 flag in it", () => {
		expect(legacyFeed()).toEqual({
			flags: [],
			group_type_mapping: {},
			cohorts: {},
			minimal_flag_called_events: false,
			property_matching_version: 2,
		});
		expect(feedProblems(legacyFeed())).toEqual([]);
	});
});
