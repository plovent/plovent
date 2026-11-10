import { createFileRoute } from "@tanstack/react-router";

import { Dashboard } from "../../features/dashboards/dashboard.tsx";
import { DashboardSearch } from "../../features/dashboards/filters.ts";

export const Route = createFileRoute("/dashboards/$id")({
	validateSearch: DashboardSearch,
	component: Dashboard,
});
