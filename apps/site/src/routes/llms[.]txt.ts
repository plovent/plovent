import { createFileRoute } from "@tanstack/react-router";

import { llmsIndex, textResponse } from "../features/docs/llms.ts";
import { llmsPages } from "../features/docs/source.ts";

/** llmstxt.org's index: the docs and plovent's skills, for an agent reading the site. */
export const Route = createFileRoute("/llms.txt")({
	server: {
		handlers: {
			GET: async ({ request }) =>
				textResponse(llmsIndex(new URL(request.url).origin, await llmsPages())),
		},
	},
});
