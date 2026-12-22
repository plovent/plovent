/**
 * The Connections page (API.md §5.72, §5.64), in the app's router, against
 * a stand-in of the API: each Search Console property with its service
 * account, last read and what stops it being read; one connected from its
 * name and its key, pasted or picked as a file, sent once and never shown
 * again, with what connecting found; its search types changed, read now,
 * tested, and disconnected only once confirmed in place; ad accounts listed
 * with how to connect one; and, for a person who may not change the
 * project, how to connect one with the API. Bing Webmaster Tools' keys the
 * same: one connected with its key and sites, the key never shown again,
 * its sites read now, tested, changed, and disconnected once confirmed.
 * IndexNow turned on, its key files linked, and a 403 said as the key file
 * not reachable yet. AI engines: what is sent where said before any key,
 * a key given once and never shown, DataForSEO's as a login, an engine
 * turned off, a provider paused, the cap and market saved, a run started,
 * and a key removed once confirmed.
 */

import { act } from "react";
import { afterEach, expect, test, vi } from "vitest";

import { button, click, renderApp, type Sent, type, until } from "../../lib/stand-in.tsx";

const HAS = {
	project: { id: "shop", name: "Shop" },
	projects: [{ id: "shop", name: "Shop", token: "phc_shop" }],
	token: { id: "oauth:me" },
	features: { search_console: true, ad_accounts: true },
};

const KEY = JSON.stringify({
	type: "service_account",
	project_id: "acme",
	client_email: "reader@acme.iam.gserviceaccount.com",
	private_key: "-----BEGIN PRIVATE KEY-----\nTHE-KEY-ITSELF\n-----END PRIVATE KEY-----\n",
});

const connection = (id: string, property: string, more: object = {}) => ({
	id,
	property,
	search_types: ["web"],
	credential: {
		kind: "service_account",
		hint: "reader@acme.iam.gserviceaccount.com",
		cloud_project: "acme",
	},
	permission: "siteRestrictedUser",
	status: "active",
	setup: null,
	created_at: Date.parse("2026-12-01T09:00:00Z"),
	created_by: "oauth:me",
	updated_at: Date.parse("2026-12-01T09:00:00Z"),
	next_read_at: null,
	read_through: { web: "2026-12-10" },
	sitemaps_day: "2026-12-13",
	last_success_at: Date.parse("2026-12-13T06:00:00Z"),
	...more,
});

const FIRST = "scc_0192f3a0000070008000000000000001";
const MADE = "scc_0192f3a0000070008000000000000002";

function api() {
	let kept: Array<ReturnType<typeof connection>> = [
		connection(FIRST, "sc-domain:example.com", {
			status: "needs_setup",
			setup: {
				code: "property_not_shared",
				message: "The service account is not a user of sc-domain:example.com",
				fix: "In Search Console, add reader@acme.iam.gserviceaccount.com as a Restricted user",
			},
		}),
	];
	return (sent: Sent) => {
		if (sent.path === "/ad_accounts") {
			return Response.json({
				results: [
					{
						id: "ada_1",
						platform: "google",
						account_id: "1234567890",
						login_customer_id: null,
						name: "Acme",
						currency: "USD",
						time_zone: "America/New_York",
						credential: { kind: "service_account", hint: "ads@acme.iam.gserviceaccount.com" },
						settings: {
							lookback_days: 30,
							backfill_days: 90,
							meta_conversion_actions: [],
							google_daily_operations: 1000,
						},
						status: "active",
						setup: null,
						created_at: 0,
						created_by: null,
						updated_at: 0,
						next_read_at: null,
						last_read_day: "2026-12-12",
						last_success_at: null,
						backfilled: true,
					},
				],
				tables: [],
			});
		}
		if (sent.path === "/search_console") {
			if (sent.method === "POST") {
				const body = sent.body as { property: string; search_types: string[] };
				const made = connection(MADE, body.property, {
					search_types: body.search_types,
					read_through: {},
					last_success_at: null,
				});
				kept = [...kept, made];
				return Response.json(
					{ connection: made, test: { ok: true, permission: "siteRestrictedUser", notes: [] } },
					{ status: 201 },
				);
			}
			return Response.json({ results: kept, tables: [] });
		}
		const id = sent.path.split("/")[2] ?? "";
		const one = kept.find((each) => each.id === id);
		if (!one) return undefined;
		if (sent.method === "PATCH") {
			const change = sent.body as { search_types?: string[]; paused?: boolean };
			const changed = {
				...one,
				...(change.search_types ? { search_types: change.search_types } : {}),
				...(change.paused !== undefined ? { status: change.paused ? "paused" : "active" } : {}),
			};
			kept = kept.map((each) => (each.id === id ? changed : each));
			return Response.json({ connection: changed, test: null });
		}
		if (sent.method === "DELETE") {
			kept = kept.filter((each) => each.id !== id);
			return Response.json({ connection: one, test: null });
		}
		if (sent.path.endsWith("/test")) {
			return Response.json({
				connection: one,
				test: { ok: false, kind: "setup", problem: one.setup },
			});
		}
		if (sent.path.endsWith("/sync")) {
			return Response.json({ run: { id: "r1", status: "running" } }, { status: 202 });
		}
		return undefined;
	};
}

