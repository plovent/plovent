/**
 * `isEdgePath`: the paths `handleRequest` routes, which edge-self answers
 * from its main module before any route of its own (its `src/index.ts`), and
 * none of the paths the deployment's other routes take, PostHog's among them.
 */

import { StaticTenantResolver } from "@plovent/adapters";
import type { IngestDeps } from "@plovent/ingest";
import { describe, expect, it } from "vitest";
import { handleRequest, isEdgePath } from "../src/router.ts";

/** Every route `handleRequest` has, as PostHog's SDKs ask it, under `/posthog` and at the root. */
const ROUTED = [
	"/posthog/i/v1/b",
	"/posthog/i/v1/b/",
	"/posthog/i/v1/analytics/events",
	"/posthog/i/v1/ai/events",
	"/posthog/e",
	"/posthog/e/",
	"/posthog/i/v0/e/",
	"/posthog/batch/",
	"/posthog/i/v0/ai/batch/",
	"/batch",
	"/batch/",
	"/posthog/v",
	"/posthog/v.js",
	"/posthog/beacon.js",
	"/posthog/served",
	"/posthog/i/v0/ai/otel",
	"/posthog/flags",
	"/posthog/flags/",
	"/posthog/s/",
	"/posthog/static/array.js",
	"/posthog/static/1.2.3/recorder.js",
	"/posthog/array/phc_x/config",
	"/posthog/array/phc_x/config.js",
	"/posthog/api/surveys/",
	"/posthog/surveys",
	"/posthog/api/early_access_features/",
	"/posthog/api/web_experiments",
	"/posthog/api/product_tours/",
];

/**
 * What the deployment answers elsewhere: the root and health check, the API
 * (PostHog's flag definitions, posthog-cli's symbol sets, prompts), a site
 * Worker's forms and links, campaign links, the app, the operator's paths.
 */
const ELSEWHERE = [
	"/",
	"/_health",
	"/v0",
	"/v0/query",
	"/v0/mcp",
	"/posthog/flags/definitions",
	"/posthog/api/projects/1/error_tracking/symbol_sets/upload",
	"/api/environments/@current/error_tracking/releases",
	"/posthog/api/environments/@current/llm_prompts/name/greeting",
	"/posthog/form",
	"/posthog/link",
	"/l/spring",
	"/sign-in",
	"/flags",
	"/e",
	"/_plovent/copies",
	"/posthog/unknown",
	"/posthog",
];

describe("isEdgePath", () => {
	it("takes every route the router has", () => {
		expect(ROUTED.filter((path) => !isEdgePath(path))).toEqual([]);
	});

	it("takes none of the paths the deployment answers elsewhere", () => {
		expect(ELSEWHERE.filter((path) => isEdgePath(path))).toEqual([]);
	});

	it("leaves out what the router answers 404", async () => {
		const deps = { tenants: new StaticTenantResolver("phc_t", "p1") } as unknown as IngestDeps;
		for (const path of ["/posthog/unknown", "/posthog/form", "/posthog/flags/definitions"]) {
			const response = await handleRequest(new Request(`https://x.test${path}`), { deps });
			expect(response.status, path).toBe(404);
			expect(isEdgePath(path), path).toBe(false);
		}
	});
});
