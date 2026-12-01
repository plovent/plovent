import { useLatestTweak } from "../../lib/tweaks.ts";
import { InlineBadge } from "./cards.tsx";

const MONO = "whitespace-nowrap font-mono text-xs";

/**
 * What your agent decided lately, sample rows under the limits a project sets
 * (steps of 1, 5, 10, 25 and 50%, a cap it asks you past), and, once it has
 * changed this page, that change on top, with its reason.
 */
const DECISIONS: ReadonlyArray<{
	flag: string;
	what: string;
	why: string;
	badge: { variant: "success" | "warning" | "info"; label: string };
	ago: string;
}> = [
	{
		flag: "new-signup-cta",
		what: "10% → 25%",
		why: "Sign-ups up 12%, errors flat",
		badge: { variant: "success", label: "Widened" },
		ago: "2h",
	},
	{
		flag: "pricing-table",
		what: "50% → 100%",
		why: "Past your 50% cap, so it asks you",
		badge: { variant: "info", label: "Approval" },
		ago: "3h",
	},
	{
		flag: "hero-headline",
		what: "held at 5%",
		why: "Largest paint 300 ms slower in the variant",
		badge: { variant: "warning", label: "Held" },
		ago: "5h",
	},
];

export function AgentLog() {
	const latest = useLatestTweak();
	const rows = latest ? DECISIONS.slice(0, 2) : DECISIONS;
	return (
		<ul className="m-0 flex list-none flex-col gap-3 p-0">
			{latest && (
				<li className="-mx-2 grid gap-0.5 rounded-md bg-agent-change/10 px-2 py-1.5">
					<span className="flex items-center justify-between gap-2 text-sm text-kumo-default">
						<span className="font-medium">This page</span>
						<InlineBadge variant="primary">Changed</InlineBadge>
					</span>
					<span className="text-xs text-kumo-subtle">Just now: {latest.why}</span>
				</li>
			)}
			{rows.map((row) => (
				<li key={row.flag} className="grid gap-0.5">
					<span className="flex items-center justify-between gap-2 text-sm text-kumo-default">
						<span className="min-w-0 truncate">
							<span className={MONO}>{row.flag}</span> {row.what}
						</span>
						<InlineBadge variant={row.badge.variant}>{row.badge.label}</InlineBadge>
					</span>
					<span className="text-xs text-kumo-subtle">
						{row.why} · {row.ago} ago
					</span>
				</li>
			))}
		</ul>
	);
}
