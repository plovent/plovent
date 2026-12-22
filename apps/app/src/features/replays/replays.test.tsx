/**
 * The Replays list: each recording by the page it began on, opened in this
 * tab with the list left for the player to go on through.
 */

import { afterEach, expect, test, vi } from "vitest";

import { renderApp } from "../../lib/stand-in.tsx";
import { openedRecordings } from "./queue.ts";

const recording = (id: string, over: object = {}) => ({
	id,
	distinct_id: "visitor-1",
	start_time: "2026-12-19T10:56:45.409Z",
	end_time: "2026-12-19T10:57:01.931Z",
	recording_duration: 16,
	active_seconds: 13,
	click_count: 4,
	console_error_count: 0,
	start_url: "https://shop.example/cart",
	snapshot_source: "web",
	ongoing: false,
	player_url: `https://plovent.example/recordings/${id}?project=shop`,
	...over,
});

afterEach(() => {
	document.body.replaceChildren();
	sessionStorage.clear();
	localStorage.clear();
	vi.unstubAllGlobals();
});

const render = () =>
	renderApp("/replays?range=30d", (sent) =>
		(sent.body as { kind?: string } | null)?.kind === "recordings"
			? Response.json({
					kind: "recordings",
					results: { recordings: [recording("a"), recording("b")], next_cursor: null },
					meta: {},
				})
			: sent.path.startsWith("/events")
				? Response.json({ results: [] })
				: undefined,
	);

test("a recording is named by its page, and opening it leaves the list for the player", async () => {
	const app = await render();
	const link = app.host.querySelector<HTMLAnchorElement>('a[href*="/recordings/b"][aria-label]');
	expect(link?.textContent).toBe("shop.example/cart");
	expect(link?.target).toBe("");
	expect(app.host.textContent).toContain("2 recordings");
	expect(app.host.textContent).not.toContain("Opened");
	// jsdom goes nowhere: the click is what keeps the list.
	link?.addEventListener("click", (event) => event.preventDefault());
	link?.click();
	expect(JSON.parse(sessionStorage.getItem("plovent.replays") ?? "")).toEqual({
		project: "shop",
		ids: ["a", "b"],
		back: "/replays?range=30d",
	});
	expect(openedRecordings()).toEqual(new Set(["b"]));
	app.unmount();
	// Back at the list, it says which was opened.
	const again = await render();
	expect(again.host.textContent?.match(/Opened/g)).toHaveLength(1);
	again.unmount();
});

test("what was kept is read only where it is a list of ids", () => {
	localStorage.setItem("plovent.replays.opened", '{"not":"a list"}');
	expect(openedRecordings().size).toBe(0);
	localStorage.setItem("plovent.replays.opened", "{");
	expect(openedRecordings().size).toBe(0);
});
