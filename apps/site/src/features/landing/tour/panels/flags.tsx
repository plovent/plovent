/**
 * The tour's flags stop: an experiment on an example site's sign-up button,
 * run in miniature. The visitor picks the rollout's rung and sees who gets
 * which page, yours among them; results come in a check at a time, fifteen
 * minutes to the second; and breaking the variant shows its guardrail trip,
 * cut it and pause the experiment on its own, and say so in the record.
 * Sample data throughout; the visitor's choices are captured as events.
 */

import "../../../../components/dashboard-demo/kumo.css";

import { Badge } from "@cloudflare/kumo/components/badge";
import { LayerCard } from "@cloudflare/kumo/components/layer-card";
import { useEffect, useReducer, useRef, useState } from "react";

import { CardHead } from "../../../../components/dashboard/cards.tsx";
import {
	DashboardBar,
	DashboardProject,
	DashboardShell,
} from "../../../../components/dashboard/shell.tsx";
import {
	type Change,
	ChangeList,
	FlagsAction,
	FlagsCell,
	FlagsGrid,
	GuardrailLine,
	groupOf,
	IntervalChart,
	PagePreview,
	PeopleGrid,
	PeopleKey,
	RolloutLadder,
} from "../../../../components/tour/flags-parts.tsx";
import { Box, Row, Stack, Text } from "@plovent/ui";
import { live } from "../../../../lib/live/live.ts";

const FLAG = "new-signup-cta";
const RUNGS = [0, 1, 5, 10, 25, 50, 100] as const;
/** Visitors a fifteen-minute check sees across the whole site. */
const TRAFFIC = 600;
/** Each variant's true conversion, and B's once it breaks. */
const RATE = { a: 0.04, b: 0.048, broken: 0.012 };
/** Exceptions per exposed person: as the page is, and where B's guardrail breaches. */
const BASE_EXCEPTIONS = 0.004;
const LIMIT = 0.02;
const CHECKS_SHOWN = 14;
const TICK_MS = 1000;

const fmt = new Intl.NumberFormat("en");
const pct = (v: number, digits = 1) => `${(v * 100).toFixed(digits)}%`;

/** A normal draw, for counts that wobble as real ones do. */
const gauss = () => {
	const u = 1 - Math.random();
	return Math.sqrt(-2 * Math.log(u)) * Math.cos(2 * Math.PI * Math.random());
};
const draw = (n: number, p: number) =>
	Math.max(0, Math.round(n * p + gauss() * Math.sqrt(n * p * (1 - p))));
const jitter = (v: number) => Math.max(0, v + gauss() * v * 0.08);

interface State {
	rollout: number;
	/** The rollout the guardrail cut B from, to restore. */
	before: number;
	broken: boolean;
	tripped: boolean;
	/** Checks since the panel opened, fifteen minutes each. */
	checks: number;
	n: { a: number; b: number };
	converted: { a: number; b: number };
	exceptions: { a: number[]; b: number[] };
	changes: Change[];
	nextId: number;
}

type Action =
	| { type: "check" }
	| { type: "rollout"; to: number }
	| { type: "break" }
	| { type: "restore" };

/** Day 3 of the experiment, 09:00, and fifteen minutes a check after. */
const when = (checks: number) => {
	const minutes = 9 * 60 + checks * 15;
	const day = 3 + Math.floor(minutes / 1440);
	const m = minutes % 1440;
	return `Day ${day}, ${String(Math.floor(m / 60)).padStart(2, "0")}:${String(m % 60).padStart(2, "0")}`;
};

const start = (): State => ({
	rollout: 10,
	before: 10,
	broken: false,
	tripped: false,
	checks: 0,
	n: { a: 2160, b: 2160 },
	converted: { a: 86, b: 104 },
	exceptions: {
		a: Array.from({ length: CHECKS_SHOWN }, () => jitter(BASE_EXCEPTIONS)),
		b: Array.from({ length: CHECKS_SHOWN }, () => jitter(BASE_EXCEPTIONS)),
	},
	changes: [
		{
			id: 0,
			who: "Your agent",
			what: "widened it from 5% to 10%",
			why: "Guardrails clear for 30 minutes.",
			when: "Day 3, 08:30",
		},
	],
	nextId: 1,
});

const keep = (values: readonly number[], next: number) => [...values, next].slice(-CHECKS_SHOWN);

