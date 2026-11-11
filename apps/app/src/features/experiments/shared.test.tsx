/**
 * The project's shared metrics and holdouts, and its archived experiments,
 * in the app's router against a stand-in of the API: a holdout made whole
 * and changed by only what changed; a shared metric deleted once
 * confirmed, in the page, never before; and the list's archived ones asked
 * for alone.
 */

import { afterEach, expect, test, vi } from "vitest";

import { button, click, renderApp, type Sent, settle, type } from "../../lib/stand-in.tsx";

let unmount: (() => void) | undefined;

afterEach(() => {
	unmount?.();
	vi.unstubAllGlobals();
});

const PURCHASES = {
	id: 3,
	name: "Purchases",
	description: "Checkout's end",
	metric: { uuid: "s-1", type: "funnel", name: "Purchases", steps: [{ event: "purchase" }] },
	tags: [],
	linked_experiments: [],
	created_at: "2026-11-01T09:00:00Z",
	created_by: "oauth:me",
	updated_at: "2026-11-01T09:00:00Z",
};

const LONG_TERM = {
	id: 2,
	name: "Long-term",
	description: null,
	exclusion_percentage: 10,
	created_at: "2026-11-01T09:00:00Z",
	created_by: "oauth:me",
	updated_at: "2026-11-01T09:00:00Z",
};

/** The stand-in: one shared metric and one holdout, each changed as the API would. */
function standIn() {
	let metrics: unknown[] = [PURCHASES];
	let holdouts: Array<typeof LONG_TERM> = [LONG_TERM];
	return (sent: Sent) => {
		if (sent.path.startsWith("/experiment_saved_metrics?")) {
			return Response.json({ experiment_saved_metrics: metrics, has_more: false });
		}
		if (sent.path === "/experiment_saved_metrics/3" && sent.method === "DELETE") {
			metrics = [];
			return new Response(null, { status: 204 });
		}
		if (sent.path.startsWith("/experiment_holdouts?")) {
			return Response.json({ experiment_holdouts: holdouts, has_more: false });
		}
		if (sent.path === "/experiment_holdouts" && sent.method === "POST") {
			const made = { ...LONG_TERM, ...(sent.body as object), id: 4 };
			holdouts = [...holdouts, made];
			return Response.json(made, { status: 201 });
		}
		if (sent.path === "/experiment_holdouts/2" && sent.method === "PATCH") {
			holdouts = holdouts.map((one) => (one.id === 2 ? { ...one, ...(sent.body as object) } : one));
			return Response.json(holdouts.find((one) => one.id === 2));
		}
		return undefined;
	};
}

/** The field a label names, wherever it is on the page: the last, a form's opened below a list. */
function field(label: string) {
	const found = [...document.body.querySelectorAll("label")].findLast(
		(one) => one.textContent?.trim() === label,
	);
	const input =
		(found?.htmlFor && document.getElementById(found.htmlFor)) ||
		found?.querySelector("input, textarea");
	if (!input) throw new Error(`no field "${label}" in: ${document.body.textContent}`);
	return input as HTMLInputElement | HTMLTextAreaElement;
}

test("lists them, and makes a holdout whole", async () => {
	const app = await renderApp("/experiments/shared", standIn());
	unmount = app.unmount;
	expect(app.host.textContent).toContain("Purchases");
	expect(app.host.textContent).toContain("Conversion: Checkout's end");
	expect(app.host.textContent).toContain("10% held out");
	await click(button("New holdout"));
	type(field("Name"), "Pricing page");
	type(field("Held out, %"), "5");
	await click(button("Make the holdout"));
	expect(app.sent).toContainEqual({
		method: "POST",
		path: "/experiment_holdouts",
		project: "shop",
		body: { name: "Pricing page", exclusion_percentage: 5 },
	});
	await settle();
	expect(app.host.textContent).toContain("Pricing page");
	expect(() => button("Make the holdout")).toThrow();
});

test("changes a holdout's share alone", async () => {
	const app = await renderApp("/experiments/shared", standIn());
	unmount = app.unmount;
	const change = [...document.body.querySelectorAll("button")].findLast(
		(one) => one.textContent?.trim() === "Change it",
	) as HTMLElement;
	await click(change);
	type(field("Held out, %"), "20");
	await click(button("Save the holdout"));
	expect(app.sent).toContainEqual({
		method: "PATCH",
		path: "/experiment_holdouts/2",
		project: "shop",
		body: { exclusion_percentage: 20 },
	});
	await settle();
	expect(app.host.textContent).toContain("20% held out");
});

test("deletes a shared metric once confirmed in the page", async () => {
	const app = await renderApp("/experiments/shared", standIn());
	unmount = app.unmount;
	await click(button("Delete it"));
	expect(document.body.textContent).toContain("Delete Purchases?");
	// Nothing is deleted until it's confirmed.
	expect(app.sent.filter((one) => one.method === "DELETE")).toEqual([]);
	await click(button("Delete the shared metric"));
	expect(app.sent).toContainEqual({
		method: "DELETE",
		path: "/experiment_saved_metrics/3",
		project: "shop",
		body: {},
	});
	await settle();
	expect(app.host.textContent).toContain("No shared metrics yet");
});

test("lists the archived experiments alone, where asked", async () => {
	const app = await renderApp("/experiments?archived=true", (sent) => {
		if (sent.path === "/experiments?archived=true") {
			return Response.json({
				experiments: [
					{
						id: 9,
						name: "Old banner",
						feature_flag_key: "banner",
						status: "stopped",
						archived: true,
						deleted: false,
						variants: [],
						start_date: "2026-10-01T09:00:00Z",
					},
				],
				has_more: false,
			});
		}
		return undefined;
	});
	unmount = app.unmount;
	expect(app.host.textContent).toContain("Old banner");
	expect(app.sent.map((one) => one.path)).not.toContain("/experiments");
});
