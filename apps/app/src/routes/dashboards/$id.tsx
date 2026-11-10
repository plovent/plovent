import { createFileRoute } from "@tanstack/react-router";

import { Dashboard } from "../../features/dashboards/dashboard.tsx";

export const Route = createFileRoute("/dashboards/$id")({ component: Dashboard });
