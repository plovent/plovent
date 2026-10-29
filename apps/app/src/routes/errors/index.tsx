import { createFileRoute } from "@tanstack/react-router";
import * as v from "valibot";

import { Issues } from "../../features/errors/issues.tsx";

export const Route = createFileRoute("/errors/")({
	validateSearch: v.object({
		status: v.fallback(v.optional(v.picklist(["resolved", "suppressed", "all"])), undefined),
	}),
	component: Issues,
});
