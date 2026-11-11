/**
 * A dashboard's own filters, above its tiles: what's on, said in a few
 * words; a window any viewer may look at it over instead, in the URL and
 * never saved; and, where the person holds `dashboard:write`, the filters
 * edited (its window, property filters, breakdown, interval and test
 * accounts) and saved over every insight on it. The form is a tile's too
 * (`tile-filters.tsx`), its choices then over the dashboard's.
 */

import { Badge } from "@cloudflare/kumo/components/badge";
import { Banner } from "@cloudflare/kumo/components/banner";
import { Button } from "@cloudflare/kumo/components/button";
import { Input } from "@cloudflare/kumo/components/input";
import { Select } from "@cloudflare/kumo/components/select";
import { FunnelSimpleIcon, PlusIcon, XIcon } from "@phosphor-icons/react";
import { Box, Row, Stack, Text } from "@plovent/ui";
import { useMutation } from "@tanstack/react-query";
import { getRouteApi } from "@tanstack/react-router";
import { type ReactNode, useState } from "react";

import { Card } from "../../components/cards.tsx";
import { PropertyPicker } from "../../components/property-picker.tsx";
import { Slot } from "../../components/slot.tsx";
import { changeDashboard, isApprovalAsked, type SavedDashboard } from "../../lib/api.ts";
import { useProject } from "../../lib/search.ts";
import { Approval } from "../errors/issue-actions.tsx";
import { useRefresh } from "./changed.tsx";
import {
	type BreakdownDraft,
	complete,
	describe,
	draftOf,
	type FilterDraft,
	type FiltersDraft,
	filterLabel,
	filtersOf,
	INTERVAL_LABELS,
	INTERVALS,
	NEW_FILTER,
	OPERATORS,
	type Operator,
	type PropertyDraft,
	type PropertyType,
	rangeLabel,
	VALUELESS,
	WINDOW_CHOICES,
	windowLabel,
} from "./filters.ts";

const route = getRouteApi("/dashboards/$id");

const capital = (text: string) => text.charAt(0).toUpperCase() + text.slice(1);

const TYPES: ReadonlyArray<{ value: PropertyType; label: string }> = [
	{ value: "event", label: "Event" },
	{ value: "person", label: "Person" },
];

const OPERATOR_ITEMS = Object.entries(OPERATORS).map(([value, label]) => ({ value, label }));

/** The window a viewer looks at the dashboard over, for the view alone: `filters_override`. */
export function useViewOver() {
	const { over } = route.useSearch();
	return over === undefined ? undefined : { window: { from: `-${over}` } };
}

export function FiltersBar({
	dashboard,
	changing,
}: {
	dashboard: SavedDashboard;
	changing: boolean;
}) {
	const project = useProject();
	const { over } = route.useSearch();
	const [editing, setEditing] = useState(false);
	const said = describe(dashboard.filters);
	return (
		<Card
			title={
				<Row as="span" gap="xs" alignItems="center">
					<FunnelSimpleIcon aria-hidden />
					Filters
				</Row>
			}
			wide
			aside={
				<Row gap="xs" alignItems="center" flexWrap>
					<ViewOver saved={dashboard.filters.window} />
					{changing && !editing && (
						<Button size="sm" variant="secondary" onClick={() => setEditing(true)}>
							Edit filters
						</Button>
					)}
				</Row>
			}
		>
			{editing ? (
				<FiltersForm
					saved={dashboard.filters}
					layer="dashboard"
					send={(filters) => changeDashboard(project.id, dashboard.id, { filters })}
					onDone={() => setEditing(false)}
				/>
			) : (
				<Stack gap="xs">
					{said.length ? (
						<Row as="ul" gap="xs" flexWrap aria-label="The dashboard's filters">
							{said.map((one) => (
								<Box as="li" key={one}>
									<Badge variant="secondary">{one}</Badge>
								</Box>
							))}
						</Row>
					) : (
						<Text variant="small" tone="muted">
							None: each insight asks its own question.
						</Text>
					)}
					{over !== undefined && (
						<Text variant="small" tone="muted" wrap="pretty">
							Viewed over {rangeLabel(over)} in place of{" "}
							{dashboard.filters.window === undefined
								? "each insight's own window"
								: windowLabel(dashboard.filters.window)}
							, for this view alone: nothing is saved.
						</Text>
					)}
				</Stack>
			)}
		</Card>
	);
}

