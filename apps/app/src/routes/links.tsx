import { createFileRoute } from "@tanstack/react-router";

import { LinksSearch } from "../features/links/link.ts";
import { Links } from "../features/links/links.tsx";

export const Route = createFileRoute("/links")({
	validateSearch: LinksSearch,
	component: Links,
});
