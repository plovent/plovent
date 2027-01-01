import { Badge } from "@cloudflare/kumo/components/badge";
import { LayerCard } from "@cloudflare/kumo/components/layer-card";
import type { CSSProperties, ReactNode } from "react";

import { CardHead } from "../dashboard/cards.tsx";
import { DashboardBar, DashboardProject, DashboardShell } from "../dashboard/shell.tsx";

/** A tour panel that runs entirely on example data. */
export function SamplePanel({ children }: { children: ReactNode }) {
	return (
		<DashboardShell>
			<DashboardBar>
				<DashboardProject
					name="Example project"
					badge={<Badge variant="info">Sample data</Badge>}
				/>
			</DashboardBar>
			<div className="grid min-w-0 grid-cols-2 items-stretch gap-3 p-4 max-md:grid-cols-1 max-md:p-3">
				{children}
			</div>
		</DashboardShell>
	);
}

export function SampleCard({
	title,
	aside,
	children,
}: {
	title: string;
	aside?: ReactNode;
	children: ReactNode;
}) {
	return (
		<LayerCard className="min-w-0">
			<CardHead title={title} aside={aside} />
			<LayerCard.Primary className="flex grow flex-col gap-4">{children}</LayerCard.Primary>
		</LayerCard>
	);
}

export function SampleChoices<Choice extends string>({
	label,
	options,
	value,
	onChange,
}: {
	label: string;
	options: readonly Choice[];
	value: Choice;
	onChange: (choice: Choice) => void;
}) {
	return (
		<fieldset className="flex min-w-0 flex-wrap gap-1">
			<legend className="sr-only">{label}</legend>
			{options.map((option) => (
				<button
					key={option}
					type="button"
					aria-pressed={option === value}
					data-plovent-no-autocapture
					onClick={() => onChange(option)}
					className="min-h-9 rounded-corner border border-transparent px-3 text-sm font-medium text-muted hover:bg-raised aria-pressed:border-line aria-pressed:bg-accent-wash aria-pressed:text-strong"
				>
					{option}
				</button>
			))}
		</fieldset>
	);
}

export function SampleBars({
	rows,
	max = Math.max(1, ...rows.map((row) => row.value)),
}: {
	rows: readonly { label: string; display: string; value: number }[];
	max?: number;
}) {
	return (
		<ul className="grid gap-4">
			{rows.map(({ label, display, value }) => (
				<li key={label} className="grid gap-1.5">
					<div className="flex flex-wrap justify-between gap-x-3 gap-y-0.5 text-sm">
						<span>{label}</span>
						<strong className="font-medium tabular-nums text-strong">{display}</strong>
					</div>
					<div aria-hidden="true" className="h-2.5 rounded-corner bg-line">
						<SampleFill fraction={value / max} />
					</div>
				</li>
			))}
		</ul>
	);
}

export function SampleStats({ values }: { values: readonly { label: string; value: string }[] }) {
	return (
		<dl className="flex flex-wrap gap-2">
			{values.map(({ label, value }) => (
				<div key={label} className="min-w-20 flex-1 rounded-corner bg-raised px-3 py-2">
					<dt className="text-xs text-muted">{label}</dt>
					<dd className="text-base font-semibold tabular-nums text-strong">{value}</dd>
				</div>
			))}
		</dl>
	);
}

export function SampleJourney({ steps }: { steps: readonly { label: string; detail: string }[] }) {
	return (
		<ol className="tour-sample-journey">
			{steps.map(({ label, detail }) => (
				<li key={label}>
					<p className="text-small font-semibold text-strong">{label}</p>
					<p className="text-small text-muted">{detail}</p>
				</li>
			))}
		</ol>
	);
}

export function SampleTrace({ spans }: { spans: readonly { label: string; duration: number }[] }) {
	const total = spans.reduce((sum, span) => sum + span.duration, 0);
	return (
		<ol className="grid gap-2.5">
			{spans.map(({ label, duration }, index) => {
				const offset = spans.slice(0, index).reduce((sum, span) => sum + span.duration, 0);
				return (
					<li key={label} className="grid gap-1">
						<div className="flex flex-wrap justify-between gap-x-3 text-sm">
							<span>{label}</span>
							<span className="tabular-nums text-muted">{duration} ms</span>
						</div>
						<div aria-hidden="true" className="h-1.5 rounded-corner bg-line">
							<SampleFill fraction={duration / total} offset={offset / total} />
						</div>
					</li>
				);
			})}
		</ol>
	);
}

function SampleFill({ fraction, offset = 0 }: { fraction: number; offset?: number }) {
	return (
		<div
			className="tour-sample-fill h-full rounded-corner bg-accent"
			style={{ "--fill": `${fraction * 100}%`, "--offset": `${offset * 100}%` } as CSSProperties}
		/>
	);
}

export function SampleDocsLink({ href, children }: { href: string; children: ReactNode }) {
	return (
		<a className="w-fit text-sm text-accent-ink underline underline-offset-4" href={href}>
			{children}
		</a>
	);
}
