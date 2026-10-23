// @vitest-environment jsdom

/*
 * A page marked sensitive, or not to capture, as a whole, on its `<html>` or
 * `<body>`: Plovent's own reading, which posthog-js's checks stop below. A
 * sensitive page keeps each click with nothing of what was clicked; a page
 * not to capture keeps none.
 */

import { autocapturePropertiesForElement } from "../../src/dom/elements.ts";

const click = () => new MouseEvent("click", { bubbles: true });
const propertiesOf = (target: Element) =>
	autocapturePropertiesForElement(target, {
		e: click(),
		maskAllElementAttributes: false,
		maskAllText: false,
		elementsChainAsString: true,
		disableCaptureUrlHashes: false,
	});

describe("a page marked as a whole", () => {
	beforeEach(() => {
		document.body.innerHTML = [
			'<div class="card"><button class="pay" aria-label="Pay alice@example.com" data-plovent-capture-attribute-plan="pro">Pay alice</button>',
			'<a class="profile" href="https://elsewhere.example/alice">alice</a></div>',
		].join("");
	});
	afterEach(() => {
		document.body.innerHTML = "";
		for (const root of [document.documentElement, document.body]) root.removeAttribute("class");
	});

	it("keeps what was clicked on a page not marked", () => {
		const { props, explicitNoCapture } = propertiesOf(document.querySelector("button")!);
		expect(explicitNoCapture).toBeFalsy();
		expect(props.$el_text).toBe("Pay alice");
		expect(props.plan).toBe("pro");
		expect(String(props.$elements_chain)).toContain("pay");
	});

	describe.each([
		["html", "plovent-sensitive"],
		["html", "ph-sensitive"],
		["body", "plovent-sensitive"],
		["body", "ph-sensitive"],
	])("<%s class=%s>", (tag, mark) => {
		beforeEach(() => document.querySelector(tag)!.classList.add(mark));

		it("keeps the click, with no text, attributes or added properties", () => {
			const { props, explicitNoCapture } = propertiesOf(document.querySelector("button")!);
			expect(explicitNoCapture).toBeFalsy();
			expect(props.$event_type).toBe("click");
			expect(props.$el_text).toBeUndefined();
			expect(props.plan).toBeUndefined();
			const chain = String(props.$elements_chain);
			expect(chain).toMatch(/^button/);
			for (const kept of ["Pay alice", "alice@example.com", "pay", "card", "plan"]) {
				expect(chain).not.toContain(kept);
			}
		});

		it("keeps no link a click followed", () => {
			const { props } = propertiesOf(document.querySelector("a")!);
			expect(props.$el_text).toBeUndefined();
			expect(props.$external_click_url).toBeUndefined();
			expect(String(props.$elements_chain)).not.toContain("elsewhere.example");
		});
	});

	it.each([
		["html", "plovent-no-capture"],
		["html", "ph-no-capture"],
		["body", "plovent-no-capture"],
	])("captures nothing on <%s class=%s>", (tag, mark) => {
		document.querySelector(tag)!.classList.add(mark);
		const { props, explicitNoCapture } = propertiesOf(document.querySelector("button")!);
		expect(explicitNoCapture).toBe(true);
		expect(props).toEqual({});
	});
});
