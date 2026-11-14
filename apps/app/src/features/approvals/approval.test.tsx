/**
 * A change request's page in the app's router, against a stand-in of the
 * API (API.md §5.45, B6): its evidence shown part by part — the diff field
 * by field, the checks and whose they are, the preview links, a screenshot,
 * its comments — and nothing missing where it carries none; approve and deny
 * offered where the API says the person may decide it, with the note sent,
 * and why not where it says they may not; a comment sent as written.
 */

import { afterEach, expect, test, vi } from "vitest";

import { button, click, renderApp, type Sent, type, until } from "../../lib/stand-in.tsx";

const REQUEST = {
	id: 7,
	at: "2026-11-14T10:00:00.000Z",
	expires_at: "2026-11-15T10:00:00.000Z",
	status: "pending",
	scope: "Experiment",
	item_id: "3",
	item_key: "Pricing page",
	version: 2,
	operation: "launchExperiment",
	method: "POST",
	path: "/v0/experiments/3/launch",
	body: { expected_version: 2 },
	refused: { code: "agent_no_ship", detail: "A limited credential launches no generated variant." },
	principal: { id: "oauth:me", label: "OAuth, claude-code" },
	via: "mcp",
	tool: "launch_experiment",
	client: "claude-code",
	reason: "The headline test won on the staging run.",
	links: {},
	decided_by: null,
	decided_at: null,
	note: null,
	outcome: null,
	result: null,
	request_entry: 40,
	outcome_entry: null,
	approve_url: null,
	needs: ["experiment:write"],
	evidence: {
		rationale: "The headline test won on the staging run.",
		diff: {
			against: "current",
			changes: [{ path: "/status", op: "change", before: "draft", after: "running" }],
			truncated: false,
		},
		checks: [
			{
				id: "agent_policy.agent_no_ship",
				name: "Agent policy",
				status: "fail",
				detail: "Held for a person.",
				source: "plovent",
			},
			{
				id: "seo",
				name: "SEO check",
				status: "pass",
				detail: null,
				source: "requester",
			},
		],
		screenshots: [
			{
				viewport: "desktop",
				arm: "variant",
				variant: "bold",
				key: null,
				url: "https://shots.example.com/bold-desktop.png",
				alt: "The bold headline",
				source: "requester",
			},
			{
				viewport: "mobile",
				arm: "control",
				variant: null,
				key: "shots/7/control-mobile.png",
				url: null,
				alt: null,
			},
			// A slot variant's gates' screenshot, served on the deployment's own origin (§5.52).
			{
				viewport: "mobile",
				arm: "variant",
				variant: "bold",
				key: "abababababababababababababababababababababababababababababababab",
				url: "/v0/slots/screenshots/abababababababababababababababababababababababababababababababab.png",
				alt: "The variant bold at mobile, the slot",
				source: "plovent",
			},
		],
		cites: ["insight:abc123"],
		requested_by: {
			id: "oauth:me",
			label: "OAuth, claude-code",
			template: "agent",
			limited: true,
			via: "mcp",
			client: "claude-code",
		},
		previews: [
			{
				flag: "pricing",
				variant: "bold",
				url: "https://shop.example.com/pricing?__plovent_preview=pv1.x.y",
				expires_at: "2026-11-15T10:00:00.000Z",
			},
		],
		generated: true,
	},
	comments: [
		{
			id: 1,
			at: "2026-11-14T10:05:00.000Z",
			by: { id: "tok_1", label: "Ana" },
			text: "Mobile looks cramped.",
		},
	],
	may_decide: true,
	may_decide_detail: null,
};

let unmount: (() => void) | undefined;

afterEach(() => {
	unmount?.();
	vi.unstubAllGlobals();
});

/** The stand-in: the request as given, a decision and a comment answered as the API does. */
const answering =
	(request: Record<string, unknown>) =>
	(sent: Sent): Response | undefined => {
		if (sent.path === "/approvals/7" && sent.method === "GET") return Response.json(request);
		if (sent.path === "/approvals/7/approve") {
			return Response.json({
				applied: true,
				request: { ...request, status: "applied" },
				answer: {},
			});
		}
		if (sent.path === "/approvals/7/comments") {
			const comment = {
				id: 2,
				at: "2026-11-14T11:00:00.000Z",
				by: { id: "oauth:me", label: "Me" },
				text: (sent.body as { text: string }).text,
			};
			return Response.json(
				{
					comment,
					request: { ...request, comments: [...(request.comments as unknown[]), comment] },
				},
				{ status: 201 },
			);
		}
		if (sent.path.startsWith("/principals")) return Response.json({ principals: [] });
		return undefined;
	};

