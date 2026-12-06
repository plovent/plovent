/**
 * An experiment changed after it's made, in the app's router, against a
 * stand-in of the API: its name and description saved, only what changed
 * sent with the version read; a launched one's split not offered, and a
 * refusal said in the API's words; copied as a draft and opened; deleted
 * once confirmed.
 */

import { afterEach, expect, test, vi } from "vitest";

import { button, click, renderApp, type Sent, settle, type, until } from "../../lib/stand-in.tsx";

const experimentOf = (more: Record<string, unknown> = {}) => ({
	id: 7,
	type: "product",
	name: "Checkout v2",
	description: null,
	feature_flag_key: "checkout-v2",
	feature_flag: null,
	external: false,
	status: "draft",
	variants: [
		{ key: "control", rollout_percentage: 50 },
		{ key: "test", rollout_percentage: 50 },
	],
	rollout_percentage: 10,
	start_date: null,
	end_date: null,
	archived: false,
	deleted: false,
	conclusion: null,
	conclusion_comment: null,
	metrics: [
		{
			uuid: "m-1",
			type: "funnel",
			name: "Purchase",
			goal: "increase",
			steps: [{ event: "purchase" }],
		},
	],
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
	...more,
});

let unmount: (() => void) | undefined;

afterEach(() => {
	unmount?.();
	vi.unstubAllGlobals();
});

/**
 * The stand-in: the experiment as it is now, changed as a PATCH says, one
 * of another version than it has refused (409) as the API refuses it; `first`
 * answers before it, where a test has its own to say.
 */
function standIn(start: Record<string, unknown>, first?: (sent: Sent) => Response | undefined) {
	let kept = experimentOf(start);
	return (sent: Sent) => {
		const said = first?.(sent);
		if (said) return said;
		if (sent.path === "/experiments/7" && sent.method === "GET") return Response.json(kept);
		if (sent.path === "/experiments/7" && sent.method === "PATCH") {
			const body = sent.body as Record<string, unknown>;
			if (body.version !== undefined && body.version !== kept.version) {
				return Response.json(
					{
						type: "invalid_request",
						code: "conflict",
						detail: `the experiment is at version ${kept.version}, not ${JSON.stringify(body.version)}`,
					},
					{ status: 409 },
				);
			}
			if (body.description === "Refused") {
				return Response.json(
					{
						type: "validation_error",
						code: "invalid",
						detail: "Experiment metric is not valid",
						attr: "metrics",
					},
					{ status: 400 },
				);
			}
			kept = { ...kept, ...body, version: kept.version + 1 };
			return Response.json(kept);
		}
		if (sent.path === "/experiments/7/launch") {
			// Its estimate could not be made: its error in its place, as the API answers one.
			const estimate = {
				error: {
					type: "invalid_request",
					code: "missing_field",
					detail: "the experiment has no primary metric to size",
				},
			};
			if ((sent.body as { dry_run?: boolean }).dry_run) {
				return Response.json({ ...kept, status: "running", dry_run: true, estimate });
			}
			kept = { ...kept, status: "running", version: kept.version + 1 };
			return Response.json({ ...kept, estimate });
		}
		if (sent.path === "/experiments/7/archive" || sent.path === "/experiments/7/unarchive") {
			kept = { ...kept, archived: sent.path.endsWith("/archive"), version: kept.version + 1 };
			return Response.json(kept);
		}
		if (sent.path.startsWith("/experiment_saved_metrics")) {
			return Response.json({
				experiment_saved_metrics: [
					{ id: 3, name: "Purchases", description: null, metric: { type: "funnel" } },
				],
				has_more: false,
			});
		}
		if (sent.path.startsWith("/flags")) {
			return Response.json({
				flags: [
					{
						key: "checkout-v3",
						name: "Checkout v3",
						filters: { rules: [{ rule_type: "experiment", variants: [] }] },
					},
					{ key: "banner", name: "Banner", filters: { rules: [{ rule_type: "release" }] } },
				],
			});
		}
		if (sent.path === "/experiments/7/duplicate") {
			return Response.json(experimentOf({ id: 8, name: (sent.body as { name: string }).name }), {
				status: 201,
			});
		}
		if (sent.path === "/experiments/8") return Response.json(experimentOf({ id: 8 }));
		// Its guardrails and record aren't the person's to read: refused at once, not asked again.
		if (sent.path === "/experiments/7/guardrails" || sent.path === "/experiments/7/activity") {
			return Response.json(
				{ type: "permission_denied", code: "missing_scope", detail: "Needs experiment:read" },
				{ status: 403 },
			);
		}
		if (sent.path === "/experiments/7/results") {
			return Response.json({
				experiment: { id: 7, status: kept.status },
				results: [],
				verdict: null,
			});
		}
		if (sent.path.startsWith("/experiments?") || sent.path === "/experiments") {
			return Response.json({ experiments: [], has_more: false });
		}
		return undefined;
	};
}

