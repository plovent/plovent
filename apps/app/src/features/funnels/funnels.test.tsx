/**
 * A funnel saved as an insight, in the app's router, against a stand-in of
 * the API: saved named, the page then that insight's; saved again over it;
 * and the saved insight opened back into the Funnels page to be changed.
 */

import { afterEach, expect, test, vi } from "vitest";

import { button, click, renderApp, type Sent } from "../../lib/stand-in.tsx";

const QUESTION = {
	kind: "funnel",
	window: { from: "-30d" },
	steps: [{ event: "$pageview" }, { event: "signed up" }],
	conversion_window: { value: 7, unit: "day" },
};

const SAVED = {
	id: 41,
	short_id: "Fu4nel41",
	name: "Sign-up funnel",
	derived_name: null,
	description: null,
	question: { v: 1, ...QUESTION },
	display: { chart: "FunnelViz" },
	favorited: false,
	tags: [],
	deleted: false,
	dashboard_tiles: [],
	created_at: "2026-11-01T09:00:00Z",
	created_by: "oauth:u1",
	last_modified_at: "2026-11-01T09:00:00Z",
	last_modified_by: "oauth:u1",
	updated_at: "2026-11-01T09:00:00Z",
};

const step = (n: number, label: string, persons: number) => ({
	step: n,
	label,
	persons,
	conversion_rate: 0,
	step_conversion_rate: 0,
	median_seconds: n === 1 ? null : 60,
});

const answer = (sent: Sent) => {
	if (sent.path.startsWith("/events?")) {
		return Response.json({ events: [{ name: "$pageview" }, { name: "signed up" }] });
	}
	if (sent.method === "POST" && sent.path === "/query") {
		return Response.json({
			kind: "funnel",
			results: {
				steps: [step(1, "$pageview", 10), step(2, "signed up", 4)],
				total_median_seconds: 60,
			},
		});
	}
	if (sent.method === "POST" && sent.path === "/insights") {
		return Response.json({ ...SAVED, name: (sent.body as { name: string }).name }, { status: 201 });
	}
	if (sent.method === "PATCH" && sent.path === "/insights/41") return Response.json(SAVED);
	if (sent.path === "/insights/41") return Response.json(SAVED);
	return undefined;
};

let unmount: (() => void) | undefined;

afterEach(() => {
	unmount?.();
	vi.unstubAllGlobals();
});

const funnel = (more: Record<string, string> = {}) =>
	`/funnels?${new URLSearchParams({
		steps: JSON.stringify(["$pageview", "signed up"]),
		within: JSON.stringify("7d"),
		range: JSON.stringify("30d"),
		...more,
	})}`;

test("offers funnels of the project's own events, and moves a step", async () => {
	const app = await renderApp("/funnels", answer);
	unmount = app.unmount;
	await click(button("Page view → signed up"));
	expect(app.router.state.location.search).toMatchObject({ steps: ["$pageview", "signed up"] });
	expect(app.host.textContent).toContain("40%");
	await click(button("Move step 1 later"));
	expect(app.router.state.location.search).toMatchObject({ steps: ["signed up", "$pageview"] });
});

test("saves the funnel as an insight, named, and is then that insight's page", async () => {
	const app = await renderApp(funnel(), answer);
	unmount = app.unmount;
	await click(button("Save"));
	const name = document.body.querySelector('input[maxlength="400"]') as HTMLInputElement;
	expect(name.value).toBe("$pageview → signed up");
	const save = [...document.body.querySelectorAll('button[type="submit"]')].at(-1) as HTMLElement;
	await click(save);
	expect(app.sent).toContainEqual({
		method: "POST",
		path: "/insights",
		project: "shop",
		body: { name: "$pageview → signed up", question: QUESTION, display: { chart: "FunnelViz" } },
	});
	expect(app.router.state.location.search).toMatchObject({ insight: 41 });
});

test("saves over the insight it opened, and saves as a new one beside it", async () => {
	const app = await renderApp(funnel({ insight: "41" }), answer);
	unmount = app.unmount;
	expect(app.host.querySelector("h1")?.textContent).toBe("Sign-up funnel");
	await click(button("Save"));
	expect(app.sent).toContainEqual({
		method: "PATCH",
		path: "/insights/41",
		project: "shop",
		body: { question: QUESTION, display: { chart: "FunnelViz" } },
	});
	expect(button("Save as new")).toBeTruthy();
});

test("opens a saved funnel back into the Funnels page to change it", async () => {
	const app = await renderApp("/insights/41", answer);
	unmount = app.unmount;
	await click(button("Change"));
	expect(app.router.state.location.pathname).toBe("/funnels");
	expect(app.router.state.location.search).toMatchObject({
		steps: ["$pageview", "signed up"],
		within: "7d",
		range: "30d",
		insight: 41,
	});
});
