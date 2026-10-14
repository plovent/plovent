/**
 * PostHog's own test vectors for Rules v2, from its SDK test harness,
 * vendored in `conformance/flag-rules` (MIT, © 2025 PostHog Inc.):
 * - every hash vector, threshold, variant boundary and seed parity row;
 * - every case of the person boolean evaluation corpus, by family;
 * - every case of the string, number and object evaluation corpus, by
 *   family; its legacy rendering is `packages/edge/test/flags.test.ts`'s;
 * - every config fixture, valid and invalid.
 * The harness derived them by hand and from PostHog's Rust service; this
 * evaluator must agree with each.
 */

import { createHash } from "node:crypto";
import { readdirSync, readFileSync } from "node:fs";
import { Zone } from "@plovent/query";
import { describe, expect, it } from "vitest";
import { checkConfig } from "./config.ts";
import type { Definitions } from "./definitions.ts";
import { evaluateRules, type RuleContext } from "./evaluate.ts";
import { hash01, selectVariant, truncated } from "./hash.ts";
import { answerFlags, readFlagsRequest } from "./serve.ts";
import type { StoredFlag } from "./store.ts";
import type { Config, Outcome } from "./types.ts";

const vendored = (path: string) =>
	new URL(`../../../conformance/flag-rules/${path}`, import.meta.url).pathname;

/** A vendored file, checked against the contract's own checksum index first. */
function contract(path: string) {
	const bytes = readFileSync(vendored(path));
	const listed = readFileSync(vendored("SHA256SUMS"), "utf8")
		.split("\n")
		.find((line) => line.endsWith(`  ${path}`));
	expect(listed, path).toBeDefined();
	expect(createHash("sha256").update(bytes).digest("hex"), path).toBe(listed?.slice(0, 64));
	return JSON.parse(new TextDecoder().decode(bytes));
}

/** A binary64's bits as the corpus writes them. */
function hex(value: number): string {
	const view = new DataView(new ArrayBuffer(8));
	view.setFloat64(0, value);
	return view.getBigUint64(0).toString(16).padStart(16, "0");
}

/** The binary64 the corpus writes as bits. */
function fromHex(bits: string): number {
	const view = new DataView(new ArrayBuffer(8));
	view.setBigUint64(0, BigInt(`0x${bits}`));
	return view.getFloat64(0);
}

const utf8Hex = (text: string) =>
	[...new TextEncoder().encode(text)].map((byte) => byte.toString(16).padStart(2, "0")).join("");

describe("the vendored contract", () => {
	it("is the contract's, file by file, as its checksum index lists it", () => {
		const walk = (dir: string): string[] =>
			readdirSync(vendored(dir), { withFileTypes: true }).flatMap((entry) =>
				entry.isDirectory() ? walk(`${dir}${entry.name}/`) : [`${dir}${entry.name}`],
			);
		const files = walk("").filter((path) => !["README.md", "LICENSE", "SHA256SUMS"].includes(path));
		expect(files.length).toBe(52);
		for (const path of files) contract(path);
	});
});

describe("the sha1_60_v1 hash, against PostHog's vectors", () => {
	const vectors = contract("corpus/hash_sha1_60_v1.json");

	it("computes every vector to the bit, and every rollout check it records", async () => {
		expect(vectors.vectors.length).toBe(11);
		for (const v of vectors.vectors) {
			const h = await hash01(v.prefix, v.identifier, v.salt);
			expect(hex(h), v.id).toBe(v.hash01_binary64_hex);
			for (const check of v.rollout_checks ?? []) {
				const included = check.rollout_percentage === 100 || h <= check.rollout_percentage / 100;
				expect(included, `${v.id} at ${check.rollout_percentage}`).toBe(check.included);
			}
		}
	});

	it("keeps a hash equal to the threshold in, and picks variants as Rules v2 does", () => {
		for (const t of vectors.threshold_vectors) {
			const included = t.rollout_percentage === 100 || t.hash01 <= t.rollout_percentage / 100;
			expect(included, t.id).toBe(t.included);
		}
		expect(vectors.variant_vectors.length).toBe(8);
		for (const v of vectors.variant_vectors) {
			const variants = (v.variants as { key: string; rollout_percentage: number }[]).map(
				(variant) => ({ key: variant.key, weight: variant.rollout_percentage }),
			);
			// Past the last boundary, Rules v2 takes the last variant where v1 took none.
			expect(selectVariant(v.hash01, variants).key, v.id).toBe(v.v2_selected ?? v.selected);
		}
	});

	it("hashes a converted flag's seed as v1 hashed its key", async () => {
		expect(vectors.seed_parity.length).toBe(5);
		for (const row of vectors.seed_parity) {
			if (row.identifier === null) continue;
			expect(row.v2.input, row.id).toBe(`${row.v2.prefix}${row.identifier}${row.v2.salt}`);
			const v2 = await hash01(row.v2.prefix, row.identifier, row.v2.salt);
			expect(v2, row.id).toBe(row.hash01);
			if (row.identical_bytes) expect(row.v2.input, row.id).toBe(row.v1_input);
		}
	});
});

