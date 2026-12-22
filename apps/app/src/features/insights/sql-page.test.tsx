/**
 * The SQL page, in the app's router, against a stand-in of the API: a query
 * run over the range, its rows and what it read and cost; a refusal said
 * plainly; and the query saved as an insight, the page then that insight's.
 */

import { afterEach, expect, test, vi } from "vitest";

import { recentQueries } from "./recent.ts";
import { button, click, renderApp, type Sent, settle, type, until } from "../../lib/stand-in.tsx";

const ROWS = {
	kind: "sql",
	results: {
		columns: ["browser", "n"],
		types: ["string", "integer"],
		rows: [
			["Chrome", 989909],
			[null, 24118],
		],
		has_more: false,
	},
	meta: {
		timezone: "UTC",
		source: "raw",
		cached: false,
		scanned_bytes: 8_654_524,
		estimate: { bytes: 9_000_000, billed_bytes: 10_000_000, cost_usd: 0.00042, files: 3 },
	},
};

let unmount: (() => void) | undefined;

afterEach(() => {
	unmount?.();
	localStorage.clear();
	vi.unstubAllGlobals();
});

/** An item of the menu open, by its words. */
function menuItem(text: string) {
	const found = [...document.body.querySelectorAll<HTMLElement>('[role="menuitem"]')].find(
		(one) => one.textContent?.trim() === text,
	);
	if (!found) throw new Error(`no "${text}" in the menu: ${document.body.textContent}`);
	return found;
}

const answer = (sent: Sent) => {
	if (sent.method === "POST" && sent.path === "/sql") {
		const { query } = sent.body as { query: string };
		return query.includes("browsr")
			? Response.json(
					{
						type: "invalid_request",
						code: "invalid_value",
						detail: "No column named browsr, at line 1, column 8",
						attr: "query",
					},
					{ status: 400 },
				)
			: Response.json(ROWS);
	}
	if (sent.method === "POST" && sent.path === "/insights") {
		return Response.json(
			{ id: 31, short_id: "Ab3dE6gH", name: (sent.body as { name: string }).name },
			{ status: 201 },
		);
	}
	if (sent.method === "GET" && sent.path === "/insights/31") {
		return Response.json({ id: 31, short_id: "Ab3dE6gH", name: "Browsers", derived_name: null });
	}
	return undefined;
};

test("runs the query over the range, and shows its rows and what it read", async () => {
	const app = await renderApp("/sql?range=30d", answer);
	unmount = app.unmount;
	expect(app.host.textContent).toContain("Nothing run yet");
	const query = app.host.querySelector("textarea") as HTMLTextAreaElement;
	type(query, "SELECT properties.$browser AS browser, count() AS n FROM events GROUP BY browser");
	await click(button("Run"));
	expect(app.sent).toContainEqual({
		method: "POST",
		path: "/sql",
		project: "shop",
		body: {
			query: "SELECT properties.$browser AS browser, count() AS n FROM events GROUP BY browser",
			window: { from: "-30d" },
			limit: 500,
		},
	});
	// The query run is the link.
	expect(app.router.state.location.search).toMatchObject({
		query: expect.stringContaining("SELECT"),
	});
	expect(app.host.textContent).toContain("Chrome");
	expect(app.host.textContent).toContain("989909");
	expect(app.host.textContent).toMatch(/2 rows · \d+\.\d s · 8\.7 MB read · about \$0\.0004/);
});

test("says a refusal plainly, where the rows would be", async () => {
	const app = await renderApp(
		`/sql?${new URLSearchParams({ query: JSON.stringify("SELECT browsr FROM events") })}`,
		answer,
	);
	unmount = app.unmount;
	await settle();
	const alert = app.host.querySelector('[role="alert"]');
	expect(alert?.textContent).toContain("No column named browsr, at line 1, column 8");
});

test("saves the query run as an insight, named, and is then that insight's page", async () => {
	const app = await renderApp(
		`/sql?${new URLSearchParams({ query: JSON.stringify("SELECT 1") })}`,
		answer,
	);
	unmount = app.unmount;
	await click(button("Save"));
	const name = document.body.querySelector('input[maxlength="400"]') as HTMLInputElement;
	expect(name.value).toBe("SELECT 1");
	type(name, "Browsers");
	const save = [...document.body.querySelectorAll('button[type="submit"]')].at(-1) as HTMLElement;
	await click(save);
	expect(app.sent).toContainEqual({
		method: "POST",
		path: "/insights",
		project: "shop",
		body: {
			name: "Browsers",
			question: { kind: "sql", query: "SELECT 1", window: { from: "-7d" } },
			display: { chart: "ActionsTable" },
		},
	});
	expect(app.router.state.location.search).toMatchObject({ insight: 31 });
	await settle();
	expect(app.host.querySelector("h1")?.textContent).toBe("Browsers");
});

