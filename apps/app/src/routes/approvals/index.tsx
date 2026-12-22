import { createFileRoute } from "@tanstack/react-router";

import { Approvals, ApprovalsSearch } from "../../features/approvals/approvals.tsx";

export const Route = createFileRoute("/approvals/")({
	validateSearch: ApprovalsSearch,
	component: Approvals,
});
