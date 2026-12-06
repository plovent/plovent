/**
 * A launched experiment's variants as their visitors saw them, in the app's
 * router, against a stand-in of the API: the recordings' outcomes asked as
 * the API's `filter`, each recording opening in the player at its person's
 * first exposure, a deployment that records nothing said so; and the
 * heatmap, its page found from the variant's newest recording, the variant
 * beside the control on one scale of points per 1,000 exposed sessions, the
 * variant over the still of its own recording, sized as the still says, and
 * the control, with no recording of the page, on a plain page.
 */

import { act } from "react";
import { afterEach, expect, test, vi } from "vitest";

import { click, renderApp, type Sent, until } from "../../lib/stand-in.tsx";

const PAGE = "https://shop.example/pricing";
const EXPOSED = "2026-11-03T10:00:00.000Z";

const experiment = {
	id: 7,
	type: "product",
	name: "Checkout v2",
	description: null,
	feature_flag_key: "checkout-v2",
	feature_flag: null,
	external: false,
	status: "running",
	variants: [
		{ key: "control", rollout_percentage: 50 },
		{ key: "test", rollout_percentage: 50 },
	],
	rollout_percentage: 100,
	start_date: "2026-11-02T09:00:00Z",
	end_date: null,
	archived: false,
	deleted: false,
	conclusion: null,
	conclusion_comment: null,
	metrics: [{ uuid: "m-1", type: "funnel", name: "Purchase", steps: [{ event: "purchase" }] }],
	metrics_secondary: [],
	saved_metrics: [],
	holdout_id: null,
	holdout: null,
	stats: {},
	baseline: null,
	running_time_calculation: {},
	max_duration_days: null,
	cookieless: "control",
	version: 3,
	created_at: "2026-11-01T09:00:00Z",
	updated_at: "2026-11-01T09:00:00Z",
};

const replay = (more: Record<string, unknown>) => ({
	session_id: "s-1",
	distinct_id: "d-1",
	start_time: "2026-11-03T09:59:00.000Z",
	end_time: "2026-11-03T10:04:00.000Z",
	duration: 300,
	first_url: PAGE,
	first_exposure_time: EXPOSED,
	converted: true,
	error: false,
	rageclick: false,
	exposures: { "checkout-v2": "test" },
	...more,
});

/** A side's heatmap: the test variant's on its own recording, the control's with none of the page. */
function heatmapOf(variant: string, page: string | null) {
	const test = variant === "test";
	return {
		experiment: { id: 7 },
		answer: {
			kind: "experiment_heatmap",
			results: {
				variant,
				exposed_sessions: test ? 2000 : 4000,
				exposed_people: test ? 1500 : 3000,
				rows: test
					? [
							{
								count: 200,
								per_1000_sessions: 100,
								pointer_y: 640,
								pointer_relative_x: 0.5,
								pointer_target_fixed: false,
							},
							{
								count: 20,
								per_1000_sessions: 10,
								pointer_y: 40,
								pointer_relative_x: 0.1,
								pointer_target_fixed: true,
							},
							{
								count: 5,
								per_1000_sessions: 2.5,
								pointer_y: 900,
								pointer_relative_x: null,
								pointer_target_fixed: false,
							},
						]
					: [
							{
								count: 200,
								per_1000_sessions: 50,
								pointer_y: 640,
								pointer_relative_x: 0.5,
								pointer_target_fixed: false,
							},
						],
				has_more: false,
				snapshot:
					test || page === null
						? { session_id: "s-9", first_exposure_time: EXPOSED, first_url: PAGE }
						: null,
			},
			meta: {},
		},
	};
}

function standIn(replays: (sent: Sent) => Response = (sent) => replaysAnswer(sent)) {
	return (sent: Sent) => {
		const path = sent.path.split("?")[0];
		const query = new URLSearchParams(sent.path.split("?")[1] ?? "");
		if (path === "/experiments/7") return Response.json(experiment);
		if (path === "/experiments/7/results")
			return Response.json({
				experiment: { id: 7, status: "running" },
				results: [],
				verdict: null,
			});
		if (path === "/experiments/7/replays") return replays(sent);
		if (path === "/experiments/7/heatmap") {
			return Response.json(heatmapOf(query.get("variant") ?? "", query.get("url_exact")));
		}
		return undefined;
	};
}

