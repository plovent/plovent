/**
 * `/api/web_experiments`, as PostHog's view answers posthog-js
 * (`posthog/api/web_experiment.py` at `6e7cc9f`, and
 * `test_can_list_active_web_experiments` in `test_web_experiment.py`): by
 * project token, the drafts and running experiments definitions carry, as
 * they carry them.
 */

import { StaticTenantResolver } from "@plovent/adapters";
import type { Definitions, FlagsPort } from "@plovent/flags";
import type { IngestDeps } from "@plovent/ingest";
import { describe, expect, it } from "vitest";
import { handleRequest } from "../src/router.ts";

const TOKEN = "phc_web_experiments_test";
const ORIGIN = "https://ingest.example.test/posthog";

const EXPERIMENT = {
	id: 1,
	name: "active_web_experiment",
	created_at: "2026-01-01T00:00:00Z",
	feature_flag_key: "active_web_experiment-web-experiment-feature-0123456789",
	variants: {
		control: { rollout_percentage: 70, transforms: [] },
		test: { rollout_percentage: 30, transforms: [{ selector: "h1", html: "Up, UP and Away!" }] },
	},
};

function edge(experiments: Record<string, unknown>[] | undefined) {
	const port: FlagsPort = {
		definitions: async (now): Promise<Definitions> => ({
			flags: [],
			cohorts: [],
			tallies: [],
			tallyZone: "UTC",
			surveys: [],
			surveysOptIn: false,
			webExperiments: experiments,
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

describe("/api/web_experiments", () => {
	const ask = edge([EXPERIMENT]);

	it("test_can_list_active_web_experiments: the project's, the origin echoed, with or without the slash", async () => {
		for (const path of [
			`/api/web_experiments/?token=${TOKEN}&_=1767225600000`,
			`/api/web_experiments?token=${TOKEN}`,
		]) {
			const answer = await ask(path, { headers: { origin: "http://127.0.0.1:8000" } });
			expect(answer.status).toBe(200);
			expect(answer.headers.get("access-control-allow-origin")).toBe("http://127.0.0.1:8000");
			expect(await answer.json()).toEqual({ experiments: [EXPERIMENT] });
		}
	});

	it("none kept: none served", async () => {
		const answer = await edge(undefined)(`/api/web_experiments/?token=${TOKEN}`);
		expect(await answer.json()).toEqual({ experiments: [] });
	});

	it("PostHog's 401s: no token, or one of no project, in its words", async () => {
		const none = await ask("/api/web_experiments/");
		expect([none.status, await none.json()]).toEqual([
			401,
			{
				type: "authentication_error",
				code: "missing_api_key",
				detail:
					"Project token not provided. You can find your project token in your PostHog project settings.",
				attr: null,
			},
		]);
		const unknown = await ask("/api/web_experiments/?token=phc_nobody");
		expect([unknown.status, await unknown.json()]).toEqual([
			401,
			{
				type: "authentication_error",
				code: "invalid_api_key",
				detail:
					"Project token invalid. You can find your project token in your PostHog project settings.",
				attr: null,
			},
		]);
	});

	it("a preflight answers; a path below it is not PostHog's", async () => {
		const preflight = await ask("/api/web_experiments/", {
			method: "OPTIONS",
			headers: { origin: "https://app.example", "access-control-request-method": "GET" },
		});
		expect(preflight.status).toBe(204);
		expect((await ask(`/api/web_experiments/1?token=${TOKEN}`)).status).toBe(404);
	});
});
