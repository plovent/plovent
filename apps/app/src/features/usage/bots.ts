/**
 * What the Usage page's Bots card says of the bot filter's audit (API.md
 * §4.9): the month's and today's events left out and marked, each with its
 * share of the daily quota, from one answer read from the month's first day.
 */

import type { BotAudit } from "../../lib/api.ts";

/** Events left out or marked, and their share of the quota over the days they span, 0 to 1. */
export interface Spent {
	events: number;
	/** Null where the project has no quota. */
	quota: number | null;
}

export interface BotSpend {
	month: { dropped: Spent; marked: Spent };
	today: { dropped: Spent; marked: Spent };
}

const DAY_MS = 86_400_000;

/** The UTC month's first day, `YYYY-MM-DD`, that `now` is in: what the card asks from. */
export const monthStart = (now: number) => `${new Date(now).toISOString().slice(0, 7)}-01`;

/** Whole UTC days from one to another, both included. */
const daysFrom = (from: string, to: string) =>
	Math.round((Date.parse(`${to}T00:00:00Z`) - Date.parse(`${from}T00:00:00Z`)) / DAY_MS) + 1;

/**
 * The month's and today's events left out and marked, from an answer read
 * from the month's first day to today: each share of the quota over the
 * days it spans, the month's so far and today's one.
 */
export function botSpend(audit: BotAudit): BotSpend {
	const quota = audit.daily_event_quota;
	const share = (events: number, days: number) =>
		quota === null || quota <= 0 || days <= 0 ? null : events / (quota * days);
	const days = daysFrom(audit.from, audit.to);
	const today = audit.days.find((day) => day.day === audit.to);
	const spent = (events: number, over: number): Spent => ({ events, quota: share(events, over) });
	return {
		month: {
			dropped: spent(audit.totals.dropped, days),
			marked: spent(audit.totals.marked, days),
		},
		today: {
			dropped: spent(today?.dropped ?? 0, 1),
			marked: spent(today?.marked ?? 0, 1),
		},
	};
}

/** A sender's label: its name, its reason where nothing named it, or the rest. */
export function senderLabel(row: { name: string | null; kind: "bot" | "reason" | "other" }) {
	if (row.kind === "other" || row.name === null) return "Others";
	return row.kind === "reason" ? `Unnamed (${row.name.replaceAll("_", " ")})` : row.name;
}

/** A network's label: its organisation and ASN, none known, or the rest. */
export function networkLabel(row: {
	asn: number | null;
	as_organization: string | null;
	kind: "network" | "unknown" | "other";
}) {
	if (row.kind === "other") return "Others";
	if (row.kind === "unknown" || row.asn === null) return "Unknown, or a server's";
	return row.as_organization ? `${row.as_organization} (AS${row.asn})` : `AS${row.asn}`;
}
