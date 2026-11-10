import { createFileRoute } from "@tanstack/react-router";

import { Insights } from "../../features/insights/insights.tsx";

export const Route = createFileRoute("/insights/")({ component: Insights });
