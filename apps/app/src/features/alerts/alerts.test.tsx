/**
 * The Alerts pages, in the app's router, against a stand-in of the API
 * (API.md §5.29): live and scheduled alerts listed, firing first, with the
 * kinds of channel each tells; a live alert's page with its counter, what
 * it told and its channels; deleting it and taking a channel off, each
 * asked again in the app's own dialog; and no entry in the sidebar where
 * the deployment keeps no alerts.
 */

import { afterEach, expect, test, vi } from "vitest";

import * as apiClient from "../../lib/api.ts";
import { button, click, renderApp, type Sent, type } from "../../lib/stand-in.tsx";

const HAS = {
	project: { id: "shop", name: "Shop" },
	projects: [{ id: "shop", name: "Shop", token: "phc_shop" }],
	token: { id: "oauth:me" },
	features: { library: true, alerts: true },
};

const NOW = Date.now();
const ago = (ms: number) => new Date(NOW - ms).toISOString();

const alert = (id: string, more: object) => ({
	id: `0193a0a0-0000-7000-8000-00000000000${id}`,
	created_by: "oauth:me",
	created_at: ago(86_400_000),
	insight: null,
	insight_short_id: null,
	insight_display_name: null,
	threshold: null,
	condition: null,
	state: "Not firing",
	enabled: true,
	last_notified_at: null,
	last_checked_at: null,
	schedule_start_time: null,
	next_check_at: null,
	config: null,
	detector_config: null,
	evaluation_delay_intervals: 0,
	snoozed_until: null,
	skip_weekend: false,
	schedule_restriction: null,
	last_value: null,
	...more,
});

const SURGE = alert("1", {
	name: "Signups surge",
	calculation_interval: "live",
	state: "Firing",
	last_notified_at: ago(300_000),
	live: {
		event: "signed_up",
		filters: { properties: [], filter_test_accounts: true },
		condition: { kind: "count", window_minutes: 5, above: 40, of: "events" },
		halted: null,
	},
	notify_resolve: true,
	renotify_interval_minutes: 60,
	provisional: true,
});
const QUIET = alert("2", {
	name: "Purchases stopped",
	calculation_interval: "live",
	live: {
		event: "purchase",
		filters: { properties: [], filter_test_accounts: true },
		condition: { kind: "stopped", window_minutes: 30 },
		halted: null,
	},
	notify_resolve: true,
	renotify_interval_minutes: 60,
	provisional: true,
});
const REVENUE = alert("3", {
	name: "Revenue below floor",
	calculation_interval: "daily",
	insight: 42,
	insight_short_id: "AbC123",
	insight_display_name: "Revenue by plan",
});

const reading = {
	alert_id: SURGE.id,
	state: "Firing",
	condition: { kind: "count", window_minutes: 5, above: 40, of: "events" },
	threshold: 40,
	last_value: 57,
	last_checked_at: ago(20_000),
	observing_since: ago(86_400_000),
	halted: null,
	minutes: Array.from({ length: 120 }, (_, i) => ({
		minute: ago((119 - i) * 60_000),
		count: i >= 115 ? 12 : 1,
	})),
	notices: [
		{
			id: "n1",
			kind: "firing",
			at: ago(300_000),
			message: "57 signed_up events in 5 minutes, at or above 40.",
			status: "retrying",
			sent_at: null,
			attempts: 2,
			next_at: new Date(NOW + 60_000).toISOString(),
		},
	],
	drift: { checked_through: null, hours: [] },
	provisional: true,
};

