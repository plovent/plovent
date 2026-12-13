import { createFileRoute } from "@tanstack/react-router";

import { Connections } from "../features/connections/connections.tsx";

export const Route = createFileRoute("/connections")({ component: Connections });
