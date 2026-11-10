import { createFileRoute } from "@tanstack/react-router";

import { Experiments, ExperimentsSearch } from "../../features/experiments/experiments.tsx";

export const Route = createFileRoute("/experiments/")({
	validateSearch: ExperimentsSearch,
	component: Experiments,
});
