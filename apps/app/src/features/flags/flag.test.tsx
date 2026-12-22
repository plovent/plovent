/**
 * A flag's page in the app's router, against a stand-in of the API: its
 * form's draft saved with the version it was made from, so a change made
 * since is refused however often the page reads the flag again, and the
 * form starts again from the flag as it is now; and a split rule linked to
 * the experiment that reads it, never to whichever has the rule's number.
 */

import { afterEach, expect, test, vi } from "vitest";

import { button, click, renderApp, type Sent, settle, type, until } from "../../lib/stand-in.tsx";

const RULE = "0b0f3f0e-1c1c-4c1c-8c1c-000000000001";

const rollout = (share: number) => ({
	id: RULE,
	rule_type: "percentage_rollout",
	targeting: { properties: [] },
	rollout_percentage: share,
	on_rollout_miss: "return_default",
	assignment_algorithm: "sha1_60_v1",
	seed: "s",
	value: true,
});

const split = {
	id: RULE,
	rule_type: "experiment",
	targeting: { properties: [] },
	rollout_percentage: 100,
	on_rollout_miss: "continue",
	assignment_algorithm: "sha1_60_v1",
	seed: "s",
	// The flag's form numbers a split from the flag's own rules: 1, whoever experiment 1 is.
	experiment_id: 1,
	paused: false,
	variants: [
		{ key: "control", weight: 50, value: "control" },
		{ key: "test", weight: 50, value: "test" },
	],
};

const flagOf = (more: Record<string, unknown> = {}) => ({
	id: 4,
	key: "checkout",
	name: "",
	active: true,
	filters: { version: 2, return_type: "boolean", default_value: false, rules: [rollout(10)] },
	version: 5,
	evaluation_runtime: "all",
	evaluation_contexts: [],
	created_at: "2026-11-01T09:00:00Z",
	updated_at: "2026-11-01T09:00:00Z",
	created_by: "oauth:me",
	...more,
});

const experimentOf = (more: Record<string, unknown>) => ({
	id: 1,
	name: "Pricing",
	feature_flag_key: "pricing",
	flag_rule_id: "0b0f3f0e-1c1c-4c1c-8c1c-000000000009",
	external: false,
	deleted: false,
	archived: false,
	status: "running",
	variants: [],
	start_date: null,
	...more,
});

let unmount: (() => void) | undefined;

afterEach(() => {
	unmount?.();
	vi.unstubAllGlobals();
});

/**
 * The stand-in: the flag as it is now, changed as a PATCH says, one of
 * another version than it has refused (409), as the API refuses it.
 */
