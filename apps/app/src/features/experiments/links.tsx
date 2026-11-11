/**
 * What an experiment's forms pick of the project's own (API.md §5.39): the
 * shared metrics it links, each a goal or a guardrail, read as they are now
 * so a change to one reaches every experiment linking it; and the holdout
 * its flag's rule names, the same people held out of every experiment
 * naming it. Both are made on the Shared metrics & holdouts page.
 */

import { Button } from "@cloudflare/kumo/components/button";
import { Link } from "@cloudflare/kumo/components/link";
import { Select } from "@cloudflare/kumo/components/select";
import { LinkIcon } from "@phosphor-icons/react";
import { Row, Stack, Text } from "@plovent/ui";
import { useQuery } from "@tanstack/react-query";
import { useState } from "react";

import { FormPart } from "../../components/form-parts.tsx";
import { holdouts as holdoutsQuery, sharedMetrics } from "../../lib/queries.ts";
import { useProject } from "../../lib/search.ts";
import type { SharedLink } from "./draft.ts";

const ROLES = [
	{ value: "primary", label: "A goal" },
	{ value: "secondary", label: "A guardrail" },
] as const;

const NONE = "none";

/** Where shared metrics and holdouts are made. */
export const SHARED_PAGE = "/experiments/shared";

/** The shared metrics it links: each taken out, and another linked as a goal or a guardrail. */
export function SharedLinks({
	links,
	onChange,
}: {
	links: SharedLink[];
	onChange: (links: SharedLink[]) => void;
}) {
	const project = useProject();
	const { data: listed } = useQuery({ ...sharedMetrics(project.id), retry: false });
	const [picked, setPicked] = useState(NONE);
	const [role, setRole] = useState<SharedLink["type"]>("secondary");
	const named = new Map((listed ?? []).map((metric) => [metric.id, metric.name]));
	const linked = new Set(links.map((link) => link.id));
	const free = (listed ?? []).filter((metric) => !linked.has(metric.id));
	return (
		<Stack gap="s">
			{links.map((link, i) => (
				<FormPart key={link.id}>
					<Row gap="s" alignItems="center" justifyContent="between" flexWrap>
						<Stack gap="2xs">
							<Text weight="medium">{named.get(link.id) ?? `Shared metric ${link.id}`}</Text>
							<Text variant="small" tone="muted">
								{link.type === "primary" ? "A goal" : "A guardrail"}, as it is now wherever it
								changes
							</Text>
						</Stack>
						<Button
							size="sm"
							variant="ghost"
							onClick={() => onChange(links.filter((_, j) => j !== i))}
						>
							Unlink it
						</Button>
					</Row>
				</FormPart>
			))}
			{free.length > 0 ? (
				<Row gap="s" flexWrap alignItems="end">
					<Select
						label="Shared metric"
						size="sm"
						value={picked}
						onValueChange={(next) => {
							if (typeof next === "string") setPicked(next);
						}}
						items={[
							{ value: NONE, label: "Pick one" },
							...free.map((metric) => ({ value: String(metric.id), label: metric.name })),
						]}
					>
						<Select.Option value={NONE}>Pick one</Select.Option>
						{free.map((metric) => (
							<Select.Option key={metric.id} value={String(metric.id)}>
								{metric.name}
							</Select.Option>
						))}
					</Select>
					<Select
						label="As"
						size="sm"
						value={role}
						onValueChange={(next) => {
							if (next === "primary" || next === "secondary") setRole(next);
						}}
						items={ROLES.map((one) => ({ value: one.value, label: one.label }))}
					>
						{ROLES.map((one) => (
							<Select.Option key={one.value} value={one.value}>
								{one.label}
							</Select.Option>
						))}
					</Select>
					<Button
						size="sm"
						variant="secondary"
						icon={<LinkIcon />}
						disabled={picked === NONE}
						onClick={() => {
							onChange([...links, { id: Number(picked), type: role }]);
							setPicked(NONE);
						}}
					>
						Link it
					</Button>
				</Row>
			) : (
				listed && (
					<Text variant="small" tone="muted" wrap="pretty">
						{listed.length === 0 ? "No shared metrics yet: " : "Every shared metric is linked. "}
						<Link href={SHARED_PAGE}>make one</Link> to measure many experiments the same way.
					</Text>
				)
			)}
		</Stack>
	);
}

/** The holdout its rule names, or none. */
export function HoldoutPicker({
	value,
	onChange,
}: {
	value: string;
	onChange: (value: string) => void;
}) {
	const project = useProject();
	const { data: listed } = useQuery({ ...holdoutsQuery(project.id), retry: false });
	if (!listed?.length && !value) {
		return listed ? (
			<Text variant="small" tone="muted" wrap="pretty">
				No holdouts yet: <Link href={SHARED_PAGE}>make one</Link> to keep the same people out of
				several experiments.
			</Text>
		) : null;
	}
	const items = [
		{ value: NONE, label: "None" },
		...(listed ?? []).map((holdout) => ({
			value: String(holdout.id),
			label: `${holdout.name}, ${holdout.exclusion_percentage}% held out`,
		})),
	];
	return (
		<Select
			label="Holdout"
			description="Its share of people get the flag's default in every experiment naming it"
			size="sm"
			value={value || NONE}
			onValueChange={(next) => {
				if (typeof next === "string") onChange(next === NONE ? "" : next);
			}}
			items={items}
		>
			{items.map((item) => (
				<Select.Option key={item.value} value={item.value}>
					{item.label}
				</Select.Option>
			))}
		</Select>
	);
}