let unmount: (() => void) | undefined;

afterEach(() => {
	unmount?.();
	vi.unstubAllGlobals();
});

const field = (label: string) => {
	const found = [...document.body.querySelectorAll("label")].find((one) =>
		one.textContent?.trim().startsWith(label),
	);
	const input = found?.htmlFor
		? document.getElementById(found.htmlFor)
		: found?.querySelector("input, textarea");
	if (!input) throw new Error(`no field "${label}" in: ${document.body.textContent}`);
	return input as HTMLInputElement | HTMLTextAreaElement;
};
/** The first checkbox of these words: a property's own, in its row, before the form's. */
function checkbox(label: string) {
	const found = [...document.body.querySelectorAll("label")].find(
		(one) => one.textContent?.trim() === label,
	);
	const box = found?.querySelector('[role="checkbox"]') ?? found?.previousElementSibling;
	if (!box) throw new Error(`no checkbox "${label}"`);
	return box as HTMLElement;
}
const changes = (sent: readonly Sent[]) => sent.filter((one) => one.method !== "GET");

test("lists each property with its service account and what stops it being read, and ad accounts with how to connect one", async () => {
	const app = await renderApp("/connections", api(), HAS);
	unmount = app.unmount;
	await until(() => app.host.textContent?.includes("Acme") ?? false);
	expect(app.host.querySelector("h1")?.textContent).toBe("Connections");
	expect(app.host.textContent).toContain("sc-domain:example.com");
	expect(app.host.textContent).toContain("reader@acme.iam.gserviceaccount.com");
	expect(app.host.textContent).toContain("Needs setup");
	expect(app.host.textContent).toContain(
		"In Search Console, add reader@acme.iam.gserviceaccount.com as a Restricted user",
	);
	expect(app.host.textContent).toContain("to Dec 10");
	expect(app.host.textContent).toContain("Google Ads");
	expect(app.host.textContent).toContain("POST /v0/ad_accounts");
	expect([...app.host.querySelectorAll("a")].map((a) => a.textContent)).toContain("Connections");
});