interface Case {
	id: string;
	family: string;
	flag: { key: string; name: string; active: boolean; deleted: boolean; requested: boolean };
	config: Record<string, unknown>;
	context: {
		identifier: string;
		properties: Record<string, unknown> | null;
		properties_complete: boolean;
		timezone: string;
		explicit_exact_matching: boolean;
		now: string;
	};
	expected: Record<string, unknown>;
	hash_evidence?: {
		identifier: string;
		input_utf8_hex: string;
		hash01_binary64_hex: string;
		threshold_binary64_hex: string;
	};
	white_box?: { hash01_binary64_hex: string; threshold_binary64_hex: string; relation: string };
}

const contextOf = (c: Case): RuleContext => ({
	identifier: c.context.identifier,
	properties: c.context.properties,
	complete: c.context.properties_complete,
	matching: {
		zone: Zone.of(c.context.timezone),
		now: Date.parse(c.context.now),
		explicit: c.context.explicit_exact_matching,
	},
});

/** An outcome as the corpus writes one: every field, and no other. */
function asExpected(outcome: Outcome): Record<string, unknown> {
	switch (outcome.reason) {
		case "error":
			return { status: "error", error: outcome.error };
		case "no_rule_match":
			return { status: "success", value: outcome.value, reason: outcome.reason };
		case "targeting_match":
		case "rollout_miss":
			return {
				status: "success",
				value: outcome.value,
				reason: outcome.reason,
				rule: outcome.rule,
			};
		default:
			return { status: "outside the corpus", outcome };
	}
}

describe("the person boolean evaluation corpus, family by family", () => {
	const corpus = contract("corpus/v2_boolean_evaluation.json");
	const cases = corpus.cases as Case[];
	const family = (name: string) => cases.filter((c) => c.family === name);

	it("has every case", () => {
		expect(corpus.corpus_version).toBe("1.0.0");
		expect(cases.length).toBe(135);
		expect(
			Object.fromEntries(
				[
					"ordering",
					"properties",
					"context",
					"errors",
					"hashing",
					"white_box",
					"eligibility",
					"parser",
				].map((name) => [name, family(name).length]),
			),
		).toEqual({
			ordering: 18,
			properties: 67,
			context: 8,
			errors: 6,
			hashing: 21,
			white_box: 10,
			eligibility: 3,
			parser: 2,
		});
	});

	for (const name of ["ordering", "properties", "context", "errors", "hashing"]) {
		describe(name, () => {
			for (const c of family(name)) {
				it(c.id, async () => {
					const { config, problems } = checkConfig(c.config);
					expect(problems).toEqual([]);
					const outcome = await evaluateRules(config as Config, contextOf(c));
					expect(asExpected(outcome)).toEqual(c.expected);
				});
			}
		});
	}

	describe("hashing evidence", () => {
		for (const c of family("hashing")) {
			const evidence = c.hash_evidence;
			if (!evidence) continue;
			it(c.id, async () => {
				const rules = (c.config.rules as { seed?: string }[]).filter((rule) => rule.seed);
				expect(rules.length).toBe(1);
				const prefix = `${rules[0]?.seed}.`;
				expect(utf8Hex(`${prefix}${truncated(evidence.identifier)}`)).toBe(evidence.input_utf8_hex);
				expect(hex(await hash01(prefix, evidence.identifier, ""))).toBe(
					evidence.hash01_binary64_hex,
				);
			});
		}
	});

	describe("white_box", () => {
		for (const c of family("white_box")) {
			it(c.id, async () => {
				const box = c.white_box as NonNullable<Case["white_box"]>;
				const hash = fromHex(box.hash01_binary64_hex);
				const threshold = fromHex(box.threshold_binary64_hex);
				const relation = hash === threshold ? "equal" : hash < threshold ? "below" : "above";
				expect(relation).toBe(box.relation);
				const { config } = checkConfig(c.config);
				const outcome = await evaluateRules(config as Config, contextOf(c), async () => hash);
				expect(asExpected(outcome)).toEqual(c.expected);
			});
		}
	});

	describe("eligibility, at the request", () => {
		for (const c of family("eligibility")) {
			it(c.id, async () => {
				const flag: StoredFlag = {
					id: 1,
					key: c.flag.key,
					name: c.flag.name,
					filters: checkConfig(c.config).config as Config,
					active: c.flag.active,
					deleted: c.flag.deleted,
					version: 1,
					evaluation_runtime: "all",
					evaluation_contexts: [],
					created_at: 0,
					updated_at: 0,
					created_by: "corpus",
				};
				const ask = readFlagsRequest({
					token: "phc_corpus",
					distinct_id: c.context.identifier,
					person_properties: c.context.properties,
					...(c.flag.requested ? {} : { flag_keys: ["another-flag"] }),
				});
				const { flags } = await answerFlags(
					ask,
					"all",
					{
						definitions: async (now): Promise<Definitions> => ({
							flags: [flag],
							cohorts: [],
							tallies: [],
							tallyZone: "UTC",
							surveys: [],
							surveysOptIn: false,
							groupTypes: {},
							revision: 1,
							read_at: now,
						}),
						person: async () => {
							throw new Error("eligibility never reads the person");
						},
						timezone: c.context.timezone,
						geoip: {},
					},
					Date.parse(c.context.now),
				);
				expect(c.expected).toEqual({ status: "omitted" });
				expect(flags.has(c.flag.key)).toBe(false);
			});
		}
	});

	describe("parser", () => {
		for (const c of family("parser")) {
			it(c.id, () => {
				const { config, problems } = checkConfig(c.config);
				expect(config).toBeNull();
				const kind = problems.every((p) => p.code === "unsupported") ? "unsupported" : "malformed";
				expect({ status: "parse_error", kind }).toEqual(c.expected);
			});
		}
	});
});