function replaysAnswer(_sent: Sent) {
	return Response.json({
		experiment: { id: 7 },
		answer: {
			kind: "experiment_replays",
			results: {
				variant: "test",
				rows: [
					replay({}),
					replay({
						session_id: "s-2",
						converted: false,
						error: true,
						rageclick: true,
						first_url: null,
					}),
				],
				has_more: false,
			},
			meta: {},
		},
	});
}

let unmount: (() => void) | undefined;

afterEach(() => {
	unmount?.();
	vi.unstubAllGlobals();
});

/** A select by the name a person hears: its own label, or the visible one it points at (Kumo 2.19 on). */
const selectNamed = (label: string) =>
	[...document.body.querySelectorAll<HTMLElement>('[role="combobox"]')].find(
		(one) =>
			one.getAttribute("aria-label") === label ||
			(one.getAttribute("aria-labelledby") ?? "")
				.split(/\s+/u)
				.some((id) => id !== "" && document.getElementById(id)?.textContent?.trim() === label),
	) ?? null;

/** Picks an option of the select a label names, as a person does. */
async function choose(label: string, option: string) {
	const trigger = selectNamed(label);
	if (!trigger) throw new Error(`no select "${label}" in: ${document.body.textContent}`);
	await click(trigger as HTMLElement);
	const found = () =>
		[...document.body.querySelectorAll('[role="option"]')].find(
			(one) => one.textContent?.trim() === option,
		);
	await until(() => found() !== undefined);
	await click(found() as HTMLElement);
}

const asked = (sent: Sent[], path: string) =>
	sent.filter((one) => one.path.startsWith(`${path}?`)).map((one) => one.path);

/** Waits for a call to the path and query given, and fails where none comes. */
async function expectSent(sent: Sent[], path: string) {
	await until(() => sent.some((one) => one.path === path));
	expect(sent.map((one) => one.path)).toContain(path);
}

test("asks a variant's recordings by the outcome picked, each opening at its first exposure", async () => {
	const app = await renderApp("/experiments/7", standIn());
	unmount = app.unmount;
	await until(() => document.body.textContent?.includes("As its visitors saw it") ?? false);
	// The first variant not the control, unfiltered.
	expect(asked(app.sent, "/experiments/7/replays")).toEqual([
		"/experiments/7/replays?variant=test&limit=25",
	]);
	await until(() => document.body.textContent?.includes("Not converted") ?? false);
	const links = [...app.host.querySelectorAll("a")].filter((a) =>
		a.getAttribute("href")?.startsWith("/recordings/"),
	);
	expect(links.map((a) => a.getAttribute("href"))).toEqual([
		`/recordings/s-1?project=shop&at=${Date.parse(EXPOSED)}`,
		`/recordings/s-2?project=shop&at=${Date.parse(EXPOSED)}`,
	]);
	const text = app.host.textContent ?? "";
	for (const badge of ["Converted", "Not converted", "Error", "Rage click"]) {
		expect(text).toContain(badge);
	}
	expect(text).toContain("5m 00s");
	for (const [label, filter] of [
		["Converted", "converted"],
		["Not converted", "not_converted"],
		["Error", "error"],
		["Rage click", "rageclick"],
	] as const) {
		await choose("Outcome", label);
		await expectSent(app.sent, `/experiments/7/replays?variant=test&filter=${filter}&limit=25`);
	}
	await choose("Variant", "control");
	await expectSent(app.sent, "/experiments/7/replays?variant=control&filter=rageclick&limit=25");
	await choose("Outcome", "All");
	await expectSent(app.sent, "/experiments/7/replays?variant=control&limit=25");
});

test("says the deployment records nothing where the API says so", async () => {
	const app = await renderApp(
		"/experiments/7",
		standIn(() =>
			Response.json(
				{
					type: "invalid_request",
					code: "not_configured",
					detail: "This deployment does not record",
				},
				{ status: 404 },
			),
		),
	);
	unmount = app.unmount;
	await until(() => document.body.textContent?.includes("Not recording") ?? false);
	expect(document.body.textContent).toContain("doesn't record sessions");
});

