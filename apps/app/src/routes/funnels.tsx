import { createFileRoute } from "@tanstack/react-router";

import { Funnels } from "../features/funnels/funnels.tsx";
import { FunnelSearch } from "../features/funnels/steps.ts";

export const Route = createFileRoute("/funnels")({
	validateSearch: FunnelSearch,
	component: Funnels,
});