const text = () => document.body.textContent ?? "";

test("shows its evidence: the diff, each check and whose, the preview link, a screenshot and its comments", async () => {
	const app = await renderApp("/approvals/7", answering(REQUEST));
	unmount = app.unmount;
	await until(() => text().includes("Change request 7"));
	expect(text()).toContain("OAuth, claude-code asked to launch the experiment");
	// The diff, field by field.
	expect(text()).toContain("/status");
	expect(text()).toContain("draft");
	expect(text()).toContain("running");
	// Each check, and whose it is.
	expect(text()).toContain("Failed");
	expect(text()).toContain("Agent policy");
	expect(text()).toContain("Plovent's");
	expect(text()).toContain("Passed");
	expect(text()).toContain("The requester says");
	// The rationale, as their claim, and what it cites.
	expect(text()).toContain("“The headline test won on the staging run.”");
	expect(text()).toContain("their claim, not checked");
	expect(text()).toContain("insight:abc123");
	// The preview link, opening apart from the app.
	const preview = [...document.querySelectorAll("a")].find((a) =>
		a.href.startsWith("https://shop.example.com/pricing"),
	);
	expect(preview?.getAttribute("rel")).toBe("noopener noreferrer");
	expect(preview?.getAttribute("target")).toBe("_blank");
	// The gates' own alone as an image, from this origin, as the app's `img-src 'self'` allows.
	const images = [...document.querySelectorAll("figure img")].map((one) => one.getAttribute("src"));
	expect(images).toEqual([
		"/v0/slots/screenshots/abababababababababababababababababababababababababababababababab.png",
	]);
	// The requester's a link, said to be theirs, never an image passing as Plovent's.
	const theirs = [...document.querySelectorAll("figure a")].find(
		(a) => a.getAttribute("href") === "https://shots.example.com/bold-desktop.png",
	);
	expect(theirs?.textContent).toBe("The bold headline");
	expect(text()).toContain("The requester's screenshot, unchecked");
	// One kept by its key alone, as its key.
	expect(text()).toContain("shots/7/control-mobile.png");
	expect(text()).toContain("Generated by an agent");
	expect(text()).toContain("Mobile looks cramped.");
});

test("reads a request with no evidence and no comments", async () => {
	const app = await renderApp(
		"/approvals/7",
		answering({ ...REQUEST, evidence: null, comments: [], reason: null }),
	);
	unmount = app.unmount;
	await until(() => text().includes("Change request 7"));
	expect(text()).toContain("Its call says what it would change.");
	expect(text()).toContain("No checks were run on it.");
	expect(text()).toContain("No preview link came with it.");
	expect(text()).toContain("No comments yet.");
	expect(text()).toContain("They gave no reason.");
	expect(document.querySelector("figure img")).toBeNull();
});

test("approves it with the note, where the person may decide it", async () => {
	const app = await renderApp("/approvals/7", answering(REQUEST));
	unmount = app.unmount;
	await until(() => text().includes("Change request 7"));
	const note = [...document.querySelectorAll("input")].find(
		(one) => one.getAttribute("placeholder") === "Checked the preview on mobile: fine",
	);
	if (!note) throw new Error("no note field");
	type(note, "Looked at both");
	await click(button("Approve"));
	await until(() => text().includes("Approved and made"));
	expect(app.sent.filter((one) => one.method === "POST")).toEqual([
		expect.objectContaining({ path: "/approvals/7/approve", body: { note: "Looked at both" } }),
	]);
});

test("says why not, and offers no decision, where the person may not decide it", async () => {
	const app = await renderApp(
		"/approvals/7",
		answering({
			...REQUEST,
			may_decide: false,
			may_decide_detail: "Change request 7 was asked by this credential.",
		}),
	);
	unmount = app.unmount;
	await until(() => text().includes("Change request 7"));
	expect(text()).toContain("Change request 7 was asked by this credential.");
	expect(() => button("Approve")).toThrow();
	expect(() => button("Deny")).toThrow();
});

test("sends a comment as written, and shows it", async () => {
	const app = await renderApp("/approvals/7", answering(REQUEST));
	unmount = app.unmount;
	await until(() => text().includes("Change request 7"));
	const field = document.querySelector("textarea");
	if (!field) throw new Error("no comment field");
	type(field, "Can you shorten it on mobile?");
	await click(button("Comment"));
	await until(() => text().includes("Can you shorten it on mobile?") && !field.value);
	expect(app.sent.filter((one) => one.method === "POST")).toEqual([
		expect.objectContaining({
			path: "/approvals/7/comments",
			body: { text: "Can you shorten it on mobile?" },
		}),
	]);
});