describe("the string, number and object evaluation corpus, family by family", () => {
	const corpus = contract("corpus/v2_value_evaluation.json");
	const cases = corpus.cases as Case[];
	const family = (name: string) => cases.filter((c) => c.family === name);

	it("has every case", () => {
		expect(corpus.corpus_version).toBe("1.0.0");
		expect(cases.length).toBe(49);
		expect(
			Object.fromEntries(
				["ordering", "values", "parser"].map((name) => [name, family(name).length]),
			),
		).toEqual({ ordering: 27, values: 11, parser: 11 });
	});

	for (const name of ["ordering", "values"]) {
		describe(name, () => {
			for (const c of family(name)) {
				it(c.id, async () => {
					const { config, problems } = checkConfig(c.config);
					expect(problems).toEqual([]);
					const outcome = await evaluateRules(config as Config, contextOf(c));
					expect(asExpected(outcome)).toEqual(c.expected);
				});
			}
		});
	}

	// The whole document refused: an empty string, a value of the wrong type,
	// a number past ±(2^53 − 1) at any depth, an object past 20 levels.
	describe("parser", () => {
		for (const c of family("parser")) {
			it(c.id, () => {
				const { config, problems } = checkConfig(c.config);
				expect(config).toBeNull();
				const kind = problems.every((p) => p.code === "unsupported") ? "unsupported" : "malformed";
				expect({ status: "parse_error", kind }).toEqual(c.expected);
			});
		}
	});
});

describe("the config fixtures", () => {
	const fixtures = (kind: "valid" | "invalid") =>
		readdirSync(vendored(`fixtures/config/${kind}`))
			.sort()
			.map((name) => ({ name, document: contract(`fixtures/config/${kind}/${name}`) }));

	it("has every fixture", () => {
		expect(fixtures("valid").length).toBe(8);
		expect(fixtures("invalid").length).toBe(32);
	});

	describe("valid: accepted", () => {
		for (const { name, document } of fixtures("valid")) {
			it(name, () => {
				const { config, problems } = checkConfig(document, { writing: true });
				expect(problems).toEqual([]);
				expect(config).not.toBeNull();
			});
		}
	});

	/** Refused before its own fault is reached: an unknown version, which is not built. */
	const UNSUPPORTED = new Set(["unknown_config_version.json"]);

	describe("invalid: refused as malformed", () => {
		for (const { name, document } of fixtures("invalid")) {
			it(name, () => {
				const { config, problems } = checkConfig(document);
				expect(config).toBeNull();
				const malformed = problems.filter((p) => p.code !== "unsupported");
				if (UNSUPPORTED.has(name)) expect(problems.map((p) => p.code)).toEqual(["unsupported"]);
				else expect(malformed.length).toBeGreaterThan(0);
			});
		}
	});
});
