/**
 * The Links page, in the app's router, against a stand-in of the API: each
 * link with its address and its clicks over the range, and one link's clicks
 * in each period of it, opened from its name; the list searched, and read
 * past its first page; credit asked only once a goal is picked, and read
 * under another model from the same answer; a count an answer may have left
 * out shown as unknown; a link made, changed and archived with what the API
 * takes and nothing more; a change that waits for approval said; the
 * settings' path, former paths and hosts; and no entry in the sidebar where
 * the deployment keeps no links.
 */

import { afterEach, expect, test, vi } from "vitest";

import { button, click, renderApp, type Sent, type, until } from "../../lib/stand-in.tsx";

const HAS = {
	project: { id: "shop", name: "Shop" },
	projects: [{ id: "shop", name: "Shop", token: "phc_shop" }],
	token: { id: "oauth:me" },
	features: { links: true, attribution: true },
};

const link = (key: string, more: object = {}) => ({
	id: `0192f3a0-0000-7000-8000-00000000000${key.length}`,
	key,
	url: `https://www.example.com/${key}`,
	utm_source: "newsletter",
	utm_medium: null,
	utm_campaign: null,
	utm_term: null,
	utm_content: null,
	note: null,
	archived: false,
	agent_made: false,
	short_urls: [`https://plovent.example.com/l/${key}`],
	created_at: "2026-12-01T09:00:00Z",
	created_by: "oauth:me",
	updated_at: "2026-12-01T09:00:00Z",
	updated_by: "oauth:me",
	...more,
});

const SETTINGS = {
	links: { site_path: null, former_site_paths: [], agent_hosts: ["apps.apple.com"] },
	site_hosts_trusted: { source: "site_hosts", hosts: ["www.example.com"] },
};

/** The stand-in, holding the links and settings a test starts from and what it changes of them. */
function api(
	start: {
		links?: object[];
		/** The most links a page of the list holds; the API's 1,000 unless a test says. */
		page?: number;
		/** A clicks answer as full as the question allows, without `summer`. */
		clicksFull?: boolean;
		creditFull?: boolean;
		change?: (sent: Sent) => Response | undefined;
	} = {},
) {
	let kept = start.links ?? [link("spring", { note: "April's issue" }), link("summer")];
	let settings = SETTINGS;
	return (sent: Sent) => {
		if (sent.path.startsWith("/events?")) {
			return Response.json({ events: [{ name: "$pageview" }, { name: "purchase" }] });
		}
		if (sent.method === "GET" && sent.path.startsWith("/links?")) {
			const asked = new URLSearchParams(sent.path.slice("/links?".length));
			const search = asked.get("search")?.toLowerCase();
			const found = kept.filter(
				(one) =>
					search === undefined ||
					(["key", "url", "note"] as const).some((field) =>
						((one as Record<string, string | null>)[field] ?? "").toLowerCase().includes(search),
					),
			);
			const from = Number(asked.get("cursor") ?? 0);
			const to = from + (start.page ?? 1000);
			return Response.json({
				links: found.slice(from, to),
				next_cursor: to < found.length ? String(to) : null,
			});
		}
		if (sent.path === "/project/settings") {
			if (sent.method === "PATCH") {
				const { links } = sent.body as { links: Partial<(typeof SETTINGS)["links"]> };
				const former =
					links.former_site_paths ??
					(links.site_path !== undefined && settings.links.site_path !== null
						? [settings.links.site_path]
						: settings.links.former_site_paths);
				settings = {
					...settings,
					links: { ...settings.links, ...links, former_site_paths: former },
				};
			}
			return Response.json(settings);
		}
		if (sent.method === "POST" && sent.path === "/query") {
			const asked = sent.body as {
				kind: string;
				interval?: string;
				filters?: unknown;
				link_keys?: string[];
			};
			if (asked.kind === "trend" && asked.interval === "day") {
				// One link's clicks each day of the week, and the week before's.
				const days = (start: number) =>
					Array.from(
						{ length: 7 },
						(_, i) => `2026-12-${String(start + i).padStart(2, "0")}T00:00:00Z`,
					);
				const series = (values: number[]) => [
					{ label: "$link_click", data: values, values, total: 0 },
				];
				return Response.json({
					kind: "trend",
					results: {
						periods: days(12),
						series: series([0, 2, 5, 1, 0, 3, 4]),
						previous: { periods: days(5), series: series([1, 1, 2, 1, 0, 1, 4]) },
					},
					meta: { timezone: "UTC" },
				});
			}
			if (asked.kind === "trend" && start.clicksFull) {
				if (asked.filters)
					return Response.json({
						kind: "trend",
						results: {
							series: [{ label: "$link_click", breakdown: ["summer"], data: [], total: 3 }],
						},
						meta: {},
					});
				const series = Array.from({ length: 1000 }, (_, i) => ({
					label: "$link_click",
					breakdown: [i === 0 ? "spring" : `other${i}`],
					data: [],
					total: 1000 - i,
				}));
				return Response.json({ kind: "trend", results: { series }, meta: {} });
			}
			if (asked.kind === "trend") {
				return Response.json({
					kind: "trend",
					results: {
						series: [{ label: "$link_click", breakdown: ["spring"], data: [], total: 1234 }],
					},
					meta: {},
				});
			}
			if (asked.kind === "attribution") {
				const credit = (conversions: number) => ({ conversions, value: 0, conversion_rate: 0 });
				return Response.json({
					kind: "attribution",
					results: {
						order_by: { model: "last_touch", field: "conversions" },
						has_more: !!start.creditFull && !asked.link_keys,
						rows: asked.link_keys
							? [{ breakdown_value: "summer", last_touch: credit(1), linear: credit(0.5) }]
							: [{ breakdown_value: "spring", last_touch: credit(7.5), linear: credit(2.25) }],
					},
					meta: {},
				});
			}
			return undefined;
		}
		const changed = start.change?.(sent);
		if (changed) return changed;
		if (sent.method === "POST" && sent.path === "/links") {
			const made = link((sent.body as { key?: string }).key ?? "made123", sent.body as object);
			kept = [made, ...kept];
			return Response.json(made, { status: 201 });
		}
		if (sent.method === "PATCH" && sent.path.startsWith("/links/")) {
			const id = sent.path.slice("/links/".length);
			kept = kept.map((one) =>
				(one as { id: string }).id === id ? { ...one, ...(sent.body as object) } : one,
			);
			return Response.json(kept.find((one) => (one as { id: string }).id === id));
		}
		return undefined;
	};
}

