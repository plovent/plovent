// @vitest-environment node
// Every call the app makes of the API is one the auth Worker and edge-self let
// through (`@plovent/api/app-calls`): read from api.ts's own source, so a call
// added there and not to the list fails here, not on a deployment, where it
// reached the API with no token and its 401 sent the person back to sign in.

import { readFileSync } from "node:fs";
import { APP_CALLS, callAt } from "@plovent/api/app-calls";
import { describe, expect, it } from "vitest";

const source = readFileSync(new URL("./api.ts", import.meta.url), "utf8");

/** A stand-in for each value api.ts puts in a path. */
const SAMPLES: Record<string, string> = {
	"encodeURIComponent(issue)": "0190f3c4-5d6e-7f80-9a1b-2c3d4e5f6a7b",
	"encodeURIComponent(key)": "new-checkout",
	id: "12",
	"encodeURIComponent(id)": "tok_0123456789abcdef0123",
	// A landing page (§5.68).
	"encodeURIComponent(page)": "pg_0123456789abcdef01234567",
	'on ? "enable" : "disable"': "enable",
	"encodeURIComponent(person)": "0192f3c4-5d6e-7f80-9a1b-2c3d4e5f6a7b",
	cohort: "12",
	// A campaign link (§5.71).
	"encodeURIComponent(link)": "0192f3a0-0000-7000-8000-000000000001",
	// One of the site's forms (§5.65).
	"encodeURIComponent(form)": "contact",
	// An alert (§5.29).
	"encodeURIComponent(alert)": "0193a0a0-0000-7000-8000-000000000001",
	// A channel for error tracking's notices, by one of its functions (§5.22).
	"encodeURIComponent(channel)": "0193a0a0-0000-7000-8000-000000000002",
	// A Search Console connection (§5.72).
	"encodeURIComponent(connection)": "scc_0192f3a0000070008000000000000001",
	// A Bing Webmaster Tools connection (§5.72).
	"encodeURIComponent(bing)": "bwc_0192f3a0000070008000000000000001",
	// An AI engine's provider (§5.72).
	provider: "anthropic",
	// An AI visibility prompt (§5.72).
	"encodeURIComponent(prompt)": "0192f3a0-0000-7000-8000-000000000002",
};

interface Found {
	method: string;
	path: string;
	at: number;
}

/** Each `call(path, options)` in the source: its path, and its method as `call` sends it. */
function callsIn(text: string): Found[] {
	const found: Found[] = [];
	for (const match of text.matchAll(/(?<![\w.])call(?=[<(])/g)) {
		let i = (match.index ?? 0) + "call".length;
		if (text[i] === "<") {
			for (let depth = 0; i < text.length; i++) {
				if (text[i] === "<") depth++;
				else if (text[i] === ">" && --depth === 0) break;
			}
			i++;
		}
		if (text[i] !== "(") continue;
		i++;
		while (/\s/.test(text[i] ?? "")) i++;
		const quote = text[i];
		if (quote !== '"' && quote !== "`") continue;
		const end = text.indexOf(quote, i + 1);
		const literal = text.slice(i + 1, end);
		const open = text.indexOf("{", end);
		let close = open;
		for (let depth = 0; close < text.length; close++) {
			if (text[close] === "{") depth++;
			else if (text[close] === "}" && --depth === 0) break;
		}
		const options = text.slice(open, close + 1);
		const method =
			/method:\s*"([A-Z]+)"/.exec(options)?.[1] ?? (/\bbody\b/.test(options) ? "POST" : "GET");
		// Its query aside: the first `?` outside a `${…}`.
		let depth = 0;
		let query = literal.length;
		for (let j = 0; j < literal.length; j++) {
			if (literal.startsWith("${", j)) depth++;
			else if (literal[j] === "}" && depth > 0) depth--;
			else if (literal[j] === "?" && depth === 0) {
				query = j;
				break;
			}
		}
		const path = literal.slice(0, query).replace(/\$\{([^}]*)\}/g, (_, value: string) => {
			const sample = SAMPLES[value.trim()];
			if (sample === undefined) throw new Error(`no sample for \${${value}} in ${literal}`);
			return sample;
		});
		found.push({ method, path, at: text.slice(0, match.index).split("\n").length });
	}
	return found;
}

describe("the app's calls", () => {
	const calls = callsIn(source);

	it("are read from api.ts, every one", () => {
		// Fewer would be the reading gone wrong, not the app calling less.
		expect(calls.length).toBeGreaterThanOrEqual(20);
		expect(calls).toContainEqual(expect.objectContaining({ method: "PATCH" }));
		expect(calls).toContainEqual(expect.objectContaining({ method: "DELETE" }));
	});

	it("are each one the auth Worker and edge-self let through", () => {
		const missing = calls
			.filter((call) => !callAt(APP_CALLS, call.method, call.path))
			.map((call) => `${call.method} /v0${call.path} (api.ts:${call.at})`);
		expect(missing).toEqual([]);
	});
});
