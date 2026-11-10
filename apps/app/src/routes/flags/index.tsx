import { createFileRoute } from "@tanstack/react-router";

import { Flags, FlagsSearch } from "../../features/flags/flags.tsx";

export const Route = createFileRoute("/flags/")({ validateSearch: FlagsSearch, component: Flags });
