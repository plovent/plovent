/** A form as built: its address, its blocks, what is wrong with it, what is sent and the HTML to paste. */

import { describe, expect, it } from "vitest";

import {
	type Block,
	blockOf,
	type BlockType,
	type Draft,
	draftOf,
	EMPTY,
	idOf,
	inputOf,
	inTheWay,
	layoutOf,
	markupOf,
	namesOf,
	nextKey,
	problemsOf,
	putIn,
	TYPES,
} from "./form.ts";

const draft = (over: Partial<Draft>): Draft => ({ ...EMPTY, name: "Contact", ...over });

describe("a form's address", () => {
	it("follows its name until one is typed", () => {
		expect(idOf(draft({ name: "  Contact us! " }))).toBe("contact-us");
		expect(idOf(draft({ name: "Café réservé" }))).toBe("cafe-reserve");
		expect(idOf(draft({ id: "sales" }))).toBe("sales");
	});

	it("is one the API takes, and no other form's", () => {
		expect(problemsOf(draft({}), [])).toEqual({ blocks: new Map() });
		expect(problemsOf(draft({ id: "Sales team" }), []).id).toContain("Lower-case");
		expect(problemsOf(draft({ name: "Export" }), []).id).toContain("Plovent");
		expect(problemsOf(draft({}), ["contact"]).id).toContain("Another form");
		expect(problemsOf(draft({ name: "联系" }), []).id).toContain("Type one");
	});
});

const block = (key: number, type: BlockType, over: Partial<Block> = {}): Block => ({
	...blockOf(key, type),
	...over,
});
const keys = (blocks: readonly Block[]) => blocks.map((one) => one.key);

describe("its blocks", () => {
	const blocks = [block(1, "text"), block(2, "email"), block(3, "date")];

	it("are put in at the gap they land in", () => {
		expect(keys(putIn(blocks, block(nextKey(blocks), "url"), 1))).toEqual([1, 4, 2, 3]);
	});

	it("are kept as their labels say, each once, until a name is typed", () => {
		expect(
			namesOf([
				block(1, "text", { label: "First name" }),
				block(2, "heading"),
				block(3, "text", { label: "First name" }),
				block(4, "text", { label: "Other", name: "first_name_2" }),
				block(5, "text", { label: "联系" }),
			]),
		).toEqual(["first_name", null, "first_name_3", "first_name_2", "text"]);
	});

	it("are said wrong, one by one", () => {
		const wrong = (one: Block, ...more: Block[]) =>
			problemsOf(draft({ blocks: [one, ...more] }), []).blocks.get(one.key)?.at;
		expect(wrong(block(1, "text", { label: " " }))).toBe("label");
		expect(wrong(block(1, "text", { name: "_next" }))).toBe("name");
		expect(wrong(block(1, "text", { name: "a" }), block(2, "text", { name: "a" }))).toBe("name");
		expect(wrong(block(1, "radio", { choices: " \n" }))).toBe("choices");
		expect(wrong(block(1, "radio", { choices: "a\na" }))).toBe("choices");
		expect(wrong(block(1, "radio"))).toBeUndefined();
		expect(problemsOf(draft({ blocks: [block(1, "heading")] }), []).form).toBeDefined();
	});
});

describe("what is sent", () => {
	it("is the layout and the fields it asks for, blanks as none", () => {
		expect(
			inputOf(
				draft({
					blocks: [
						block(1, "heading", { label: "Hi" }),
						block(2, "checkboxes", { label: "Topics", required: true, choices: "a\n\n b " }),
					],
					button: " ",
					extras: ["source"],
					redirect: " ",
				}),
			),
		).toMatchObject({
			fields: ["topics", "source"],
			redirect: null,
			retention_days: 90,
			layout: {
				button: "Send",
				blocks: [
					{ type: "heading", text: "Hi" },
					{ type: "checkboxes", name: "topics", required: false, options: ["a", "b"] },
				],
			},
		});
	});

	it("leaves a form as it was when nothing is changed", () => {
		const form = {
			id: "contact",
			name: "Contact",
			enabled: true,
			action: "/_p/f/contact",
			turnstile: "auto",
			agents: "signed",
			retention_days: 90,
			redirect: null,
		} as const;
		// One whose page is written by hand, taking any field.
		expect(inputOf(draftOf({ ...form, fields: null, layout: null }))).toMatchObject({
			fields: null,
			layout: null,
		});
		const { layout } = inputOf(EMPTY);
		const fields = ["name", "email", "message", "source"];
		expect(inputOf(draftOf({ ...form, fields, layout }))).toMatchObject({ fields, layout });
		// One made before layouts: its fields are its questions.
		expect(inputOf(draftOf({ ...form, fields: ["plan"], layout: null })).fields).toEqual(["plan"]);
	});

	it("is said wrong beside its setting, and beside the button", () => {
		expect(problemsOf(draft({ redirect: "//evil.example" }), []).redirect).toBeDefined();
		expect(problemsOf(draft({ redirect: "/thanks" }), []).redirect).toBeUndefined();
		expect(problemsOf(draft({ days: "0" }), []).days).toBeDefined();
		expect(problemsOf(draft({ days: "" }), []).days).toBeDefined();
		const late = draft({ days: "" });
		expect(inTheWay(late, problemsOf(late, []))).toContain("Keep submissions for");
		expect(inTheWay(draft({}), problemsOf(draft({}), []))).toBeNull();
	});
});

describe("the HTML to paste", () => {
	it("places the widget inside the form with its public key and loads Turnstile", () => {
		const html = markupOf(
			{ action: "/_p/f/signup", fields: ["email"], layout: null },
			"public_test-key",
		);
		const page = new DOMParser().parseFromString(html, "text/html");
		expect(page.querySelector("form .cf-turnstile")?.getAttribute("data-sitekey")).toBe(
			"public_test-key",
		);
		expect(page.querySelector("script")?.src).toBe(
			"https://challenges.cloudflare.com/turnstile/v0/api.js",
		);
	});
	it("posts to the form, with each field, the honeypot and nothing a name could break out of", () => {
		const html = markupOf({
			action: "/_p/f/contact",
			fields: ["first_name", "email", 'a"><b>'],
			layout: null,
		});
		expect(html).toContain('<form method="post" action="/_p/f/contact">');
		expect(html).toContain('<label>First name <input name="first_name"></label>');
		expect(html).toContain('name="email" type="email"');
		expect(html).toContain('name="_gotcha"');
		expect(html).toContain('name="a&quot;&gt;&lt;b&gt;"');
		expect(html).not.toContain("<b>");
	});

	it("draws every kind of block, with nothing typed breaking out", () => {
		const evil = '"><script>';
		const page = new DOMParser().parseFromString(
			markupOf({
				action: "/_p/f/contact",
				fields: null,
				layout: layoutOf({
					blocks: TYPES.map((type, at) =>
						block(at + 1, type, {
							label: `${type}${evil}`,
							help: evil,
							placeholder: evil,
							choices: `a\n${evil}`,
							required: true,
						}),
					),
					button: evil,
				}),
			}),
			"text/html",
		);
		expect(page.querySelector("script")).toBeNull();
		expect(page.querySelectorAll("form > :is(label, fieldset, h2, p)")).toHaveLength(TYPES.length);
		expect(page.querySelectorAll('input[type="radio"][required]')).toHaveLength(2);
		expect(page.querySelectorAll('fieldset input[type="checkbox"][required]')).toHaveLength(0);
		expect(page.querySelector("select")?.options).toHaveLength(3);
		expect(page.querySelector("form button")?.textContent).toBe(evil);
	});
});