/** A window to look at the dashboard over, kept in the URL, never saved. */
function ViewOver({ saved }: { saved: unknown }) {
	const { over } = route.useSearch();
	const navigate = route.useNavigate();
	const items = [
		{
			value: "saved",
			label: saved === undefined ? "Each insight's own window" : `Saved: ${windowLabel(saved)}`,
		},
		...WINDOW_CHOICES.map((range) => ({ value: range, label: capital(rangeLabel(range)) })),
		...(over !== undefined && !(WINDOW_CHOICES as readonly string[]).includes(over)
			? [{ value: over, label: capital(rangeLabel(over)) }]
			: []),
	];
	return (
		<Select
			aria-label="View over"
			size="sm"
			value={over ?? "saved"}
			onValueChange={(next) => {
				if (typeof next !== "string") return;
				void navigate({
					search: (previous) => ({ ...previous, over: next === "saved" ? undefined : next }),
				});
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

/** Whose filters a form edits: a dashboard's, over each insight's own, or a tile's, over the dashboard's. */
export type Layer = "dashboard" | "tile";

/** What a choice left unset says: the layer below's. */
const BELOW: Record<Layer, string> = {
	dashboard: "Each insight's own",
	tile: "The dashboard's",
};

/** A layer's filters edited, and sent whole by `send`. */
export function FiltersForm({
	saved,
	layer,
	send,
	onDone,
	more,
}: {
	saved: Record<string, unknown>;
	layer: Layer;
	send: (filters: Record<string, unknown>) => Promise<unknown>;
	onDone: () => void;
	/** Beside Save and Cancel: a tile's Clear. */
	more?: ReactNode;
}) {
	const project = useProject();
	const refresh = useRefresh();
	const [draft, setDraft] = useState<FiltersDraft>(() => draftOf(saved));
	const set = (change: Partial<FiltersDraft>) =>
		setDraft((previous) => ({ ...previous, ...change }));
	const save = useMutation({
		mutationFn: () => send(filtersOf(draft)),
		onSuccess: async (answer) => {
			await refresh();
			if (!isApprovalAsked(answer)) onDone();
		},
	});
	const setFilter = (at: number, filter: FilterDraft) =>
		set({ filters: draft.filters.map((one, i) => (i === at ? filter : one)) });
	return (
		<Stack gap="l">
			<Row gap="xs" alignItems="end" flexWrap>
				<WindowChoice layer={layer} value={draft.range} onChange={(range) => set({ range })} />
				<Choice
					label="Interval"
					value={draft.interval}
					items={[
						{ value: "", label: BELOW[layer] },
						...INTERVALS.map((interval) => ({ value: interval, label: INTERVAL_LABELS[interval] })),
					]}
					onChange={(interval) => set({ interval })}
				/>
				<Choice
					label="Test accounts"
					value={draft.testAccounts}
					items={[
						{ value: "", label: BELOW[layer] },
						{ value: "out", label: "Left out" },
						{ value: "in", label: "Kept in" },
					]}
					onChange={(testAccounts) => set({ testAccounts })}
				/>
			</Row>
			<Stack gap="s">
				<Text variant="small" weight="medium">
					Property filters, all of which must hold
				</Text>
				{draft.filters.length > 0 && (
					<Stack as="ol" gap="s">
						{draft.filters.map((filter, at) => (
							// A filter is its place in the list.
							// oxlint-disable-next-line react/no-array-index-key
							<Row as="li" key={at} gap="xs" alignItems="end" flexWrap>
								{filter.kind === "kept" ? (
									<Badge variant="secondary">{filterLabel(filter.filter)}</Badge>
								) : (
									<PropertyFilter
										project={project.id}
										filter={filter}
										onChange={(next) => setFilter(at, next)}
									/>
								)}
								<Button
									size="sm"
									variant="ghost"
									shape="square"
									icon={<XIcon />}
									aria-label="Take out this filter"
									onClick={() => set({ filters: draft.filters.filter((_, i) => i !== at) })}
								/>
							</Row>
						))}
					</Stack>
				)}
				<Box>
					<Button
						size="sm"
						variant="secondary"
						icon={<PlusIcon />}
						onClick={() => set({ filters: [...draft.filters, NEW_FILTER] })}
					>
						Add a filter
					</Button>
				</Box>
			</Stack>
			<BreakdownChoice
				project={project.id}
				layer={layer}
				value={draft.breakdown}
				onChange={(breakdown) => set({ breakdown })}
			/>
			{isApprovalAsked(save.data) && <Approval asked={save.data} />}
			{save.error && <Banner variant="error" title="Not saved" description={save.error.message} />}
			<Row gap="xs" alignItems="center" flexWrap>
				<Button size="sm" variant="ghost" disabled={save.isPending} onClick={onDone}>
					Cancel
				</Button>
				<Button
					size="sm"
					variant="primary"
					loading={save.isPending}
					disabled={!complete(draft)}
					onClick={() => save.mutate()}
				>
					Save filters
				</Button>
				{more}
			</Row>
		</Stack>
	);
}

/** One choice of a few, the first the layer below's. */
function Choice<T extends string>({
	label,
	value,
	items,
	onChange,
}: {
	label: string;
	value: T;
	items: ReadonlyArray<{ value: T; label: string }>;
	onChange: (value: T) => void;
}) {
	// Base UI's select reads "" as nothing chosen: the layer below's is "below" here.
	const shown = (one: T) => (one === "" ? "below" : one);
	const options = items.map((item) => ({ value: shown(item.value), label: item.label }));
	return (
		<Slot narrow>
			<Select
				label={label}
				size="sm"
				value={shown(value)}
				onValueChange={(next) => {
					const item = items.find((one) => shown(one.value) === next);
					if (item) onChange(item.value);
				}}
				items={options}
			>
				{options.map((item) => (
					<Select.Option key={item.value} value={item.value}>
						{item.label}
					</Select.Option>
				))}
			</Select>
		</Slot>
	);
}

function WindowChoice({
	layer,
	value,
	onChange,
}: {
	layer: Layer;
	value: FiltersDraft["range"];
	onChange: (value: FiltersDraft["range"]) => void;
}) {
	const kept = typeof value === "object" ? value : null;
	const range = typeof value === "string" ? value : "";
	const typed = range !== "" && !(WINDOW_CHOICES as readonly string[]).includes(range);
	const items = [
		{ value: "own", label: BELOW[layer] },
		...WINDOW_CHOICES.map((range) => ({ value: range, label: capital(rangeLabel(range)) })),
		...(typed ? [{ value: range, label: capital(rangeLabel(range)) }] : []),
		...(kept ? [{ value: "kept", label: capital(windowLabel(kept.kept)) }] : []),
	];
	return (
		<Slot>
			<Select
				label="Window"
				size="sm"
				value={kept ? "kept" : range === "" ? "own" : range}
				onValueChange={(next) => {
					if (typeof next !== "string" || next === "kept") return;
					onChange(next === "own" ? "" : next);
				}}
				items={items}
			>
				{items.map((item) => (
					<Select.Option key={item.value} value={item.value}>
						{item.label}
					</Select.Option>
				))}
			</Select>
		</Slot>
	);
}

function PropertyFilter({
	project,
	filter,
	onChange,
}: {
	project: string;
	filter: PropertyDraft;
	onChange: (filter: PropertyDraft) => void;
}) {
	return (
		<>
			<Select
				label="Of"
				size="sm"
				value={filter.type}
				onValueChange={(next) => {
					if (next === "event" || next === "person") onChange({ ...filter, type: next, key: "" });
				}}
				items={TYPES}
			>
				{TYPES.map((type) => (
					<Select.Option key={type.value} value={type.value}>
						{type.label}
					</Select.Option>
				))}
			</Select>
			<Slot>
				<PropertyPicker
					project={project}
					type={filter.type}
					value={filter.key || null}
					label="Property"
					onChange={(key) => onChange({ ...filter, key })}
					onClear={() => onChange({ ...filter, key: "" })}
				/>
			</Slot>
			<Select
				label="Is"
				size="sm"
				value={filter.operator}
				onValueChange={(next) => {
					if (typeof next === "string" && next in OPERATORS)
						onChange({ ...filter, operator: next as Operator });
				}}
				items={OPERATOR_ITEMS}
			>
				{OPERATOR_ITEMS.map((operator) => (
					<Select.Option key={operator.value} value={operator.value}>
						{operator.label}
					</Select.Option>
				))}
			</Select>
			{!VALUELESS.includes(filter.operator) && (
				<Input
					label="Value"
					size="sm"
					value={filter.value}
					onChange={(event) => onChange({ ...filter, value: event.target.value })}
				/>
			)}
		</>
	);
}

const BREAKDOWNS = [
	{ value: "none", label: "None" },
	{ value: "event", label: "By an event's property" },
	{ value: "person", label: "By a person's property" },
];

function BreakdownChoice({
	project,
	layer,
	value,
	onChange,
}: {
	project: string;
	layer: Layer;
	value: BreakdownDraft;
	onChange: (value: BreakdownDraft) => void;
}) {
	const kept = typeof value === "object" && "kept" in value ? value : null;
	const one = typeof value === "object" && !("kept" in value) ? value : null;
	const items = [
		{ value: "own", label: BELOW[layer] },
		...BREAKDOWNS,
		...(kept
			? [{ value: "kept", label: describe({ breakdowns: kept.kept })[0] ?? "As saved" }]
			: []),
	];
	return (
		<Row gap="xs" alignItems="end" flexWrap>
			<Slot>
				<Select
					label="Breakdown"
					size="sm"
					value={kept ? "kept" : one ? one.type : value === "none" ? "none" : "own"}
					onValueChange={(next) => {
						if (next === "own") onChange(undefined);
						else if (next === "none") onChange("none");
						else if (next === "event" || next === "person")
							onChange({ type: next, property: one?.type === next ? one.property : "" });
					}}
					items={items}
				>
					{items.map((item) => (
						<Select.Option key={item.value} value={item.value}>
							{item.label}
						</Select.Option>
					))}
				</Select>
			</Slot>
			{one && (
				<Slot>
					<PropertyPicker
						project={project}
						type={one.type}
						value={one.property || null}
						label="Break down by"
						onChange={(property) => onChange({ ...one, property })}
						onClear={() => onChange({ ...one, property: "" })}
					/>
				</Slot>
			)}
		</Row>
	);
}