function reduce(state: State, action: Action): State {
	switch (action.type) {
		case "check": {
			const each = Math.round((TRAFFIC * state.rollout) / 100 / 2);
			const lastB = state.exceptions.b.at(-1) ?? BASE_EXCEPTIONS;
			const b = state.broken ? Math.min(0.034, lastB + 0.005) : jitter(BASE_EXCEPTIONS);
			const next: State = {
				...state,
				checks: state.checks + 1,
				n: { a: state.n.a + each, b: state.n.b + each },
				converted: {
					a: state.converted.a + draw(each, RATE.a),
					b: state.converted.b + draw(each, state.broken ? RATE.broken : RATE.b),
				},
				// With no one exposed there is nothing to judge: the lines hold.
				exceptions:
					each === 0
						? state.exceptions
						: {
								a: keep(state.exceptions.a, jitter(BASE_EXCEPTIONS)),
								b: keep(state.exceptions.b, b),
							},
			};
			if (!state.broken || state.tripped || each === 0 || b < LIMIT) return next;
			return {
				...next,
				rollout: 0,
				before: state.rollout,
				tripped: true,
				changes: [
					{
						id: state.nextId,
						who: "Guardrails",
						what: `cut B and paused the experiment, ${state.rollout}% to 0%`,
						why: `Exceptions per exposed person: ${pct(b)} in B against ${pct(next.exceptions.a.at(-1) ?? BASE_EXCEPTIONS)} in A. Everyone gets A.`,
						when: when(next.checks),
					},
					...state.changes,
				],
				nextId: state.nextId + 1,
			};
		}
		case "rollout": {
			if (state.tripped || action.to === state.rollout) return state;
			return {
				...state,
				rollout: action.to,
				changes: [
					{
						id: state.nextId,
						who: "You",
						what: `${action.to > state.rollout ? "widened" : "narrowed"} it from ${state.rollout}% to ${action.to}%`,
						when: when(state.checks),
					},
					...state.changes,
				],
				nextId: state.nextId + 1,
			};
		}
		case "break":
			return state.broken ? state : { ...state, broken: true };
		case "restore":
			return {
				...state,
				broken: false,
				tripped: false,
				rollout: state.before,
				exceptions: { ...state.exceptions, b: keep(state.exceptions.b, BASE_EXCEPTIONS) },
				changes: [
					{
						id: state.nextId,
						who: "You",
						what: `fixed B and restored it at ${state.before}%`,
						when: when(state.checks),
					},
					...state.changes,
				],
				nextId: state.nextId + 1,
			};
		default:
			return state;
	}
}

/** Each variant's rate and its 95% interval, by the normal approximation. */
const interval = (converted: number, n: number) => {
	const p = n ? converted / n : 0;
	const half = n ? 1.96 * Math.sqrt((p * (1 - p)) / n) : 0;
	return { p, low: Math.max(0, p - half), high: p + half, variance: n ? (p * (1 - p)) / n : 0 };
};

