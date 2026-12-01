/**
 * The tour's alerts stop: an alert on an example site's sign-ups per hour,
 * an hour to a second and a half. The visitor drags the threshold and ships a
 * deploy; the deploy is marked on the chart, the line moves after it, and when
 * an hour's check finds it under the threshold the alert fires and its webhook
 * is delivered, the payload shaped as Plovent's default webhook sends a firing.
 * Sample data throughout; the visitor's choices are captured as events.
 */

import "../../../../components/dashboard-demo/kumo.css";

import { Badge } from "@cloudflare/kumo/components/badge";
import { LayerCard } from "@cloudflare/kumo/components/layer-card";
import { useEffect, useReducer, useRef } from "react";

import { CardHead, SeriesLegend } from "../../../../components/dashboard/cards.tsx";
import {
	DashboardBar,
	DashboardProject,
	DashboardShell,
} from "../../../../components/dashboard/shell.tsx";
import {
	AlertChart,
	AlertsAction,
	AlertsCell,
	AlertsGrid,
	type Deploy,
	Payload,
	type Point,
	RequestLine,
	Waiting,
} from "../../../../components/tour/alerts-parts.tsx";
import { Box, Row, Stack, Text } from "@plovent/ui";
import { live } from "../../../../lib/live/live.ts";

const HOURS = 24;
const TICK_MS = 1500;
const HOUR_MS = 3_600_000;
const NORMAL = 44;
const BROKEN = 13;
const ENDPOINT = "https://hooks.example.com/plovent-alerts";
const ALERT = {
	id: "0193c7f1-5b2e-7c40-9a61-2f0e8d4b7a13",
	name: "Sign-ups dropped",
	insight: "Sign-ups per hour",
	insightId: "kT9cW2xq",
};
const RELEASES = ["7c41e9a", "b02f6d1", "e95a3c8", "41d7b2f", "c3088ea", "9f1e64d"];

const hour = new Intl.DateTimeFormat("en-GB", { hour: "2-digit", minute: "2-digit" });

/** A normal draw, for counts that wobble as real ones do. */
const gauss = () => {
	const u = 1 - Math.random();
	return Math.sqrt(-2 * Math.log(u)) * Math.cos(2 * Math.PI * Math.random());
};

/** Python's `isoformat()` of a UTC time, as the firing event's `last_checked_at` is written. */
const pythonIso = (ms: number) => `${new Date(ms).toISOString().slice(0, -1)}000+00:00`;
/** Python's float, as a breach writes its numbers: 14.0, not 14. */
const pyFloat = (v: number) => (Number.isInteger(v) ? `${v}.0` : String(v));

interface Delivery {
	id: string;
	at: string;
	ms: number;
	breach: string;
	json: string;
}

interface State {
	/** When the first point's hour began. */
	base: number;
	points: Point[];
	/** Where sign-ups are heading: the page as it was, or broken by a deploy. */
	target: number;
	deploys: Deploy[];
	releases: number;
	threshold: number;
	firing: boolean;
	deliveries: Delivery[];
}

type Action =
	| { type: "hour" }
	| { type: "threshold"; value: number }
	| { type: "deploy"; release: string };

const at = (base: number, id: number) => base + id * HOUR_MS;

const next = (prev: number, target: number, id: number) =>
	Math.max(0, Math.round(prev + (target - prev) * 0.55 + Math.sin(id / 3.8) * 2 + gauss() * 2.6));

const start = (): State => {
	const now = Date.now();
	const base = now - (now % HOUR_MS) - (HOURS - 1) * HOUR_MS;
	const points: Point[] = [];
	let value = NORMAL;
	for (let id = 0; id < HOURS; id++) {
		value = next(value, NORMAL, id);
		points.push({ id, value, label: hour.format(at(base, id)) });
	}
	return {
		base,
		points,
		target: NORMAL,
		deploys: [],
		releases: 0,
		threshold: 30,
		firing: false,
		deliveries: [],
	};
};

/** The firing as the default webhook sends it: the event, and no person. */
const delivery = (state: State, point: Point): Delivery => {
	const checked = at(state.base, point.id + 1) + 3118;
	const breach = `The insight value (Sign-ups) for previous hour (${pyFloat(point.value)}) is less than lower threshold (${pyFloat(state.threshold)})`;
	const body = {
		event: {
			uuid: crypto.randomUUID(),
			event: "$insight_alert_firing",
			elements_chain: "",
			distinct_id: "team_example",
			properties: {
				alert_id: ALERT.id,
				alert_name: ALERT.name,
				project_name: "Example project",
				insight_name: ALERT.insight,
				insight_id: ALERT.insightId,
				state: "Firing",
				last_checked_at: pythonIso(checked),
				alert_mode: "threshold",
				detector_type: null,
				ensemble_operator: null,
				breaches: breach,
			},
			timestamp: new Date(checked + 86).toISOString(),
			captured_at: null,
			url: "",
		},
		person: null,
	};
	return {
		id: body.event.uuid,
		at: hour.format(checked),
		ms: 90 + Math.round(Math.random() * 90),
		breach,
		json: JSON.stringify(body, null, 2),
	};
};

