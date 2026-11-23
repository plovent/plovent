/**
 * What the deployment's config must agree with its code on, for public
 * ingest's limits (API.md §3.10): the rate limiting binding's own limit is
 * the unit every ingest limit is counted in, so a change to one without the
 * other would change every limit; and the usage object the quota is kept in
 * is bound and given a namespace.
 */

import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { RATE_PERIOD_SECONDS, RATE_UNIT } from "@plovent/edge";
import { describe, expect, it } from "vitest";

const config = readFileSync(
	fileURLToPath(new URL("../wrangler.example.jsonc", import.meta.url).href),
	"utf8",
);

describe("the deployment's config (wrangler.example.jsonc, which `pnpm configure` writes each deployment's from), for ingest's limits", () => {
	it("binds INGEST_RATE with the unit the limits are counted in", () => {
		const binding =
			/\{\s*"name":\s*"INGEST_RATE",\s*"namespace_id":\s*"(\d+)",\s*"simple":\s*\{\s*"limit":\s*(\d+),\s*"period":\s*(\d+)\s*\}\s*\}/.exec(
				config,
			);
		expect(binding).not.toBeNull();
		expect(Number(binding?.[2])).toBe(RATE_UNIT);
		expect(Number(binding?.[3])).toBe(RATE_PERIOD_SECONDS);
		// Its own counters: shared with another binding's, a key would count twice.
		const ids = [...config.matchAll(/"namespace_id":\s*"(\d+)"/g)].map((match) => match[1]);
		expect(new Set(ids).size).toBe(ids.length);
	});

	it("binds USAGE to the usage object, and gives it a namespace", () => {
		expect(config).toMatch(/\{\s*"name":\s*"USAGE",\s*"class_name":\s*"UsageDO"\s*\}/);
		expect(config).toMatch(
			/"UsageDO":\s*\{\s*"type":\s*"durable-object",\s*"storage":\s*"sqlite"\s*\}/,
		);
	});
});
