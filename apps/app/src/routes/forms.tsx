import { createFileRoute } from "@tanstack/react-router";

import { Forms } from "../features/forms/forms.tsx";

export const Route = createFileRoute("/forms")({ component: Forms });
