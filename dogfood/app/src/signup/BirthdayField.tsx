/**
 * The signup form's birthday step: a date input that opens its picker as
 * soon as the step shows, so the visitor can choose a date at once.
 */

import { useEffect, useRef } from "react";

interface Props {
	value: string;
	onChange: (value: string) => void;
}

export function BirthdayField({ value, onChange }: Props) {
	const input = useRef<HTMLInputElement>(null);

	useEffect(() => {
		// Open the picker straight away: one tap fewer.
		input.current?.showPicker();
	}, []);

	return (
		<label>
			Birthday
			<input
				ref={input}
				type="date"
				value={value}
				onChange={(e) => onChange(e.target.value)}
				name="birthday"
			/>
		</label>
	);
}
