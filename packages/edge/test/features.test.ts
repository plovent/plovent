/**
 * `/api/early_access_features`, as PostHog's view answers posthog-js
 * (`TestPreviewList` in `test_early_access_feature.py` at `6e7cc9f`): by
 * project token, the stages asked, `beta` unless said, each feature as its
 * minimal serializer gives it.
 */

import { StaticTenantResolver } from "@plovent/adapters";
import type { Definitions, FlagsPort } from "@plovent/flags";
import type { IngestDeps } from "@plovent/ingest";
import { describe, expect, it } from "vitest";
import { handleRequest } from "../src/router.ts";

const TOKEN = "phc_features_test";
const ORIGIN = "https://ingest.example.test/posthog";

const feature = (name: string, stage: string, extra: Record<string, unknown> = {}) => ({
	id: `id-${name}`,
	name,
	description: `A fancy new ${name}.`,
	stage,
	documentationUrl: "",
	flagKey: name.toLowerCase(),
	payload: {},
	assignee: null,
	...extra,
});

function edge(features: Record<string, unknown>[]) {
	const port: FlagsPort = {
		definitions: async (now): Promise<Definitions> => ({
			flags: [],
			cohorts: [],
			tallies: [],
			tallyZone: "UTC",
			surveys: [],
			surveysOptIn: false,
			earlyAccessFeatures: features,
			groupTypes: {},
			revision: 1,
			read_at: now,
		}),
		person: async () => null,
		timezone: "UTC",
		geoip: {},
	};
	return (path: string, init: RequestInit = {}) =>
		handleRequest(new Request(`${ORIGIN}${path}`, init), {
			deps: { tenants: new StaticTenantResolver(TOKEN, "p1") } as unknown as IngestDeps,
			flags: () => port,
		});
}

describe("/api/early_access_features: TestPreviewList", () => {
	const ask = edge([
		feature("Sprocket", "beta", {
			documentationUrl: "https://example.com/docs?x=1#part",
			payload: { cta: "Join" },
		}),
		feature("Gizmo", "alpha"),
		feature("Doohickey", "draft"),
	]);

	it("test_early_access_features, test_early_access_features_beta_only: beta unless asked, the origin echoed", async () => {
		const answer = await ask(`/api/early_access_features/?token=${TOKEN}`, {
			headers: { origin: "http://127.0.0.1:8000" },
		});
		expect(answer.status).toBe(200);
		expect(answer.headers.get("access-control-allow-origin")).toBe("http://127.0.0.1:8000");
		expect(await answer.json()).toEqual({
			earlyAccessFeatures: [
				{
					id: "id-Sprocket",
					name: "Sprocket",
					description: "A fancy new Sprocket.",
					stage: "beta",
					documentationUrl: "https://example.com/docs?x=1#part",
					flagKey: "sprocket",
					payload: { cta: "Join" },
					assignee: null,
				},
			],
		});
	});

	it("the stages asked, each repeated", async () => {
		const answer = await ask(`/api/early_access_features?token=${TOKEN}&stage=alpha&stage=draft`);
		expect(
			(
				(await answer.json()) as { earlyAccessFeatures: Array<{ name: string }> }
			).earlyAccessFeatures.map((one) => one.name),
		).toEqual(["Gizmo", "Doohickey"]);
	});

	it("test_early_access_features_errors_out_on_random_token, test_early_access_features_errors_out_on_no_token", async () => {
		const unknown = await ask("/api/early_access_features/?token=phc_nobody");
		expect([unknown.status, await unknown.json()]).toEqual([
			401,
			{
				type: "authentication_error",
				code: "invalid_api_key",
				detail:
					"Project token invalid. You can find your project token in PostHog project settings.",
				attr: null,
			},
		]);
		const none = await ask("/api/early_access_features/");
		expect([none.status, ((await none.json()) as { code: string }).code]).toEqual([
			401,
			"missing_api_key",
		]);
	});

	it("a POST's form, and a preflight", async () => {
		const posted = await ask("/api/early_access_features/", {
			method: "POST",
			headers: { "content-type": "application/x-www-form-urlencoded" },
			body: `api_key=${TOKEN}`,
		});
		expect(posted.status).toBe(200);
		const preflight = await ask("/api/early_access_features/", {
			method: "OPTIONS",
			headers: { origin: "https://app.example", "access-control-request-method": "GET" },
		});
		expect(preflight.status).toBe(204);
	});
});
