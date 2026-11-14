/**
 * A flag's preview link, made from its page against a stand-in of the API:
 * offered where an experiment rule gives variants, sent with the variant,
 * the page and how long, and shown to copy; a page that is not the site's
 * whole `https://` address is said wrong before anything is sent.
 */

import { afterEach, expect, test, vi } from "vitest";

import { button, click, renderApp, type Sent, settle, type, until } from "../../lib/stand-in.tsx";
import { pageProblem } from "./preview.tsx";

const RULE = "0b0f3f0e-1c1c-4c1c-8c1c-000000000001";

const flagWith = (rules: unknown[]) => ({
	id: 4,
	key: "checkout",
	name: "",
	active: false,
	filters: { version: 2, return_type: "string", default_value: null, rules },
	version: 5,
	evaluation_runtime: "all",
	evaluation_contexts: [],
	created_at: "2026-11-01T09:00:00Z",
	updated_at: "2026-11-01T09:00:00Z",
	created_by: "oauth:me",
});

const split = {
	id: RULE,
	rule_type: "experiment",
	targeting: { properties: [] },
	rollout_percentage: 100,
	on_rollout_miss: "continue",
	assignment_algorithm: "sha1_60_v1",
	seed: "s",
	experiment_id: 7,
	paused: false,
	variants: [
		{ key: "control", weight: 50, value: "control" },
		{ key: "test", weight: 50, value: "test" },
	],
};

const LINK = "https://shop.example.com/pricing?__plovent_preview=pv1.abc.def";

function standIn(flag: ReturnType<typeof flagWith>) {
	return (sent: Sent) => {
		if (sent.path === "/flags/checkout" && sent.method === "GET") return Response.json(flag);
		if (sent.path === "/flags/checkout/preview") {
			const body = sent.body as { variant: string; url: string };
			return Response.json(
				{
					url: LINK,
					token: "pv1.abc.def",
					flag: "checkout",
					variant: body.variant,
					expires_at: "2026-11-14T13:00:00Z",
					activity_id: 3,
				},
				{ status: 201 },
			);
		}
		if (sent.path === "/flags/checkout/activity") return Response.json({ entries: [] });
		if (sent.path === "/flags/checkout/guardrails") {
			return Response.json(
				{ type: "permission_denied", code: "missing_scope", detail: "no" },
				{ status: 403 },
			);
		}
		if (sent.path.startsWith("/approvals")) return Response.json({ requests: [] });
		if (sent.path.startsWith("/principals")) return Response.json({ principals: [] });
		if (sent.path === "/experiments" || sent.path.startsWith("/experiments?")) {
			return Response.json({ experiments: [], has_more: false });
		}
		return undefined;
	};
}

function field(label: string) {
	const found = [...document.body.querySelectorAll("label")].find(
		(one) => one.textContent?.trim() === label,
	);
	const input =
		(found?.htmlFor && document.getElementById(found.htmlFor)) ||
		found?.querySelector("input, textarea");
	if (!input) throw new Error(`no field "${label}" in: ${document.body.textContent}`);
	return input as HTMLInputElement;
}

let unmount: (() => void) | undefined;

afterEach(() => {
	unmount?.();
	vi.unstubAllGlobals();
	localStorage.clear();
});

test("makes a link for a draft's variant, with the page and how long, and shows it to copy", async () => {
	const app = await renderApp("/flags/checkout", standIn(flagWith([split])));
	unmount = app.unmount;
	await until(() => document.body.textContent.includes("Make a preview link"));
	const make = button("Make a preview link");
	expect(make.hasAttribute("disabled")).toBe(true);
	type(field("Page"), "shop.example.com/pricing");
	await settle();
	expect(document.body.textContent).toContain("The page's whole address");
	type(field("Page"), "https://shop.example.com/pricing");
	await click(button("Make a preview link"));
	await until(() => document.body.textContent.includes("Open it"));
	const sent = app.sent.find((one) => one.path === "/flags/checkout/preview");
	// The first variant that isn't the control, an hour unless chosen.
	expect(sent?.body).toEqual({
		variant: "test",
		url: "https://shop.example.com/pricing",
		expires_in: 3600,
	});
	expect(document.body.textContent).toContain(LINK);
	const open = [...document.body.querySelectorAll("a")].find(
		(one) => one.textContent === "Open it",
	);
	expect(open?.getAttribute("href")).toBe(LINK);
	// The page is kept for the next link.
	expect(localStorage.getItem("plovent:preview-page:shop")).toBe(
		"https://shop.example.com/pricing",
	);
});

test("offers none for a flag with no experiment", async () => {
	const app = await renderApp(
		"/flags/checkout",
		standIn(
			flagWith([
				{
					id: RULE,
					rule_type: "targeted_release",
					targeting: { properties: [] },
					value: "on",
				},
			]),
		),
	);
	unmount = app.unmount;
	await until(() => document.body.textContent.includes("Rules"));
	await settle();
	expect(document.body.textContent).not.toContain("Make a preview link");
});

test("takes the site's https page, or one on this machine", () => {
	expect(pageProblem("")).toBeUndefined();
	expect(pageProblem("https://shop.example.com/")).toBeUndefined();
	expect(pageProblem("http://localhost:5173/")).toBeUndefined();
	expect(pageProblem("http://shop.example.com/")).toBeDefined();
	expect(pageProblem("ftp://shop.example.com/")).toBeDefined();
	expect(pageProblem("shop.example.com")).toBeDefined();
});
