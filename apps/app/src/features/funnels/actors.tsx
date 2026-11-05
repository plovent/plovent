/**
 * Who is behind one of a funnel's numbers (API.md §5.15): the people who
 * reached a step, or dropped before it (`ActorList`). Each with the
 * recording of the very event the number counts them at — their step, or
 * the one before for those who dropped — and opened, their recordings over
 * the range.
 */

import { ActorList } from "../../components/actors.tsx";
import type { FunnelQuestion, Opened } from "./steps.ts";

export function Actors({ question, opened }: { question: FunnelQuestion; opened: Opened }) {
	return (
		<ActorList
			question={{
				kind: "actors",
				question,
				step: opened.step,
				...(opened.dropped ? { dropped: true } : {}),
			}}
			words={
				opened.dropped
					? { seen: () => "Last step", watch: "Watch their last step", marked: "Their last step" }
					: { seen: () => "Reached it", watch: "Watch this step", marked: "This step" }
			}
		/>
	);
}