function reduce(state: State, action: Action): State {
	switch (action.type) {
		case "hour": {
			const last = state.points.at(-1);
			if (!last) return state;
			const id = last.id + 1;
			const point = {
				id,
				value: next(last.value, state.target, id),
				label: hour.format(at(state.base, id)),
			};
			const points = [...state.points.slice(1), point];
			const first = points[0]?.id ?? 0;
			const after = { ...state, points, deploys: state.deploys.filter((d) => d.after > first) };
			// The hourly check reads the hour just ended: under the threshold, it fires, once.
			const under = point.value < state.threshold;
			if (under && !state.firing)
				return {
					...after,
					firing: true,
					deliveries: [delivery(state, point), ...state.deliveries].slice(0, 5),
				};
			return { ...after, firing: under };
		}
		case "threshold":
			return { ...state, threshold: action.value };
		case "deploy": {
			const last = state.points.at(-1);
			if (!last) return state;
			return {
				...state,
				target: state.target === NORMAL ? BROKEN : NORMAL,
				releases: state.releases + 1,
				deploys: [...state.deploys, { after: last.id + 1, release: action.release }],
			};
		}
		default:
			return state;
	}
}

export default function AlertsPanel() {
	const [state, dispatch] = useReducer(reduce, undefined, start);
	const ship = useRef<HTMLElement>(null);

	useEffect(() => {
		const timer = setInterval(() => dispatch({ type: "hour" }), TICK_MS);
		return () => clearInterval(timer);
	}, []);

	const broken = state.target === BROKEN;
	const latest = state.deliveries[0];
	const release = RELEASES[state.releases % RELEASES.length] ?? "7c41e9a";

	return (
		<DashboardShell>
			<DashboardBar>
				<DashboardProject
					name="Example project"
					badge={<Badge variant="info">Sample data</Badge>}
				/>
				<Row alignItems="center" gap="s">
					<Text tone="muted" variant="small">
						Alert: {ALERT.name}
					</Text>
					<Badge variant={state.firing ? "error" : "success"}>
						{state.firing ? "Firing" : "Not firing"}
					</Badge>
				</Row>
			</DashboardBar>
			<AlertsGrid>
				<AlertsCell wide>
					<LayerCard>
						<CardHead
							title={ALERT.insight}
							aside={<SeriesLegend series={[{ label: "Sign-ups", color: 1 }]} />}
						/>
						<LayerCard.Primary className="flex flex-col gap-3">
							<AlertChart
								points={state.points}
								deploys={state.deploys}
								threshold={state.threshold}
								onThreshold={(value) => dispatch({ type: "threshold", value })}
								onThresholdSet={(value) =>
									live.capture("tour_alert_threshold", { threshold: value })
								}
							/>
							<Row alignItems="center" gap="m" flexWrap>
								<Box ref={ship}>
									<AlertsAction
										onClick={() => {
											dispatch({ type: "deploy", release });
											live.capture(
												"tour_alert_deploy",
												{ release, change: broken ? "fix" : "regression" },
												ship.current,
											);
										}}
									>
										{broken ? "Ship the fix" : "Ship a deploy"}
									</AlertsAction>
								</Box>
								<Text variant="small" tone="muted" wrap="pretty">
									Drag the red line to set the threshold. Checked hourly; here an hour passes in a
									second and a half.
								</Text>
							</Row>
						</LayerCard.Primary>
					</LayerCard>
				</AlertsCell>
				<AlertsCell>
					<LayerCard>
						<CardHead
							title="Webhook deliveries"
							aside={
								state.deliveries.length
									? `${state.deliveries.length} sent`
									: `When under ${state.threshold} an hour`
							}
						/>
						<LayerCard.Primary className="flex flex-col gap-3">
							{latest ? (
								<>
									<RequestLine endpoint={ENDPOINT} status={200} ms={latest.ms} at={latest.at} />
									<Text variant="small" tone="ink" wrap="pretty">
										{latest.breach}.
									</Text>
									<Payload key={latest.id} json={latest.json} />
								</>
							) : (
								<Waiting>
									Nothing sent yet. Ship a deploy, or drag the line above the sign-ups: when an hour
									comes in under it, the alert fires and its webhook gets the event.
								</Waiting>
							)}
							{state.deliveries.length > 1 && (
								<Stack gap="2xs">
									{state.deliveries.slice(1).map((d) => (
										<Text key={d.id} variant="small" tone="muted" tabular>
											{d.at} · POST · 200 · {d.ms} ms
										</Text>
									))}
								</Stack>
							)}
						</LayerCard.Primary>
					</LayerCard>
				</AlertsCell>
			</AlertsGrid>
		</DashboardShell>
	);
}
