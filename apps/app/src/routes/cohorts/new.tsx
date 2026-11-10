import { createFileRoute } from "@tanstack/react-router";

import { NewCohort } from "../../features/cohorts/new-cohort.tsx";

export const Route = createFileRoute("/cohorts/new")({ component: NewCohort });