test("connects a property from its name and its key, sends the key once, and never shows it again", async () => {
	const app = await renderApp("/connections", api(), HAS);
	unmount = app.unmount;
	await until(() => app.host.textContent?.includes("Connect a property") ?? false);
	// Its form is behind its button: the page is looked at more than it's filled in.
	expect(document.body.textContent).not.toContain("Service account key");
	await click(button("Connect a property"));
	type(field("Property") as HTMLInputElement, "https://www.example.com/");
	type(field("Service account key") as HTMLTextAreaElement, "not json");
	expect(document.body.textContent).toContain("That's not JSON");
	expect(button("Connect").disabled).toBe(true);
	type(field("Service account key") as HTMLTextAreaElement, KEY);
	// Whose key it is, said before it's sent.
	expect(document.body.textContent).toContain("Add reader@acme.iam.gserviceaccount.com");
	await click(checkbox("Video"));
	await click(button("Connect"));
	await until(() => changes(app.sent).length > 0);
	expect(changes(app.sent)).toEqual([
		{
			method: "POST",
			path: "/search_console",
			project: "shop",
			body: {
				property: "https://www.example.com/",
				credentials: { service_account: KEY },
				search_types: ["web", "video"],
			},
		},
	]);
	await until(
		() => app.host.textContent?.includes("https://www.example.com/ is connected") ?? false,
	);
	expect(document.body.innerHTML).not.toContain("THE-KEY-ITSELF");
	expect((field("Service account key") as HTMLTextAreaElement).value).toBe("");
});

test("reads one now, tests it, changes its search types, and disconnects it only once confirmed", async () => {
	const app = await renderApp("/connections", api(), HAS);
	unmount = app.unmount;
	await until(() => app.host.textContent?.includes("Read now") ?? false);
	await click(button("Read now"));
	await until(() => app.host.textContent?.includes("Reading now") ?? false);
	await click(button("Test"));
	await until(() => changes(app.sent).some((one) => one.path.endsWith("/test")));
	await click(button("Search types"));
	await click(checkbox("News"));
	await click(button("Save"));
	await until(() => changes(app.sent).some((one) => one.method === "PATCH"));
	await click(button("Disconnect"));
	expect(app.host.textContent).toContain("Its rows stay in SQL's tables");
	await click(button("Keep"));
	expect(changes(app.sent).filter((one) => one.method === "DELETE")).toEqual([]);
	await click(button("Disconnect"));
	await click(button("Disconnect sc-domain:example.com"));
	await until(() => !(app.host.textContent?.includes("sc-domain:example.com") ?? true));
	expect(changes(app.sent).map((one) => [one.method, one.path, one.body])).toEqual([
		["POST", `/search_console/${FIRST}/sync`, {}],
		["POST", `/search_console/${FIRST}/test`, {}],
		["PATCH", `/search_console/${FIRST}`, { search_types: ["web", "news"] }],
		["DELETE", `/search_console/${FIRST}`, null],
	]);
});

test("picks the key from a file", async () => {
	const app = await renderApp("/connections", api(), HAS);
	unmount = app.unmount;
	await until(() => app.host.textContent?.includes("Connect a property") ?? false);
	await click(button("Connect a property"));
	const input = field("Or pick the key file") as HTMLInputElement;
	const file = new File([KEY], "acme-1234.json", { type: "application/json" });
	Object.defineProperty(input, "files", { value: [file], configurable: true });
	await act(async () => {
		input.dispatchEvent(new Event("change", { bubbles: true }));
	});
	await until(() => (field("Service account key") as HTMLTextAreaElement).value === KEY);
	expect(document.body.textContent).toContain("Add reader@acme.iam.gserviceaccount.com");
});

test("says how to connect one with the API where the person may not change the project", async () => {
	const meta = document.createElement("meta");
	meta.name = "plovent-changes";
	meta.content = "none";
	document.head.appendChild(meta);
	try {
		vi.resetModules();
		const { renderApp: render } = await import("../../lib/stand-in.tsx");
		const app = await render("/connections", api(), HAS);
		unmount = app.unmount;
		await until(() => app.host.textContent?.includes("project:write") ?? false);
		expect(app.host.textContent).toContain('"property": "sc-domain:example.com"');
		expect(app.host.textContent).not.toContain("Connect a property");
		expect(app.host.textContent).not.toContain("Read now");
	} finally {
		meta.remove();
	}
});

