/**
 * Element filters over chains, each with whether PostHog's expression holds
 * over it (`property_to_expr`'s `element` branch at `6e7cc9f`): the SQL's
 * test, in both engines (`elements.test.ts`), and flags' over one event
 * (`match.test.ts` in `@plovent/flags`).
 */

import type { PropertyFilter } from "./filters.ts";
import { readPropertyFilter } from "./property.ts";

const element = (key: string, operator: string, value?: unknown) =>
	readPropertyFilter(
		{ type: "element", key, operator, ...(value === undefined ? {} : { value: value as string }) },
		"filters[0]",
		{ now: Date.parse("2026-10-02T00:00:00Z"), weekStart: "sunday" },
	);

/**
 * Each a chain, a filter, and whether PostHog's expression holds over it:
 * `elements_chain =~ …` for a selector or tag, `elements_chain_href` compared
 * for an href, `arrayExists(text -> …, elements_chain_texts)` for a text.
 */
export const ELEMENT_CASES: Array<[string | null, PropertyFilter, boolean]> = [
	// test_property_to_expr_element: selector_to_expr, and not().
	['div:nth-child="1"nth-of-type="1";body', element("selector", "exact", "div"), true],
	['span:nth-child="1";body', element("selector", "exact", "div"), false],
	['div:nth-child="1";body', element("selector", "is_not", "div"), false],
	['span:nth-child="1";body', element("selector", "is_not", "div"), true],
	[null, element("selector", "is_not", "div"), true],
	// A list: any of them found; for is_not, none.
	['a.b:attr_id="x";body', element("selector", "exact", ["#y", ".b"]), true],
	['a.b:attr_id="x";body', element("selector", "is_not", ["#y", ".b"]), false],
	['a.b:attr_id="x";body', element("selector", "is_not", ["#y", ".c"]), true],
	// tag_name_to_expr.
	['button:text="Go";div', element("tag_name", "exact", "div"), true],
	['button:text="Go";divider', element("tag_name", "exact", "div"), false],
	['button:text="Go";divider', element("tag_name", "is_not", "div"), true],
	// elements_chain_href: the first, or '', compared as text.
	['a:href="/pricing";a:href="/about"', element("href", "exact", "/pricing"), true],
	['a:href="/about";a:href="/pricing"', element("href", "exact", "/pricing"), false],
	['a:href="/Pricing"', element("href", "icontains", "PRIC"), true],
	['a:href="/pricing"', element("href", "is_not", "/about"), true],
	["button", element("href", "is_not", "/about"), true],
	["button", element("href", "exact", ""), true],
	// `elements_chain_href != NULL`: a String, never null.
	["button", element("href", "is_set"), true],
	["button", element("href", "is_not_set"), false],
	['a:href="/docs/x"', element("href", "regex", "^/docs/"), true],
	// Each element's text: any holds.
	['button:text="Sign up";div', element("text", "exact", "Sign up"), true],
	['button:text="Sign up now";div', element("text", "exact", "Sign up"), false],
	['span:text="x";button:text="Sign up"', element("$el_text", "regex", "^Sign"), true],
	['button:text="text-textX"', element("text", "regex", "text-text."), true],
	['button:text="SIGN UP"', element("text", "icontains", "sign"), true],
	['button:text="Sign up"', element("text", "starts_with", "SIGN"), true],
	['button:text="Sign up"', element("text", "ends_with", "UP"), true],
	['button:text="Sign up"', element("text", "ends_with", "sign"), false],
	['a:text="A";b:text="C"', element("text", "exact", ["B", "C"]), true],
	// A text holding `"` is in no chain.
	['a:text="a"', element("text", "exact", 'a"b'), false],
	['button:text=""', element("text", "exact", ""), true],
	// A negative operator: any text that is not so; none at all, false.
	['button:text="Sign up";span:text="x"', element("text", "is_not", "Sign up"), true],
	['button:text="Sign up"', element("text", "is_not", "Sign up"), false],
	["button;div", element("text", "is_not", "Sign up"), false],
	[null, element("text", "is_not", "Sign up"), false],
	['button:text="Sign up"', element("text", "not_icontains", "SIGN"), false],
	['button:text="Sign up";a:text="Log in"', element("text", "not_icontains", "sign"), true],
	['a:text="Sign up";b:text="Save"', element("text", "not_regex", "^S"), false],
	['a:text="Sign up";b:text="Cancel"', element("text", "not_regex", "^S"), true],
	['a:text="Sign up";b:text="Save"', element("text", "not_starts_with", "s"), false],
	['a:text="";b:text="Save"', element("text", "not_regex", "^S"), true],
	['a:text="";b:text="Save"', element("text", "not_regex", "^$"), true],
	['a:text=""', element("text", "not_regex", "^$"), false],
	// A list, negative: each value's own `arrayExists`, all of them.
	['a:text="A"', element("text", "is_not", ["A", "B"]), false],
	['a:text="A";b:text="B"', element("text", "is_not", ["A", "B"]), true],
	// A text's own line break: not a text's end, and `.` takes it.
	['a:text="line1\nline2"', element("text", "not_regex", "^line2"), true],
	['a:text="line1\nline2"', element("text", "regex", "line1.line2"), true],
	['a:text="line1\nline2"', element("text", "regex", "^line2"), false],
	// `elements_chain_texts != NULL`, of any.
	['a:text="x"', element("text", "is_set"), true],
	["a;div", element("text", "is_set"), false],
	['a:text="x"', element("text", "is_not_set"), false],
];