let unmount: (() => void) | undefined;

afterEach(() => {
	unmount?.();
	vi.unstubAllGlobals();
});

/** Each row's cells as a wide screen shows them: what a phone shows under a link's name (`OnPhone`) left out. */
const rows = (host: HTMLElement) =>
	[...host.querySelectorAll("tbody tr")].map((tr) =>
		[...tr.querySelectorAll("td")].map((td) => {
			const shown = td.cloneNode(true) as HTMLElement;
			for (const phone of shown.querySelectorAll(".sm\\:hidden")) phone.remove();
			return shown.textContent;
		}),
	);
const field = (label: string) => {
	const found = [...document.body.querySelectorAll("label")].find((one) =>
		one.textContent?.trim().startsWith(label),
	);
	const input = found?.htmlFor
		? document.getElementById(found.htmlFor)
		: found?.querySelector("input, textarea");
	if (!input) throw new Error(`no field "${label}" in: ${document.body.textContent}`);
	return input as HTMLInputElement;
};
const searchBox = () =>
	document.body.querySelector('input[aria-label="Search the links"]') as HTMLInputElement;
const changes = (sent: readonly Sent[]) =>
	sent.filter((one) => one.method !== "GET" && one.path !== "/query");

test("lists each link with its address and its clicks over the range, and asks no credit until a goal is picked", async () => {
	const app = await renderApp(
		`/links?${new URLSearchParams({ range: JSON.stringify("30d") })}`,
		api(),
		HAS,
	);
	unmount = app.unmount;
	expect(app.host.querySelector("h1")?.textContent).toBe("Links");
	expect(app.sent.map((one) => one.path)).toContain("/links?limit=1000");
	// The page's own questions: the frame asks one of its own, of local development.
	const asked = app.sent
		.filter((one) => one.path === "/query")
		.map((one) => one.body as { kind: string; interval?: string })
		.filter((body) => body.kind === "attribution" || body.interval === "total");
	expect(asked).toEqual([
		{
			kind: "trend",
			window: { from: "-30d" },
			interval: "total",
			series: [{ event: "$link_click", math: "total" }],
			breakdowns: [{ type: "event", property: "$link_key" }],
			breakdown_limit: 1000,
		},
	]);
	expect([...app.host.querySelectorAll("thead th")].map((th) => th.textContent)).toEqual([
		"Link",
		"Leads to",
		"Address",
		"Clicks",
		"",
	]);
	const [spring, summer] = rows(app.host);
	expect(spring?.[0]).toBe("springApril's issue");
	expect(spring?.[1]).toBe("www.example.com/spring");
	expect(spring?.[2]).toContain("https://plovent.example.com/l/spring");
	expect(spring?.[3]).toBe("1,234");
	// A link no one followed has none, said as a number.
	expect(summer?.[3]).toBe("0");
});

