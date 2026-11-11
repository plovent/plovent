/**
 * The install's messages name a page of Cloudflare's dashboard as "the
 * dashboard (Workers & Pages)": here that mention links to the page, in the
 * person's account, in a new tab, so the install keeps its place.
 */

import { ExternalLink } from "./external-link.tsx";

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
			<ExternalLink href={`https://dash.cloudflare.com/${accountId}/${page}`}>
				{match[0]}
			</ExternalLink>
			{text.slice(match.index + match[0].length)}
		</>
	);
}
