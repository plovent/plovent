import { createFileRoute } from "@tanstack/react-router";

import { SearchPageSearch } from "../features/search/search.ts";
import { SearchPage } from "../features/search/search-page.tsx";

export const Route = createFileRoute("/search")({
	validateSearch: SearchPageSearch,
	component: SearchPage,
});
