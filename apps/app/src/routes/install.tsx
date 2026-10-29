import { createFileRoute } from "@tanstack/react-router";

import { Install } from "../features/install/install.tsx";

export const Route = createFileRoute("/install")({ component: Install });
