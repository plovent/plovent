/**
 * A path's query parameters, read as a body's fields are: each one the path
 * takes, at most once where it is one value, and none it does not.
 */

import { invalid } from "./errors.ts";

/** The query parameters a path takes; any other is refused, as a body's unknown field is. */
export function readParams(url: URL, allowed: readonly string[]): URLSearchParams {
	for (const name of new Set(url.searchParams.keys())) {
		if (!allowed.includes(name)) {
			throw invalid(
				"unknown_field",
				`this path does not take \`${name}\`; it takes ${allowed.map((a) => `\`${a}\``).join(", ")}`,
				name,
			);
		}
	}
	return url.searchParams;
}

export function one(params: URLSearchParams, name: string, max = 400): string | undefined {
	const values = params.getAll(name);
	if (values.length > 1)
		throw invalid("invalid_value", `\`${name}\` is given more than once`, name);
	const value = values[0];
	if (value === undefined) return undefined;
	if (value.length === 0 || value.length > max) {
		throw invalid("invalid_value", `\`${name}\` must be 1 to ${max} characters`, name);
	}
	return value;
}

/** Every term must appear in the name, ignoring case: PostHog's search. */
export function matches(name: string, search: string | undefined): boolean {
	if (!search) return true;
	const lowered = name.toLowerCase();
	return search
		.toLowerCase()
		.split(/\s+/)
		.filter(Boolean)
		.every((term) => lowered.includes(term));
}
