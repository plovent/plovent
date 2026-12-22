// @vitest-environment node
import { expect, it } from "vitest";

import { VIRTUAL_TABLES } from "../../../../../packages/sql/src/virtual.ts";
import { SQL_TABLES } from "./sql-tables.ts";

it("lists the columns the SQL package declares, in its order", () => {
	expect(
		Object.entries(SQL_TABLES).map(([name, table]) => ({ name, columns: [...table.columns] })),
	).toEqual(
		VIRTUAL_TABLES.map((table) => ({
			name: table.name,
			columns: table.columns.map((column) => column.name),
		})),
	);
});
