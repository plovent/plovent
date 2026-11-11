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

/** The stand-in: the experiment as it is now, changed as a PATCH says. */
function standIn(start: Record<string, unknown>) {
	let kept = experimentOf(start);
	return (sent: Sent) => {
		if (sent.path === "/experiments/7" && sent.method === "GET") return Response.json(kept);
		if (sent.path === "/experiments/7" && sent.method === "PATCH") {
			const body = sent.body as Record<string, unknown>;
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

/** Picks an option of the select a label names, as a person does: opened, then chosen. */
async function choose(label: string, option: string) {
	const trigger = document.body.querySelector(`[role="combobox"][aria-label="${label}"]`);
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
