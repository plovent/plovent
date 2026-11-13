/**
 * Basin SQL is asked nothing that holds a NUL (API.md §3.6).
 *
 * U+0000 in what a request sends — an event's name, a filter's value, a
 * property's key — would go on into the SQL its question becomes, as a
 * character of a literal. `POST /v0/sql`'s query and its variables always
 * refused one (`@plovent/sql`); nothing else did. So it is refused in two
 * places, each once, whatever the route:
 *
 * - **Where a body is read**, by `refuseNul`, which `noteBody` calls: every
 *   reader of a JSON body hands it there as it parses it (`apicalls.ts`),
 *   the `/v0` routes, PostHog's paths and an MCP tool's call alike, which
 *   all are requests to this API. The answer is a malformed body's: 400
 *   `validation_error`, `invalid_value`, and as `attr` where it was.
 * - **Where Basin SQL is asked**, by `nulFreeEngine`, which every question
 *   asks through (`answering` in `api.ts`): SQL that holds one is not sent.
 *   What a body's check cannot see comes this far: a parameter of the URL,
 *   a path's id, a value a cursor carries, a question kept before bodies
 *   were refused one. 400 `invalid_value`, with no `attr`: the SQL does not
 *   say which field its NUL came by.
 *
 * Not by a pattern on each field of the contract: those would be fifty-odd
 * in the schema, and as many again in the MCP tools' own, which are made of
 * it. And not in the URL of every request: a list of the library's, an
 * insight's or a hog function's, takes a `search` holding one and answers
 * it, as PostHog's does (`test_list_filter_by_search_nul_bytes_do_not_500`),
 * since it asks its own object, never Basin SQL.
 */

import type { QueryEngine, QueryPlan } from "@plovent/query";
import { invalid } from "./errors.ts";

const NUL = "\u0000";

/** A field's place in what holds it, as `attr` writes one: `.name`, or `["a name"]` where it is no plain name. */
const fieldOf = (key: string): string =>
	/^[A-Za-z_$][A-Za-z0-9_$]*$/.test(key) ? `.${key}` : `[${JSON.stringify(key)}]`;

/**
 * Where a JSON value holds a NUL: the path to the first string that does,
 * `.filters[0].value`, or to what holds a field so named (`name`). Null
 * where nothing does. Walked without recursion: a body may nest as deep as
 * its bytes allow.
 */
export function nulIn(value: unknown): { at: string; name: boolean } | null {
	const pending: Array<{ value: unknown; at: string }> = [{ value, at: "" }];
	for (let next = pending.pop(); next !== undefined; next = pending.pop()) {
		const { value: node, at } = next;
		if (typeof node === "string") {
			if (node.includes(NUL)) return { at, name: false };
			continue;
		}
		if (node === null || typeof node !== "object") continue;
		if (Array.isArray(node)) {
			// Pushed last first, so the first is read first.
			for (let i = node.length - 1; i >= 0; i--)
				pending.push({ value: node[i], at: `${at}[${i}]` });
			continue;
		}
		const fields = Object.entries(node);
		for (const [key] of fields) if (key.includes(NUL)) return { at, name: true };
		for (let i = fields.length - 1; i >= 0; i--) {
			const [key, child] = fields[i] as [string, unknown];
			pending.push({ value: child, at: `${at}${fieldOf(key)}` });
		}
	}
	return null;
}

/** A path under `root`, as `attr` says it: `filters[0].value`, `variables.e`. */
const attrOf = (root: string, at: string): string =>
	root === "" ? at.replace(/^\./, "") : `${root}${at}`;

/**
 * Refuses what was sent where any string in it, a value or a field's name,
 * holds a NUL: 400 `invalid_value`, `attr` where it was. `root` is what
 * holds it where that is a field of its own, as a GET's parameter is.
 */
export function refuseNul(sent: unknown, root = ""): void {
	const found = nulIn(sent);
	if (found === null) return;
	const at = attrOf(root, found.at);
	const where = at === "" ? "the body" : `\`${at}\``;
	throw invalid(
		"invalid_value",
		found.name
			? `a field's name in ${where} holds a NUL character (U+0000), which nothing sent here may hold`
			: `${where} holds a NUL character (U+0000), which nothing sent here may hold`,
		at === "" ? undefined : at,
	);
}

/** Refuses a plan whose SQL holds a NUL: what the request's own check could not see of it. */
function refusePlan(plan: QueryPlan): void {
	if (!plan.sql.includes(NUL)) return;
	throw invalid(
		"invalid_value",
		"a name or a value this question reads by holds a NUL character (U+0000), in the request's URL or in what it names: Basin SQL is asked nothing that holds one",
	);
}

/**
 * `engine`, asked nothing whose SQL holds a NUL: the one door a question's
 * SQL leaves by, so that none goes past it by a route its body's check does
 * not read. Refused before the engine is asked, and so before anything is
 * read or kept.
 */
export function nulFreeEngine(engine: QueryEngine): QueryEngine {
	const { stream, streamText } = engine;
	return {
		run: async (plan) => {
			refusePlan(plan);
			return engine.run(plan);
		},
		...(stream
			? {
					stream: async (plan: QueryPlan) => {
						refusePlan(plan);
						return stream.call(engine, plan);
					},
				}
			: {}),
		...(streamText
			? {
					streamText: async (plan: QueryPlan) => {
						refusePlan(plan);
						return streamText.call(engine, plan);
					},
				}
			: {}),
	};
}
