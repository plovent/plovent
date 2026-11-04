import { Combobox } from "@cloudflare/kumo/components/combobox";

/**
 * One of the project's events, picked by typing any part of its name: the
 * busiest first, as the API lists them. A step's, or a new step's.
 */
export function EventPicker({
	events,
	value,
	onChange,
	onClear,
	label,
	placeholder = "Pick an event",
}: {
	events: readonly string[];
	value: string | null;
	onChange: (event: string) => void;
	/** Its clear button's: a step's takes the step out. */
	onClear?: () => void;
	/** Said to a screen reader, as the picker shows no label. */
	label: string;
	placeholder?: string;
}) {
	// The one picked stays a choice even where the list no longer names it.
	const items = value === null || events.includes(value) ? [...events] : [value, ...events];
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
				clearLabel={`Take out ${label.toLowerCase()}`}
				className="w-full"
			/>
			<Combobox.Content>
				<Combobox.Empty>No event by that name</Combobox.Empty>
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
