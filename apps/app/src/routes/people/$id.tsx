import { createFileRoute } from "@tanstack/react-router";

import { Person } from "../../features/people/person.tsx";

export const Route = createFileRoute("/people/$id")({ component: Person });
