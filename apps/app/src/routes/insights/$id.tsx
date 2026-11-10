import { createFileRoute } from "@tanstack/react-router";

import { Insight } from "../../features/insights/insight.tsx";

export const Route = createFileRoute("/insights/$id")({ component: Insight });
