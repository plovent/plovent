import { createFileRoute } from "@tanstack/react-router";

import { Dashboards } from "../../features/dashboards/dashboards.tsx";

export const Route = createFileRoute("/dashboards/")({ component: Dashboards });
