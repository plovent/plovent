/**
 * Experiments' variants told by their keys (API.md §5.18), over events in
 * DuckDB. A flag call carrying its variant's key — the Rules v2 contract's
 * `$feature_flag_variant` (PostHog's SDK test harness, MIT, `e32f08b`,
 * `contracts/feature_flag_rules_v2/schemas/feature_flag_called_context.schema.json`),
 * which Plovent's browser library sends too — is of that variant, so number
 * and object variants, and variants sharing a
 * value, are split as the contract has it: "Equal-valued arms remain
 * separate analytical identities through their variant keys". A v1 client's
 * call is of the variant its response reports; a call naming another
 * experiment is that one's.
 */

import { execFileSync } from "node:child_process";
import { MemoryFlagStore } from "@plovent/flags";
import { LOCAL_CATALOG } from "@plovent/query";
import { type Made, madeEngine } from "@plovent/query/made";
import { afterAll, describe, expect, it } from "vitest";
import { type ApiEnv, handleApi } from "./api.ts";
import { MemoryTokenStore } from "./tokens.ts";

function hasDuckDb(): boolean {
	try {
		execFileSync("duckdb", ["--version"], { stdio: "ignore" });
		return true;
	} catch {
		return false;
	}
}

const ADMIN = "admin-secret-for-tests";
const ENV: ApiEnv = { ADMIN_TOKEN: ADMIN, PROJECT_ID: "test" };
const NOW = Date.parse("2026-10-09T12:00:00Z");
const WINDOW = { from: "2026-10-01T00:00:00Z", to: "2026-10-09T00:00:00Z" };
const cleanups: Array<() => void> = [];
afterAll(() => {
	for (const done of cleanups) done();
});

type Json = Record<string, unknown>;

/** A flag of one experiment rule, its variants as given, split evenly. */
function experimentFlag(
	returnType: "number" | "object" | "string" | "boolean",
	experimentId: number,
	variants: { key: string; value: unknown }[],
) {
	const weight = Math.floor(100 / variants.length);
	return {
		version: 2,
		return_type: returnType,
		default_value: null,
		rules: [
			{
				rule_type: "experiment",
				experiment_id: experimentId,
				paused: false,
				targeting: { properties: [] },
				rollout_percentage: 100,
				on_rollout_miss: "return_default",
				assignment_algorithm: "sha1_60_v1",
				variants: variants.map((variant, i) => ({
					...variant,
					// Whole shares adding to 100.
					weight: i === variants.length - 1 ? 100 - weight * i : weight,
				})),
			},
		],
	};
}

/** A call to a flag, as a client sends it. */
const called = (person: string, flag: string, at: string, properties: Json): Made => ({
	person,
	event: "$feature_flag_called",
	at,
	properties: { $feature_flag: flag, ...properties },
});

const bought = (person: string, at: string): Made => ({ person, event: "purchase", at });

async function ask(
	flag: { key: string; filters: Json },
	events: Made[],
	question: Json,
): Promise<{ status: number; body: Json }> {
	const { engine, done } = madeEngine(events);
	cleanups.push(done);
	const flags = new MemoryFlagStore();
	const made = await flags.create(
		flag.key,
		{ filters: flag.filters as never, active: true },
		"admin",
		NOW,
	);
	if ("refused" in made) throw new Error(JSON.stringify(made.refused));
	const response = await handleApi(
		new Request("https://example.com/v0/query", {
			method: "POST",
			headers: { authorization: `Bearer ${ADMIN}`, "content-type": "application/json" },
			body: JSON.stringify({ flag: flag.key, window: WINDOW, ...question }),
		}),
		ENV,
		{
			tokens: new MemoryTokenStore(),
			flags,
			now: () => NOW,
			engine,
			build: { catalog: LOCAL_CATALOG, dialect: "duckdb" },
		},
	);
	if (!response) throw new Error("not an API path");
	return { status: response.status, body: (await response.json()) as Json };
}

/** Who was exposed to each variant, as `experiment_exposures` counts them. */
async function exposures(flag: { key: string; filters: Json }, events: Made[], question = {}) {
	const answer = await ask(flag, events, { kind: "experiment_exposures", ...question });
	expect(answer.status, JSON.stringify(answer.body)).toBe(200);
	return (answer.body.results as { total_exposures: Record<string, number> }).total_exposures;
}

