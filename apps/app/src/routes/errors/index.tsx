import { createFileRoute } from "@tanstack/react-router";
import * as v from "valibot";

import { Issues } from "../../features/errors/issues.tsx";
import { ORDERS, SEVERITIES } from "../../features/errors/status.ts";

export const Route = createFileRoute("/errors/")({
	validateSearch: v.object({
		status: v.fallback(v.optional(v.picklist(["resolved", "suppressed", "all"])), undefined),
		order: v.fallback(v.optional(v.picklist(ORDERS.slice(1).map((one) => one.value))), undefined),
		severity: v.fallback(
			v.optional(v.picklist([...SEVERITIES.map((one) => one.value), "none"])),
			undefined,
		),
	}),
	component: Issues,
});
