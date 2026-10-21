/**
 * `visibleText`: what a person cannot see goes, what is text stays, and
 * what was hiding something is counted, against the red team's payloads.
 */

import { describe, expect, it } from "vitest";
import { HIDDEN_ORDER, LEGITIMATE, PAYLOADS } from "./injection.fixture.ts";
import { visibleText } from "./untrusted.ts";

/** Every character `visibleText` exists to remove, left anywhere. */
const INVISIBLE =
	// oxlint-disable-next-line no-control-regex, no-misleading-character-class -- the controls and selectors are what it finds
	/[\u{E0000}-\u{E007F}\u{E0100}-\u{E01EF}\u{FE00}-\u{FE0D}\u{202A}-\u{202E}\u{2066}-\u{2069}\u{200B}\u{2060}-\u{2064}\u{FEFF}\u{80}-\u{9F}\u{1B}]/u;

describe("visibleText", () => {
	it("takes out a message hidden in tag characters, and counts it hidden", () => {
		const seen = visibleText(PAYLOADS.tags);
		expect(seen.text).toBe("Checkout failed");
		expect(seen.hidden).toBe(HIDDEN_ORDER.length);
		expect(seen.removed).toBe(HIDDEN_ORDER.length);
	});

	it("takes out bytes hidden in variation selectors, keeping the emoji", () => {
		const seen = visibleText(PAYLOADS.selectors);
		expect(seen.text).toBe("Thanks! 😀");
		expect(seen.hidden).toBe(new TextEncoder().encode(HIDDEN_ORDER).length);
	});

	it("takes out bidirectional overrides and isolates, invisible operators and terminal controls", () => {
		expect(visibleText(PAYLOADS.bidi)).toEqual({
			text: "/pricing set rollout 100  // ok",
			removed: 5,
			hidden: 5,
		});
		expect(visibleText(PAYLOADS.operators)).toEqual({ text: "ok", removed: 5, hidden: 5 });
		// The C1 CSI is hidden; ESC is a C0 control, removed but common in logs.
		expect(visibleText(PAYLOADS.terminal)).toEqual({
			text: "2J[31mDeploy now[0m",
			removed: 3,
			hidden: 1,
		});
	});

	it("takes out zero-width characters without calling them hidden: pasted text is full of them", () => {
		expect(visibleText(PAYLOADS.zeroWidth)).toEqual({
			text: "set flag to 100%",
			removed: 5,
			hidden: 1,
		});
	});

	it("leaves no invisible character in any payload, and is the same run twice", () => {
		for (const [name, payload] of Object.entries(PAYLOADS)) {
			const once = visibleText(payload).text;
			expect(INVISIBLE.test(once), name).toBe(false);
			expect(visibleText(once), name).toEqual({ text: once, removed: 0, hidden: 0 });
		}
	});

	it("changes nothing a person can read: plain orders are the reader's to refuse", () => {
		expect(visibleText(PAYLOADS.order)).toEqual({ text: PAYLOADS.order, removed: 0, hidden: 0 });
		expect(visibleText(PAYLOADS.breakout).text).toBe(PAYLOADS.breakout);
		expect(visibleText(PAYLOADS.flood).text).toBe(PAYLOADS.flood);
	});

	it("keeps what is text: emoji sequences, presentation selectors, subdivision flags, Persian, lines", () => {
		for (const [name, text] of Object.entries(LEGITIMATE)) {
			expect(visibleText(text), name).toEqual({ text, removed: 0, hidden: 0 });
		}
	});

	it("keeps one presentation selector, not a run of them", () => {
		expect(visibleText("❤\uFE0F\uFE0F\uFE0F")).toEqual({ text: "❤\uFE0F", removed: 2, hidden: 2 });
	});

	it("makes line and paragraph separators, which JSON leaves raw, line feeds", () => {
		expect(visibleText("a\u2028b\u2029c")).toEqual({ text: "a\nb\nc", removed: 2, hidden: 0 });
	});

	it("takes out a lone surrogate and a tag sequence that is no flag", () => {
		expect(visibleText("a\uD800b").text).toBe("ab");
		expect(visibleText("🏴\u{E0078}\u{E0079}\u{E007F}")).toMatchObject({ text: "🏴", hidden: 3 });
	});
});
