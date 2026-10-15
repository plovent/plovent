/**
 * Remote config's `autocapture_opt_out`, as PostHog's `build_config` answers
 * it (`posthog/models/remote_config.py` at `88b920df15`,
 * `"autocapture_opt_out": bool(team.autocapture_opt_out)`, and its
 * `test_autocapture_opt_out_toggle`): true only for a project that turned
 * click autocapture off, through the project's settings (API.md §5.16) and the
 * definitions' copy of them; `@plovent/browser/autocapture` then never loads
 * the part that captures.
 */

import { StaticTenantResolver } from "@plovent/adapters";
import { definitionsOf, type FlagsPort, MemoryFlagStore } from "@plovent/flags";
import type { IngestDeps } from "@plovent/ingest";
import { describe, expect, it } from "vitest";
import { handleRequest } from "../src/router.ts";

const TOKEN = "phc_autocapture_config_test";
const ORIGIN = "https://ingest.example.test/posthog";
const NOW = Date.UTC(2026, 9, 9);

let projects = 0;

async function remoteConfig(settings: Record<string, unknown>, path: string) {
	const flags = new MemoryFlagStore();
	await flags.changeProjectSettings(settings, NOW);
	const project = `autocapture-${++projects}`;
	const port: FlagsPort = {
		definitions: (now) => definitionsOf(flags, project, now),
		person: async () => null,
		timezone: "UTC",
		geoip: {},
	};
	const answer = await handleRequest(new Request(`${ORIGIN}${path}`), {
		deps: { tenants: new StaticTenantResolver(TOKEN, project) } as unknown as IngestDeps,
		flags: () => port,
	});
	return answer;
}

describe("remote config's autocapture_opt_out", () => {
	it("is false until the project opts out: autocapture runs", async () => {
		const answer = await remoteConfig({}, `/array/${TOKEN}/config`);
		expect(((await answer.json()) as Record<string, unknown>).autocapture_opt_out).toBe(false);
	});

	it("is true where the project opted out: test_autocapture_opt_out_toggle", async () => {
		const answer = await remoteConfig({ autocapture_opt_out: true }, `/array/${TOKEN}/config`);
		expect(((await answer.json()) as Record<string, unknown>).autocapture_opt_out).toBe(true);
	});

	it("is false again where the project opts back in", async () => {
		const answer = await remoteConfig({ autocapture_opt_out: false }, `/array/${TOKEN}/config`);
		expect(((await answer.json()) as Record<string, unknown>).autocapture_opt_out).toBe(false);
	});

	it("says the same in the script's config and in `/flags` with `config`", async () => {
		const script = await remoteConfig({ autocapture_opt_out: true }, `/array/${TOKEN}/config.js`);
		expect(await script.text()).toContain('"autocapture_opt_out":true');
		const flags = await handleRequest(
			new Request(`${ORIGIN}/flags/?v=2&config=true`, {
				method: "POST",
				body: JSON.stringify({ token: TOKEN, distinct_id: "ada" }),
				headers: { "content-type": "application/json" },
			}),
			await optedOutEdge(),
		);
		expect(((await flags.json()) as Record<string, unknown>).autocapture_opt_out).toBe(true);
	});
});

/** An edge whose project opted out, for `/flags`. */
async function optedOutEdge() {
	const flags = new MemoryFlagStore();
	await flags.changeProjectSettings({ autocapture_opt_out: true }, NOW);
	const project = `autocapture-${++projects}`;
	const port: FlagsPort = {
		definitions: (now) => definitionsOf(flags, project, now),
		person: async () => null,
		timezone: "UTC",
		geoip: {},
	};
	return {
		deps: { tenants: new StaticTenantResolver(TOKEN, project) } as unknown as IngestDeps,
		flags: () => port,
	};
}

/**
 * Remote config's `autocaptureExceptions`: plovent's default is on, where
 * PostHog's `bool(team.autocapture_exceptions_opt_in)` is off until a team
 * opts in. Errors are what an agent diagnoses first, and an exceptions
 * guardrail sees nothing a page throws without them (API.md §5.16, §5.45).
 */
describe("remote config's autocaptureExceptions", () => {
	const said = async (settings: Record<string, unknown>) => {
		const body = (await (await remoteConfig(settings, `/array/${TOKEN}/config`)).json()) as {
			autocaptureExceptions?: unknown;
			errorTracking?: { autocaptureExceptions?: unknown };
		};
		return [body.autocaptureExceptions, body.errorTracking?.autocaptureExceptions];
	};

	it("is on until the project turns it off", async () => {
		expect(await said({})).toEqual([true, true]);
	});

	it("is off where the project set it false, and on where it set it true", async () => {
		expect(await said({ autocapture_exceptions_opt_in: false })).toEqual([false, false]);
		expect(await said({ autocapture_exceptions_opt_in: true })).toEqual([true, true]);
	});
});
