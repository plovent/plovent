import { Select } from "@cloudflare/kumo/components/select";

/** One of a few by its label, picked from a small menu: a list's sort or a filter. `quiet` keeps the label for a screen reader. */
export function Choice({
	label,
	value,
	choices,
	onChange,
	quiet,
}: {
	label: string;
	value: string;
	choices: Record<string, string>;
	onChange: (value: string) => void;
	quiet?: boolean;
}) {
	const items = Object.entries(choices).map(([key, text]) => ({ value: key, label: text }));
	return (
		<Select
			{...(quiet ? { "aria-label": label } : { label })}
			size="sm"
			value={value}
			onValueChange={(next) => {
				if (typeof next === "string" && next in choices) onChange(next);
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
