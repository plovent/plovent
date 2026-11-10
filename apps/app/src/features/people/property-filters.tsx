/**
 * The people page's property filters (`filters.ts`), each a row: a person
 * property picked from the project's, how it's compared, and a value typed
 * in, applied on Enter. A property and its operator apply as they're
 * picked; the values, which never reach the URL, as they're applied.
 */

import { Button } from "@cloudflare/kumo/components/button";
import { Input } from "@cloudflare/kumo/components/input";
import { Select } from "@cloudflare/kumo/components/select";
import { FunnelSimpleIcon, TrashIcon } from "@phosphor-icons/react";
import { Row, Stack, Text } from "@plovent/ui";

import { FieldWidth, SubmitOnEnter } from "../../components/bits.tsx";
import { PropertyPicker } from "../../components/property-picker.tsx";
import { useProject } from "../../lib/search.ts";
import { OPERATORS, type Operator } from "../cohorts/conditions.ts";
import { isWhole, MOST_FILTERS, needsValue, type Where } from "./filters.ts";

const CHOICES = Object.entries(OPERATORS).map(([value, label]) => ({ value, label }));

export function PropertyFilters({
	where,
	typed,
	applied,
	onWhere,
	onTyped,
	onApply,
}: {
	where: readonly Where[];
	/** Each filter's value as typed, by its place. */
	typed: readonly string[];
	/** Each filter's value as asked. */
	applied: readonly string[];
	/** Filters added, changed or taken out; `removed` the place of one taken out. */
	onWhere: (where: Where[], removed?: number) => void;
	onTyped: (typed: string[]) => void;
	onApply: () => void;
}) {
	const project = useProject();
	const change = (i: number, next: Partial<Where>) =>
		onWhere(where.map((one, j) => (j === i ? { ...one, ...next } : one)));
	const pending = where.some(
		(one, i) => needsValue(one.op) && (typed[i] ?? "") !== (applied[i] ?? ""),
	);
	const waiting = where.some((one, i) => one.key && !isWhole(one, applied[i]));
	return (
		<SubmitOnEnter onSubmit={onApply}>
			<Stack gap="s">
				{where.map((one, i) => (
					// A filter is its place: the same property may be filtered twice.
					// oxlint-disable-next-line react/no-array-index-key
					<Row key={i} gap="xs" alignItems="center" flexWrap>
						<Text variant="small" tone="muted">
							{i === 0 ? "Where" : "and"}
						</Text>
						<FieldWidth>
							<PropertyPicker
								project={project.id}
								type="person"
								value={one.key || null}
								label={`Filter ${i + 1}'s property`}
								placeholder="A person property"
								onChange={(key) => change(i, { key })}
								onClear={() => change(i, { key: "" })}
							/>
						</FieldWidth>
						<Select
							aria-label={`Filter ${i + 1}'s comparison`}
							size="sm"
							value={one.op}
							onValueChange={(next) => {
								if (typeof next === "string" && next in OPERATORS) {
									change(i, { op: next as Operator });
								}
							}}
							items={CHOICES}
						>
							{CHOICES.map((choice) => (
								<Select.Option key={choice.value} value={choice.value}>
									{choice.label}
								</Select.Option>
							))}
						</Select>
						{needsValue(one.op) && (
							<Input
								aria-label={`Filter ${i + 1}'s value`}
								placeholder="Value"
								size="sm"
								value={typed[i] ?? ""}
								onChange={(event) =>
									onTyped(where.map((_, j) => (j === i ? event.target.value : (typed[j] ?? ""))))
								}
							/>
						)}
						<Button
							size="sm"
							variant="ghost"
							icon={<TrashIcon />}
							aria-label={`Take out filter ${i + 1}`}
							onClick={() =>
								onWhere(
									where.filter((_, j) => j !== i),
									i,
								)
							}
						/>
					</Row>
				))}
				<Row gap="xs" alignItems="center" flexWrap>
					{where.length < MOST_FILTERS && (
						<Button
							size="sm"
							variant="secondary"
							icon={<FunnelSimpleIcon />}
							onClick={() => onWhere([...where, { key: "", op: "exact" }])}
						>
							{where.length ? "Add a filter" : "Filter by a property"}
						</Button>
					)}
					{pending && (
						<Button size="sm" type="submit">
							Apply
						</Button>
					)}
					{waiting && !pending && (
						<Text variant="small" tone="muted" wrap="pretty">
							A filter without its value is left out until it has one: values stay on this page,
							never in its address.
						</Text>
					)}
				</Row>
			</Stack>
		</SubmitOnEnter>
	);
}