// ---- Bing Webmaster Tools ---------------------------------------------------------------

const BING_KEY = "bing-api-key-0123456789abcdef";
const BING_FIRST = "bwc_0192f3a0000070008000000000000001";

const bingConnection = (id: string, more: object = {}) => ({
	id,
	sites: [] as string[],
	credential: { kind: "api_key", hint: "…cdef" },
	status: "active",
	setup: null,
	created_at: Date.parse("2026-12-01T09:00:00Z"),
	created_by: "oauth:me",
	updated_at: Date.parse("2026-12-01T09:00:00Z"),
	next_read_at: null,
	read_sites: ["https://example.com/"],
	read_through: { "https://example.com/": "2026-12-12" },
	last_success_at: Date.parse("2026-12-13T06:00:00Z"),
	...more,
});

/** A stand-in that keeps Bing Webmaster Tools' keys alone: Search Console and ad accounts not set up. */
function bingApi(start: Array<ReturnType<typeof bingConnection>> = []) {
	let kept = start;
	return (sent: Sent) => {
		if (!sent.path.startsWith("/bing_webmaster")) return undefined;
		if (sent.path === "/bing_webmaster") {
			if (sent.method === "POST") {
				const body = sent.body as { sites: string[] };
				const made = bingConnection("bwc_0192f3a0000070008000000000000002", {
					sites: body.sites,
					read_sites: ["https://shop.example/"],
					read_through: {},
					last_success_at: null,
				});
				kept = [...kept, made];
				return Response.json(
					{ connection: made, test: { ok: true, sites: made.read_sites } },
					{ status: 201 },
				);
			}
			return Response.json({ results: kept, tables: [] });
		}
		const id = sent.path.split("/")[2] ?? "";
		const one = kept.find((each) => each.id === id);
		if (!one) return undefined;
		if (sent.method === "PATCH") {
			const change = sent.body as { sites?: string[]; paused?: boolean };
			const changed = {
				...one,
				...(change.sites ? { sites: change.sites } : {}),
				...(change.paused !== undefined ? { status: change.paused ? "paused" : "active" } : {}),
			};
			kept = kept.map((each) => (each.id === id ? changed : each));
			return Response.json({ connection: changed, test: null });
		}
		if (sent.method === "DELETE") {
			kept = kept.filter((each) => each.id !== id);
			return Response.json({ connection: one, test: null });
		}
		if (sent.path.endsWith("/test"))
			return Response.json({ connection: one, test: { ok: true, sites: one.read_sites } });
		if (sent.path.endsWith("/sync"))
			return Response.json({ run: { id: "bwr_1", status: "running" } }, { status: 202 });
		return undefined;
	};
}

test("connects a Bing Webmaster Tools key with its sites, sends the key once, and never shows it again", async () => {
	const app = await renderApp("/connections", bingApi(), HAS);
	unmount = app.unmount;
	await until(() => app.host.textContent?.includes("Connect a key") ?? false);
	await click(button("Connect a key"));
	expect(app.host.textContent).toContain("No key connected");
	expect(app.host.textContent).toContain("Generate API Key");
	type(field("API key") as HTMLInputElement, "short");
	expect(button("Connect").disabled).toBe(true);
	type(field("API key") as HTMLInputElement, BING_KEY);
	type(field("Sites") as HTMLTextAreaElement, "shop.example\n\n");
	await click(button("Connect"));
	await until(() => changes(app.sent).length > 0);
	expect(changes(app.sent)).toEqual([
		{
			method: "POST",
			path: "/bing_webmaster",
			project: "shop",
			body: { credentials: { api_key: BING_KEY }, sites: ["shop.example"] },
		},
	]);
	await until(() => app.host.textContent?.includes("Connected: https://shop.example/") ?? false);
	expect(document.body.innerHTML).not.toContain(BING_KEY);
	expect((field("API key") as HTMLInputElement).value).toBe("");
});