/** The stand-in, holding the alerts and channels a test starts from and what it changes of them. */
function api() {
	let kept = [QUIET, REVENUE, SURGE];
	let channels = [
		{
			hog_function_ids: ["hf1", "hf2", "hf3"],
			type: "slack",
			enabled: true,
			status: "healthy",
			webhook_url: "https://hooks.slack.com",
		},
		{
			hog_function_ids: ["hf4"],
			type: "email",
			enabled: true,
			status: "degraded",
			email_addresses: ["team@example.com"],
		},
	];
	return (sent: Sent) => {
		if (sent.method === "GET" && sent.path.startsWith("/alerts?")) {
			const types = sent.path.includes("destinations=true");
			return Response.json({
				alerts: kept.map((one) => ({
					...one,
					...(types ? { destination_types: one.id === SURGE.id ? ["slack", "email"] : [] } : {}),
				})),
			});
		}
		if (sent.path === `/alerts/${SURGE.id}?checks_limit=20`) {
			if (sent.method === "GET") return Response.json(SURGE);
		}
		if (sent.method === "DELETE" && sent.path === `/alerts/${SURGE.id}`) {
			kept = kept.filter((one) => one.id !== SURGE.id);
			return new Response(null, { status: 204 });
		}
		if (sent.path === `/alerts/${SURGE.id}/live`) return Response.json(reading);
		if (sent.path === `/alerts/${SURGE.id}/destinations`) {
			if (sent.method === "GET") return Response.json({ destinations: channels });
			const made = sent.body as { type: string; webhook_url: string };
			channels = [
				...channels,
				{
					hog_function_ids: ["hf9"],
					type: made.type,
					enabled: true,
					status: "healthy",
					webhook_url: new URL(made.webhook_url).origin,
				},
			];
			return Response.json({ hog_function_ids: ["hf9"] }, { status: 201 });
		}
		if (sent.path === `/alerts/${SURGE.id}/destinations/delete`) {
			const gone = (sent.body as { hog_function_ids: string[] }).hog_function_ids;
			channels = channels.filter((one) => one.hog_function_ids[0] !== gone[0]);
			return new Response(null, { status: 204 });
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
		[...tr.querySelectorAll("td")].map((td) => {
			const shown = td.cloneNode(true) as HTMLElement;
			for (const phone of shown.querySelectorAll(".sm\\:hidden, .lg\\:hidden")) phone.remove();
			return shown.textContent;
		}),
	);
const changes = (sent: readonly Sent[]) => sent.filter((one) => one.method !== "GET");

test("lists live alerts, firing first, each with its condition, channels and when it last told, and scheduled ones on their insight", async () => {
	const app = await renderApp("/alerts", api(), HAS);
	unmount = app.unmount;
	expect(app.host.querySelector("h1")?.textContent).toBe("Alerts");
	expect(app.sent.map((one) => one.path)).toContain("/alerts?destinations=true");
	const [live, scheduled] = [...app.host.querySelectorAll("table")];
	expect(rows(live as Element).map((row) => [row[0], row[1], row[3], row[4]])).toEqual([
		["Signups surge40 or more signed_up events in 5 minutes", "Firing", "Slack, Email", "5m ago"],
		["Purchases stoppedNo purchase events for 30 minutes", "Not firing", "None", "Never"],
	]);
	// Each live row asks its own reading, for its counter.
	expect(app.sent.map((one) => one.path)).toContain(`/alerts/${SURGE.id}/live`);
	expect(rows(scheduled as Element)).toEqual([
		["Revenue below floorDaily, on Revenue by plan", "Not firing", "None", "Never"],
	]);
	expect(app.host.querySelector(`a[href="/alerts/${SURGE.id}"]`)).not.toBeNull();
	expect(changes(app.sent)).toEqual([]);
});

test("shows a live alert's last two hours against what fires it, what it told, and its channels", async () => {
	const app = await renderApp(`/alerts/${SURGE.id}`, api(), HAS);
	unmount = app.unmount;
	expect(app.host.querySelector("h1")?.textContent).toBe("Signups surge");
	const text = app.host.textContent ?? "";
	// The last five minutes summed: 12 each.
	expect(text).toContain("60in 5 minutes now");
	expect(text).toContain("fires at 40");
	expect(text).toContain("Provisional: counted as each event is stored");
	expect(text).toContain("57 signed_up events in 5 minutes, at or above 40.");
	expect(text).toContain("Retrying (2 tries failed)");
	expect(text).toContain("hooks.slack.com");
	expect(text).toContain("team@example.com");
	expect(text).toContain("Failing");
});

test("takes a channel off and deletes the alert only once asked again, in the app's own dialog", async () => {
	const confirm = vi.fn(() => true);
	vi.stubGlobal("confirm", confirm);
	const app = await renderApp(`/alerts/${SURGE.id}`, api(), HAS);
	unmount = app.unmount;
	const remove = [...document.body.querySelectorAll("button")].find(
		(one) => one.textContent === "Remove",
	);
	await click(remove as HTMLElement);
	expect(changes(app.sent)).toEqual([]);
	expect(document.body.textContent).toContain("Remove this channel?");
	await click(button("Remove the channel"));
	expect(changes(app.sent)).toEqual([
		{
			method: "POST",
			path: `/alerts/${SURGE.id}/destinations/delete`,
			project: "shop",
			body: { hog_function_ids: ["hf1", "hf2", "hf3"] },
		},
	]);

	await click(button("Delete"));
	expect(document.body.textContent).toContain("Delete this alert?");
	await click(button("Delete the alert"));
	expect(changes(app.sent).at(-1)).toEqual({
		method: "DELETE",
		path: `/alerts/${SURGE.id}`,
		project: "shop",
		body: {},
	});
	expect(app.router.state.location.pathname).toBe("/alerts");
	expect(confirm).not.toHaveBeenCalled();
});

test.each([true, false])(
	"shows the Slack OAuth choice only with full access (%s)",
	async (full) => {
		const configured = vi
			.spyOn(apiClient, "SLACK_INSTALL", "get")
			.mockReturnValue("/slack/install");
		const scopes = vi
			.spyOn(apiClient, "mayChange")
			.mockImplementation((scope) => scope !== "full_access" || full);
		try {
			const app = await renderApp(`/alerts/${SURGE.id}`, api(), HAS);
			unmount = app.unmount;
			expect(document.body.textContent?.includes("Choose a channel in Slack")).toBe(full);
			expect(document.body.querySelector('input[type="url"]')).not.toBeNull();
		} finally {
			configured.mockRestore();
			scopes.mockRestore();
		}
	},
);

test("adds a Slack channel by its incoming webhook, refusing another host before it's sent", async () => {
	const app = await renderApp(`/alerts/${SURGE.id}`, api(), HAS);
	unmount = app.unmount;
	const address = document.body.querySelector<HTMLInputElement>('input[type="url"]');
	if (!address) throw new Error("no webhook field");
	type(address, "https://example.com/hook");
	expect(document.body.textContent).toContain("A Slack incoming webhook's address");
	expect(button("Add the channel").disabled).toBe(true);
	type(address, "https://hooks.slack.com/services/T0/B0/secret");
	await click(button("Add the channel"));
	expect(changes(app.sent)).toEqual([
		{
			method: "POST",
			path: `/alerts/${SURGE.id}/destinations`,
			project: "shop",
			body: { type: "slack", webhook_url: "https://hooks.slack.com/services/T0/B0/secret" },
		},
	]);
	expect(address.value).toBe("");
});

test("has no sidebar entry where the deployment keeps no alerts", async () => {
	const app = await renderApp("/", () => undefined, { ...HAS, features: {} });
	unmount = app.unmount;
	expect(app.host.querySelector('a[href="/alerts"]')).toBeNull();
});
