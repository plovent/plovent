import { createFileRoute } from "@tanstack/react-router";

import { Shared } from "../../features/experiments/shared.tsx";

export const Route = createFileRoute("/experiments/shared")({ component: Shared });