test("lists a Bing key's sites, reads it now, tests it, changes its sites, and disconnects it only once confirmed", async () => {
	const app = await renderApp(
		"/connections",
		bingApi([
			bingConnection(BING_FIRST, {
				status: "needs_setup",
				setup: {
					code: "no_verified_sites",
					message: "The key's Bing Webmaster Tools account has no verified sites",
					fix: "Add and verify the site in Bing Webmaster Tools",
				},
			}),
		]),
		HAS,
	);
	unmount = app.unmount;
	await until(() => app.host.textContent?.includes("Read now") ?? false);
	expect(app.host.textContent).toContain("https://example.com/");
	expect(app.host.textContent).toContain("to Dec 12");
	expect(app.host.textContent).toContain("Key …cdef, every verified site");
	expect(app.host.textContent).toContain("Add and verify the site in Bing Webmaster Tools");
	await click(button("Read now"));
	await until(() => app.host.textContent?.includes("Reading now") ?? false);
	await click(button("Test"));
	await until(
		() => app.host.textContent?.includes("It can be read: https://example.com/") ?? false,
	);
	await click(button("Sites"));
	const edited = [...document.body.querySelectorAll("textarea")][0] as HTMLTextAreaElement;
	type(edited, "https://example.com/");
	await click(button("Save"));
	await until(() => changes(app.sent).some((one) => one.method === "PATCH"));
	await click(button("Disconnect"));
	await click(button("Keep"));
	await click(button("Disconnect"));
	await click(button("Disconnect key …cdef"));
	await until(() => changes(app.sent).some((one) => one.method === "DELETE"));
	expect(changes(app.sent).map((one) => [one.method, one.path, one.body])).toEqual([
		["POST", `/bing_webmaster/${BING_FIRST}/sync`, {}],
		["POST", `/bing_webmaster/${BING_FIRST}/test`, {}],
		["PATCH", `/bing_webmaster/${BING_FIRST}`, { sites: ["https://example.com/"] }],
		["DELETE", `/bing_webmaster/${BING_FIRST}`, null],
	]);
});

const INDEXNOW_KEY = "0123456789abcdef0123456789abcdef";

/** A stand-in that keeps IndexNow alone: off until turned on, its last post refused 403. */
function indexNowApi() {
	let on = false;
	const post = {
		at: "2026-12-14T04:20:00.000Z",
		day: "2026-12-14",
		run: "aud_1",
		host: "www.example.com",
		count: 3,
		status: 403,
		outcome: "key_not_valid",
		message: "The key file isn't reachable yet",
		key_location: `https://www.example.com/${INDEXNOW_KEY}.txt`,
		retried: true,
	};
	return (sent: Sent) => {
		if (sent.path === "/project/settings" && sent.method === "PATCH") {
			on = (sent.body as { indexnow: boolean }).indexnow;
			return Response.json({ indexnow: on, indexnow_key: INDEXNOW_KEY });
		}
		if (sent.path !== "/indexnow") return undefined;
		return Response.json({
			status: on ? "on" : "off",
			detail: on ? null : "Turn it on",
			indexnow: on,
			key: on ? INDEXNOW_KEY : null,
			key_files: on ? [`https://www.example.com/${INDEXNOW_KEY}.txt`] : [],
			hosts: ["www.example.com"],
			baseline_day: on ? "2026-12-13" : null,
			pending: on ? 3 : 0,
			last_post: on ? post : null,
			posts: on ? [post] : [],
		});
	};
}

