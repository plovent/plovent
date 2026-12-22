import { createFileRoute } from "@tanstack/react-router";

import { Overview } from "../features/overview/overview.tsx";
import { OverviewSearch } from "../features/overview/values.ts";

export const Route = createFileRoute("/")({
	validateSearch: OverviewSearch,
	component: Overview,
});
