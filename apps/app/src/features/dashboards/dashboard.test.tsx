/**
 * Saved insights and dashboards, in the app's router, against a stand-in of
 * the API: the insights listed; a dashboard's tiles, each insight answered
 * with the dashboard's filters laid over it and a text's words shown; a
 * tile taken off; a dashboard made and opened.
 */

import { afterEach, expect, test, vi } from "vitest";

import { button, click, renderApp, type Sent, type } from "../../lib/stand-in.tsx";

const insight = (id: number, name: string, question: Record<string, unknown>) => ({
	id,
	short_id: `short${id}`,
	name,
	derived_name: null,
	description: null,
	question,
	display: { chart: "ActionsTable" },
	favorited: false,
	tags: [],
	deleted: false,
	dashboard_tiles: id === 12 ? [{ id: 7, dashboard_id: 4 }] : [],
	created_at: "2026-11-01T09:00:00Z",
	created_by: "oauth:u1",
	last_modified_at: "2026-11-01T09:00:00Z",
	last_modified_by: "oauth:u1",
	updated_at: "2026-11-01T09:00:00Z",
});

const BROWSERS = insight(12, "Browsers", { v: 1, kind: "sql", query: "SELECT browser FROM x" });
const SIGNUPS = insight(13, "Sign-ups", { v: 1, kind: "trend", series: [{ event: "signed up" }] });

const DASHBOARD = {
	id: 4,
	name: "Weekly",
	description: "",
	pinned: false,
	tags: [],
	filters: {},
	creation_mode: "default",
	deleted: false,
	created_at: "2026-11-01T09:00:00Z",
	created_by: "oauth:u1",
	tiles: [
		{
			id: 7,
			order: 0,
			layouts: { sm: { x: 0, y: 0, w: 12, h: 5 } },
			color: null,
			filters_overrides: {},
			show_description: null,
			transparent_background: null,
			insight: BROWSERS,
			text: null,
		},
		{
			id: 8,
			order: 1,
			layouts: { sm: { x: 0, y: 5, w: 6, h: 2 } },
			color: null,
			filters_overrides: {},
			show_description: null,
			transparent_background: null,
			insight: null,
			text: {
				id: 1,
				body: "Read with the release notes.",
				created_at: "2026-11-01T09:00:00Z",
				created_by: "oauth:u1",
				last_modified_at: "2026-11-01T09:00:00Z",
				last_modified_by: null,
			},
		},
	],
};

const answer = (sent: Sent) => {
	const { method, path } = sent;
	if (method === "GET" && path.startsWith("/insights?"))
		return Response.json({ insights: [BROWSERS, SIGNUPS], has_more: false });
	if (method === "GET" && path === "/dashboards/4") return Response.json(DASHBOARD);
	if (method === "GET" && path.startsWith("/dashboards?"))
		return Response.json({ dashboards: [DASHBOARD], has_more: false });
	if (method === "GET" && path === "/insights/12/answer?dashboard=4")
		return Response.json({
			insight: { id: 12, short_id: "short12" },
			question: BROWSERS.question,
			answer: {
				kind: "sql",
				results: { columns: ["browser"], types: ["string"], rows: [["Firefox"]], has_more: false },
				meta: { timezone: "UTC", source: "raw", cached: true },
			},
		});
	if (method === "POST" && path === "/dashboards/4/delete_tile")
		return new Response(null, { status: 204 });
	if (method === "POST" && path === "/dashboards")
		return Response.json({ ...DASHBOARD, id: 9, name: "Launch", tiles: [] }, { status: 201 });
	if (method === "GET" && path === "/dashboards/9")
		return Response.json({ ...DASHBOARD, id: 9, name: "Launch", tiles: [] });
	return undefined;
};

let unmount: (() => void) | undefined;

afterEach(() => {
	unmount?.();
	vi.unstubAllGlobals();
});

test("lists the saved insights by name and kind", async () => {
	const app = await renderApp("/insights", answer);
	unmount = app.unmount;
	expect(app.host.textContent).toContain("Browsers");
	expect(app.host.textContent).toContain("SQL");
	expect(app.host.textContent).toContain("Sign-ups");
	expect(app.host.textContent).toContain("Trend");
	expect(app.sent[0]).toMatchObject({
		method: "GET",
		path: "/insights?limit=200",
		project: "shop",
	});
});

test("shows a dashboard's tiles, answered on it, and takes one off", async () => {
	const app = await renderApp("/dashboards/4", answer);
	unmount = app.unmount;
	expect(app.host.querySelector("h1")?.textContent).toBe("Weekly");
	// The insight answered with the dashboard's filters over it; the text as written.
	expect(app.sent).toContainEqual(
		expect.objectContaining({ method: "GET", path: "/insights/12/answer?dashboard=4" }),
	);
	expect(app.host.textContent).toContain("Firefox");
	expect(app.host.textContent).toContain("Read with the release notes.");
	const offs = [...app.host.querySelectorAll('button[aria-label="Take it off the dashboard"]')];
	expect(offs).toHaveLength(2);
	await click(offs[0] as HTMLElement);
	expect(app.sent).toContainEqual({
		method: "POST",
		path: "/dashboards/4/delete_tile",
		project: "shop",
		body: { tile_id: 7 },
	});
});

test("makes a dashboard by its name, and opens it", async () => {
	const app = await renderApp("/dashboards", answer);
	unmount = app.unmount;
	expect(app.host.textContent).toContain("Weekly");
	type(
		app.host.querySelector('input[aria-label="The new dashboard\'s name"]') as HTMLInputElement,
		"Launch",
	);
	await click(button("New dashboard"));
	expect(app.sent).toContainEqual({
		method: "POST",
		path: "/dashboards",
		project: "shop",
		body: { name: "Launch" },
	});
	expect(app.router.state.location.pathname).toBe("/dashboards/9");
	expect(app.host.querySelector("h1")?.textContent).toBe("Launch");
});
