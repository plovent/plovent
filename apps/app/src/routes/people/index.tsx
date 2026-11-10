import { createFileRoute } from "@tanstack/react-router";
import * as v from "valibot";

import { WhereSearch } from "../../features/people/filters.ts";
import { People } from "../../features/people/people.tsx";

export const Route = createFileRoute("/people/")({
	// How they're ordered, and which properties they're filtered by and how: what's searched,
	// and the filters' values, are a person's, and stay out of the address.
	validateSearch: v.object({
		order: v.fallback(v.optional(v.picklist(["created_at"])), undefined),
		where: WhereSearch,
	}),
	component: People,
});
