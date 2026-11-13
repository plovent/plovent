import { describe, expect, it } from "vitest";

import { FEEDBACK_ACTION, oneLine, passes } from "./feedback.ts";

describe("the feedback form's guards", () => {
	it("keeps a subject to one line, so it can't end its header and start another", () => {
		expect(oneLine("  Hello\r\nBcc: someone@example.com\n\nA body  ")).toBe(
			"Hello Bcc: someone@example.com A body",
		);
		expect(oneLine("A plain subject")).toBe("A plain subject");
		expect(oneLine("\r\n")).toBe("");
	});

	it("passes Turnstile's verdict only for the form's own action, solved on the page's own host", () => {
		const verdict = { success: true, hostname: "plovent.com", action: FEEDBACK_ACTION };
		expect(passes(verdict, "plovent.com")).toBe(true);
		expect(passes({ ...verdict, success: false }, "plovent.com")).toBe(false);
		// A token solved on another host the widget allows, or for another form's action.
		expect(passes(verdict, "plovent-site.example.workers.dev")).toBe(false);
		expect(passes({ ...verdict, action: "sign-up" }, "plovent.com")).toBe(false);
		expect(passes({ success: true }, "plovent.com")).toBe(false);
		expect(passes(null, "plovent.com")).toBe(false);
	});

	it("takes Cloudflare's test keys' answer on localhost, which names no action and example.com", () => {
		const testing = {
			success: true,
			hostname: "example.com",
			metadata: { result_with_testing_key: true },
		};
		expect(passes(testing, "localhost")).toBe(true);
		// A real secret's answer never says it is a test key's, so it gets no such pass.
		expect(passes({ success: true, hostname: "example.com" }, "localhost")).toBe(false);
		expect(passes({ ...testing, success: false }, "localhost")).toBe(false);
	});
});
