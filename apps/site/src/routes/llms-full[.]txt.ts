import { createFileRoute } from "@tanstack/react-router";

import { llmsFull, textResponse } from "../features/docs/llms.ts";
import { llmsPages } from "../features/docs/source.ts";

/** Every docs page's Markdown, in one file, for an agent reading the site. */
export const Route = createFileRoute("/llms-full.txt")({
	server: {
		handlers: {
			GET: async ({ request }) =>
				textResponse(llmsFull(new URL(request.url).origin, await llmsPages()), "text/markdown"),
		},
	},
});