const PRICE = {
	key: "price",
	filters: experimentFlag("number", 11, [
		{ key: "small", value: 3 },
		{ key: "large", value: 5 },
	]),
};

/** Each client's call to the price flag, and calls that are no exposure of it. */
const PRICE_CALLS: Made[] = [
	// The contract's key, its response `true` as the contract's first event release has it.
	called("a", "price", "2026-10-02T10:00:00Z", {
		$feature_flag_variant: "small",
		$feature_flag_response: true,
		$feature_flag_experiment_id: 11,
		$feature_flag_reason_code: "experiment_split",
	}),
	// The key, and the number itself as the response.
	called("b", "price", "2026-10-02T10:00:00Z", {
		$feature_flag_variant: "large",
		$feature_flag_response: 5,
		$feature_flag_experiment_id: 11,
		$feature_flag_reason_code: "experiment_split",
	}),
	// A v1 client reports a number variant as `true`: no variant can be told by it.
	called("c", "price", "2026-10-02T10:00:00Z", { $feature_flag_response: true }),
	// Another experiment's call, of another rule of the flag.
	called("d", "price", "2026-10-02T10:00:00Z", {
		$feature_flag_variant: "small",
		$feature_flag_response: true,
		$feature_flag_experiment_id: 12,
		$feature_flag_reason_code: "experiment_split",
	}),
	// A key of no variant of this experiment.
	called("e", "price", "2026-10-02T10:00:00Z", {
		$feature_flag_variant: "medium",
		$feature_flag_response: true,
		$feature_flag_experiment_id: 11,
		$feature_flag_reason_code: "experiment_split",
	}),
];

