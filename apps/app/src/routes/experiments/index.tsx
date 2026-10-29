import { createFileRoute } from "@tanstack/react-router";

import { Experiments } from "../../features/experiments/experiments.tsx";

export const Route = createFileRoute("/experiments/")({ component: Experiments });
