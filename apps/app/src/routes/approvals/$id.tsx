import { createFileRoute } from "@tanstack/react-router";

import { Approval } from "../../features/approvals/approval.tsx";

export const Route = createFileRoute("/approvals/$id")({ component: Approval });
