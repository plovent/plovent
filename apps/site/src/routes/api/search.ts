import { createFileRoute } from "@tanstack/react-router";
import { createFromSource } from "fumadocs-core/search/server";

import { source } from "../../features/docs/source.ts";

/** The docs' search: an Orama index of every page, queried on the Worker. */
const search = createFromSource(source, { language: "english" });

export const Route = createFileRoute("/api/search")({
	server: {
		handlers: {
			GET: ({ request }) => search.GET(request),
		},
	},
});
