/**
 * What each card of the Connections page has beside its own list: its state
 * in a word at its head, so the page is read without opening anything, and
 * its form behind the button that asks for it, as most visits come to look.
 */

import { Badge } from "@cloudflare/kumo/components/badge";
import { Button } from "@cloudflare/kumo/components/button";
import { PlusIcon } from "@phosphor-icons/react";
import { Row, Stack } from "@plovent/ui";
import { type ReactNode, useState } from "react";

/** A form shown once its button asks for it, and until it's closed: what it says once sent stays in sight. */
export function Behind({
	label,
	icon,
	children,
}: {
	label: string;
	icon?: ReactNode;
	children: ReactNode;
}) {
	const [open, setOpen] = useState(false);
	if (!open)
		return (
			<Row>
				<Button
					size="sm"
					variant="secondary"
					icon={icon ?? <PlusIcon />}
					onClick={() => setOpen(true)}
				>
					{label}
				</Button>
			</Row>
		);
	return (
		<Stack gap="s">
			<Row justifyContent="end">
				<Button size="sm" variant="ghost" onClick={() => setOpen(false)}>
					Close
				</Button>
			</Row>
			{children}
		</Stack>
	);
}

export interface Standing {
	label: string;
	tone: "success" | "warning" | "secondary";
}

/** A card's state from its connections': what needs a person first, then what's read, then what isn't. */
export function standingOf(statuses: readonly string[]): Standing {
	const count = (status: string) => statuses.filter((one) => one === status).length;
	if (count("needs_setup") > 0) return { label: "Needs setup", tone: "warning" };
	if (count("active") > 0)
		return {
			label: statuses.length === 1 ? "Connected" : `${count("active")} connected`,
			tone: "success",
		};
	return { label: statuses.length > 0 ? "Paused" : "Not connected", tone: "secondary" };
}

/** A card's state at its head; nothing while it's read, or where the deployment has none to say. */
export function Stands({ standing }: { standing: Standing | null }) {
	return standing && <Badge variant={standing.tone}>{standing.label}</Badge>;
}
