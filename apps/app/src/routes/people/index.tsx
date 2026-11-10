import { createFileRoute } from "@tanstack/react-router";
import * as v from "valibot";

import { People } from "../../features/people/people.tsx";

export const Route = createFileRoute("/people/")({
	// How they're ordered, alone: what's searched is a person's, and stays out of the address.
	validateSearch: v.object({
		order: v.fallback(v.optional(v.picklist(["created_at"])), undefined),
	}),
	component: People,
});
