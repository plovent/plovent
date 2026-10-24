/**
 * A choice of two or three, side by side in one pill: the calculator's
 * monthly or yearly billing. Each option is a toggle button, pressed when chosen.
 */
export function Segmented<Value extends string>({
	label,
	options,
	value,
	onChange,
}: {
	/** What the choice is, for a screen reader. */
	label: string;
	options: ReadonlyArray<{ value: Value; label: string }>;
	value: Value;
	onChange: (value: Value) => void;
}) {
	return (
		<fieldset className="m-0 inline-flex min-w-0 rounded-corner border border-dashed border-line-strong p-0.5 text-small">
			<legend className="sr-only">{label}</legend>
			{options.map((option) => (
				<button
					key={option.value}
					type="button"
					aria-pressed={option.value === value}
					onClick={() => onChange(option.value)}
					className="press cursor-pointer rounded-corner px-3 py-1.5 text-muted transition-colors duration-150 ease-gentle hover:text-ink aria-pressed:bg-raised aria-pressed:text-strong aria-pressed:shadow-hairline"
				>
					{option.label}
				</button>
			))}
		</fieldset>
	);
}
