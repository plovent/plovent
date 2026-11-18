import { createFileRoute } from "@tanstack/react-router";

import { Pages } from "../../features/pages/pages.tsx";

export const Route = createFileRoute("/pages/")({ component: Pages });
