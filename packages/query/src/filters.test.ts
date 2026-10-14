/**
 * Property filters through DuckDB, held to PostHog's cases in
 * `posthog/hogql/test/test_property.py` at `019dfc5109` that read a property
 * by its definition's type (`filters.fixture.ts`):
 * `test_property_to_expr_boolean` and `test_property_to_expr_group_booleans`;
 * `test_property_to_expr_numeric_value_on_string_property`, of a person, an
 * event and a group; `TestPropertyDateOperatorsWithData`'s
 * `test_is_date_operator_on_datetime_event_property` and
 * `test_is_date_operator_on_datetime_event_property_non_utc_team`; and
 * `TestNegativeOperatorNullParityWithData`'s
 * `test_between_operators_treat_uncoercible_value_as_out_of_range`.
 *
 * plovent's own differences:
 * - No definition is made: a stored type does not change what a question
 *   counts. Each filter keeps the rows PostHog's typed read keeps all the
 *   same, a boolean or a number being its text.
 * - PostHog's boolean and number cases print an expression; here, the rows
 *   it keeps, over events made to tell them apart. Its date cases count
 *   rows; here, the rows themselves.
 * - A group is named by its type, `company`, where PostHog gives index 0;
 *   a person's properties are as of the event.
 * - A date filter's value is read on the project's clock, as the API reads
 *   it (`readPropertyFilter`), not handed over as an instant; the project's
 *   time zone is the clock's, where PostHog sets the team's.
 */

import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { LOCAL_CATALOG } from "./catalog.ts";
import { hasDuckDb } from "./engines.fixture.ts";
import {
	FILTER_CASES,
	FILTER_EVENTS,
	FILTER_GROUPS,
	filterPlan,
	keptOf,
} from "./filters.fixture.ts";
import { madeEngine } from "./made.fixture.ts";

const LOCAL = { project: "test", catalog: LOCAL_CATALOG, dialect: "duckdb" } as const;

describe.skipIf(!hasDuckDb())("property filters, as PostHog's typed reads keep rows", () => {
	let made: ReturnType<typeof madeEngine>;
	beforeAll(() => {
		made = madeEngine(FILTER_EVENTS, FILTER_GROUPS);
	});
	afterAll(() => made?.done());

	for (const rule of new Set(FILTER_CASES.map((c) => c.rule))) {
		describe(rule, () => {
			for (const c of FILTER_CASES.filter((one) => one.rule === rule)) {
				it(c.name, async () => {
					for (const [filter, kept] of c.asks) {
						const { rows } = await made.engine.run(filterPlan(c, filter, LOCAL));
						expect(keptOf(rows), JSON.stringify(filter)).toEqual([...kept].sort());
					}
				});
			}
		});
	}
});
