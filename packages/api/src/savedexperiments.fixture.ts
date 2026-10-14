/**
 * A project for saved experiments' tests (API.md §5.39): the API over an
 * in-memory flag store, its clock the test's, every call as the admin
 * token, PostHog's tests' requests sent as this API takes them.
 */

import { evaluateFlags, MemoryFlagStore, type StoredFlag } from "@plovent/flags";
import { expect } from "vitest";
import { type ApiEnv, type ApiOptions, handleApi } from "./api.ts";
import { MemoryTokenStore } from "./tokens.ts";

export const ADMIN = "admin-secret-for-tests";

export type Json = Record<string, unknown>;

export interface Answer {
	status: number;
	body: Json & { detail?: string; attr?: string; code?: string; extra?: Json };
}

/** An experiment as answered. */
export interface ExperimentJson extends Json {
	id: number;
	name: string;
	type: string;
	feature_flag_key: string;
	feature_flag: (Json & { id: number; key: string; active: boolean }) | null;
	flag_rule_id: string | null;
	variants: { key: string; rollout_percentage: number }[];
	status: string;
	start_date: string | null;
	end_date: string | null;
	version: number;
	metrics: (Json & { uuid: string; fingerprint: string | null })[];
	metrics_secondary: (Json & { uuid: string; fingerprint: string | null })[];
	saved_metrics: Json[];
}

/** A flag as the flags API answers it. */
export interface FlagJson extends Json {
	id: number;
	key: string;
	name: string;
	active: boolean;
	filters: {
		version: 2;
		rules: Json[];
		aggregation_group_type_index?: number;
		return_type: string;
		default_value: unknown;
	};
}

export interface ProjectOptions {
	now?: string;
	env?: Partial<ApiEnv>;
	options?: Partial<ApiOptions>;
	/** The store, where a test wants its own: one with known seeds, say. */
	store?: MemoryFlagStore;
}

export function project(given: ProjectOptions = {}) {
	const flags = given.store ?? new MemoryFlagStore();
	const tokens = new MemoryTokenStore();
	const clock = { now: Date.parse(given.now ?? "2026-01-01T00:00:00Z") };
	const env: ApiEnv = { ADMIN_TOKEN: ADMIN, PROJECT_ID: "test", ...given.env };
	const call = async (
		method: string,
		path: string,
		body?: unknown,
		token = ADMIN,
	): Promise<Answer> => {
		const response = await handleApi(
			new Request(`https://example.com${path}`, {
				method,
				headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
				...(body === undefined
					? {}
					: { body: typeof body === "string" ? body : JSON.stringify(body) }),
			}),
			env,
			{ tokens, flags, now: () => clock.now, ...given.options },
		);
		if (!response) throw new Error(`nothing answered ${method} ${path}`);
		const text = await response.text();
		return { status: response.status, body: text ? (JSON.parse(text) as Answer["body"]) : {} };
	};
	/** An experiment made, 201 asserted. */
	const create = async (body: Json): Promise<ExperimentJson> => {
		const made = await call("POST", "/v0/experiments", body);
		expect(made.status, JSON.stringify(made.body)).toBe(201);
		return made.body as ExperimentJson;
	};
	const get = async (id: number): Promise<ExperimentJson> => {
		const found = await call("GET", `/v0/experiments/${id}`);
		expect(found.status, JSON.stringify(found.body)).toBe(200);
		return found.body as ExperimentJson;
	};
	const patch = (id: number, body: Json) => call("PATCH", `/v0/experiments/${id}`, body);
	const action = (id: number, name: string, body?: Json) =>
		call("POST", `/v0/experiments/${id}/${name}`, body ?? {});
	const flagOf = async (key: string): Promise<FlagJson> => {
		const found = await call("GET", `/v0/flags/${key}`);
		expect(found.status, JSON.stringify(found.body)).toBe(200);
		return found.body as FlagJson;
	};
	/** A flag made through the flags API. */
	const makeFlag = async (key: string, filters: Json, active = true): Promise<FlagJson> => {
		const made = await call("POST", "/v0/flags", { key, filters, active });
		expect(made.status, JSON.stringify(made.body)).toBe(201);
		return made.body as FlagJson;
	};
	/** A flag's experiment rule: the one an experiment reads, by its server id, or its only one. */
	const ruleOf = async (key: string, ruleId?: string | null): Promise<Json> => {
		const flag = await flagOf(key);
		const rules = flag.filters.rules.filter((rule) => rule.rule_type === "experiment");
		const found = ruleId ? rules.find((rule) => rule.id === ruleId) : rules[0];
		if (!found) throw new Error(`the flag ${key} has no such experiment rule`);
		return found;
	};
	/** What `/flags` gives this flag for someone. */
	const answer = async (key: string, distinctId = "ada") => {
		const flag = (await flags.get(key)) as StoredFlag;
		const { flags: results } = await evaluateFlags(
			[flag],
			{ distinctId, personProperties: {}, complete: true },
			{ timezone: "UTC", now: clock.now, explicitExactMatching: true },
		);
		return results.get(key)?.outcome;
	};
	return { call, create, get, patch, action, flagOf, makeFlag, ruleOf, answer, flags, clock, env };
}

/** A Rules v2 flag of one experiment rule, as the flags API takes one. */
export function experimentFilters(
	variants: { key: string; weight: number; value?: unknown }[],
	options: { experiment_id?: number; rollout_percentage?: number; return_type?: string } = {},
): Json {
	return {
		version: 2,
		return_type: options.return_type ?? "string",
		default_value: null,
		rules: [
			{
				rule_type: "experiment",
				experiment_id: options.experiment_id ?? 1,
				paused: false,
				targeting: { properties: [] },
				rollout_percentage: options.rollout_percentage ?? 100,
				on_rollout_miss: "continue",
				variants: variants.map((variant) => ({ value: variant.key, ...variant })),
			},
		],
	};
}

/** A mean metric of an event's count: the question's (§5.18). */
export const meanOf = (event: string, extra: Json = {}): Json => ({
	type: "mean",
	source: { event },
	...extra,
});

/** A funnel metric of steps after the exposure. */
export const funnelOf = (...events: string[]): Json => ({
	type: "funnel",
	steps: events.map((event) => ({ event })),
});
