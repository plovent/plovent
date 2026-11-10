import { createFileRoute } from "@tanstack/react-router";

import { PathsSearch } from "../features/insights/paths.ts";
import { Paths } from "../features/insights/paths-page.tsx";

export const Route = createFileRoute("/paths")({
	validateSearch: PathsSearch,
	component: Paths,
});
