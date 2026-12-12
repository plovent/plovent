import { createFileRoute } from "@tanstack/react-router";

import { Attribution } from "../features/attribution/attribution.tsx";
import { AttributionSearch } from "../features/attribution/question.ts";

export const Route = createFileRoute("/attribution")({
	validateSearch: AttributionSearch,
	component: Attribution,
});