test("turns IndexNow on, shows its key files, and says a 403 as the key file not reachable yet, with the URL to open", async () => {
	const app = await renderApp("/connections", indexNowApi(), HAS);
	unmount = app.unmount;
	await until(() => app.host.textContent?.includes("Post changed pages to IndexNow") ?? false);
	expect(app.host.textContent).toContain("Google doesn't take IndexNow");
	expect(app.host.textContent).toContain("Crawler Hints");
	const toggle = document.body.querySelector('[role="switch"]') as HTMLElement;
	expect(toggle.getAttribute("aria-checked")).toBe("false");
	await click(toggle);
	await until(() => changes(app.sent).length > 0);
	expect(changes(app.sent)).toEqual([
		{ method: "PATCH", path: "/project/settings", project: "shop", body: { indexnow: true } },
	]);
	await until(() => app.host.textContent?.includes("The key file isn't reachable yet") ?? false);
	const links = [...app.host.querySelectorAll("a")].map((a) => a.getAttribute("href"));
	expect(links).toContain(`https://www.example.com/${INDEXNOW_KEY}.txt`);
	expect(app.host.textContent).toContain("3 pages of www.example.com, answered 403");
	expect(app.host.textContent).toContain("3 pages wait for the next post");
	expect(app.host.textContent).toContain("Key file not reachable");
});

// ---- AI engines ---------------------------------------------------------------------------

const AI_KEY = "sk-ant-api-key-0123456789abcdef";

const aiProvider = (provider: string, more: object = {}) => ({
	provider,
	label: provider === "anthropic" ? "Anthropic" : "DataForSEO",
	credential: { kind: "api_key", hint: "…cdef" },
	engines: provider === "anthropic" ? ["claude-web-search"] : ["chatgpt-app", "google-ai-overview"],
	model: null,
	status: "active",
	problem: null,
	created_at: Date.parse("2026-12-01T09:00:00Z"),
	created_by: "oauth:me",
	updated_at: Date.parse("2026-12-01T09:00:00Z"),
	last_check_at: null,
	...more,
});

const AI_ENGINES = [
	["claude-web-search", "anthropic", "Claude with web search", 0.083],
	["chatgpt-app", "dataforseo", "ChatGPT app", 0.004],
	["google-ai-overview", "dataforseo", "Google AI Overview", 0.002],
].map(([engine, provider, label, usd]) => ({
	engine,
	provider,
	label,
	model: "claude-opus-5-5",
	model_settable: provider === "anthropic",
	measured_usd: usd,
	on: false,
}));

/** A stand-in that keeps AI visibility's keys alone: every other connection not set up. */
function aiApi(start: Array<ReturnType<typeof aiProvider>> = []) {
	let kept = start;
	const state = () => ({
		status: kept.length > 0 ? "on" : "no_engines",
		notice:
			"Each prompt's text, with the country and language, goes to the providers whose keys you give, billed to your own accounts.",
		settings: { prompts: 25, daily_usd: 1, brand: null, country: "US", language: "en" },
		providers: kept,
		engines: AI_ENGINES,
		today: { day: "2026-12-14", spent_usd: 0.25, calls: 3 },
		prompts: { active: 2, cap: 25 },
		runs: [],
		table: null,
	});
	return (sent: Sent) => {
		if (sent.path === "/project/settings" && sent.method === "PATCH") return Response.json({});
		if (!sent.path.startsWith("/ai_visibility")) return undefined;
		if (sent.path === "/ai_visibility") return Response.json(state());
		if (sent.path === "/ai_visibility/run")
			return Response.json({ run: { id: "aiv_1", status: "running" } }, { status: 202 });
		const provider = sent.path.split("/")[3] ?? "";
		if (sent.method === "POST") {
			const made = aiProvider(provider, {
				credential: { kind: provider === "dataforseo" ? "login" : "api_key", hint: "…cdef" },
			});
			kept = [...kept.filter((one) => one.provider !== provider), made];
			return Response.json({ provider: made }, { status: 201 });
		}
		const one = kept.find((each) => each.provider === provider);
		if (!one) return undefined;
		if (sent.method === "PATCH") {
			const change = sent.body as { engines?: string[]; paused?: boolean };
			const changed = {
				...one,
				...(change.engines ? { engines: change.engines } : {}),
				...(change.paused !== undefined ? { status: change.paused ? "paused" : "active" } : {}),
			};
			kept = kept.map((each) => (each.provider === provider ? changed : each));
			return Response.json({ provider: changed });
		}
		if (sent.method === "DELETE") {
			kept = kept.filter((each) => each.provider !== provider);
			return Response.json({ provider: one });
		}
		return undefined;
	};
}

