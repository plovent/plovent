/**
 * A change's link (API.md §5.45): what a write says it was made from, its
 * pull request or commit. Read from a write's body and from its links header
 * alike, so either says the same.
 */

import { MAX_LINK } from "@plovent/flags";

/** The longest a commit, branch or repository named in a change's link may be. */
const MAX_REF = 256;

/**
 * A change's link as kept (§5.45): a pull request's or a commit's URL, which
 * must be an http(s) URL; a commit as its writer names it, its SHA or a ref;
 * or a commit not pushed anywhere yet, `{ commit, branch, repo }`, kept as
 * `git:<commit>?branch=…&repo=…`. Else why not.
 */
export function changeLink(value: unknown): string | { problem: string } {
	if (typeof value === "string") {
		const text = value.trim();
		if (text === "") return { problem: "`links.change` is empty: name a URL or a commit" };
		if (text.length > MAX_LINK)
			return { problem: `\`links.change\` is over ${MAX_LINK} characters` };
		// A URL is a URL: one written as one and not one, or not the web's, is refused.
		if (/^[a-z][a-z0-9+.-]*:\/\//i.test(text)) {
			let url: URL;
			try {
				url = new URL(text);
			} catch {
				return { problem: `\`links.change\` is not a URL: ${text.slice(0, 100)}` };
			}
			if (url.protocol !== "https:" && url.protocol !== "http:") {
				return { problem: "`links.change` is an http(s) URL, or a commit" };
			}
		}
		return text;
	}
	if (typeof value === "object" && value !== null && !Array.isArray(value)) {
		const given = value as Record<string, unknown>;
		const unknown = Object.keys(given).filter((key) => !["commit", "branch", "repo"].includes(key));
		if (unknown.length > 0) {
			return {
				problem: `\`links.change\` takes \`commit\`, \`branch\` and \`repo\`, not \`${unknown[0]}\``,
			};
		}
		const field = (name: string) => {
			const one = given[name];
			return typeof one === "string" && one.trim() !== "" && one.length <= MAX_REF
				? one.trim()
				: null;
		};
		const commit = field("commit");
		if (commit === null)
			return { problem: "`links.change.commit` names the commit: its SHA or a ref" };
		const query = new URLSearchParams();
		for (const name of ["branch", "repo"] as const) {
			if (given[name] === undefined || given[name] === null) continue;
			const one = field(name);
			if (one === null)
				return { problem: `\`links.change.${name}\` is a name, at most ${MAX_REF} characters` };
			query.set(name, one);
		}
		const rest = query.toString();
		return `git:${encodeURIComponent(commit)}${rest ? `?${rest}` : ""}`;
	}
	return { problem: "`links.change` is a URL, a commit, or `{ commit, branch, repo }`" };
}
