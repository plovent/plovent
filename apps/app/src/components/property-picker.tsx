import { Combobox } from "@cloudflare/kumo/components/combobox";
import { useQuery } from "@tanstack/react-query";

import { properties } from "../lib/queries.ts";

/**
 * One of the project's properties, an event's or a person's, picked by
 * typing any part of its name: the team's verified and the commonest first,
 * as the API lists them. Listed once the picker is shown, without holding
 * the screen: the list reads a week of events.
 */
export function PropertyPicker({
	project,
	type,
	value,
	onChange,
	onClear,
	label,
	placeholder = "Pick a property",
	numeric = false,
}: {
	project: string;
	type: "event" | "person";
	value: string | null;
	onChange: (property: string) => void;
	onClear?: () => void;
	/** Said to a screen reader, as the picker shows no label. */
	label: string;
	placeholder?: string;
	/** Numbers alone, for a sum or an average. */
	numeric?: boolean;
}) {
	const { data = [], isPending, isError } = useQuery(properties(project, type));
	const names = data.filter((one) => !numeric || one.is_numerical).map((one) => one.name);
	// The one picked stays a choice even where the list no longer names it.
	const items = value === null || names.includes(value) ? names : [value, ...names];
	return (
		<Combobox
			items={items}
			value={value}
			onValueChange={(next) => {
				if (typeof next === "string" && next !== "") onChange(next);
				else if (next === null) onClear?.();
			}}
			size="sm"
		>
			<Combobox.TriggerInput
				placeholder={placeholder}
				aria-label={label}
				clearLabel={`Clear ${label.toLowerCase()}`}
				className="w-full"
			/>
			<Combobox.Content>
				<Combobox.Empty>
					{isPending
						? "Listing the properties…"
						: isError
							? "The properties couldn't be listed"
							: "No property by that name"}
				</Combobox.Empty>
				<Combobox.List>
					{(item: string) => (
						<Combobox.Item key={item} value={item}>
							<span className="font-mono text-xs">{item}</span>
						</Combobox.Item>
					)}
				</Combobox.List>
			</Combobox.Content>
		</Combobox>
	);
}
