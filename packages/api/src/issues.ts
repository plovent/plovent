/**
 * What was wrong with a request, as one error a person or an agent can act
 * on: the field (`attr`, a path like `series[0].math`) and what it must be.
 *
 * Valibot reports every problem it finds; this picks one, as PostHog does. A
 * field the contract does not name is picked first, because it is usually
 * the cause of the rest: `serie` for `series` is also a missing `series`.
 */

import type * as v from "valibot";
import { ApiError, invalid } from "./errors.ts";

type Issue = v.BaseIssue<unknown>;

/** The error for a request that failed its schema. `what` names it: "a trend". */
export function problemOf(issues: readonly Issue[], what: string): ApiError {
	const issue = meant(issues.find((i) => i.expected === "never") ?? (issues[0] as Issue));
	const attr = attrOf(issue);
	const { code, detail } = describe(issue, attr, what);
	return invalid(code, detail, attr === "" ? undefined : attr);
}

/**
 * Where a list takes a filter or a group of them, the problem with what the
 * item is plainly meant as — a filter, by its `type`; a group, by its `any`
 * or `all` — rather than that it is neither: a group filter's missing
 * `group_type_index` is said of that field. Valibot puts each option's
 * issues under the union's, their paths from the union's input, and a
 * union option's (the groups') under an issue of its own.
 */
function meant(issue: Issue, prefix: readonly unknown[] = []): Issue {
	const path = [...prefix, ...(issue.path ?? [])] as Issue["path"];
	const input = issue.input;
	const here = { ...issue, path } as Issue;
	if (issue.type !== "union" || !issue.issues) return here;
	if (typeof input !== "object" || input === null || Array.isArray(input)) return here;
	const record = input as Record<string, unknown>;
	const nested = (sub: Issue) => sub.type === "union" && (sub.path ?? []).length === 0;
	let options: Issue[];
	if (typeof record.type === "string") {
		options = issue.issues.filter((sub) => !nested(sub));
	} else {
		const key = "any" in record ? "any" : "all" in record ? "all" : null;
		if (key === null) return here;
		options = issue.issues
			.flatMap((sub) => (nested(sub) ? (sub.issues ?? []) : [sub]))
			.filter(
				(sub) =>
					(sub.path?.[0] as { key?: unknown } | undefined)?.key === key && sub.expected !== "never",
			);
	}
	const chosen = options.find((sub) => sub.expected === "never") ?? options[0];
	return chosen ? meant(chosen, path ?? []) : here;
}

/** `series[0].math`, from Valibot's path. */
export function attrOf(issue: Issue): string {
	let attr = "";
	for (const item of issue.path ?? []) {
		const key = (item as { key?: unknown }).key;
		if (typeof key === "number") attr += `[${key}]`;
		else if (typeof key === "string") attr += attr === "" ? key : `.${key}`;
	}
	return attr;
}

function describe(issue: Issue, attr: string, what: string): { code: string; detail: string } {
	const at = attr === "" ? "the body" : `\`${attr}\``;
	if (issue.expected === "never") {
		const cut = Math.max(attr.lastIndexOf("."), attr.lastIndexOf("["));
		const key = cut < 0 ? attr : attr.slice(cut + 1).replace(/\]$/, "");
		const owner = cut < 0 ? what : `\`${attr.slice(0, cut)}\``;
		return { code: "unknown_field", detail: `${owner} does not take \`${key}\`` };
	}
	if (issue.received === "undefined") return { code: "missing_field", detail: `${at} is required` };
	return { code: "invalid_value", detail: `${at} ${mustBe(issue, attr)}` };
}

function mustBe(issue: Issue, attr: string): string {
	const bound = Number(/\d+/.exec(issue.expected ?? "")?.[0]);
	const things = Array.isArray(issue.input) ? "items" : "characters";
	switch (issue.type) {
		case "picklist":
		case "variant":
		case "literal":
			return `must be ${oneOf(issue.expected)}`;
		case "string":
			return "must be a string";
		case "number":
			return "must be a number";
		case "integer":
			return "must be a whole number";
		case "boolean":
			return "must be true or false";
		case "array":
			return "must be a list";
		case "object":
		case "strict_object":
			return "must be an object";
		case "nullable":
		case "null":
			return "must be null or a value";
		case "min_length":
			return `must have at least ${bound} ${things}`;
		case "max_length":
			return `must have at most ${bound} ${things}`;
		case "min_value":
			return `must be at least ${bound}`;
		case "max_value":
			return `must be at most ${bound}`;
		case "union":
			return unionOf(attr);
		default:
			return `is not valid: ${issue.message}`;
	}
}

/** What a union at this place in a question may be. */
function unionOf(attr: string): string {
	if (/(^|\.)filters(\[\d+\])?(\.(any|all)(\[\d+\])?)*$/.test(attr)) {
		return 'must be a filter, `{"type", "key", "operator", "value"}`, or a group, `{"any": [...]}` or `{"all": [...]}`';
	}
	if (/\.(from|to)$|expires_at$/.test(attr)) return "must be a string or epoch milliseconds";
	if (attr.endsWith(".value")) return "must be a string, number or boolean, or a list of them";
	return "has the wrong type";
}

/** `"a" | "b"` as `"a" or "b"`, and a long list as its first few. */
function oneOf(expected: string | null): string {
	const values = [...(expected ?? "").matchAll(/"([^"]*)"/g)].map((m) => `\`${m[1]}\``);
	if (values.length === 0) return `one of ${expected ?? "the allowed values"}`;
	if (values.length === 1) return values[0] as string;
	return `one of ${values.slice(0, -1).join(", ")} or ${values.at(-1)}`;
}

export { ApiError };
