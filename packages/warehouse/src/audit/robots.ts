/**
 * A site's `robots.txt` (RFC 9309), read for the agent readiness check
 * (API.md §5.49) and the daily site audit (§5.72): its groups, `Sitemap`
 * and `Content-Signal` lines, and whether it lets a crawler fetch a path,
 * as Google reads one (the group naming the crawler, else `*`; the longest
 * rule matching wins, `Allow` on a tie; `*` and a final `$` as patterns).
 */

export interface Robots {
	groups: Array<{ agents: string[]; allow: string[]; disallow: string[] }>;
	sitemaps: string[];
	/** Each `Content-Signal` line's value. */
	signals: string[];
}

/** A `robots.txt` read as RFC 9309 groups it, with the `Sitemap` and `Content-Signal` lines beside. */
export function parseRobots(text: string): Robots {
	const robots: Robots = { groups: [], sitemaps: [], signals: [] };
	let current: Robots["groups"][number] | null = null;
	let agentsOpen = false;
	for (const raw of text.split(/\r?\n/u).slice(0, 5000)) {
		const line = raw.replace(/#.*$/u, "").trim();
		const at = line.indexOf(":");
		if (at <= 0) continue;
		const key = line.slice(0, at).trim().toLowerCase();
		const value = line.slice(at + 1).trim();
		if (key === "user-agent") {
			if (!current || !agentsOpen) {
				current = { agents: [], allow: [], disallow: [] };
				robots.groups.push(current);
			}
			current.agents.push(value.toLowerCase());
			agentsOpen = true;
			continue;
		}
		if (key === "sitemap") {
			if (value) robots.sitemaps.push(value);
			continue;
		}
		if (key === "content-signal") {
			if (value) robots.signals.push(value);
			agentsOpen = false;
			continue;
		}
		agentsOpen = false;
		if (!current) continue;
		if (key === "allow") current.allow.push(value);
		else if (key === "disallow") current.disallow.push(value);
	}
	return robots;
}

/** The rules of the groups naming `token` (lower case), merged; else of the `*` groups; none where neither. */
function rulesFor(robots: Robots, token: string): { allow: string[]; disallow: string[] } {
	const named = robots.groups.filter((group) => group.agents.includes(token));
	const groups = named.length > 0 ? named : robots.groups.filter((g) => g.agents.includes("*"));
	return {
		allow: groups.flatMap((group) => group.allow),
		disallow: groups.flatMap((group) => group.disallow),
	};
}

/** A rule as a regular expression over a path and query: `*` any run, a final `$` the end. */
function patternOf(rule: string): RegExp {
	const anchored = rule.endsWith("$");
	const body = (anchored ? rule.slice(0, -1) : rule)
		.split("*")
		.map((part) => part.replace(/[.+?^${}()|[\]\\]/gu, "\\$&"))
		.join(".*");
	return new RegExp(`^${body}${anchored ? "$" : ""}`, "u");
}

/** A path as a rule matches it: percent-encoding of unreserved characters undone, as Google compares. */
function comparable(text: string): string {
	try {
		return decodeURI(text);
	} catch {
		return text;
	}
}

/**
 * Whether `robots` lets the crawler `token` (its product token, lower
 * case, such as `googlebot`) fetch `pathAndQuery`: by the longest rule of
 * its group that matches, `Allow` where an allow and a disallow are as
 * long; allowed where none matches. `/robots.txt` itself always is.
 */
export function robotsAllows(robots: Robots, token: string, pathAndQuery: string): boolean {
	if (pathAndQuery === "/robots.txt") return true;
	const { allow, disallow } = rulesFor(robots, token.toLowerCase());
	const path = comparable(pathAndQuery);
	let best = -1;
	let allowed = true;
	const weigh = (rules: string[], verdict: boolean) => {
		for (const rule of rules) {
			// An empty `Disallow:` disallows nothing.
			if (rule === "") continue;
			if (!patternOf(comparable(rule)).test(path)) continue;
			const length = rule.length;
			if (length > best || (length === best && verdict)) {
				best = length;
				allowed = verdict;
			}
		}
	};
	weigh(disallow, false);
	weigh(allow, true);
	return allowed;
}
