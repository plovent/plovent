/**
 * Remote config's `logs`, as PostHog's `build_config` answers it
 * (`posthog/models/remote_config.py` at `6e7cc9f`): posthog-js captures
 * console lines as logs where the project's `logs_capture_console_logs` is
 * on, its team's `logs_settings.capture_console_logs`; and here only where
 * the deployment keeps logs.
 */

import { MemoryLogSink, StaticTenantResolver } from "@plovent/adapters";
import type { Definitions, FlagsPort } from "@plovent/flags";
import type { IngestDeps } from "@plovent/ingest";
import { describe, expect, it } from "vitest";
import { handleRequest } from "../src/router.ts";

const TOKEN = "phc_logs_config_test";
const ORIGIN = "https://ingest.example.test/posthog";

function edge(captureConsoleLogs: boolean, keepsLogs: boolean) {
	const port: FlagsPort = {
		definitions: async (now): Promise<Definitions> => ({
			flags: [],
			cohorts: [],
			tallies: [],
			tallyZone: "UTC",
			surveys: [],
			surveysOptIn: false,
			captureConsoleLogs,
			groupTypes: {},
			revision: 1,
			read_at: now,
		}),
		person: async () => null,
		timezone: "UTC",
		geoip: {},
	};
	return async () => {
		const answer = await handleRequest(new Request(`${ORIGIN}/array/${TOKEN}/config`), {
			deps: {
				tenants: new StaticTenantResolver(TOKEN, "p1"),
				...(keepsLogs ? { logs: new MemoryLogSink() } : {}),
			} as unknown as IngestDeps,
			flags: () => port,
		});
		return ((await answer.json()) as { logs: unknown }).logs;
	};
}

describe("remote config's logs", () => {
	it("captures console lines where the project says, and the deployment keeps logs", async () => {
		expect(await edge(true, true)()).toEqual({ captureConsoleLogs: true });
		expect(await edge(true, false)()).toEqual({ captureConsoleLogs: false });
		expect(await edge(false, true)()).toEqual({ captureConsoleLogs: false });
	});
});
