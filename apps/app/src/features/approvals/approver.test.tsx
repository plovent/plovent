/**
 * A person whose only role is the approver's (`change_request:write`, API.md
 * §3.2, §5.45), as the host's `plovent-changes` tag says it: a flag's
 * waiting request offers them Approve and Deny, though they may change no
 * flag, and approving sends the note; the approvals list shows what waits,
 * each linking to its page.
 */

import { afterEach, expect, test, vi } from "vitest";

// Set before the app reads it, as the host serves it in the page.
vi.hoisted(() => {
	const tag = document.createElement("meta");
	tag.name = "plovent-changes";
	tag.content = "change_request:write";
	document.head.appendChild(tag);
});

import { button, click, renderApp, type Sent, type, until } from "../../lib/stand-in.tsx";

const FLAG = {
	id: 4,
	key: "checkout",
	name: "",
	active: true,
	filters: { version: 2, return_type: "boolean", default_value: false, rules: [] },
	version: 5,
	evaluation_runtime: "all",
	evaluation_contexts: [],
	created_at: "2026-11-01T09:00:00Z",
	updated_at: "2026-11-01T09:00:00Z",
	created_by: "oauth:me",
};

const REQUEST = {
	id: 3,
	at: "2026-11-14T10:00:00.000Z",
	expires_at: "2026-11-15T10:00:00.000Z",
	status: "pending",
	scope: "FeatureFlag",
	item_id: "4",
	item_key: "checkout",
	version: 5,
	operation: "setFlagRollout",
	method: "POST",
	path: "/v0/flags/checkout/rollout",
	body: { rollout_percentage: 75 },
	refused: { code: "agent_ceiling", detail: "75% is past this project's ceiling." },
	principal: { id: "tok_agent", label: "CI agent" },
	via: "api",
	tool: null,
	client: null,
	reason: null,
	links: {},
	decided_by: null,
	decided_at: null,
	note: null,
	outcome: null,
	result: null,
	request_entry: 9,
	outcome_entry: null,
	approve_url: null,
	needs: ["feature_flag:write"],
	evidence: {
		rationale: null,
		diff: null,
		checks: [
			{
				id: "agent_policy.agent_ceiling",
				name: "Agent policy",
				status: "fail",
				detail: null,
				source: "plovent",
			},
		],
		screenshots: [],
		cites: [],
		requested_by: {
			id: "tok_agent",
			label: "CI agent",
			template: "agent",
			limited: true,
			via: "api",
			client: null,
		},
		previews: [],
		generated: false,
	},
	comments: [],
};

let unmount: (() => void) | undefined;

afterEach(() => {
	unmount?.();
	vi.unstubAllGlobals();
});

const answer = (sent: Sent): Response | undefined => {
	if (sent.path === "/flags/checkout") return Response.json(FLAG);
	if (sent.path.startsWith("/approvals?"))
		return Response.json({ requests: [REQUEST], next: null });
	if (sent.path === "/approvals/3/approve") {
		return Response.json({ applied: true, request: { ...REQUEST, status: "applied" }, answer: {} });
	}
	if (sent.path.startsWith("/principals")) return Response.json({ principals: [] });
	return undefined;
};

const text = () => document.body.textContent ?? "";

test("an approver approves a flag's waiting request, with the note", async () => {
	const app = await renderApp("/flags/checkout", answer);
	unmount = app.unmount;
	await until(() => text().includes("Waiting for approval"));
	expect(text()).toContain("CI agent asked to change the flag's rollout to 75%");
	const note = [...document.querySelectorAll("input")].find(
		(one) => one.getAttribute("placeholder") === "Fine within the release window",
	);
	if (!note) throw new Error("no note field");
	type(note, "Fine");
	await click(button("Approve"));
	await until(() => text().includes("Approved and made"));
	expect(app.sent.filter((one) => one.method === "POST")).toEqual([
		expect.objectContaining({ path: "/approvals/3/approve", body: { note: "Fine" } }),
	]);
	// Its page, with its evidence, a link away.
	expect(
		[...document.querySelectorAll("a")].some((a) => a.getAttribute("href") === "/approvals/3"),
	).toBe(true);
});

test("the approvals list shows what waits, its checks in brief, each linking to its page", async () => {
	const app = await renderApp("/approvals", answer);
	unmount = app.unmount;
	await until(() => text().includes("CI agent asked to"));
	expect(text()).toContain("CI agent asked to change the flag's rollout checkout to 75%");
	expect(text()).toContain("Checks: 1 failed");
	expect(text()).toContain("Waiting");
	expect(
		app.sent.some(
			(one) => one.path.startsWith("/approvals?") && one.path.includes("status=pending"),
		),
	).toBe(true);
	expect(
		[...document.querySelectorAll("a")].some((a) => a.getAttribute("href") === "/approvals/3"),
	).toBe(true);
});
