/**
 * The tour's agent stop: an MCP session, time-compressed, in which your agent
 * reads how sign-ups are doing and widens a flag a rung at a time, held to the
 * project's limits, until the ceiling refuses it and the refusal becomes a
 * change request the visitor approves or denies. Beside it, what your agent
 * has really changed on this page, from lib/tweaks.ts, each with its undo.
 * The session is a script with the server's real tool names and words; the
 * page's changes are this visit's own.
 */

import "../../../../components/dashboard-demo/kumo.css";

import { Badge } from "@cloudflare/kumo/components/badge";
import { LayerCard } from "@cloudflare/kumo/components/layer-card";
import { useEffect, useState } from "react";

import { CardHead } from "../../../../components/dashboard/cards.tsx";
import {
	DashboardBar,
	DashboardProject,
	DashboardShell,
} from "../../../../components/dashboard/shell.tsx";
import {
	AgentAction,
	AgentCell,
	AgentGrid,
	AgentLadder,
	ApprovalCard,
	type Line,
	PageChanges,
	Transcript,
} from "../../../../components/tour/agent-parts.tsx";
import { Row, Text } from "@plovent/ui";
import { live } from "../../../../lib/live/live.ts";
import { tweaks, useTweaks } from "../../../../lib/tweaks.ts";

const FLAG = "new-signup-cta";
const RUNGS = [1, 5, 10, 25, 50, 100] as const;
const CEILING = 50;
const REQUEST = 14;

const guardrails = (): Line => ({
	kind: "call",
	tool: "guardrails",
	args: `{ "key": "${FLAG}" }`,
	result: "Cleared. Exceptions per exposed person: 0.4% with the flag, 0.4% without.",
});

const widen = (from: number, to: number, reason?: string): Line => ({
	kind: "call",
	tool: "update_flag",
	args: `{ "key": "${FLAG}", "action": "rollout", "rollout_percentage": ${to}${reason ? `, "reason": "${reason}"` : ""} }`,
	result: `${from}% → ${to}%. Recorded, and can be put back.`,
});

const later: Line = { kind: "gap", text: "30 minutes later" };

/** The session, each line with the rollout it leaves the flag at. */
const SCRIPT: ReadonlyArray<{ line: Line; rollout: number }> = [
	{ line: { kind: "ask", text: `Widen ${FLAG} while its guardrails hold.` }, rollout: 1 },
	{
		line: {
			kind: "call",
			tool: "insight_answer",
			args: '{ "id": "kT9cW2xq" }',
			result: "Sign-ups per hour: 44 on average this week, steady.",
		},
		rollout: 1,
	},
	{ line: guardrails(), rollout: 1 },
	{ line: widen(1, 5, "Guardrails cleared at 1%."), rollout: 5 },
	{ line: later, rollout: 5 },
	{ line: guardrails(), rollout: 5 },
	{ line: widen(5, 10), rollout: 10 },
	{ line: later, rollout: 10 },
	{ line: guardrails(), rollout: 10 },
	{ line: widen(10, 25), rollout: 25 },
	{ line: later, rollout: 25 },
	{ line: guardrails(), rollout: 25 },
	{ line: widen(25, 50), rollout: 50 },
	{ line: later, rollout: 50 },
	{ line: guardrails(), rollout: 50 },
	{
		line: {
			kind: "call",
			tool: "update_flag",
			args: `{ "key": "${FLAG}", "action": "rollout", "rollout_percentage": 100 }`,
			result: `Not changed: 100% is past this project's ceiling for limited credentials, ${CEILING}%. This project asks a person instead: change request ${REQUEST} waits for one.`,
			tone: "refused",
		},
		rollout: 50,
	},
];

/** How long each line waits before it shows: a gap stands for half an hour, so it lingers. */
const delay = (line: Line | undefined) => (line?.kind === "gap" ? 1100 : 750);

type Decision = "approved" | "denied" | null;

export default function AgentPanel() {
	const [shown, setShown] = useState(1);
	const [decision, setDecision] = useState<Decision>(null);
	const made = useTweaks();

	useEffect(() => {
		if (shown >= SCRIPT.length) return;
		const timer = setTimeout(() => setShown((n) => n + 1), delay(SCRIPT[shown]?.line));
		return () => clearTimeout(timer);
	}, [shown]);

	const done = shown >= SCRIPT.length;
	const lines = SCRIPT.slice(0, shown).map((step) => step.line);
	if (decision)
		lines.push({
			kind: "note",
			tone: decision === "approved" ? "ok" : "refused",
			text:
				decision === "approved"
					? `You approved change request ${REQUEST}: ${FLAG} is at 100%, the change made as yours and recorded.`
					: `You denied change request ${REQUEST}: ${FLAG} stays at ${CEILING}%.`,
		});
	const rollout =
		decision === "approved" ? 100 : (SCRIPT[Math.min(shown, SCRIPT.length) - 1]?.rollout ?? 1);
	const decide = (answer: "approved" | "denied") => {
		setDecision(answer);
		live.capture("tour_agent_request", { decision: answer, flag: FLAG });
	};
	const changes = [...made].reverse().map(([slot, tweak]) => ({ slot, why: tweak.why }));

	return (
		<DashboardShell>
			<DashboardBar>
				<DashboardProject
					name="Example project"
					badge={<Badge variant="info">Sample data</Badge>}
				/>
				<Row alignItems="center" gap="s">
					<Text tone="muted" variant="small">
						Your agent, on the <code>agent</code> template
					</Text>
					<Badge variant={done && !decision ? "warning" : "secondary"}>
						{done && !decision ? "1 waiting for you" : "Limited"}
					</Badge>
				</Row>
			</DashboardBar>
			<AgentGrid>
				<AgentCell wide>
					<LayerCard>
						<CardHead title="MCP session" aside="Half-hours shown as a second" />
						<LayerCard.Primary className="flex flex-col gap-3">
							<AgentLadder rungs={RUNGS} ceiling={CEILING} reached={rollout} />
							<Transcript lines={lines}>
								{done && !decision && (
									<ApprovalCard
										what={`Widen ${FLAG} from ${CEILING}% to 100%.`}
										why={`guardrails cleared at every rung from 1% to ${CEILING}% over two hours.`}
										onApprove={() => decide("approved")}
										onDeny={() => decide("denied")}
									/>
								)}
							</Transcript>
							{decision && (
								<Row>
									<AgentAction
										onClick={() => {
											setDecision(null);
											setShown(1);
										}}
									>
										Run it again
									</AgentAction>
								</Row>
							)}
						</LayerCard.Primary>
					</LayerCard>
				</AgentCell>
				<AgentCell>
					<LayerCard>
						<CardHead
							title="On this page"
							aside={changes.length ? `${changes.length} by your agent` : "Nothing yet"}
						/>
						<LayerCard.Primary className="flex flex-col gap-3">
							<PageChanges
								changes={changes}
								onUndo={(slot) => {
									tweaks.undo(slot);
									live.capture("tour_agent_undo", { slot });
								}}
							/>
							<Text variant="small" tone="muted" wrap="pretty">
								Every change your agent makes is recorded and can be undone. Changes to your site's
								code go through a pull request, and its review is yours.
							</Text>
						</LayerCard.Primary>
					</LayerCard>
				</AgentCell>
			</AgentGrid>
		</DashboardShell>
	);
}