test("says prompt text goes to the providers, gives a key once and never shows it, and DataForSEO's as a login", async () => {
	const app = await renderApp("/connections", aiApi(), HAS);
	unmount = app.unmount;
	await until(() => app.host.textContent?.includes("Give a key") ?? false);
	await click(button("Give a key"));
	expect(app.host.textContent).toContain("No engine's key given");
	expect(app.host.textContent).toContain("billed to your own accounts");
	expect(app.host.textContent).toContain("Today: $0.25 of $1.00 spent, 3 calls");
	expect(button("Give key").disabled).toBe(true);
	type(field("API key") as HTMLInputElement, AI_KEY);
	await click(button("Give key"));
	await until(() => changes(app.sent).length > 0);
	expect(changes(app.sent)).toEqual([
		{
			method: "POST",
			path: "/ai_visibility/engines/anthropic",
			project: "shop",
			body: { credentials: { api_key: AI_KEY } },
		},
	]);
	await until(() => app.host.textContent?.includes("Key …cdef") ?? false);
	expect(document.body.innerHTML).not.toContain(AI_KEY);
	expect((field("API key") as HTMLInputElement).value).toBe("");
	await click(button("DataForSEO"));
	type(field("API login") as HTMLInputElement, "owner@example.com");
	type(field("API password") as HTMLInputElement, "dfs-password-123");
	await click(button("Give key"));
	await until(() => changes(app.sent).length > 1);
	expect(changes(app.sent)[1]).toMatchObject({
		path: "/ai_visibility/engines/dataforseo",
		body: { credentials: { login: "owner@example.com", password: "dfs-password-123" } },
	});
	expect(document.body.innerHTML).not.toContain("dfs-password-123");
});

test("turns an engine off, pauses a provider, saves the cap and market, runs now, and removes a key only once confirmed", async () => {
	const app = await renderApp("/connections", aiApi([aiProvider("dataforseo")]), HAS);
	unmount = app.unmount;
	await until(() => app.host.textContent?.includes("Run now") ?? false);
	const overview = [...document.body.querySelectorAll("label")].find((one) =>
		one.textContent?.startsWith("Google AI Overview"),
	);
	const box = overview?.querySelector('[role="checkbox"], input') as HTMLElement;
	await click(box);
	await until(() => changes(app.sent).length > 0);
	await click(button("Pause"));
	await click(button("Settings"));
	type(field("Day's cap") as HTMLInputElement, "2.5");
	type(field("Country") as HTMLInputElement, "de");
	await click(button("Save settings"));
	await click(button("Run now"));
	await until(() => app.host.textContent?.includes("Running") ?? false);
	await click(button("Remove"));
	await click(button("Keep"));
	await click(button("Remove"));
	await click(button("Remove DataForSEO's key"));
	await until(() => changes(app.sent).some((one) => one.method === "DELETE"));
	expect(changes(app.sent).map((one) => [one.method, one.path, one.body])).toEqual([
		["PATCH", "/ai_visibility/engines/dataforseo", { engines: ["chatgpt-app"] }],
		["PATCH", "/ai_visibility/engines/dataforseo", { paused: true }],
		[
			"PATCH",
			"/project/settings",
			{
				ai_visibility_daily_usd: 2.5,
				ai_visibility_prompts: 25,
				ai_visibility_brand: null,
				ai_visibility_country: "DE",
				ai_visibility_language: "en",
			},
		],
		["POST", "/ai_visibility/run", {}],
		["DELETE", "/ai_visibility/engines/dataforseo", null],
	]);
});