test("opens a link's clicks each period of the range from its name, against the range before, kept in the URL", async () => {
	const app = await renderApp(
		`/links?${new URLSearchParams({ range: JSON.stringify("7d") })}`,
		api(),
		HAS,
	);
	unmount = app.unmount;
	await click(button("spring"));
	expect(app.router.state.location.search).toMatchObject({ link: "spring" });
	await until(() => document.body.textContent?.includes("against the 7 days before") ?? false);
	expect(app.sent.filter((one) => one.path === "/query").map((one) => one.body)).toContainEqual({
		kind: "trend",
		window: { from: "-7d" },
		interval: "day",
		series: [{ event: "$link_click", math: "total" }],
		filters: [{ type: "event", key: "$link_key", operator: "exact", value: "spring" }],
		compare: true,
	});
	const dialog = document.body.querySelector('[role="dialog"]') as HTMLElement;
	await until(() => dialog.querySelector("dd") !== null);
	// 15 clicks this week against 10 the week before.
	expect([...dialog.querySelectorAll("dt, dd")].map((one) => one.textContent)).toEqual([
		"Clicks",
		"15",
		"+50% against the 7 days before",
	]);
	await click(button("Close"));
	expect(app.router.state.location.search).not.toHaveProperty("link");
});

test("credits a goal's conversions to the visits each link sent, the goal kept in the URL", async () => {
	const app = await renderApp(
		`/links?${new URLSearchParams({ goal: JSON.stringify("purchase") })}`,
		api(),
		HAS,
	);
	unmount = app.unmount;
	expect(app.sent.filter((one) => one.path === "/query").map((one) => one.body)).toContainEqual({
		kind: "attribution",
		window: { from: "-7d" },
		conversion_goal: { event: "purchase" },
		breakdown: "link",
		exclude_unattributed: true,
		limit: 1000,
	});
	expect([...app.host.querySelectorAll("thead th")].map((th) => th.textContent)).toContain(
		"Credited",
	);
	const [spring, summer] = rows(app.host);
	expect(spring?.[4]).toBe("7.5");
	expect(summer?.[4]).toBe("0");
});

test("lists archived links too where asked, and brings one back", async () => {
	const app = await renderApp(
		`/links?${new URLSearchParams({ archived: "true" })}`,
		api({ links: [link("old", { archived: true })] }),
		HAS,
	);
	unmount = app.unmount;
	expect(app.sent.map((one) => one.path)).toContain("/links?limit=1000&archived=true");
	expect(rows(app.host)[0]?.[0]).toBe("oldArchived");
	await click(button("Bring back"));
	expect(changes(app.sent)).toEqual([
		{
			method: "PATCH",
			path: "/links/0192f3a0-0000-7000-8000-000000000003",
			project: "shop",
			body: { archived: false },
		},
	]);
});

test("makes a link with what was typed, shows where it will land, and lists it", async () => {
	const app = await renderApp("/links", api(), HAS);
	unmount = app.unmount;
	await click(button("New link"));
	expect(button("Make the link").disabled).toBe(true);
	type(field("Leads to"), "http://www.example.com/pricing");
	expect(document.body.textContent).toContain("An https: address");
	expect(button("Make the link").disabled).toBe(true);
	type(field("Leads to"), "https://www.example.com/pricing");
	type(field("Key"), "autumn");
	type(field("Campaign"), "autumn-sale");
	expect(document.body.textContent).toContain(
		"https://www.example.com/pricing?utm_campaign=autumn-sale&plv_l=autumn",
	);
	await click(button("Make the link"));
	expect(changes(app.sent)).toEqual([
		{
			method: "POST",
			path: "/links",
			project: "shop",
			body: {
				key: "autumn",
				url: "https://www.example.com/pricing",
				note: null,
				utm_source: null,
				utm_medium: null,
				utm_campaign: "autumn-sale",
				utm_term: null,
				utm_content: null,
			},
		},
	]);
	// The form closes and the list is read again.
	expect(document.body.textContent).not.toContain("Make the link");
	expect(rows(app.host)[0]?.[0]).toBe("autumn");
});

