import { createFileRoute } from "@tanstack/react-router";

import { Flag } from "../../features/flags/flag.tsx";

export const Route = createFileRoute("/flags/$key")({ component: Flag });
