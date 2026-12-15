import { createFileRoute } from "@tanstack/react-router";

import { AlertsSearch } from "../../features/alerts/alert.ts";
import { Alerts } from "../../features/alerts/alerts.tsx";

export const Route = createFileRoute("/alerts/")({
	validateSearch: AlertsSearch,
	component: Alerts,
});
