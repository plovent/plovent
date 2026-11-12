import { describe, expect, it } from "vitest";
import { StaticProjectRegistry } from "./projects.ts";

const SITES = [
	{ id: "shop", token: "phc_shop", name: "The shop", timezone: "Europe/London" },
	{ id: "blog", token: "phc_blog", heatmaps_opt_in: true, session_recording: "90d" },
];

describe("StaticProjectRegistry", () => {
	it("keeps the one project PROJECT_TOKEN and PROJECT_ID name, without PROJECTS", async () => {
		const registry = StaticProjectRegistry.fromVars({
			PROJECT_TOKEN: "phc_1",
			PROJECT_ID: "default",
			PERSON_PROCESSING_OPT_OUT: "true",
		});
		expect(registry.list().map((project) => project.id)).toEqual(["default"]);
		expect(registry.defaultProject.id).toBe("default");
		expect(await registry.byToken("phc_1")).toEqual({
			project_id: "default",
			enabled: true,
			quota: null,
			person_processing_opt_out: true,
		});
	});

	it("serves every project PROJECTS lists, each with its own settings", async () => {
		const registry = StaticProjectRegistry.fromVars({ PROJECTS: JSON.stringify(SITES) });
		expect(await registry.byToken("phc_blog")).toEqual({
			project_id: "blog",
			enabled: true,
			quota: null,
			heatmaps_opt_in: true,
			session_recording: { retention: "90d", console_logs: true },
		});
		expect(await registry.byToken("phc_nobody")).toBeNull();
		expect(registry.byId("shop")).toMatchObject({ name: "The shop", timezone: "Europe/London" });
		expect(registry.byId("blog")?.name).toBe("blog");
		expect(registry.defaultProject.id).toBe("shop");
	});

	it("gives a project the deployment's settings where its entry says nothing", async () => {
		const registry = StaticProjectRegistry.fromVars({
			PROJECTS: [...SITES, { id: "docs", token: "phc_docs", session_recording: false }],
			SESSION_RECORDING: "30d",
			HEATMAPS_OPT_IN: "true",
			CAPTURE_DEAD_CLICKS: true,
		});
		expect(await registry.byToken("phc_shop")).toMatchObject({
			heatmaps_opt_in: true,
			capture_dead_clicks: true,
			session_recording: { retention: "30d", console_logs: true },
		});
		expect((await registry.byToken("phc_blog"))?.session_recording).toEqual({
			retention: "90d",
			console_logs: true,
		});
		expect((await registry.byToken("phc_docs"))?.session_recording).toBeUndefined();
		expect(() =>
			StaticProjectRegistry.fromVars({ PROJECTS: SITES, HEATMAPS_OPT_IN: "sometimes" }),
		).toThrow(/^HEATMAPS_OPT_IN must be true or false/);
	});

	it("names who runs each site, from its entry or the deployment's vars, as the notice does", async () => {
		const registry = StaticProjectRegistry.fromVars({
			PRIVACY_CONTROLLER: "Principle Stash",
			PRIVACY_CONTACT: "privacy@principlestash.com",
			PROJECTS: [
				{ id: "shop", token: "phc_shop" },
				{
					id: "blog",
					token: "phc_blog",
					privacy_controller: " The Blog ",
					privacy_contact: "https://blog.example/contact",
				},
			],
		});
		expect(registry.byId("shop")?.privacy).toEqual({
			controller: "Principle Stash",
			contact: "privacy@principlestash.com",
		});
		expect(registry.byId("blog")?.privacy).toEqual({
			controller: "The Blog",
			contact: "https://blog.example/contact",
		});
		// Not a switch ingest reads.
		expect(await registry.byToken("phc_blog")).not.toHaveProperty("privacy_controller");
		const single = StaticProjectRegistry.fromVars({
			PROJECT_TOKEN: "phc_1",
			PROJECT_ID: "default",
			PRIVACY_CONTACT: "https://example.com/privacy",
		});
		expect(single.defaultProject.privacy).toEqual({ contact: "https://example.com/privacy" });
		expect(
			StaticProjectRegistry.fromVars({ PROJECT_TOKEN: "phc_1", PROJECT_ID: "d" }).defaultProject
				.privacy,
		).toBeUndefined();
		expect(() =>
			StaticProjectRegistry.fromVars({
				PROJECTS: [{ id: "shop", token: "phc_shop", privacy_contact: "javascript:alert(1)" }],
			}),
		).toThrow(/PROJECTS\[0\]\.privacy_contact must be an email address/u);
		expect(() =>
			StaticProjectRegistry.fromVars({
				PRIVACY_CONTROLLER: "**Bold**",
				PROJECTS: [{ id: "shop", token: "phc_shop" }],
			}),
		).toThrow(/PRIVACY_CONTROLLER must be plain text/u);
	});

	it("takes each project's ingest limits and events' retention, over the deployment's", async () => {
		const registry = StaticProjectRegistry.fromVars({
			DAILY_EVENT_QUOTA: "500000",
			MONTHLY_BUDGET: "20",
			EVENTS_RETENTION_DAYS: 365,
			PROJECTS: [
				{ id: "shop", token: "phc_shop" },
				{
					id: "blog",
					token: "phc_blog",
					daily_event_quota: false,
					monthly_budget: false,
					rate_limit: 24_000,
					client_rate_limit: false,
					events_retention_days: 30,
				},
				{ id: "docs", token: "phc_docs", events_retention_days: false },
			],
		});
		expect(await registry.byToken("phc_shop")).toEqual({
			project_id: "shop",
			enabled: true,
			quota: null,
			daily_event_quota: 500_000,
			monthly_budget: 20,
		});
		expect(await registry.byToken("phc_blog")).toEqual({
			project_id: "blog",
			enabled: true,
			quota: null,
			daily_event_quota: null,
			monthly_budget: null,
			rate_limit: 24_000,
			client_rate_limit: false,
		});
		expect(registry.byId("shop")?.events_retention_days).toBe(365);
		expect(registry.byId("blog")?.events_retention_days).toBe(30);
		// Kept until deleted, whatever the deployment's.
		expect(registry.byId("docs")?.events_retention_days).toBeUndefined();
		const single = StaticProjectRegistry.fromVars({
			PROJECT_TOKEN: "phc_1",
			PROJECT_ID: "default",
			EVENTS_RETENTION_DAYS: "90",
			DAILY_EVENT_QUOTA: false,
		});
		expect(single.defaultProject.events_retention_days).toBe(90);
		expect((await single.byToken("phc_1"))?.daily_event_quota).toBeNull();
		expect(
			StaticProjectRegistry.fromVars({ PROJECT_TOKEN: "phc_1", PROJECT_ID: "d" }).defaultProject
				.events_retention_days,
		).toBeUndefined();
	});

	it("refuses a limit or a retention that is not a positive whole number, or false", () => {
		const refused =
			(entry: Record<string, unknown>, vars: Record<string, unknown> = {}) =>
			() =>
				StaticProjectRegistry.fromVars({
					...vars,
					PROJECTS: [{ id: "a", token: "phc_a", ...entry }],
				});
		expect(refused({ rate_limit: 0 })).toThrow("PROJECTS[0].rate_limit must be a positive whole");
		expect(refused({ client_rate_limit: "lots" })).toThrow("PROJECTS[0].client_rate_limit");
		expect(refused({ daily_event_quota: 1.5 })).toThrow("DAILY_EVENT_QUOTA must be a positive");
		expect(refused({ monthly_budget: "lots" })).toThrow("MONTHLY_BUDGET must be a positive");
		expect(refused({ events_retention_days: -1 })).toThrow("PROJECTS[0].events_retention_days");
		expect(refused({}, { DAILY_EVENT_QUOTA: "unlimited" })).toThrow(
			/^DAILY_EVENT_QUOTA must be a positive whole number/,
		);
		expect(refused({}, { EVENTS_RETENTION_DAYS: "forever" })).toThrow("EVENTS_RETENTION_DAYS");
	});

	it("keeps each project's own Cloudflare zones and hosts, never the deployment's", () => {
		const zone = "0123456789abcdef0123456789abcdef";
		const registry = StaticProjectRegistry.fromVars({
			CLOUDFLARE_ZONES: "ffffffffffffffffffffffffffffffff",
			PROJECTS: [
				{
					...SITES[0],
					cloudflare_zones: [zone.toUpperCase(), zone],
					cloudflare_hosts: ["Shop.Example.com"],
				},
				SITES[1],
			],
		});
		expect(registry.byId("shop")).toMatchObject({
			cloudflare_zones: [zone],
			cloudflare_hosts: ["shop.example.com"],
		});
		expect(registry.byId("blog")?.cloudflare_zones).toBeUndefined();
		const one = StaticProjectRegistry.fromVars({
			PROJECT_TOKEN: "phc_1",
			PROJECT_ID: "default",
			CLOUDFLARE_ZONES: `${zone}, `,
		});
		expect(one.defaultProject.cloudflare_zones).toEqual([zone]);
		const refused = (entry: Record<string, unknown>) => () =>
			StaticProjectRegistry.fromVars({ PROJECTS: [{ ...SITES[0], ...entry }] });
		expect(refused({ cloudflare_zones: ["example.com"] })).toThrow("is not a zone id");
		expect(refused({ cloudflare_zones: [zone], cloudflare_hosts: ["https://x.com"] })).toThrow(
			"is not a host",
		);
		// Hosts alone: the account's analytics are read by host, with no zone's id.
		expect(
			StaticProjectRegistry.fromVars({
				PROJECTS: [{ ...SITES[0], cloudflare_hosts: ["x.com"] }],
			}).byId("shop"),
		).toMatchObject({ cloudflare_hosts: ["x.com"] });
	});

	it("takes each project's bot filter over the deployment's, and refuses one it doesn't know", async () => {
		const registry = StaticProjectRegistry.fromVars({
			BOT_FILTER: "mark",
			PROJECTS: [
				{ id: "shop", token: "phc_shop" },
				{ id: "blog", token: "phc_blog", bot_filter: "drop" },
				{ id: "lab", token: "phc_lab", bot_filter: false },
			],
		});
		expect((await registry.byToken("phc_shop"))?.bot_filter).toBe("mark");
		expect((await registry.byToken("phc_blog"))?.bot_filter).toBe("drop");
		expect((await registry.byToken("phc_lab"))?.bot_filter).toBe("off");
		// Neither says: the deployment's default, which capture holds.
		const unset = StaticProjectRegistry.fromVars({ PROJECTS: [{ id: "a", token: "phc_a" }] });
		expect(await unset.byToken("phc_a")).not.toHaveProperty("bot_filter");
		const single = StaticProjectRegistry.fromVars({
			PROJECT_TOKEN: "phc_one",
			PROJECT_ID: "one",
			BOT_FILTER: "off",
		});
		expect((await single.byToken("phc_one"))?.bot_filter).toBe("off");
		expect(() =>
			StaticProjectRegistry.fromVars({
				PROJECTS: [{ id: "a", token: "phc_a", bot_filter: "strict" }],
			}),
		).toThrow('PROJECTS[0]: BOT_FILTER must be drop, mark, off or false, not "strict"');
		expect(() =>
			StaticProjectRegistry.fromVars({ BOT_FILTER: true, PROJECTS: [{ id: "a", token: "phc_a" }] }),
		).toThrow("BOT_FILTER must be drop, mark, off or false");
	});

	it("takes PROJECT_ID as the default where PROJECTS lists it", () => {
		const registry = StaticProjectRegistry.fromVars({
			PROJECTS: SITES,
			PROJECT_ID: "blog",
			PROJECT_TOKEN: "phc_blog",
		});
		expect(registry.defaultProject.id).toBe("blog");
		expect(() =>
			StaticProjectRegistry.fromVars({
				PROJECTS: SITES,
				PROJECT_ID: "blog",
				PROJECT_TOKEN: "phc_x",
			}),
		).toThrow("PROJECT_TOKEN is not the token");
		expect(() => StaticProjectRegistry.fromVars({ PROJECTS: SITES, PROJECT_ID: "docs" })).toThrow(
			"none of PROJECTS",
		);
	});

	it("refuses at startup what would be found later in the data", () => {
		const refused = (projects: unknown) => () =>
			StaticProjectRegistry.fromVars({ PROJECTS: JSON.stringify(projects) });
		expect(refused([])).toThrow("at least one project");
		expect(refused([SITES[0], { ...SITES[1], id: "shop" }])).toThrow("two projects are `shop`");
		expect(refused([SITES[0], { ...SITES[1], token: "phc_shop" }])).toThrow("two projects have");
		expect(refused([{ id: "a:b", token: "phc_a" }])).toThrow("PROJECTS[0].id");
		expect(refused([{ id: "a", token: "phx_personal" }])).toThrow("project token");
		expect(refused([{ id: "a", token: "phc_a", timezone: "Mars/Olympus" }])).toThrow("time zone");
		expect(refused([{ id: "a", token: "phc_a", heatmaps: true }])).toThrow("no setting `heatmaps`");
		expect(refused([{ id: "a", token: "phc_a", heatmaps_opt_in: "yes" }])).toThrow(
			"PROJECTS[0]: HEATMAPS_OPT_IN must be true or false",
		);
		expect(() => StaticProjectRegistry.fromVars({ PROJECTS: "not json" })).toThrow("JSON array");
		expect(() => StaticProjectRegistry.fromVars({})).toThrow("name the projects");
	});
});
