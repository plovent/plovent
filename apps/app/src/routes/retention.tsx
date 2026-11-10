import { createFileRoute } from "@tanstack/react-router";

import { RetentionSearch } from "../features/insights/retention.ts";
import { Retention } from "../features/insights/retention-page.tsx";

export const Route = createFileRoute("/retention")({
	validateSearch: RetentionSearch,
	component: Retention,
});