function standIn(start: Record<string, unknown>, experiments: unknown[] = []) {
	let kept = flagOf(start);
	return (sent: Sent) => {
		if (sent.path === "/flags/checkout" && sent.method === "GET") return Response.json(kept);
		if (sent.path === "/flags/checkout" && sent.method === "PATCH") {
			const { expected_version: expected, ...body } = sent.body as Record<string, unknown>;
			if (expected !== undefined && expected !== kept.version) {
				return Response.json(
					{
						type: "invalid_request",
						code: "conflict",
						detail: `the flag is at version ${kept.version}, not ${JSON.stringify(expected)}`,
					},
					{ status: 409 },
				);
			}
			kept = { ...kept, ...body, version: kept.version + 1 };
			return Response.json(kept);
		}
		if (sent.path === "/flags/checkout/activity") return Response.json({ entries: [] });
		// Its guardrails aren't the person's to read: refused at once, not asked again.
		if (sent.path === "/flags/checkout/guardrails") {
			return Response.json(
				{ type: "permission_denied", code: "missing_scope", detail: "Needs feature_flag:read" },
				{ status: 403 },
			);
		}
		if (sent.path.startsWith("/approvals")) return Response.json({ requests: [] });
		if (sent.path.startsWith("/principals")) return Response.json({ principals: [] });
		if (sent.path === "/experiments" || sent.path.startsWith("/experiments?")) {
			return Response.json({ experiments, has_more: false });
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

/** What each of the app's own changes to the flag sent. */
const patches = (sent: Sent[]) =>
	sent
		.filter((one) => one.method === "PATCH")
		.map((one) => one.body as { expected_version: number; filters: { rules: unknown[] } });

test("never sends an old draft with a newer version: a change since is refused, and the form starts again", async () => {
	const api = standIn({});
	const app = await renderApp("/flags/checkout", api);
	unmount = app.unmount;
	await click(button("Change it"));
	type(field("Name"), "Checkout");
	// Another's change, while the form is open: widened to 25%, at version 6.
	api({
		method: "PATCH",
		path: "/flags/checkout",
		project: "shop",
		body: { filters: { ...flagOf().filters, rules: [rollout(25)] } },
	});
	await click(button("Save the flag"));
	await until(() => document.body.textContent.includes("Not changed"));
	// The page read it again, and the form says it changed under it.
	await until(() => document.body.textContent.includes("It changed since you opened this"));
	// Saved again as it is, it's refused again: the 10% draft never goes with version 6.
	await click(button("Save the flag"));
	await settle();
	expect(patches(app.sent).map((one) => one.expected_version)).toEqual([5, 5]);
	// Started again, the form is the flag as it is now, the other's 25% in it.
	await click(button("Start again"));
	expect(field("Share, %").value).toBe("25");
	expect(document.body.textContent).not.toContain("It changed since you opened this");
	type(field("Name"), "Checkout");
	await click(button("Save the flag"));
	const last = patches(app.sent).at(-1);
	expect(last?.expected_version).toBe(6);
	expect(last?.filters.rules).toEqual([expect.objectContaining({ rollout_percentage: 25 })]);
	await until(() => !document.body.textContent.includes("Save the flag"));
});

test("links a split rule to the experiment that reads it, not to the one of its number", async () => {
	const app = await renderApp(
		"/flags/checkout",
		standIn(
			{ filters: { version: 2, return_type: "string", default_value: null, rules: [split] } },
			[
				// Experiment 1 is another flag's: the rule's `experiment_id` names it by chance alone.
				experimentOf({}),
				experimentOf({ id: 7, name: "Checkout", feature_flag_key: "checkout", flag_rule_id: RULE }),
			],
		),
	);
	unmount = app.unmount;
	await until(() => document.body.textContent.includes("See the experiment"));
	const link = [...document.body.querySelectorAll("a")].find(
		(one) => one.textContent === "See the experiment",
	);
	expect(link?.getAttribute("href")).toBe("/experiments/7");
});

test("links a split rule no experiment reads to none", async () => {
	const app = await renderApp(
		"/flags/checkout",
		standIn(
			{ filters: { version: 2, return_type: "string", default_value: null, rules: [split] } },
			[experimentOf({})],
		),
	);
	unmount = app.unmount;
	await until(() => app.sent.some((one) => one.path === "/experiments"));
	await settle();
	expect(document.body.textContent).toContain("100% in the experiment");
	expect(document.body.textContent).not.toContain("See the experiment");
});

test("makes the page anew in another project: a form's draft isn't there to save over its flag of the same key", async () => {
	const app = await renderApp("/flags/checkout", standIn({}), {
		project: { id: "shop", name: "Shop" },
		projects: [
			{ id: "shop", name: "Shop", token: "phc_shop" },
			{ id: "blog", name: "Blog", token: "phc_blog" },
		],
		token: { id: "oauth:me" },
	});
	unmount = app.unmount;
	await click(button("Change it"));
	type(field("Name"), "Shop's checkout");
	// The other project, picked in the frame: it has a flag of the same key.
	await click(
		document.body.querySelector('[role="combobox"][aria-label="Project"]') as HTMLElement,
	);
	const blog = () =>
		[...document.body.querySelectorAll('[role="option"]')].find(
			(one) => one.textContent?.trim() === "Blog",
		);
	await until(() => blog() !== undefined);
	await click(blog() as HTMLElement);
	await until(() =>
		app.sent.some((one) => one.project === "blog" && one.path === "/flags/checkout"),
	);
	await settle();
	// Its page is its own: the form is closed, and the shop's draft gone with it.
	expect(button("Change it")).toBeTruthy();
	expect(() => button("Save the flag")).toThrow();
	expect(patches(app.sent)).toEqual([]);
});

test("lists the flags typed for, or only those on, and turns one off from its row as it was read", async () => {
	let kept = [flagOf(), flagOf({ id: 5, key: "banner", name: "Sale banner", active: false })];
	const app = await renderApp("/flags", (sent) => {
		if (sent.path === "/flags") return Response.json({ flags: kept });
		if (sent.path === "/flags/checkout/disable") {
			kept = kept.map((flag) => ({ ...flag, active: false }));
			return Response.json({ flag: kept[0] });
		}
		return undefined;
	});
	unmount = app.unmount;
	const rows = () => [...app.host.querySelectorAll("tbody tr")].map((row) => row.textContent);
	await until(() => rows().length === 2);
	const search = app.host.querySelector('input[type="search"]') as HTMLInputElement;
	type(search, "SALE");
	expect(rows()).toHaveLength(1);
	expect(rows()[0]).toContain("banner");
	expect(app.router.state.location.href).not.toContain("SALE");
	type(search, "nothing like it");
	expect(app.host.textContent).toContain("No flag matches");
	type(search, "");
	await click(app.host.querySelector('tbody [role="switch"]') as HTMLElement);
	await until(() => rows()[0]?.includes("Off") ?? false);
	expect(app.sent.find((one) => one.path === "/flags/checkout/disable")?.body).toEqual({
		expected_version: 5,
	});
	app.unmount();
	kept = [flagOf(), flagOf({ id: 5, key: "banner", active: false })];
	const on = await renderApp("/flags?turned=on", (sent) =>
		sent.path === "/flags" ? Response.json({ flags: kept }) : undefined,
	);
	unmount = on.unmount;
	await until(() => on.host.textContent.includes("checkout"));
	expect(on.host.textContent).not.toContain("banner");
});