export default function FlagsPanel() {
	const [state, dispatch] = useReducer(reduce, undefined, start);
	const [you] = useState(() => Math.floor(Math.random() * 100));
	const ladder = useRef<HTMLElement>(null);

	useEffect(() => {
		const timer = setInterval(() => dispatch({ type: "check" }), TICK_MS);
		return () => clearInterval(timer);
	}, []);

	const a = interval(state.converted.a, state.n.a);
	const b = interval(state.converted.b, state.n.b);
	const z = (b.p - a.p) / Math.sqrt(a.variance + b.variance || 1);
	const verdict = state.tripped
		? {
				label: "Keep the control",
				variant: "warning" as const,
				line: "B made a guardrail metric worse, so it was cut. A cut variant stays cut until a person restores it.",
			}
		: z >= 1.96
			? {
					label: "Ship the variant",
					variant: "success" as const,
					line: "B converts better, beyond the interval's doubt.",
				}
			: {
					label: "Keep it running",
					variant: "info" as const,
					line:
						b.p > a.p
							? "B is ahead early. Early results can turn back, so wait for the sample."
							: "No result yet.",
				};
	const lastB = state.exceptions.b.at(-1) ?? 0;
	const lastA = state.exceptions.a.at(-1) ?? 0;
	const guard = state.tripped
		? { label: "B cut", variant: "error" as const }
		: state.rollout === 0
			? { label: "Not checked", variant: "neutral" as const }
			: { label: "Watching", variant: "secondary" as const };
	const yours = groupOf(you, state.rollout);

	const setRollout = (to: number) => {
		if (state.tripped || to === state.rollout) return;
		dispatch({ type: "rollout", to });
		live.capture("tour_flag_rollout", { flag: FLAG, from: state.rollout, to }, ladder.current);
	};

	return (
		<DashboardShell>
			<DashboardBar>
				<DashboardProject
					name="Example project"
					badge={<Badge variant="info">Sample data</Badge>}
				/>
				<Row alignItems="center" gap="s">
					<Text tone="muted" variant="small">
						Experiment on <code>{FLAG}</code>
					</Text>
					<Badge variant={state.tripped ? "warning" : state.rollout ? "success" : "neutral"}>
						{state.tripped ? "Paused" : state.rollout ? "Running" : "Not enrolling"}
					</Badge>
				</Row>
			</DashboardBar>
			<FlagsGrid>
				<FlagsCell wide>
					<LayerCard>
						<CardHead title="Rollout" aside="Split 50/50 between A and B" />
						<LayerCard.Primary className="flex flex-col gap-4">
							<Box ref={ladder}>
								<RolloutLadder
									rungs={RUNGS}
									value={state.rollout}
									disabled={state.tripped}
									onChange={setRollout}
								/>
							</Box>
							<Stack gap="s">
								<PeopleGrid rollout={state.rollout} you={you} />
								<PeopleKey rollout={state.rollout} />
							</Stack>
							<Row gap="m">
								<Box width="full" minWidth="0">
									<PagePreview variant="a" yours={yours !== "b"} broken={false} />
								</Box>
								<Box width="full" minWidth="0">
									<PagePreview variant="b" yours={yours === "b"} broken={state.broken} />
								</Box>
							</Row>
						</LayerCard.Primary>
					</LayerCard>
				</FlagsCell>
				<FlagsCell>
					<LayerCard>
						<CardHead
							title="Results"
							aside={<Badge variant={verdict.variant}>{verdict.label}</Badge>}
						/>
						<LayerCard.Primary className="flex flex-col gap-4">
							<Stack gap="s">
								<Text variant="small" tone="muted">
									Sign-up conversion, with its 95% interval
								</Text>
								<IntervalChart
									rows={[
										{
											label: "A, control",
											group: "a",
											rate: a.p,
											low: a.low,
											high: a.high,
											display: `${pct(a.p, 2)} of ${fmt.format(state.n.a)}`,
										},
										{
											label: "B, variant",
											group: "b",
											rate: b.p,
											low: b.low,
											high: b.high,
											display: `${pct(b.p, 2)} of ${fmt.format(state.n.b)}`,
										},
									]}
								/>
								<Text variant="small" tone="muted" wrap="pretty">
									{verdict.line}
								</Text>
							</Stack>
							<Stack gap="xs" borderTop="dashed" paddingTop="m">
								<Row alignItems="center" justifyContent="between" gap="s">
									<Text variant="small" tone="ink">
										Guardrail: exceptions per exposed person
									</Text>
									<Badge variant={guard.variant}>{guard.label}</Badge>
								</Row>
								<GuardrailLine a={state.exceptions.a} b={state.exceptions.b} limit={LIMIT} />
								<Text variant="small" tone="muted" tabular>
									B {pct(lastB)}, A {pct(lastA)}. Checked every 15 minutes, here a second each.
								</Text>
							</Stack>
							<Row gap="s" flexWrap>
								{state.tripped ? (
									<FlagsAction
										onClick={() => {
											dispatch({ type: "restore" });
											live.capture("tour_flag_restored", { flag: FLAG, to: state.before });
										}}
									>
										Fix B and restore it
									</FlagsAction>
								) : (
									<FlagsAction
										tone="danger"
										disabled={state.broken || state.rollout === 0}
										onClick={() => {
											dispatch({ type: "break" });
											live.capture("tour_flag_broken", { flag: FLAG, rollout: state.rollout });
										}}
									>
										{state.broken ? "B is throwing errors…" : "Break the variant"}
									</FlagsAction>
								)}
							</Row>
						</LayerCard.Primary>
					</LayerCard>
					<LayerCard>
						<CardHead title="Changes" aside="Each one can be put back" />
						<LayerCard.Primary>
							<ChangeList changes={state.changes.slice(0, 4)} />
						</LayerCard.Primary>
					</LayerCard>
				</FlagsCell>
			</FlagsGrid>
			<Box paddingX="l" paddingBottom="l">
				<Text variant="small" tone="muted" wrap="pretty">
					Flags kept in Cloudflare Flagship can stay there: Plovent measures them, and Flagship
					widens and rolls them back.
				</Text>
			</Box>
		</DashboardShell>
	);
}
