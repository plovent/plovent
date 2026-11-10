import { createFileRoute } from "@tanstack/react-router";

import { TrendSearch } from "../features/insights/trend.ts";
import { Trends } from "../features/insights/trends.tsx";

export const Route = createFileRoute("/trends")({
	validateSearch: TrendSearch,
	component: Trends,
});
