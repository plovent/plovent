import { createFileRoute } from "@tanstack/react-router";

import { Slots } from "../../features/slots/slots.tsx";

export const Route = createFileRoute("/slots/")({ component: Slots });
