import { createFileRoute } from "@tanstack/react-router";

import { Experiment } from "../../features/experiments/experiment.tsx";

export const Route = createFileRoute("/experiments/$id")({ component: Experiment });