describe.skipIf(!hasDuckDb())("experiments' variants, told by their keys", () => {
	it("splits number variants by the key the call carries, by the contract's name alone", async () => {
		expect(await exposures(PRICE, PRICE_CALLS)).toEqual({ small: 1, large: 1 });
		// A key by another name than the contract's is no key: its `true` tells no variant.
		const renamed = called("f", "price", "2026-10-02T10:00:00Z", {
			$feature_flag_variant_key: "large",
			$feature_flag_response: true,
			$feature_flag_experiment_id: 11,
		});
		expect(await exposures(PRICE, [...PRICE_CALLS, renamed])).toEqual({ small: 1, large: 1 });
	});

	it("reads the contract's `$experiment_exposure` by its variant key too, named as the exposure", async () => {
		const exposed = PRICE_CALLS.map((call) => ({ ...call, event: "$experiment_exposure" }));
		expect(
			await exposures(PRICE, exposed, { exposure: { event: "$experiment_exposure" } }),
		).toEqual({ small: 1, large: 1 });
	});

	it("splits object variants by their keys", async () => {
		const layout = {
			key: "layout",
			filters: experimentFlag("object", 21, [
				{ key: "grid", value: { columns: 2 } },
				{ key: "list", value: { columns: 1 } },
			]),
		};
		const calls = [
			called("a", "layout", "2026-10-02T10:00:00Z", {
				$feature_flag_variant: "grid",
				$feature_flag_response: true,
				$feature_flag_experiment_id: 21,
			}),
			called("b", "layout", "2026-10-02T10:00:00Z", {
				$feature_flag_variant: "list",
				$feature_flag_response: true,
				$feature_flag_experiment_id: 21,
			}),
			called("c", "layout", "2026-10-02T10:00:00Z", {
				$feature_flag_variant: "list",
				$feature_flag_response: { columns: 1 },
				$feature_flag_experiment_id: 21,
			}),
			// The object itself tells nothing.
			called("d", "layout", "2026-10-02T10:00:00Z", {
				$feature_flag_response: { columns: 2 },
			}),
		];
		expect(await exposures(layout, calls)).toEqual({ grid: 1, list: 2 });
	});

	it("keeps variants sharing a value apart by their keys, and counts a call reporting only that value as none of theirs", async () => {
		const copy = {
			key: "copy",
			filters: experimentFlag("string", 31, [
				{ key: "plain", value: "Buy" },
				{ key: "bold", value: "Buy" },
				{ key: "shop", value: "Shop" },
			]),
		};
		const calls = [
			called("a", "copy", "2026-10-02T10:00:00Z", {
				$feature_flag_variant: "plain",
				$feature_flag_response: "Buy",
				$feature_flag_experiment_id: 31,
			}),
			called("b", "copy", "2026-10-02T10:00:00Z", {
				$feature_flag_variant: "bold",
				$feature_flag_response: "Buy",
				$feature_flag_experiment_id: 31,
			}),
			// A v1 client: a value no other variant has is its variant's; a shared one, none.
			called("c", "copy", "2026-10-02T10:00:00Z", { $feature_flag_response: "Shop" }),
			called("d", "copy", "2026-10-02T10:00:00Z", { $feature_flag_response: "Buy" }),
		];
		expect(await exposures(copy, calls)).toEqual({ plain: 1, bold: 1, shop: 1 });
	});

	it("reads string and boolean variants by their responses where a call carries no key, as before", async () => {
		const toggle = {
			key: "toggle",
			filters: experimentFlag("boolean", 41, [
				{ key: "off", value: false },
				{ key: "on", value: true },
			]),
		};
		const calls = [
			called("a", "toggle", "2026-10-02T10:00:00Z", { $feature_flag_response: false }),
			called("b", "toggle", "2026-10-02T10:00:00Z", { $feature_flag_response: true }),
			called("c", "toggle", "2026-10-02T10:00:00Z", {
				$feature_flag_variant: "on",
				$feature_flag_response: true,
				$feature_flag_experiment_id: 41,
			}),
		];
		expect(await exposures(toggle, calls)).toEqual({ off: 1, on: 2 });
		const navy = {
			key: "navy",
			filters: experimentFlag("string", 42, [
				{ key: "control", value: "standard" },
				{ key: "test", value: "compact" },
			]),
		};
		const reported = [
			called("a", "navy", "2026-10-02T10:00:00Z", { $feature_flag_response: "standard" }),
			called("b", "navy", "2026-10-02T10:00:00Z", { $feature_flag_response: "compact" }),
			called("c", "navy", "2026-10-02T10:00:00Z", { $feature_flag_response: "compact" }),
		];
		expect(await exposures(navy, reported)).toEqual({ control: 1, test: 2 });
		// Named in the question, the flag's own variants are still reported by their values.
		expect(
			await exposures(navy, reported, { variants: ["control", "test"], experiment_id: 42 }),
		).toEqual({ control: 1, test: 2 });
	});

	it("measures a metric of number variants, each exposed one's events by its variant", async () => {
		const answer = await ask(PRICE, [...PRICE_CALLS, bought("a", "2026-10-03T10:00:00Z")], {
			kind: "experiment",
			metric: { type: "mean", source: { event: "purchase" } },
		});
		expect(answer.status, JSON.stringify(answer.body)).toBe(200);
		const results = answer.body.results as {
			baseline: { key: string; number_of_samples: number; sum: number };
			variant_results: Array<{ key: string; number_of_samples: number; sum: number }>;
		};
		expect(results.baseline).toMatchObject({ key: "small", number_of_samples: 1, sum: 1 });
		expect(results.variant_results).toEqual([
			expect.objectContaining({ key: "large", number_of_samples: 1, sum: 0 }),
		]);
	});

	it("refuses a custom exposure where only keys tell the variants: it reads the flag's value", async () => {
		const answer = await ask(PRICE, PRICE_CALLS, {
			kind: "experiment_exposures",
			exposure: { event: "$pageview" },
		});
		expect(answer.status).toBe(400);
		expect(answer.body).toMatchObject({ attr: "exposure" });
		expect(String(answer.body.detail)).toContain("`small`, `large`");
		// A string flag's custom exposure still reads its value.
		const navy = {
			key: "navy",
			filters: experimentFlag("string", 42, [
				{ key: "control", value: "standard" },
				{ key: "test", value: "compact" },
			]),
		};
		const viewed: Made[] = [
			{
				person: "a",
				event: "$pageview",
				at: "2026-10-02T10:00:00Z",
				properties: { "$feature/navy": "compact" },
			},
		];
		expect(await exposures(navy, viewed, { exposure: { event: "$pageview" } })).toEqual({
			control: 0,
			test: 1,
		});
	});
});
