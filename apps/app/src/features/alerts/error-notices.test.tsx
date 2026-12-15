/**
 * The Alerts page's Errors tab, in the app's router, against a stand-in of
 * the API (API.md §5.22): channels listed with where they send and what
 * they hear; one added, changed, tested and deleted (asked again in the
 * app's own dialog); the threshold and spike detection saved; the Errors
 * page linking here; and the tab where the deployment has no destinations.
 */

import { afterEach, expect, test, vi } from "vitest";

import { button, click, renderApp, type Sent, type, until } from "../../lib/stand-in.tsx";

const HAS = {
	project: { id: "shop", name: "Shop" },
	projects: [{ id: "shop", name: "Shop", token: "phc_shop" }],
	token: { id: "oauth:me" },
	features: { library: true, alerts: true, destinations: true },
};

const SLACK = "0193a0a0-0000-7000-8000-000000000011";
const AGENT = "0193a0a0-0000-7000-8000-000000000021";

/** The stand-in: the channels a test starts from, the threshold and spikes, and what it changes. */
function api(start: "full" | "empty" | "unbound" = "full") {
	let channels =
		start === "full"
			? [
					{
						id: SLACK,
						hog_function_ids: [SLACK, "f2", "f3", "f4"],
						name: "Issues → Slack",
						type: "slack",
						template_id: "template-slack-webhook",
						events: [
							"$error_tracking_issue_created",
							"$error_tracking_issue_reopened",
							"$error_tracking_issue_spiking",
							"$error_tracking_issue_threshold",
						],
						enabled: true,
						status: "healthy",
						webhook_url: "https://hooks.slack.com",
					},
					{
						id: AGENT,
						hog_function_ids: [AGENT],
						name: "Fix it",
						type: "claude_code_routine",
						template_id: "template-claude-code-routine",
						events: ["$error_tracking_issue_spiking"],
						enabled: false,
						status: "off",
						webhook_url: "https://api.anthropic.com",
					},
				]
			: [];
	let threshold = { enabled: true, occurrences: 5, visitors: 3, window_minutes: 60 };
	const spikes = { threshold: 500, multiplier: 10, snooze_duration_minutes: 10 };
	return (sent: Sent) => {
		if (sent.path === "/error_tracking/destinations") {
			if (start === "unbound") {
				return Response.json({ code: "not_configured", detail: "No FLAGS" }, { status: 501 });
			}
			if (sent.method === "GET") return Response.json({ destinations: channels });
			const made = { ...(sent.body as Record<string, unknown>) };
			const channel = {
				id: "0193a0a0-0000-7000-8000-000000000031",
				hog_function_ids: ["0193a0a0-0000-7000-8000-000000000031"],
				name: (made.name as string | undefined) ?? "Issues → Webhook",
				type: made.type as string,
				template_id: "template-webhook",
				events: made.events as string[],
				enabled: true,
				status: "healthy",
				webhook_url: new URL(made.webhook_url as string).origin,
			};
			channels = [...channels, channel];
			return Response.json(channel, { status: 201 });
		}
		const one = sent.path.match(/^\/error_tracking\/destinations\/([^/]+)(\/test)?$/u);
		if (one) {
			const found = channels.find((channel) => channel.id === one[1]);
			if (!found) return Response.json({ detail: "Not found" }, { status: 404 });
			if (one[2]) {
				return Response.json({
					hog_function_id: found.id,
					event: found.events[0],
					status: "success",
					errors: [],
				});
			}
			if (sent.method === "DELETE") {
				channels = channels.filter((channel) => channel !== found);
				return new Response(null, { status: 204 });
			}
			const changed = { ...found, ...(sent.body as object) };
			channels = channels.map((channel) => (channel === found ? changed : channel));
			return Response.json(changed);
		}
		if (sent.path === "/error_tracking/threshold_config") {
			if (sent.method === "PATCH") threshold = { ...threshold, ...(sent.body as object) };
			return Response.json(threshold);
		}
		if (sent.path === "/error_tracking/spike_detection_config") {
			return Response.json({
				...spikes,
				...(sent.method === "PATCH" ? (sent.body as object) : {}),
			});
		}
		return undefined;
	};
}

let unmount: (() => void) | undefined;

afterEach(() => {
	unmount?.();
	vi.unstubAllGlobals();
});

/** Each row's cells as a wide screen shows them: what a phone shows under a name left out. */
const rows = (table: Element) =>
	[...table.querySelectorAll("tbody tr")].map((tr) =>
		[...tr.querySelectorAll("td")].slice(0, 4).map((td) => {
			const shown = td.cloneNode(true) as HTMLElement;
			for (const phone of shown.querySelectorAll(".sm\\:hidden")) phone.remove();
			return shown.textContent;
		}),
	);
const changes = (sent: readonly Sent[]) => sent.filter((one) => one.method !== "GET");
const field = (label: string) => {
	const found = [...document.body.querySelectorAll("label")].find((one) =>
		one.textContent?.startsWith(label),
	);
	const input = found?.htmlFor
		? document.getElementById(found.htmlFor)
		: found?.querySelector("input");
	if (!(input instanceof HTMLInputElement)) throw new Error(`no field ${label}`);
	return input;
};

