import type { KeyboardEvent, Ref } from "react";

/**
 * A field for code, SQL say: Kumo's text area as its input draws it, in the
 * monospace face, as tall as the code up to a screen's worth, and no
 * spelling marked.
 */
export function CodeArea({
	label,
	value,
	maxLength,
	onChange,
	onKeyDown,
	fieldRef,
}: {
	/** Said to a screen reader, as the field shows no label. */
	label: string;
	value: string;
	maxLength?: number;
	onChange: (value: string) => void;
	onKeyDown?: (event: KeyboardEvent<HTMLTextAreaElement>) => void;
	/** The field, for whoever writes in at its cursor. */
	fieldRef?: Ref<HTMLTextAreaElement>;
}) {
	return (
		<textarea
			ref={fieldRef}
			aria-label={label}
			className="kumo-input-placeholder field-sizing-content min-h-40 max-h-screen w-full resize-y rounded-lg border-0 bg-kumo-control px-3 py-2 font-mono text-sm text-kumo-default ring ring-kumo-line outline-none focus:outline-none focus:ring-2 focus:ring-kumo-focus/50"
			spellCheck={false}
			autoCapitalize="off"
			autoCorrect="off"
			value={value}
			maxLength={maxLength}
			onChange={(event) => onChange(event.target.value)}
			onKeyDown={onKeyDown}
		/>
	);
}
