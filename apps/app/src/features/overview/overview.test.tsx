/**
 * The overview, in the app's router, against a stand-in of the API: the
 * period before named under the chart, and hidden in the URL; a page opened
 * to look closer at; and the AI bots card's one quiet state where
 * Cloudflare's count can't be read.
 */

import { afterEach, expect, test, vi } from "vitest";

import { button, click, renderApp, type Sent, until } from "../../lib/stand-in.tsx";

const HAS = {
	project: { id: "shop", name: "Shop" },
	projects: [{ id: "shop", name: "Shop", token: "phc_shop" }],
	token: { id: "oauth:me" },
	features: { ai_bots: true },
};

const meta = { timezone: "UTC", source: "raw", cached: false };
const series = (values: number[]) => [
	{ series: 0, label: "$pageview", event: "$pageview", values, total: 9 },
];

const answer = (sent: Sent) => {
	if (sent.path !== "/query") return undefined;
	const { kind } = sent.body as { kind: string };
	const results: Record<string, unknown> = {
		trend: {
			periods: ["2026-12-20T00:00:00Z", "2026-12-21T00:00:00Z"],
			series: series([4, 5]),
			previous: { series: series([1, 900]) },
		},
		web_overview: [{ key: "visitors", kind: "unit", value: 9, change_from_previous_pct: 10 }],
		web_stats: { rows: [{ breakdown_value: "/pricing", visitors: [7, 0], fill_fraction: 1 }] },
		web_ai_bots: {
			cloudflare: { status: "unavailable", detail: "zones [abc] are not authorized" },
			sessions: 9,
			total: { visits: 0 },
			rows: [],
			agents: {
				status: "ok",
				total: { total: 3, markdown: 2, md: 1, llms_txt: 0 },
				rows: [],
				identities: { signed: 0 },
			},
		},
	};
	return results[kind] ? Response.json({ kind, results: results[kind], meta }) : undefined;
};

let unmount: (() => void) | undefined;

afterEach(() => {
	unmount?.();
	vi.unstubAllGlobals();
});

test("names the period before under the chart, says where it is cut short, and hides it in the URL", async () => {
	const app = await renderApp("/", answer, HAS);
	unmount = app.unmount;
	await until(() => app.host.textContent.includes("The 7 days before"));
	expect(app.host.textContent).toContain("cut short here: it peaked at 900");
	const compare = app.host.querySelector('[role="switch"]') as HTMLElement;
	await click(compare);
	expect(app.router.state.location.search).toMatchObject({ before: false });
	expect(app.host.textContent).not.toContain("The 7 days before");
});

test("opens a page to look closer at it", async () => {
	const app = await renderApp("/", answer, HAS);
	unmount = app.unmount;
	await until(() => app.host.textContent.includes("/pricing"));
	const row = [...app.host.querySelectorAll("button")].find((one) =>
		one.textContent?.startsWith("/pricing"),
	);
	await click(row as HTMLElement);
	const links = [...document.body.querySelectorAll<HTMLAnchorElement>('[role="dialog"] a')];
	expect(links.map((link) => link.getAttribute("href"))).toEqual([
		"/paths?start=%2Fpricing",
		"/paths?end=%2Fpricing",
		"/replays?page=%2Fpricing",
	]);
});

test("says once, quietly, that Cloudflare's count couldn't be read, its words kept behind Why", async () => {
	const app = await renderApp("/", answer, HAS);
	unmount = app.unmount;
	await until(() => app.host.textContent.includes("No visits from AI assistants"));
	expect(app.host.textContent).toContain("Agents asked for 3 pages as Markdown in the last 7 days");
	expect(app.host.textContent).not.toContain("not authorized");
	await click(button("Why"));
	expect(app.host.textContent).toContain("zones [abc] are not authorized");
});
