import { eventLabel } from "../lib/events.ts";
import { Mono } from "./cards.tsx";

/** An event by its label, its name as sent on hover; one without a label by its name, in the monospace face. */
export function EventName({ name }: { name: string }) {
	const label = eventLabel(name);
	return label === name ? <Mono>{name}</Mono> : <span title={name}>{label}</span>;
}