test("changes only what was changed of a link, its key never", async () => {
	const app = await renderApp("/links", api(), HAS);
	unmount = app.unmount;
	await click(button("Edit"));
	expect(field("Key").disabled).toBe(true);
	expect(field("Key").value).toBe("spring");
	expect(button("Save").disabled).toBe(true);
	type(field("Source"), "");
	type(field("Note"), "May's issue");
	await click(button("Save"));
	expect(changes(app.sent)).toEqual([
		{
			method: "PATCH",
			path: "/links/0192f3a0-0000-7000-8000-000000000006",
			project: "shop",
			body: { utm_source: null, note: "May's issue" },
		},
	]);
	expect(rows(app.host)[0]?.[0]).toBe("springMay's issue");
});

test("says a refusal as the API said it, and a change that waits for approval, the form kept", async () => {
	let waits = false;
	const app = await renderApp(
		"/links",
		api({
			change: (sent) => {
				if (sent.method !== "POST" || sent.path !== "/links") return undefined;
				if (!waits) {
					return Response.json(
						{
							type: "invalid_request",
							code: "key_taken",
							detail: "The key `spring` is another link's.",
						},
						{ status: 409 },
					);
				}
				return Response.json(
					{ approval_required: true, request: { id: 3, approve_url: null } },
					{ status: 202 },
				);
			},
		}),
		HAS,
	);
	unmount = app.unmount;
	await click(button("New link"));
	type(field("Leads to"), "https://www.example.com/");
	type(field("Key"), "spring");
	await click(button("Make the link"));
	expect(document.body.textContent).toContain("The key `spring` is another link's.");
	waits = true;
	await click(button("Make the link"));
	expect(document.body.textContent).toContain("Waiting for approval");
	expect(field("Key").value).toBe("spring");
});

test("names the path links answer under on the site, and says what the site's config takes", async () => {
	const app = await renderApp("/links", api(), HAS);
	unmount = app.unmount;
	expect(app.host.textContent).not.toContain("links: ");
	type(field("Path on the site"), "go");
	expect(document.body.textContent).toContain("A path such as /go");
	type(field("Path on the site"), "/go");
	await click(button("Save"));
	expect(changes(app.sent)).toEqual([
		{
			method: "PATCH",
			path: "/project/settings",
			project: "shop",
			body: { links: { site_path: "/go" } },
		},
	]);
	expect(app.host.textContent).toContain("links: true");
	// Moved: the path it answered under before is one the site keeps answering.
	type(field("Path on the site"), "/r");
	await click(button("Save"));
	expect(app.host.textContent).toContain('links: { path: "/r", former: ["/go"] }');
	expect(app.host.textContent).toContain("links already shared under them keep working");
	// Once no link under it is out, the former path is let go.
	await click(button("Remove /go"));
	expect(changes(app.sent).at(-1)?.body).toEqual({ links: { former_site_paths: [] } });
	expect(app.host.textContent).toContain('links: { path: "/r" }');
	expect(app.host.textContent).not.toContain("Former paths");
});

test("lists the hosts an agent's link may lead to beside the site's own, added to and taken from", async () => {
	const app = await renderApp("/links", api(), HAS);
	unmount = app.unmount;
	expect(app.host.textContent).toContain("your own site (www.example.com)");
	type(field("Host"), "https://partner.com");
	expect(button("Add").disabled).toBe(true);
	type(field("Host"), "*.Partner.com");
	await click(button("Add"));
	await click(button("Remove apps.apple.com"));
	expect(changes(app.sent).map((one) => one.body)).toEqual([
		{ links: { agent_hosts: ["apps.apple.com", "*.partner.com"] } },
		{ links: { agent_hosts: ["*.partner.com"] } },
	]);
});

