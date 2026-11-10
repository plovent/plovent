import { createFileRoute } from "@tanstack/react-router";

import { ReplaySearch } from "../features/replays/filters.ts";
import { Replays } from "../features/replays/replays.tsx";

export const Route = createFileRoute("/replays")({
	validateSearch: ReplaySearch,
	component: Replays,
});
