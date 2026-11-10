import { createFileRoute } from "@tanstack/react-router";

import { Cohorts } from "../../features/cohorts/cohorts.tsx";

export const Route = createFileRoute("/cohorts/")({ component: Cohorts });