test("runs a refused query again when Run is pressed again, unchanged", async () => {
	let refused = true;
	const app = await renderApp(
		`/sql?${new URLSearchParams({ query: JSON.stringify("SELECT browsr FROM events") })}`,
		(sent) => (refused ? answer(sent) : sent.path === "/sql" ? Response.json(ROWS) : undefined),
	);
	unmount = app.unmount;
	await until(() => app.host.querySelector('[role="alert"]') !== null);
	refused = false;
	await click(button("Run"));
	await until(() => app.host.textContent.includes("Chrome"));
	expect(app.host.querySelector('[role="alert"]')).toBeNull();
});

test("starts from an example, keeps what is run among the recent, and forgets it when told", async () => {
	const app = await renderApp("/sql", answer);
	unmount = app.unmount;
	const query = app.host.querySelector("textarea") as HTMLTextAreaElement;
	expect(() => button("Recent")).toThrow();
	await click(button("Examples"));
	await click(menuItem("Pages by views"));
	expect(query.value).toContain("GROUP BY pathname");
	await click(button("Run"));
	expect(recentQueries("shop")).toEqual([query.value]);
	await click(button("Recent"));
	await click(menuItem("Forget these"));
	expect(recentQueries("shop")).toEqual([]);
});

test("keeps a query being written when another is started from", async () => {
	const app = await renderApp("/sql", answer);
	unmount = app.unmount;
	type(app.host.querySelector("textarea") as HTMLTextAreaElement, "SELECT 2");
	await click(button("Examples"));
	await click(menuItem("Commonest events"));
	expect(recentQueries("shop")).toEqual(["SELECT 2"]);
});

test("puts a column in where the cursor is", async () => {
	const app = await renderApp("/sql", answer);
	unmount = app.unmount;
	const query = app.host.querySelector("textarea") as HTMLTextAreaElement;
	type(query, "SELECT  FROM events");
	query.setSelectionRange(7, 7);
	await click(button("Tables, columns and properties"));
	await click(button("browser"));
	expect(query.value).toBe("SELECT browser FROM events");
	expect(query.selectionStart).toBe(14);
});

/** A saved SQL insight as the API keeps one, its display more than this page's chart. */
const SAVED = {
	id: 31,
	short_id: "Ab3dE6gH",
	name: "Browsers",
	derived_name: null,
	display: { chart: "ActionsTable", legend: "right" },
};

const answerSaved = (sent: Sent) => {
	if (sent.path === "/insights/31" && (sent.method === "GET" || sent.method === "PATCH")) {
		return Response.json(SAVED);
	}
	return answer(sent);
};

test("saves over the insight it opened with its time zone, and what else its display keeps", async () => {
	const app = await renderApp(
		`/sql?${new URLSearchParams({
			query: JSON.stringify("SELECT 1"),
			timezone: JSON.stringify("Europe/Berlin"),
			insight: "31",
		})}`,
		answerSaved,
	);
	unmount = app.unmount;
	await until(() => app.host.querySelector("h1")?.textContent === "Browsers");
	// Run in its own zone, as its answer is.
	expect(app.sent).toContainEqual({
		method: "POST",
		path: "/sql",
		project: "shop",
		body: { query: "SELECT 1", window: { from: "-7d" }, timezone: "Europe/Berlin", limit: 500 },
	});
	await click(button("Save"));
	expect(app.sent).toContainEqual({
		method: "PATCH",
		path: "/insights/31",
		project: "shop",
		body: {
			question: {
				kind: "sql",
				query: "SELECT 1",
				window: { from: "-7d" },
				timezone: "Europe/Berlin",
			},
			display: { chart: "ActionsTable", legend: "right" },
		},
	});
});

test("leaves the insight it opened behind when the project changes: Save writes no other project's", async () => {
	const app = await renderApp(
		`/sql?${new URLSearchParams({ query: JSON.stringify("SELECT 1"), insight: "31" })}`,
		answerSaved,
		{
			project: { id: "shop", name: "Shop" },
			projects: [
				{ id: "shop", name: "Shop", token: "phc_shop" },
				{ id: "blog", name: "Blog", token: "phc_blog" },
			],
			token: { id: "oauth:me" },
		},
	);
	unmount = app.unmount;
	await until(() => app.host.querySelector("h1")?.textContent === "Browsers");
	expect(app.router.state.location.search).toMatchObject({ insight: 31 });
	// The other project, picked in the frame.
	const picker = document.body.querySelector('[role="combobox"][aria-label="Project"]');
	await click(picker as HTMLElement);
	const blog = () =>
		[...document.body.querySelectorAll('[role="option"]')].find(
			(one) => one.textContent?.trim() === "Blog",
		);
	await until(() => blog() !== undefined);
	await click(blog() as HTMLElement);
	await until(() => (app.router.state.location.search as { project?: string }).project === "blog");
	// The query is still the page's; the insight, the other project's 31, is not.
	expect(app.router.state.location.search).toEqual({ project: "blog", query: "SELECT 1" });
	await settle();
	expect(app.host.querySelector("h1")?.textContent).toBe("SQL");
	// Save is a new insight's, named first: nothing of another project's is changed.
	expect(() => button("Save as new")).toThrow();
	await click(button("Save"));
	expect(app.sent.filter((one) => one.method === "PATCH")).toEqual([]);
	expect(document.body.textContent).toContain("Save as an insight");
});