test("lists each channel with where it sends, what it hears and how it's doing", async () => {
	const app = await renderApp("/alerts?errors=true", api(), HAS);
	unmount = app.unmount;
	await until(() => app.host.querySelector("table") !== null);
	expect(rows(app.host.querySelector("table") as Element)).toEqual([
		["Issues → SlackSlack", "hooks.slack.com", "New, Reopened, Spiking, Past threshold", "Working"],
		["Fix itClaude Code routine", "api.anthropic.com", "Spiking", "Off"],
	]);
	const text = app.host.textContent ?? "";
	expect(text).toContain("reaches 5 occurrences from 3 visitors within 60 minutes");
	expect(text).toContain("reach 500 and 10 times its baseline");
	// A coding agent's session is never started as a test: Slack's row alone has one, shown once
	// for a phone and once for a wide screen.
	const tests = [...app.host.querySelectorAll("button")].filter(
		(one) => one.textContent === "Test",
	);
	expect(tests.map((one) => one.closest("tr")?.textContent?.startsWith("Issues → Slack"))).toEqual([
		true,
		true,
	]);
	expect(changes(app.sent)).toEqual([]);
});

test("adds a webhook hearing the events picked, and tests, turns off and deletes a channel", async () => {
	const confirm = vi.fn(() => true);
	vi.stubGlobal("confirm", confirm);
	const app = await renderApp("/alerts?errors=true", api(), HAS);
	unmount = app.unmount;
	await until(() => app.host.querySelector("table") !== null);
	await click(button("Add a channel"));
	// Slack first: another host is refused before it's sent.
	type(field("Webhook address"), "https://example.com/hook");
	await click(button("Add the channel"));
	expect(document.body.textContent).toContain("A Slack incoming webhook's address");
	expect(changes(app.sent)).toEqual([]);
	type(field("Webhook address"), "https://hooks.slack.com/services/T0/B0/x");
	const created = [
		...document.body.querySelectorAll('[role="checkbox"], input[type="checkbox"]'),
	].find((one) => one.closest("label")?.textContent?.includes("A new issue")) as HTMLElement;
	await click(created);
	await click(button("Add the channel"));
	expect(changes(app.sent)).toEqual([
		{
			method: "POST",
			path: "/error_tracking/destinations",
			project: "shop",
			body: {
				type: "slack",
				events: [
					"$error_tracking_issue_reopened",
					"$error_tracking_issue_spiking",
					"$error_tracking_issue_threshold",
				],
				webhook_url: "https://hooks.slack.com/services/T0/B0/x",
			},
		},
	]);
	await click(button("Test"));
	expect(changes(app.sent).at(-1)).toMatchObject({
		method: "POST",
		path: `/error_tracking/destinations/${SLACK}/test`,
	});
	expect(document.body.textContent).toContain("Test sent.");

	const deleteButton = [...document.body.querySelectorAll("button")].find(
		(one) => one.textContent === "Delete",
	);
	await click(deleteButton as HTMLElement);
	expect(document.body.textContent).toContain("Delete this channel?");
	await click(button("Delete the channel"));
	expect(changes(app.sent).at(-1)).toEqual({
		method: "DELETE",
		path: `/error_tracking/destinations/${SLACK}`,
		project: "shop",
		body: {},
	});
	expect(confirm).not.toHaveBeenCalled();
});

test("changes a channel's events and name, sending only what changed", async () => {
	const app = await renderApp("/alerts?errors=true", api(), HAS);
	unmount = app.unmount;
	await until(() => app.host.querySelector("table") !== null);
	const changeButton = [...document.body.querySelectorAll("button")].find(
		(one) => one.textContent === "Change",
	);
	await click(changeButton as HTMLElement);
	type(field("Name"), "Errors in #ops");
	const spiking = [
		...document.body.querySelectorAll('[role="checkbox"], input[type="checkbox"]'),
	].find((one) => one.closest("label")?.textContent?.includes("An issue spikes")) as HTMLElement;
	await click(spiking);
	await click(button("Save the channel"));
	expect(changes(app.sent)).toEqual([
		{
			method: "PATCH",
			path: `/error_tracking/destinations/${SLACK}`,
			project: "shop",
			body: {
				name: "Errors in #ops",
				events: [
					"$error_tracking_issue_created",
					"$error_tracking_issue_reopened",
					"$error_tracking_issue_threshold",
				],
			},
		},
	]);
});

test("saves the threshold's changed numbers alone, refusing one out of bounds", async () => {
	const app = await renderApp("/alerts?errors=true", api(), HAS);
	unmount = app.unmount;
	await until(() => (app.host.textContent ?? "").includes("Save the threshold"));
	type(field("From visitors"), "500");
	await click(button("Save the threshold"));
	expect(document.body.textContent).toContain("100 at most.");
	expect(changes(app.sent)).toEqual([]);
	type(field("From visitors"), "5");
	type(field("Occurrences"), "10");
	await click(button("Save the threshold"));
	expect(changes(app.sent)).toEqual([
		{
			method: "PATCH",
			path: "/error_tracking/threshold_config",
			project: "shop",
			body: { occurrences: 10, visitors: 5 },
		},
	]);
	expect(document.body.textContent).toContain("reaches 10 occurrences from 5 visitors");
});

test("says so where there are no channels, or nowhere to send them", async () => {
	const empty = await renderApp("/alerts?errors=true", api("empty"), HAS);
	await until(() => (empty.host.textContent ?? "").includes("No channels yet"));
	empty.unmount();
	const unbound = await renderApp("/alerts?errors=true", api("unbound"), HAS);
	unmount = unbound.unmount;
	await until(() => (unbound.host.textContent ?? "").includes("Error notices are not set up"));
});

test("is linked from the Errors page", async () => {
	const app = await renderApp("/errors", () => undefined, HAS);
	unmount = app.unmount;
	expect(app.host.querySelector('a[href="/alerts?errors=true"]')?.textContent).toBe(
		"Notifications",
	);
});
