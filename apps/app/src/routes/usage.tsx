import { createFileRoute } from "@tanstack/react-router";

import { Usage } from "../features/usage/usage.tsx";

export const Route = createFileRoute("/usage")({ component: Usage });
