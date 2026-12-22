/** A form as typed: its address, what is wrong with it, what is sent and the HTML to paste. */

import { describe, expect, it } from "vitest";

import { type Draft, EMPTY, fieldsOf, idOf, inputOf, markupOf, problemsOf } from "./form.ts";

const draft = (over: Partial<Draft>): Draft => ({ ...EMPTY, name: "Contact", ...over });

describe("a form's address", () => {
	it("follows its name until one is typed", () => {
		expect(idOf(draft({ name: "  Contact us! " }))).toBe("contact-us");
		expect(idOf(draft({ name: "Café réservé" }))).toBe("cafe-reserve");
		expect(idOf(draft({ id: "sales" }))).toBe("sales");
	});

	it("is one the API takes, and no other form's", () => {
		expect(problemsOf(draft({}), [])).toEqual({});
		expect(problemsOf(draft({ id: "Sales team" }), []).id).toContain("Lower-case");
		expect(problemsOf(draft({ name: "Export" }), []).id).toContain("Plovent");
		expect(problemsOf(draft({}), ["contact"]).id).toContain("Another form");
		expect(problemsOf(draft({ name: "联系" }), []).id).toContain("Type one");
	});
});

describe("what is typed", () => {
	it("is sent as the API takes it, blanks as none", () => {
		expect(fieldsOf(draft({ fields: "name, email\nname,, plan" }))).toEqual([
			"name",
			"email",
			"plan",
		]);
		expect(inputOf(draft({ fields: " ", redirect: " " }))).toMatchObject({
			name: "Contact",
			fields: null,
			redirect: null,
			retention_days: 90,
		});
	});

	it("is said wrong beside its field", () => {
		expect(problemsOf(draft({ redirect: "//evil.example" }), []).redirect).toBeDefined();
		expect(problemsOf(draft({ redirect: "/thanks" }), []).redirect).toBeUndefined();
		expect(problemsOf(draft({ days: "0" }), []).days).toBeDefined();
		expect(problemsOf(draft({ days: "" }), []).days).toBeDefined();
		expect(problemsOf(draft({ fields: "_next" }), []).fields).toBeDefined();
	});
});

describe("the HTML to paste", () => {
	it("posts to the form, with each field, the honeypot and nothing a name could break out of", () => {
		const html = markupOf({ action: "/_p/f/contact", fields: ["first_name", "email", 'a"><b>'] });
		expect(html).toContain('<form method="post" action="/_p/f/contact">');
		expect(html).toContain('<label>First name <input name="first_name"></label>');
		expect(html).toContain('name="email" type="email"');
		expect(html).toContain('name="_gotcha"');
		expect(html).toContain('name="a&quot;&gt;&lt;b&gt;"');
		expect(html).not.toContain("<b>");
	});
});
