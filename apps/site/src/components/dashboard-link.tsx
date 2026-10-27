/**
 * The install's messages name a page of Cloudflare's dashboard as "the
 * dashboard (Workers & Pages)": here that mention links to the page, in the
 * person's account, in a new tab, so the install keeps its place.
 */

import { ArrowUpRightIcon } from "@phosphor-icons/react/ssr";

/** The dashboard's pages the messages name, by their name in the message. */
const PAGES: Record<string, string> = {
	"Workers & Pages": "workers/subdomain",
	R2: "r2/overview",
	Containers: "workers/containers",
};

const MENTION = /the dashboard \(([^)]+)\)/u;

/** A message, its mention of a dashboard page a link to it. */
export function Linked({ text, accountId }: { text: string; accountId: string }) {
	const match = MENTION.exec(text);
	const page = match?.[1] && PAGES[match[1]];
	if (!match || !page) return text;
	return (
		<>
			{text.slice(0, match.index)}
			<a
				href={`https://dash.cloudflare.com/${accountId}/${page}`}
				target="_blank"
				rel="noopener noreferrer"
				className="inline-flex items-baseline gap-0.5 underline decoration-current/40 underline-offset-2 transition-colors duration-150 ease-gentle hover:decoration-current"
			>
				{match[0]}
				<ArrowUpRightIcon size={12} weight="bold" className="self-center" aria-hidden="true" />
				<span className="sr-only"> (in a new tab)</span>
			</a>
			{text.slice(match.index + match[0].length)}
		</>
	);
}
