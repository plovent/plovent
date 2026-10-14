import { Badge } from "@cloudflare/kumo/components/badge";
import { LayerCard } from "@cloudflare/kumo/components/layer-card";
import { Meter } from "@cloudflare/kumo/components/meter";
import { Text } from "@cloudflare/kumo/components/text";
import { type ComponentProps, Fragment, type ReactNode } from "react";

import { cx } from "../../lib/cx.ts";
import type { Stage } from "../../lib/stage.ts";
import { Droplet } from "../droplet.tsx";
import { Morph } from "../morph.tsx";

/** A KPI card: what it counts, the figure, and a note under it. */
export function Kpi({ label, value, note }: { label: string; value: string; note: string }) {
	return (
		<LayerCard>
			<LayerCard.Secondary>{label}</LayerCard.Secondary>
			<LayerCard.Primary>
				<Text variant="heading" size="lg" as="p">
					<Morph value={value} />
				</Text>
				<Text variant="secondary" size="sm">
					{note}
				</Text>
			</LayerCard.Primary>
		</LayerCard>
	);
}

/** A card's title row: what it shows, and its legend or range opposite. */
export function CardHead({ title, aside }: { title: string; aside: ReactNode }) {
	return (
		<LayerCard.Secondary className="flex flex-wrap items-baseline justify-between gap-x-3 gap-y-1.5">
			<span>{title}</span>
			{aside}
		</LayerCard.Secondary>
	);
}

const SWATCH = { 1: "bg-series-1", 2: "bg-series-2" } as const;

/** A chart's series, each a swatch of its colour and its name. */
export function SeriesLegend({
	series,
}: {
	series: ReadonlyArray<{ label: string; color: keyof typeof SWATCH }>;
}) {
	return (
		<span className="inline-flex items-center gap-1.5">
			{series.map(({ label, color }, i) => (
				<Fragment key={label}>
					<i className={cx("inline-block size-2 rounded-full", SWATCH[color], i > 0 && "ms-2")} />
					{label}
				</Fragment>
			))}
		</span>
	);
}

/** A funnel step: its meter, and a mark beside it. */
export function FunnelStep({
	label,
	value,
	display,
	mark,
}: {
	label: string;
	/** Percent of the funnel's first step. */
	value: number;
	/** The figure as shown, in place of the percent. */
	display: string;
	mark?: ReactNode;
}) {
	return (
		<div className="grid grid-cols-meter items-end gap-2">
			<Meter label={label} value={value} customValue={display} />
			{mark}
		</div>
	);
}

const STAGE: Record<Stage, { label: string; variant: "warning" | "info" | "success" }> = {
	recorded: { label: "Recorded", variant: "warning" },
	sent: { label: "Sent", variant: "info" },
	landed: { label: "Landed", variant: "success" },
};

/** How far an event has got, in Kumo's status colours, with its droplet. */
export function StageBadge({ stage }: { stage: Stage }) {
	return (
		<Badge variant={STAGE[stage].variant} icon={<Droplet stage={stage} />}>
			{STAGE[stage].label}
		</Badge>
	);
}

/** A badge set into a line of text, lifted to sit on the text's line. */
export function InlineBadge({
	variant,
	children,
}: {
	variant: ComponentProps<typeof Badge>["variant"];
	children: ReactNode;
}) {
	return (
		<span className="relative -top-px inline-block">
			<Badge variant={variant}>{children}</Badge>
		</span>
	);
}
