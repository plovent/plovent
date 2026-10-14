import { describe, expect, it } from "vitest";
import {
	KVTenantResolver,
	StaticTenantResolver,
	type TenantRecord,
	tenantSettingsFromVars,
} from "./tenants.ts";

describe("tenantSettingsFromVars", () => {
	it("reads each switch as a JSON boolean or a string", () => {
		expect(
			tenantSettingsFromVars({
				FLAG_CALLED_PERSONLESS: true,
				PERSON_PROCESSING_OPT_OUT: "false",
				PERSON_LAST_SEEN_AT_ENABLED: "true",
			}),
		).toEqual({
			flag_called_personless: true,
			person_processing_opt_out: false,
			person_last_seen_at_enabled: true,
		});
	});

	it("turns heatmaps and dead clicks on, PostHog's heatmaps_opt_in and capture_dead_clicks", () => {
		expect(tenantSettingsFromVars({ HEATMAPS_OPT_IN: "true" })).toEqual({ heatmaps_opt_in: true });
		expect(tenantSettingsFromVars({ HEATMAPS_OPT_IN: false })).toEqual({ heatmaps_opt_in: false });
		expect(tenantSettingsFromVars({ CAPTURE_DEAD_CLICKS: true })).toEqual({
			capture_dead_clicks: true,
		});
	});

	it("leaves an unset switch off", () => {
		expect(
			tenantSettingsFromVars({ PROJECT_ID: "default", PERSON_PROCESSING_OPT_OUT: "" }),
		).toEqual({});
	});

	it("refuses anything else rather than guessing", () => {
		expect(() => tenantSettingsFromVars({ PERSON_PROCESSING_OPT_OUT: "yes" })).toThrow(
			"PERSON_PROCESSING_OPT_OUT must be true or false",
		);
	});

	it("turns recording on for a retention, or for true at PostHog's 30 days, console lines on", () => {
		expect(tenantSettingsFromVars({ SESSION_RECORDING: "90d" })).toEqual({
			session_recording: { retention: "90d", console_logs: true },
		});
		expect(tenantSettingsFromVars({ SESSION_RECORDING: true })).toEqual({
			session_recording: { retention: "30d", console_logs: true },
		});
		expect(
			tenantSettingsFromVars({ SESSION_RECORDING: "1y", SESSION_RECORDING_CONSOLE_LOGS: "false" }),
		).toEqual({ session_recording: { retention: "1y", console_logs: false } });
	});

	it("leaves recording off unless set, and refuses a retention PostHog has not", () => {
		expect(tenantSettingsFromVars({ SESSION_RECORDING: "false" })).toEqual({});
		expect(tenantSettingsFromVars({ SESSION_RECORDING_CONSOLE_LOGS: "true" })).toEqual({});
		expect(() => tenantSettingsFromVars({ SESSION_RECORDING: "7d" })).toThrow(
			"SESSION_RECORDING must be 30d, 90d, 1y, 5y, true or false",
		);
	});
});

describe("StaticTenantResolver", () => {
	it("gives its one project the settings it was configured with", async () => {
		const resolver = new StaticTenantResolver("phc_1", "default", {
			person_processing_opt_out: true,
		});
		expect(await resolver.byToken("phc_1")).toEqual({
			project_id: "default",
			enabled: true,
			quota: null,
			person_processing_opt_out: true,
		});
		expect(await resolver.byToken("phc_2")).toBeNull();
	});
});

describe("KVTenantResolver", () => {
	it("carries each project's person switches from its record", async () => {
		KVTenantResolver.clearCache();
		const record: TenantRecord = {
			project_id: "proj_kv",
			enabled: true,
			events_remaining: 10,
			over_limit: false,
			person_processing_opt_out: true,
			person_last_seen_at_enabled: true,
		};
		const kv = { get: async () => record } as unknown as KVNamespace;
		expect(await new KVTenantResolver(kv).byToken("phc_kv")).toMatchObject({
			project_id: "proj_kv",
			flag_called_personless: false,
			person_processing_opt_out: true,
			person_last_seen_at_enabled: true,
		});
	});
});
