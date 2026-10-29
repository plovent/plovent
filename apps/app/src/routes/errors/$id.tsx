import { createFileRoute } from "@tanstack/react-router";

import { Issue } from "../../features/errors/issue.tsx";

export const Route = createFileRoute("/errors/$id")({ component: Issue });
