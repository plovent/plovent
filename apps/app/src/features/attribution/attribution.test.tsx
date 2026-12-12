/**
 * The Attribution page, in the app's router, against a stand-in of the API:
 * nothing asked until a goal is picked; then the totals said and each
 * value's credit under the five models; a model's header orders by it, in
 * the URL; and no entry in the sidebar where the deployment has no such
 * question.
 */

import { afterEach, expect, test, vi } from "vitest";

import { button, click, renderApp, type Sent } from "../../lib/stand-in.tsx";

const HAS = {
	project: { id: "shop", name: "Shop" },
	projects: [{ id: "shop", name: "Shop", token: "phc_shop" }],
	token: { id: "oauth:me" },
	features: { attribution: true },
};

const credit = (conversions: number, value: number) => ({
	conversions,
	value,
	conversion_rate: conversions / 100,
});

const row = (value: string | null, visitors: number, first: number, last: number) => ({
	breakdown_value: value,
	visitors,
	influenced_conversions: Math.max(first, last),
	influenced_value: 0,
	first_touch: credit(first, first * 10),
	last_touch: credit(last, last * 10),
	linear: credit((first + last) / 2, (first + last) * 5),
	time_decay: credit((first + 2 * last) / 3, 0),
	position_based: credit((first + last) / 2, 0),
});

const answer = (sent: Sent) => {
	if (sent.path.startsWith("/events?")) {
		return Response.json({ events: [{ name: "$pageview" }, { name: "purchase" }] });
	}
	if (sent.method === "POST" && sent.path === "/query") {
		const asked = sent.body as {
			kind: string;
			order_by?: { model: string };
			lookback_days?: number;
		};
		if (asked.kind !== "attribution") return undefined;
		return Response.json({
			kind: "attribution",
			results: {
				breakdown: "channel_type",
				lookback_days: asked.lookback_days ?? 90,
				conversions: "all",
				value_property: "revenue",
				models: ["first_touch", "last_touch", "linear", "time_decay", "position_based"],
				order_by: { model: asked.order_by?.model ?? "last_touch", field: "conversions" },
				totals: {
					conversions: 12,
					attributed: 10,
					unattributed: 2,
					unlinked: 0,
					value: 100,
					attributed_value: 100,
					currencies: 2,
				},
				rows: [row("Paid Search", 230, 7, 3), row("Email", 40, 3, 7), row(null, 5, 0, 0)],
				has_more: false,
			},
			meta: {},
		});
	}
	return undefined;
};

let unmount: (() => void) | undefined;

afterEach(() => {
	unmount?.();
	vi.unstubAllGlobals();
});

const asked = (sent: readonly Sent[]) =>
	sent.filter((one) => one.path === "/query").map((one) => one.body as Record<string, unknown>);

test("asks nothing until a goal is picked", async () => {
	const app = await renderApp("/attribution", answer, HAS);
	unmount = app.unmount;
	expect(app.host.querySelector("h1")?.textContent).toBe("Attribution");
	expect(app.host.textContent).toContain("Pick a goal");
	expect(asked(app.sent).filter((body) => body.kind === "attribution")).toEqual([]);
});

test("says the totals and each value's credit under the five models", async () => {
	const app = await renderApp(
		`/attribution?${new URLSearchParams({ goal: JSON.stringify("purchase"), range: JSON.stringify("30d") })}`,
		answer,
		HAS,
	);
	unmount = app.unmount;
	expect(asked(app.sent)).toContainEqual({
		kind: "attribution",
		window: { from: "-30d" },
		conversion_goal: { event: "purchase" },
		breakdown: "channel_type",
		limit: 100,
	});
	const text = app.host.textContent ?? "";
	expect(text).toContain(
		"12 conversions, 10 credited to a visit, 2 with no visit in the 90 days before.",
	);
	expect(text).toContain("Value adds 2 currencies together");
	const head = [...app.host.querySelectorAll("thead th")].map((th) => th.textContent);
	expect(head).toEqual([
		"Channel",
		"Visitors",
		"Touched",
		"First touch",
		"Last touch",
		"Linear",
		"Time decay",
		"Position based",
	]);
	const rows = [...app.host.querySelectorAll("tbody tr")].map((tr) =>
		[...tr.querySelectorAll("td")].slice(0, 5).map((td) => td.textContent),
	);
	// Conversions over their value, as the cell stacks them.
	expect(rows).toEqual([
		["Paid Search", "230", "7", "770", "330"],
		["Email", "40", "7", "330", "770"],
		["None", "5", "0", "00", "00"],
	]);
	// The project's own model is the one ordered by until the URL names another.
	const sorted = app.host.querySelector('th[aria-sort="descending"]');
	expect(sorted?.textContent).toBe("Last touch");
});

test("orders by the model whose header is clicked, and keeps it in the URL", async () => {
	const app = await renderApp(
		`/attribution?${new URLSearchParams({ goal: JSON.stringify("purchase") })}`,
		answer,
		HAS,
	);
	unmount = app.unmount;
	await click(button("First touch"));
	expect(app.router.state.location.search).toMatchObject({
		goal: "purchase",
		model: "first_touch",
	});
	expect(asked(app.sent).at(-1)).toMatchObject({ order_by: { model: "first_touch" } });
	expect(app.host.querySelector('th[aria-sort="descending"]')?.textContent).toBe("First touch");
});

test("is in the sidebar only where the deployment answers the question", async () => {
	const has = await renderApp("/funnels", answer, HAS);
	expect(has.host.querySelector('a[href^="/attribution"]')).not.toBeNull();
	has.unmount();
	const none = await renderApp("/funnels", answer);
	unmount = none.unmount;
	expect(none.host.querySelector('a[href^="/attribution"]')).toBeNull();
});