/** The field a label names, wherever it is on the page. */
function field(label: string) {
	const found = [...document.body.querySelectorAll("label")].find(
		(one) => one.textContent?.trim() === label,
	);
	const input =
		(found?.htmlFor && document.getElementById(found.htmlFor)) ||
		found?.querySelector("input, textarea");
	if (!input) throw new Error(`no field "${label}" in: ${document.body.textContent}`);
	return input as HTMLInputElement | HTMLTextAreaElement;
}

test("changes a draft's name and description: only those sent, with the version read", async () => {
	const app = await renderApp("/experiments/7", standIn({}));
	unmount = app.unmount;
	await click(button("Change it"));
	// A draft's split is the form's to change.
	expect(document.body.textContent).toContain("Its split");
	type(field("Name"), "Checkout v3");
	type(field("What it tests"), "One page, not three.");
	await click(button("Save the experiment"));
	expect(app.sent).toContainEqual({
		method: "PATCH",
		path: "/experiments/7",
		project: "shop",
		body: { name: "Checkout v3", description: "One page, not three.", version: 3 },
	});
	expect(app.host.querySelector("h1")?.textContent).toBe("Checkout v3");
	// The form is closed, the experiment shown as it now is.
	expect(document.body.textContent).not.toContain("Save the experiment");
});

test("offers a launched one no split, and says a refusal in the API's words", async () => {
	const app = await renderApp(
		"/experiments/7",
		standIn({ status: "running", start_date: "2026-11-02T09:00:00Z" }),
	);
	unmount = app.unmount;
	await click(button("Change it"));
	expect(document.body.textContent).not.toContain("Its split");
	expect(document.body.textContent).toContain("its variants and their shares stay as they are");
	await click(button("Add a guardrail metric"));
	await click(button("Save the experiment"));
	// The new metric names no event yet: nothing is sent.
	expect(app.sent.filter((one) => one.method === "PATCH")).toEqual([]);
	expect(document.body.textContent).toContain("Pick the event");
	// The new guardrail metric's, after the goal's.
	const takeOut = [...document.body.querySelectorAll("button")].findLast(
		(one) => one.textContent?.trim() === "Take it out",
	);
	await click(takeOut as HTMLElement);
	type(field("At most, days"), "40");
	type(field("What it tests"), "Refused");
	await click(button("Save the experiment"));
	expect(app.sent).toContainEqual(
		expect.objectContaining({
			method: "PATCH",
			body: { description: "Refused", max_duration_days: 40, version: 3 },
		}),
	);
	await settle();
	expect(document.body.textContent).toContain("Not changed");
	expect(document.body.textContent).toContain("Experiment metric is not valid");
	// The form stays open, as typed.
	expect(document.body.textContent).toContain("Save the experiment");
});