test("draws the variant's heatmap beside the control's on one scale, over its own recording's still", async () => {
	const app = await renderApp("/experiments/7", standIn());
	unmount = app.unmount;
	await until(() => document.body.textContent?.includes("As its visitors saw it") ?? false);
	// jsdom lays nothing out: a tab scrolls itself into view to no effect.
	if (!("scrollIntoView" in Element.prototype)) {
		Reflect.set(Element.prototype, "scrollIntoView", () => {});
	}
	const tab = [...document.body.querySelectorAll('[role="tab"]')].find(
		(one) => one.textContent?.trim() === "Heatmap",
	);
	await click(tab as HTMLElement);
	await until(() => app.host.querySelectorAll("svg[data-points]").length === 2);
	// The page found from the variant's newest recording, then both sides asked of it.
	const heatmaps = asked(app.sent, "/experiments/7/heatmap");
	expect(heatmaps[0]).toBe("/experiments/7/heatmap?variant=test&type=click");
	const page = encodeURIComponent(PAGE);
	expect(heatmaps).toContain(`/experiments/7/heatmap?variant=control&url_exact=${page}&type=click`);
	expect(heatmaps).toContain(`/experiments/7/heatmap?variant=test&url_exact=${page}&type=click`);
	const text = app.host.textContent ?? "";
	expect(text).toContain("4,000 exposed sessions");
	expect(text).toContain("2,000 exposed sessions");
	expect(text).toContain("the strongest place has 100 per 1,000");
	// The control has no recording of the page: said, and its points on a plain page 1280 wide.
	expect(text).toContain("No recording of control on this page yet");
	expect(text).toContain("1 place has no position across the page");
	const [control, variant] = [...app.host.querySelectorAll("svg[data-points]")];
	expect(control?.getAttribute("viewBox")).toBe("0 0 1280 800");
	const opacity = (svg: Element | undefined) =>
		[...(svg?.querySelectorAll("circle") ?? [])].map((circle) =>
			Number(circle.getAttribute("fill-opacity")),
		);
	// One scale: the control's 50 per 1,000 drawn at half the variant's 100, not as its own strongest.
	expect(opacity(control)).toEqual([0.12 + 0.68 * 0.5]);
	expect(opacity(variant)).toEqual([0.12 + 0.68, 0.12 + 0.68 * 0.1]);
	expect(control?.querySelector("circle")?.getAttribute("cx")).toBe("640");
	// The variant over the still of its own recording, at its first exposure, of the page.
	const frame = app.host.querySelector("iframe") as HTMLIFrameElement;
	expect(frame.getAttribute("src")).toBe(
		`/recordings/s-9?project=shop&at=${Date.parse(EXPOSED)}&still=1&page=${page}`,
	);
	expect(frame.getAttribute("width")).toBe("1280");
	// Sized as the still says, from its own frame and this origin alone.
	const say = (
		data: unknown,
		origin = location.origin,
		source: Window | null = frame.contentWindow,
	) =>
		act(() => {
			window.dispatchEvent(new MessageEvent("message", { data, origin, source }));
		});
	const ready = { type: "plovent:still", state: "ready", width: 1000, height: 3200, matched: true };
	say({ ...ready, width: 600 }, "https://elsewhere.example");
	say({ ...ready, width: 600 }, location.origin, window);
	expect(frame.getAttribute("width")).toBe("1280");
	say(ready);
	expect(frame.getAttribute("width")).toBe("1000");
	expect(frame.getAttribute("height")).toBe("3200");
	expect(variant?.getAttribute("viewBox")).toBe("0 0 1000 3200");
	expect([...(variant?.querySelectorAll("circle") ?? [])].map((c) => c.getAttribute("cx"))).toEqual(
		["500", "100"],
	);
	say({ ...ready, matched: false });
	expect(app.host.textContent).toContain("This recording never reached the page");
	// Another click type asks both sides again.
	await choose("Counts", "Rage clicks");
	await expectSent(
		app.sent,
		`/experiments/7/heatmap?variant=test&url_exact=${page}&type=rageclick`,
	);
	await expectSent(
		app.sent,
		`/experiments/7/heatmap?variant=control&url_exact=${page}&type=rageclick`,
	);
});