test("searches the links by what their key, destination or note holds, asking the API", async () => {
	const app = await renderApp("/links", api(), HAS);
	unmount = app.unmount;
	type(searchBox(), "April");
	await until(() => rows(app.host).length === 1, 1000);
	expect(app.sent.map((one) => one.path)).toContain("/links?limit=1000&search=April");
	expect(rows(app.host)[0]?.[0]).toBe("springApril's issue");
	type(searchBox(), "autumn");
	await until(() => document.body.textContent?.includes("No links found") ?? false, 1000);
	expect(document.body.textContent).toContain("holds “autumn”");
	// Emptied, every link again, at once.
	type(searchBox(), "");
	await until(() => rows(app.host).length === 2, 1000);
});

test("reads past the newest page of links by its cursor", async () => {
	const app = await renderApp("/links", api({ page: 1 }), HAS);
	unmount = app.unmount;
	expect(rows(app.host).map((row) => row[0])).toEqual(["springApril's issue"]);
	expect(app.host.textContent).toContain("The newest 1 shown.");
	await click(button("Show older links"));
	await until(() => rows(app.host).length === 2);
	expect(app.sent.map((one) => one.path)).toContain("/links?limit=1000&cursor=1");
	expect(rows(app.host).map((row) => row[0])).toEqual(["springApril's issue", "summer"]);
	expect(() => button("Show older links")).toThrow();
});

test("fills missing click and credit rows without recounting the top links", async () => {
	const app = await renderApp(
		"/links?goal=%22purchase%22",
		api({
			clicksFull: true,
			creditFull: true,
			links: [link("spring"), link("summer"), link("quiet")],
		}),
		HAS,
	);
	unmount = app.unmount;
	await until(() => rows(app.host)[1]?.[4] === "1" && rows(app.host)[1]?.[3] === "3");
	expect(rows(app.host).map((row) => row.slice(3, 5))).toEqual([
		["1,000", "7.5"],
		["3", "1"],
		["0", "0"],
	]);
	const queries = app.sent.filter((one) => one.path === "/query").map((one) => one.body);
	expect(queries.filter((body) => (body as { interval?: string }).interval !== "day")).toHaveLength(
		4,
	);
	expect(queries).toContainEqual(expect.objectContaining({ link_keys: ["summer", "quiet"] }));
	expect(queries).toContainEqual(
		expect.objectContaining({
			filters: [
				{
					any: [{ type: "event", key: "$link_key", operator: "exact", value: ["summer", "quiet"] }],
				},
			],
		}),
	);
});

test("keeps known counts when the follow-up question fails and never shows a false zero", async () => {
	const base = api({ clicksFull: true });
	const app = await renderApp(
		"/links",
		(sent) => {
			if (sent.path === "/query" && (sent.body as { filters?: unknown }).filters)
				return Response.json(
					{ error: { code: "unavailable", message: "Unavailable" } },
					{ status: 400 },
				);
			return base(sent);
		},
		HAS,
	);
	unmount = app.unmount;
	await until(() => !!app.host.querySelector('[title="Could not load clicks"]'));
	expect(rows(app.host).map((row) => row[3])).toEqual(["1,000", "–"]);
});
test("reads credit under another model from the same answer, the model kept in the URL", async () => {
	const app = await renderApp(
		`/links?${new URLSearchParams({ goal: JSON.stringify("purchase") })}`,
		api(),
		HAS,
	);
	unmount = app.unmount;
	await until(() => rows(app.host)[0]?.[4] === "7.5");
	const picker = document.body.querySelector('[role="combobox"][aria-label="Credited by"]');
	expect(picker?.textContent).toContain("Last touch");
	await click(picker as HTMLElement);
	const linear = () =>
		[...document.body.querySelectorAll('[role="option"]')].find(
			(one) => one.textContent?.trim() === "Linear",
		);
	await until(() => linear() !== undefined);
	await click(linear() as HTMLElement);
	expect(app.router.state.location.search).toMatchObject({ model: "linear" });
	await until(() => rows(app.host)[0]?.[4] === "2.25");
	expect(
		app.sent.filter(
			(one) => one.path === "/query" && (one.body as { kind: string }).kind === "attribution",
		),
	).toHaveLength(1);
});

test("has no entry in the sidebar where the deployment keeps no links", async () => {
	const has = await renderApp("/funnels", api(), HAS);
	expect(has.host.querySelector('a[href^="/links"]')).not.toBeNull();
	has.unmount();
	const none = await renderApp("/funnels", api());
	unmount = none.unmount;
	expect(none.host.querySelector('a[href^="/links"]')).toBeNull();
});
