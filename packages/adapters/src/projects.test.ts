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
