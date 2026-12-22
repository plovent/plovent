import { createFileRoute } from "@tanstack/react-router";

import { Insights } from "../../features/insights/insights.tsx";
import { InsightsSearch } from "../../features/insights/saved.ts";

export const Route = createFileRoute("/insights/")({
	validateSearch: InsightsSearch,
	component: Insights,
});
