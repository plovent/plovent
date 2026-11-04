import { Input } from "@cloudflare/kumo/components/input";
import { getRouteApi } from "@tanstack/react-router";
import { useState } from "react";

import { DEFAULT_RANGE, RANGES, type Range, TYPED_RANGE } from "../lib/search.ts";
import { Segmented } from "./shell.tsx";

const root = getRouteApi("__root__");

/**
 * The range every screen reads, kept in the URL: 24h, 7d, 30d or 90d, or
 * any other typed, a count and a unit, `6h`, `2w`, `3m`, taken on Enter.
 */
export function RangeChoice() {
	const navigate = root.useNavigate();
	const asked = root.useSearch().range ?? DEFAULT_RANGE;
	const typed = !(asked in RANGES);
	// What's being typed; else the typed range in force, however it was chosen.
	const [draft, setDraft] = useState<string | null>(null);
	const [wrong, setWrong] = useState(false);
	const choose = (range: Range) => {
		void navigate({
			to: ".",
			search: (previous) => ({
				...previous,
				range: range === DEFAULT_RANGE ? undefined : range,
			}),
		});
	};
	return (
		<div className="flex items-center gap-2">
			<Segmented
				label="Range"
				value={typed ? "" : asked}
				options={Object.entries(RANGES).map(([value, range]) => ({ value, label: range.label }))}
				onChange={(range) => {
					setDraft(null);
					setWrong(false);
					setDraft(null);
					choose(range);
				}}
			/>
			<Input
				aria-label="Another range: a count and h, d, w, m, q or y"
				placeholder="6h, 2w, 3m"
				size="sm"
				className="w-24"
				value={draft ?? (typed ? asked : "")}
				aria-invalid={wrong}
				onChange={(event) => {
					setDraft(event.target.value);
					setWrong(false);
				}}
				onKeyDown={(event) => {
					if (event.key !== "Enter") return;
					const range = (draft ?? "").trim().toLowerCase();
					if (!TYPED_RANGE.test(range) && !(range in RANGES)) {
						setWrong(true);
						return;
					}
					setDraft(null);
					choose(range);
				}}
			/>
		</div>
	);
}
