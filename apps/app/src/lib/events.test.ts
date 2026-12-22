import { describe, expect, it } from "vitest";

import { eventLabel, eventMatches, isOwn } from "./events.ts";

describe("an event's label", () => {
	it("says an SDK's event in words, and any other as it was sent", () => {
		expect(eventLabel("$pageview")).toBe("Page view");
		expect(eventLabel("signed up")).toBe("signed up");
		expect(eventLabel("$something_new")).toBe("$something_new");
		// A name every object has is an event's like any other.
		expect(eventLabel("constructor")).toBe("constructor");
	});

	it("knows a site's own events from an SDK's", () => {
		expect(isOwn("signed up")).toBe(true);
		expect(isOwn("$autocapture")).toBe(false);
		expect(isOwn("Application Opened")).toBe(false);
	});

	it("is found by its label and by its name", () => {
		expect(eventMatches("$pageview", "page v")).toBe(true);
		expect(eventMatches("$pageview", "$page")).toBe(true);
		expect(eventMatches("$pageview", "sign")).toBe(false);
	});
});
