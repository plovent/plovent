import { getRouteApi } from "@tanstack/react-router";

import { DEFAULT_RANGE, RANGES, type Range } from "../lib/search.ts";
import { Segmented } from "./shell.tsx";

const root = getRouteApi("__root__");

/** The range every screen reads, kept in the URL: 24h, 7d, 30d or 90d. */
export function RangeChoice() {
	const navigate = root.useNavigate();
	const asked = root.useSearch().range ?? DEFAULT_RANGE;
	return (
		<Segmented
			label="Range"
			value={asked}
			options={Object.entries(RANGES).map(([value, range]) => ({ value, label: range.label }))}
			onChange={(range) => {
				void navigate({
					to: ".",
					search: (previous) => ({
						...previous,
						range: range === DEFAULT_RANGE ? undefined : (range as Range),
					}),
				});
			}}
		/>
	);
}
