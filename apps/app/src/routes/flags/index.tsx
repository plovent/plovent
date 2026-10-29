import { createFileRoute } from "@tanstack/react-router";

import { Flags } from "../../features/flags/flags.tsx";

export const Route = createFileRoute("/flags/")({ component: Flags });
