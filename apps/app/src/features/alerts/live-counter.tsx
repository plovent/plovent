/**
 * A live alert's counter (API.md §5.29, `GET /v0/alerts/{id}/live`): its
 * last two hours by arrival, read again every 15 seconds while the page is
 * in sight, with the line it is judged against drawn across. Small on a
 * row of the list, wide on the alert's own page. Counted as each event is
 * stored, before the table commits it: provisional, and said so.
 */

import { Row, Stack, Text } from "@plovent/ui";
import { useQuery } from "@tanstack/react-query";

import { LiveBars } from "../../components/live-bars.tsx";
import { Sparkline } from "../../components/sparkline.tsx";
import type { LiveReadingObject } from "../../lib/api.ts";
import { formatCount } from "../../lib/format.ts";
import { liveReading } from "../../lib/queries.ts";
import { useProject } from "../../lib/search.ts";
import { counterOf } from "./alert.ts";

/** A row's counter: the last two hours as small bars, and the figure it is judged on now. */
export function RowCounter({ id }: { id: string }) {
	const project = useProject();
	const { data } = useQuery({ ...liveReading(project.id, id), throwOnError: false });
	if (!data) return <Text tone="muted">–</Text>;
	const { values, line, unit } = counterOf(data);
	const now = values.at(-1) ?? 0;
	return (
		<Row gap="xs" alignItems="center">
			<Sparkline
				counts={values}
				line={line}
				label={`The last two hours: ${formatCount(now)} ${unit} now${line === null ? "" : `, against ${formatCount(line)}`}`}
			/>
			<Text variant="small" tone="muted" wrap="nowrap" tabular>
				{formatCount(now)}
			</Text>
		</Row>
	);
}

/** The alert's own page's counter: wide bars, the line labelled, and what it says now. */
export function LiveChart({ reading }: { reading: LiveReadingObject }) {
	const { values, line, lineLabel, unit } = counterOf(reading);
	const now = values.at(-1) ?? 0;
	return (
		<Stack gap="xs">
			<Row gap="m" alignItems="baseline" flexWrap>
				<Row gap="xs" alignItems="baseline">
					<Text variant="h2" tabular>
						{formatCount(now)}
					</Text>
					<Text tone="muted">{unit} now</Text>
				</Row>
				{line !== null && lineLabel && (
					<Text tone="muted" tabular>
						{lineLabel} {formatCount(line)}
					</Text>
				)}
			</Row>
			<LiveBars
				values={values}
				line={line}
				label={`The last two hours, ${values.length} bars, the busiest ${formatCount(Math.max(0, ...values))}${line === null ? "" : `; ${lineLabel} ${formatCount(line)}`}.`}
			/>
			<Row justifyContent="between">
				<Text variant="small" tone="muted">
					2 hours ago
				</Text>
				<Text variant="small" tone="muted">
					now
				</Text>
			</Row>
		</Stack>
	);
}
