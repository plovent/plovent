/**
 * A query, lightly highlighted: keywords, functions, strings and comments,
 * as the app's SQL screen sets them. A few rules over one statement, not a
 * parser.
 */

import { cx } from "@plovent/ui";

const KEYWORDS = new Set([
	"SELECT",
	"FROM",
	"WHERE",
	"GROUP",
	"ORDER",
	"BY",
	"AS",
	"AND",
	"CASE",
	"WHEN",
	"THEN",
	"ELSE",
	"END",
	"IN",
	"DISTINCT",
]);

type Kind = "keyword" | "function" | "string" | "comment" | "plain";

const TONE: Record<Kind, string | undefined> = {
	keyword: "text-strong font-semibold",
	function: "text-info",
	string: "text-prop",
	comment: "text-muted italic",
	plain: undefined,
};

const tokenize = (line: string): Array<[Kind, string]> => {
	const out: Array<[Kind, string]> = [];
	const pattern = /(--.*$)|('[^']*')|([A-Za-z_][\w$.]*)(\s*\()?|([^A-Za-z_'-]+|-)/g;
	for (const m of line.matchAll(pattern)) {
		if (m[1]) out.push(["comment", m[1]]);
		else if (m[2]) out.push(["string", m[2]]);
		else if (m[3]) {
			if (m[4]) out.push(["function", m[3]], ["plain", m[4]]);
			else out.push([KEYWORDS.has(m[3]) ? "keyword" : "plain", m[3]]);
		} else if (m[5]) out.push(["plain", m[5]]);
	}
	return out;
};

export function SqlBlock({ query, label }: { query: string; label: string }) {
	return (
		<pre
			className="m-0 min-h-56 overflow-x-auto rounded-corner border border-line bg-raised p-3 font-mono text-label leading-body text-ink"
			aria-label={label}
		>
			<code>
				{query.split("\n").map((line, i) => (
					// oxlint-disable-next-line react/no-array-index-key -- a query's lines are its order
					<span key={i} className="block">
						{tokenize(line).map(([kind, text], j) => (
							// oxlint-disable-next-line react/no-array-index-key -- tokens are positional
							<span key={j} className={cx(TONE[kind])}>
								{text}
							</span>
						))}
						{line === "" ? "\n" : null}
					</span>
				))}
			</code>
		</pre>
	);
}