test("copies it as a draft, and opens the copy", async () => {
	const app = await renderApp("/experiments/7", standIn({}));
	unmount = app.unmount;
	await click(button("Copy it"));
	const name = document.body.querySelector('input[maxlength="400"]') as HTMLInputElement;
	expect(name.value).toBe("Checkout v2 (Copy)");
	const save = [...document.body.querySelectorAll('button[type="submit"]')].at(-1) as HTMLElement;
	await click(save);
	await until(() => app.sent.some((one) => one.path === "/experiments/7/duplicate"));
	expect(app.sent).toContainEqual({
		method: "POST",
		path: "/experiments/7/duplicate",
		project: "shop",
		body: { name: "Checkout v2 (Copy)" },
	});
	expect(app.router.state.location.pathname).toBe("/experiments/8");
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

/** Picks an option of the select a label names, as a person does: opened, then chosen. */
async function choose(label: string, option: string) {
	const trigger = selectNamed(label);
	if (!trigger) throw new Error(`no select "${label}" in: ${document.body.textContent}`);
	await click(trigger as HTMLElement);
	const option_ = () =>
		[...document.body.querySelectorAll('[role="option"]')].find(
			(one) => one.textContent?.trim() === option,
		);
	await until(() => option_() !== undefined);
	const found = option_();
	if (!found) throw new Error(`no option "${option}" in: ${document.body.textContent}`);
	// What it offered, read while open: once chosen, the list may be gone.
	const offered = [...document.body.querySelectorAll('[role="option"]')].map(
		(one) => one.textContent,
	);
	await click(found as HTMLElement);
	return offered;
}

/** The checkbox of these words. */
function checkbox(label: string) {
	const found = [...document.body.querySelectorAll("label")].find(
		(one) => one.textContent?.trim() === label,
	);
	const box = found?.querySelector('[role="checkbox"]') ?? found?.previousElementSibling;
	if (!box) throw new Error(`no checkbox "${label}"`);
	return box as HTMLElement;
}

test("copies it onto another flag whose split it adopts", async () => {
	const app = await renderApp("/experiments/7", standIn({}));
	unmount = app.unmount;
	await click(button("Copy it"));
	const offered = await choose("Its flag", "checkout-v3");
	// A flag with no split isn't offered.
	expect(offered).toEqual(["The same flag, checkout-v2", "checkout-v3", "A new flag it makes"]);
	expect(document.body.textContent).toContain("its split adopted as it is");
	const save = [...document.body.querySelectorAll('button[type="submit"]')].at(-1) as HTMLElement;
	await click(save);
	await until(() => app.sent.some((one) => one.path === "/experiments/7/duplicate"));
	expect(app.sent).toContainEqual({
		method: "POST",
		path: "/experiments/7/duplicate",
		project: "shop",
		body: { name: "Checkout v2 (Copy)", feature_flag_key: "checkout-v3" },
	});
});

test("archives one ended, its flag off too where asked, and brings it back", async () => {
	const app = await renderApp(
		"/experiments/7",
		standIn({
			status: "stopped",
			start_date: "2026-11-02T09:00:00Z",
			end_date: "2026-11-09T09:00:00Z",
			feature_flag: { id: 1, key: "checkout-v2", active: true, version: 4 },
		}),
	);
	unmount = app.unmount;
	await click(button("Archive it"));
	await click(checkbox("Turn its flag, checkout-v2, off too, unless another experiment reads it"));
	const confirm = [...document.body.querySelectorAll("button")].findLast(
		(one) => one.textContent?.trim() === "Archive it",
	) as HTMLElement;
	await click(confirm);
	expect(app.sent).toContainEqual({
		method: "POST",
		path: "/experiments/7/archive",
		project: "shop",
		body: { disable_feature_flag: true },
	});
	await settle();
	expect(app.host.textContent).toContain("Archived");
	await click(button("Bring it back"));
	expect(app.sent).toContainEqual({
		method: "POST",
		path: "/experiments/7/unarchive",
		project: "shop",
		body: {},
	});
	await settle();
	expect(button("Archive it")).toBeTruthy();
});

test("offers no archive before it's ended, as the API refuses one", async () => {
	const app = await renderApp("/experiments/7", standIn({}));
	unmount = app.unmount;
	expect(() => button("Archive it")).toThrow();
});

test("links a shared metric and works its results out another way", async () => {
	const app = await renderApp("/experiments/7", standIn({}));
	unmount = app.unmount;
	await click(button("Change it"));
	await choose("Shared metric", "Purchases");
	await click(button("Link it"));
	expect(document.body.textContent).toContain("Unlink it");
	await choose("Method", "Frequentist: p-values");
	type(field("Significance level, alpha"), "0.1");
	await click(checkbox("Sequential: valid however often it's looked at"));
	await click(button("Save the experiment"));
	expect(app.sent).toContainEqual({
		method: "PATCH",
		path: "/experiments/7",
		project: "shop",
		body: {
			saved_metrics: [{ id: 3, type: "secondary" }],
			stats: { method: "frequentist", alpha: 0.1, sequential: true },
			version: 3,
		},
	});
});

test("deletes it once confirmed, and lands on the list", async () => {
	const app = await renderApp("/experiments/7", standIn({}));
	unmount = app.unmount;
	await click(button("Delete the experiment"));
	expect(document.body.textContent).toContain("Delete Checkout v2?");
	// The dialog's, after the page's own.
	const confirm = [...document.body.querySelectorAll("button")].findLast(
		(one) => one.textContent?.trim() === "Delete the experiment",
	) as HTMLElement;
	await click(confirm);
	expect(app.sent).toContainEqual({
		method: "PATCH",
		path: "/experiments/7",
		project: "shop",
		body: { deleted: true, version: 3 },
	});
	expect(app.router.state.location.pathname).toBe("/experiments");
});

test("says why a launch has no estimate, in the API's words, and still launches", async () => {
	const app = await renderApp("/experiments/7", standIn({}));
	unmount = app.unmount;
	await click(button("See what launching would do"));
	await until(() => document.body.textContent.includes("No estimate"));
	// Its error's detail, not the error itself: an object is no React child.
	expect(document.body.textContent).toContain(
		"No estimate: the experiment has no primary metric to size",
	);
	// The page is still there, and the launch still offered: an estimate decides nothing.
	expect(app.host.querySelector("h1")?.textContent).toBe("Checkout v2");
	await click(button("Launch it"));
	expect(app.sent).toContainEqual({
		method: "POST",
		path: "/experiments/7/launch",
		project: "shop",
		body: { expected_version: 3 },
	});
});

test("launches a slot variant whose page was not rendered only once the person says they know", async () => {
	const app = await renderApp(
		"/experiments/7",
		standIn({}, (sent) => {
			const body = sent.body as { acknowledge_unrendered?: boolean } | undefined;
			if (sent.path !== "/experiments/7/launch" || body?.acknowledge_unrendered) return undefined;
			return Response.json(
				{
					type: "invalid_request",
					code: "slot_checks_failed",
					detail:
						"Not launched: the variant `bold`: its page was not rendered against the control (its `render` check did not pass): launch with `acknowledge_unrendered: true` to launch it unseen.",
				},
				{ status: 409 },
			);
		}),
	);
	unmount = app.unmount;
	await click(button("See what launching would do"));
	await until(() => document.body.textContent.includes("Launch its variants unseen"));
	const unseen = [...document.body.querySelectorAll("label")].find((one) =>
		one.textContent?.includes("Launch its variants unseen"),
	);
	await click(unseen as HTMLElement);
	await click(button("Launch it"));
	expect(app.sent).toContainEqual({
		method: "POST",
		path: "/experiments/7/launch",
		project: "shop",
		body: { expected_version: 3, acknowledge_unrendered: true },
	});
});

test("never sends an old draft with a newer version: a change since is refused, and the form starts again", async () => {
	const api = standIn({});
	const app = await renderApp("/experiments/7", api);
	unmount = app.unmount;
	await click(button("Change it"));
	type(field("Name"), "Checkout v3");
	// Another's change, while the form is open: it may run twice as long, at version 4.
	api({
		method: "PATCH",
		path: "/experiments/7",
		project: "shop",
		body: { max_duration_days: 56 },
	});
	await click(button("Save the experiment"));
	await until(() => document.body.textContent.includes("Not changed"));
	// The page read it again, and the form says it changed under it.
	await until(() => document.body.textContent.includes("It changed since you opened this"));
	// Saved again as it is, it's refused again: the draft still goes with the version it was made from.
	await click(button("Save the experiment"));
	await settle();
	const patches = () => app.sent.filter((one) => one.method === "PATCH").map((one) => one.body);
	expect(patches()).toEqual([
		{ name: "Checkout v3", version: 3 },
		{ name: "Checkout v3", version: 3 },
	]);
	// Started again, the form is the experiment as it is now, the other's change in it.
	await click(button("Start again"));
	expect(field("Name").value).toBe("Checkout v2");
	expect(field("At most, days").value).toBe("56");
	expect(document.body.textContent).not.toContain("It changed since you opened this");
	type(field("Name"), "Checkout v3");
	await click(button("Save the experiment"));
	expect(patches().at(-1)).toEqual({ name: "Checkout v3", version: 4 });
	await until(() => app.host.querySelector("h1")?.textContent === "Checkout v3");
	expect(document.body.textContent).not.toContain("Save the experiment");
});

/** A metric's result as the results route lists one: its sums by variant, and each test variant's lift. */
const resultOf = (
	uuid: string,
	name: string,
	baseline: Record<string, unknown>,
	variant: Record<string, unknown>,
) => ({
	uuid,
	name,
	role: "primary",
	answer: {
		results: {
			baseline: { key: "control", validation_failures: [], ...baseline },
			variant_results: [
				{
					key: "test",
					validation_failures: [],
					method: "bayesian",
					chance_to_win: 0.9,
					...variant,
				},
			],
		},
	},
});

test("shows each metric's figure and lift as they are: rates apart, a ratio over its denominator, an absolute lift in its units", async () => {
	const running = {
		status: "running",
		start_date: "2026-11-02T09:00:00Z",
		stats: { difference: "absolute" },
		metrics: [
			{ uuid: "m-1", type: "funnel", name: "Purchase", steps: [{ event: "purchase" }] },
			{ uuid: "m-2", type: "mean", name: "Revenue", source: { event: "purchase", math: "sum" } },
			{
				uuid: "m-3",
				type: "ratio",
				name: "Purchases per view",
				numerator: { event: "purchase" },
				denominator: { event: "$pageview" },
			},
		],
	};
	const results = [
		resultOf(
			"m-1",
			"Purchase",
			{ number_of_samples: 10_000, sum: 312 },
			{ number_of_samples: 10_000, sum: 349, delta: 0.0037 },
		),
		resultOf(
			"m-2",
			"Revenue",
			{ number_of_samples: 1000, sum: 40_000 },
			{ number_of_samples: 1000, sum: 43_000, delta: 3 },
		),
		// As many purchases a person, over fewer page views: the ratio is what moved.
		resultOf(
			"m-3",
			"Purchases per view",
			{ number_of_samples: 1000, sum: 100, denominator_sum: 5000 },
			{ number_of_samples: 1000, sum: 100, denominator_sum: 4000, delta: 0.005 },
		),
	];
	const app = await renderApp(
		"/experiments/7",
		standIn(running, (sent) =>
			sent.path === "/experiments/7/results"
				? Response.json({ experiment: { id: 7, status: "running" }, results, verdict: null })
				: undefined,
		),
	);
	unmount = app.unmount;
	await until(() => document.body.querySelectorAll("table").length === 3);
	const tables = [...document.body.querySelectorAll("table")].map((table) =>
		[...table.querySelectorAll("tr")].map((row) =>
			[...row.querySelectorAll("th, td")].map((cell) => cell.textContent?.trim()),
		),
	);
	// A funnel's rates as percents, 3.12% and 3.49% apart; its absolute lift in points, not "+0.4%".
	expect(tables[0]).toEqual([
		["Variant", "Exposed", "Rate", "Change", "Chance to win"],
		["control", "10,000", "3.12%", "–", "–"],
		["test", "10,000", "3.49%", "+0.37 pts", "90%"],
	]);
	// A mean's absolute lift in its own units: 3, not "+300%".
	expect(tables[1]).toEqual([
		["Variant", "Exposed", "Average", "Change", "Chance to win"],
		["control", "1,000", "40", "–", "–"],
		["test", "1,000", "43", "+3", "90%"],
	]);
	// A ratio's figure over its denominator's sum, not over those exposed (0.1 and 0.1).
	expect(tables[2]).toEqual([
		["Variant", "Exposed", "Ratio", "Change", "Chance to win"],
		["control", "1,000", "0.02", "–", "–"],
		["test", "1,000", "0.025", "+0.005", "90%"],
	]);
});

test("shows a relative lift as a percent, and a frequentist test's p-value", async () => {
	const results = [
		{
			...resultOf(
				"m-1",
				"Purchase",
				{ number_of_samples: 10_000, sum: 312 },
				{
					number_of_samples: 10_000,
					sum: 349,
					delta: 0.1186,
					method: "frequentist",
					chance_to_win: undefined,
					p_value: 0.0342,
				},
			),
		},
	];
	const app = await renderApp(
		"/experiments/7",
		standIn(
			{
				status: "running",
				start_date: "2026-11-02T09:00:00Z",
				stats: { method: "frequentist" },
			},
			(sent) =>
				sent.path === "/experiments/7/results"
					? Response.json({ experiment: { id: 7, status: "running" }, results, verdict: null })
					: undefined,
		),
	);
	unmount = app.unmount;
	await until(() => document.body.querySelector("table") !== null);
	const rows = [...document.body.querySelectorAll("table tr")].map((row) =>
		[...row.querySelectorAll("th, td")].map((cell) => cell.textContent?.trim()),
	);
	expect(rows).toEqual([
		["Variant", "Exposed", "Rate", "Change", "p-value"],
		["control", "10,000", "3.12%", "–", "–"],
		["test", "10,000", "3.49%", "+11.9%", "0.034"],
	]);
});
