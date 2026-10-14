/**
 * `GET /v0/ingestion_warnings` (API.md §4.7): PostHog's ingestion warnings
 * list, `posthog/api/ingestion_warnings.py` at 019dfc5109, its first test
 * case through the route (`test_ingestion_warnings.py`; every case is the
 * store's, in `@plovent/flags`' `warnings.test.ts`), its `q`, its answer
 * held to the OpenAPI document's schema, and its scope: PostHog's
 * `ingestion_warning:read`, the scope its v2 list asks, as its v1 list asks
 * none a key can hold.
 */

import { MemoryFlagStore } from "@plovent/flags";
import { ingestionWarning } from "@plovent/schema";
import * as v from "valibot";
import { describe, expect, it } from "vitest";
import { type ApiEnv, type ApiOptions, handleApi } from "./api.ts";
import * as schema from "./schema.ts";
import { MemoryTokenStore } from "./tokens.ts";

const ADMIN = "admin-secret-for-tests";
const NOW = Date.parse("2021-12-04T19:20:00Z");

type Json = Record<string, unknown>;

function project(options: Partial<ApiOptions> = {}) {
	const env: ApiEnv = { ADMIN_TOKEN: ADMIN, PROJECT_ID: "test" };
	const flags = new MemoryFlagStore();
	const tokens = new MemoryTokenStore();
	const call = async (method: string, path: string, body?: unknown, token = ADMIN) => {
		const response = await handleApi(
			new Request(`https://example.com${path}`, {
				method,
				headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
				...(body === undefined ? {} : { body: JSON.stringify(body) }),
			}),
			env,
			{ tokens, flags, now: () => NOW, ...options },
		);
		if (!response) throw new Error("not an API path");
		return { status: response.status, body: (await response.json()) as Json };
	};
	const issue = async (scopes: string[]) =>
		(await call("POST", "/v0/tokens", { label: "t", scopes })).body.token as string;
	return { call, issue, flags };
}

/** A warning as PostHog's test writes one: its type, details and time, from no producer of ours. */
const posthogs = (type: string, details: Json, at: string) => ({
	type,
	source: "plugin-server",
	details: JSON.stringify(details),
	timestamp: Date.parse(at),
});

describe("GET /v0/ingestion_warnings", () => {
	it("answers PostHog's list: a type's count past its 50 examples, its days, the newest type first", async () => {
		const { call, flags } = project();
		const many = Array.from({ length: 59 }, (_, i) => {
			const minutes = String(Math.floor(i / 10)).padStart(2, "0");
			return `2021-12-0${(i % 5) + 1}T13:${minutes}:${String(i).padStart(2, "0")}Z`;
		});
		await flags.recordIngestionWarnings(
			[
				...many.map((at) => posthogs("replay_timestamp_too_far", {}, at)),
				posthogs(
					"cannot_merge_already_identified",
					{ sourcePerson: "x-uuid", sourcePersonDistinctId: "Alice" },
					"2021-12-03T00:00:00Z",
				),
				posthogs("another_type", {}, "2021-11-15T00:00:00Z"),
				posthogs("too_old", {}, "2021-11-01T00:00:00Z"),
			],
			NOW,
		);
		const { status, body } = await call("GET", "/v0/ingestion_warnings");
		expect(status).toBe(200);
		expect(v.is(schema.IngestionWarnings, body)).toBe(true);
		const results = body.results as Array<Json & { warnings: unknown[] }>;
		expect(results.map((r) => [r.type, r.count, r.lastSeen, r.warnings.length])).toEqual([
			["replay_timestamp_too_far", 59, "2021-12-05T13:05:54.000Z", 50],
			["cannot_merge_already_identified", 1, "2021-12-03T00:00:00.000Z", 1],
			["another_type", 1, "2021-11-15T00:00:00.000Z", 1],
		]);
		expect(results[0]?.sparkline).toEqual([
			[12, "2021-12-01"],
			[12, "2021-12-02"],
			[12, "2021-12-03"],
			[12, "2021-12-04"],
			[11, "2021-12-05"],
		]);
		expect((await call("GET", "/v0/ingestion_warnings?q=x-uuid")).body).toEqual({
			results: [
				{
					type: "cannot_merge_already_identified",
					lastSeen: "2021-12-03T00:00:00.000Z",
					sparkline: [[1, "2021-12-03"]],
					warnings: [
						{
							type: "cannot_merge_already_identified",
							timestamp: "2021-12-03T00:00:00.000Z",
							details: { sourcePerson: "x-uuid", sourcePersonDistinctId: "Alice" },
						},
					],
					count: 1,
				},
			],
		});
		expect(
			((await call("GET", "/v0/ingestion_warnings?q=")).body.results as unknown[]).length,
		).toBe(3);
	});

	it("shows a person's write dropped for size as PostHog's warning, its category and step in its details", async () => {
		const { call, flags } = project();
		await flags.recordIngestionWarnings(
			[
				ingestionWarning(
					"person_properties_size_violation",
					{
						personId: "0192f3a1-5b2c-7d3e-8f40-a1b2c3d4e5f6",
						distinctId: "visitor",
						teamId: "test",
						message: "Person properties exceeds size limit and was rejected",
					},
					"person",
					"person-store",
					NOW - 1000,
				),
			],
			NOW,
		);
		const { body } = await call("GET", "/v0/ingestion_warnings");
		expect(body.results).toEqual([
			expect.objectContaining({
				type: "person_properties_size_violation",
				count: 1,
				warnings: [
					{
						type: "person_properties_size_violation",
						timestamp: new Date(NOW - 1000).toISOString(),
						details: {
							personId: "0192f3a1-5b2c-7d3e-8f40-a1b2c3d4e5f6",
							distinctId: "visitor",
							teamId: "test",
							message: "Person properties exceeds size limit and was rejected",
							category: "size",
							severity: "error",
							pipelineStep: "person-store",
						},
					},
				],
			}),
		]);
	});

	it("needs `ingestion_warning:read`, PostHog's scope, which an analyst holds and a viewer does not", async () => {
		const { call, issue } = project();
		expect((await call("GET", "/v0/ingestion_warnings")).body).toEqual({ results: [] });
		const reader = await issue(["ingestion_warning:read"]);
		expect((await call("GET", "/v0/ingestion_warnings", undefined, reader)).status).toBe(200);
		const analyst = await issue(["analyst"]);
		expect((await call("GET", "/v0/ingestion_warnings", undefined, analyst)).status).toBe(200);
		for (const scopes of [["viewer"], ["person:read", "query:read"]]) {
			const token = await issue(scopes);
			const refused = await call("GET", "/v0/ingestion_warnings", undefined, token);
			expect(refused, scopes.join()).toMatchObject({
				status: 403,
				body: { code: "missing_scope", extra: { scope: "ingestion_warning:read" } },
			});
		}
	});

	it("says what it needs where the deployment has no flags object", async () => {
		const { call } = project({ flags: undefined });
		expect((await call("GET", "/v0/ingestion_warnings")).body).toMatchObject({
			code: "not_configured",
		});
	});
});
