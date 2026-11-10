import { createFileRoute } from "@tanstack/react-router";

import { SqlSearch } from "../features/insights/sql.ts";
import { Sql } from "../features/insights/sql-page.tsx";

export const Route = createFileRoute("/sql")({
	validateSearch: SqlSearch,
	component: Sql,
});
