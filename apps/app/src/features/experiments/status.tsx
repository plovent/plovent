import { Badge } from "@cloudflare/kumo/components/badge";

import type { Experiment } from "../../lib/api.ts";

const STATUS = {
	draft: { label: "Draft", variant: "secondary" },
	running: { label: "Running", variant: "info" },
	paused: { label: "Paused", variant: "warning" },
	stopped: { label: "Ended", variant: "secondary" },
} as const;

/** An experiment's status, as a badge. */
export function StatusBadge({ status }: { status: Experiment["status"] }) {
	const shown = STATUS[status];
	return <Badge variant={shown.variant}>{shown.label}</Badge>;
}

/** The statuses, by the word each is shown as. */
export const STATUS_WORDS: Record<Experiment["status"], string> = {
	draft: STATUS.draft.label,
	running: STATUS.running.label,
	paused: STATUS.paused.label,
	stopped: STATUS.stopped.label,
};
