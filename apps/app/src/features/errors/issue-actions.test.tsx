/**
 * An issue resolved from its page, in the app's router, against a stand-in
 * of the API: it leaves the list of active issues the app holds, which the
 * API's own answer, kept for minutes, would still list it in.
 */

import { act } from "react";
import { afterEach, expect, test, vi } from "vitest";

import { button, click, renderApp, type Sent, settle, type, until } from "../../lib/stand-in.tsx";

const ID = "0b0f3f0e-1c1c-4c1c-8c1c-0000000000aa";

const ISSUE = {
	id: ID,
	name: "TypeError",
	description: "x is undefined",
	status: "active",
	severity: null,
	first_seen: "2026-11-10T09:00:00Z",
	last_seen: "2026-11-12T09:00:00Z",
	function: null,
	source: null,
	aggregations: { occurrences: 3, users: 2, sessions: 2, volume_buckets: [] },
};

let unmount: (() => void) | undefined;

afterEach(() => {
	unmount?.();
	vi.unstubAllGlobals();
});

/**
 * The API's answers, kept as it keeps them: the issue active in every one,
 * whatever changed since; `more` says its list has more than it lists.
 */
const answering = (more: boolean) => (sent: Sent) => {
	if (sent.path === "/query" && (sent.body as { kind: string }).kind === "error_issues") {
		return Response.json({
			kind: "error_issues",
			results: { issues: [ISSUE], has_more: more },
			meta: { timezone: "UTC", source: "raw", cached: true },
		});
	}
	if (sent.method === "PATCH" && sent.path === `/error_tracking/issues/${ID}`) {
		return Response.json({ id: ID, ...(sent.body as object) });
	}
	return undefined;
};
const answer = answering(false);

/** What each question of the list asked, its order, filters and page among it. */
const listsAsked = (sent: readonly Sent[]) =>
	sent.map((one) => one.body as Record<string, unknown> | null).filter((body) => body?.buckets);

test("shows a page of issues, and the next where there are more", async () => {
	const app = await renderApp("/errors", answering(true));
	unmount = app.unmount;
	await until(() => app.host.textContent.includes("TypeError"));
	await click(button("Show more"));
	expect(listsAsked(app.sent).map((body) => body?.offset)).toEqual([undefined, 50]);
	app.unmount();
	const whole = await renderApp("/errors", answer);
	unmount = whole.unmount;
	await until(() => whole.host.textContent.includes("TypeError"));
	expect(whole.host.textContent).not.toContain("Show more");
});

test("orders and filters the list by its address, and keeps what's searched out of it", async () => {
	const app = await renderApp("/errors?order=occurrences&severity=high", answer);
	unmount = app.unmount;
	await until(() => app.host.textContent.includes("TypeError"));
	expect(listsAsked(app.sent)[0]).toMatchObject({
		order_by: "occurrences",
		order: "desc",
		issue_filters: [
			{ type: "error_tracking_issue", key: "severity", operator: "exact", value: "high" },
		],
	});
	const search = app.host.querySelector<HTMLInputElement>('input[type="search"]');
	if (!search) throw new Error("no search");
	type(search, "ada@example.com");
	await act(() => new Promise((resolve) => setTimeout(resolve, 300)));
	await until(() => listsAsked(app.sent).length > 1);
	expect(listsAsked(app.sent).at(-1)?.search).toBe("ada@example.com");
	expect(app.router.state.location.href).not.toContain("ada");
});

test("resolves an issue from its row", async () => {
	const app = await renderApp("/errors", answer);
	unmount = app.unmount;
	await until(() => app.host.textContent.includes("TypeError"));
	await click(button("Resolve"));
	await until(() => app.host.textContent.includes("No active issues"));
	expect(app.sent.at(-1)).toMatchObject({ method: "PATCH", body: { status: "resolved" } });
});

test("takes a resolved issue out of the active list it holds, and marks it in a list of all", async () => {
	const app = await renderApp("/errors", answer);
	unmount = app.unmount;
	await until(() => app.host.textContent.includes("TypeError"));
	// The list of every status, held too.
	await act(() => app.router.navigate({ to: "/errors", search: { status: "all" } }));
	await until(() => app.host.textContent.includes("TypeError"));
	await act(() => app.router.navigate({ to: "/errors/$id", params: { id: ID } }));
	await until(() => document.body.textContent.includes("Suppress"));
	await click(button("Resolve"));
	expect(app.sent).toContainEqual({
		method: "PATCH",
		path: `/error_tracking/issues/${ID}`,
		project: "shop",
		body: { status: "resolved" },
	});
	// Its own page shows it as it now is.
	await until(() => document.body.textContent.includes("Reopen"));
	const asked = app.sent.length;
	// Back on the active list: it's not among them, though nothing was asked again.
	await act(() => app.router.navigate({ to: "/errors" }));
	await settle();
	expect(app.host.textContent).toContain("No active issues in the last 7 days");
	expect(app.host.textContent).not.toContain("TypeError");
	// Among all, it's still listed, as resolved.
	await act(() => app.router.navigate({ to: "/errors", search: { status: "all" } }));
	await settle();
	expect(app.host.textContent).toContain("TypeError");
	expect(app.host.textContent).toContain("Resolved");
	// Neither list was asked again: both are the answers the app held, changed in place.
	const lists = app.sent
		.slice(asked)
		.filter((one) => (one.body as { kind?: string } | null)?.kind === "error_issues");
	expect(lists).toEqual([]);
});
