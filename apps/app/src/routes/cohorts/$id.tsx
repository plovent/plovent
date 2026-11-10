import { createFileRoute } from "@tanstack/react-router";

import { Cohort } from "../../features/cohorts/cohort.tsx";

export const Route = createFileRoute("/cohorts/$id")({ component: Cohort });
