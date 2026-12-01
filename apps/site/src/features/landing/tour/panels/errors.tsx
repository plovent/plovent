/**
 * The tour's errors panel: the visitor throws an error, and sees the issue
 * page it becomes. The error is real, made in this page and caught where it
 * is made, so its message and stack are this browser's own; it never reaches
 * the page's own error tracking. What is sent is a `tour_error_thrown` event.
 */

import "../../../../components/dashboard-demo/kumo.css";

import { Badge } from "@cloudflare/kumo/components/badge";
import { Button } from "@cloudflare/kumo/components/button";
import { LayerCard } from "@cloudflare/kumo/components/layer-card";
import { Tabs } from "@cloudflare/kumo/components/tabs";
import { Text as KumoText } from "@cloudflare/kumo/components/text";
import { useEffect, useState, useSyncExternalStore } from "react";
import { release } from "virtual:plovent/release";

import { CardHead } from "../../../../components/dashboard/cards.tsx";
import {
	DashboardBar,
	DashboardMain,
	DashboardProject,
	DashboardShell,
} from "../../../../components/dashboard/shell.tsx";
import {
	AboutList,
	IssueRow,
	IssueStat,
	IssueStats,
	StackFrames,
} from "../../../../components/tour/errors-issue.tsx";
import { Box, Row, Stack } from "@plovent/ui";
import { live } from "../../../../lib/live/live.ts";
import {
	type Issue,
	issueStore,
	type SampleKind,
	sourceFrames,
	thrownFrames,
} from "./errors-data.ts";

const fmt = new Intl.NumberFormat("en");
const VIEWS = [
	{ value: "source", label: "Source" },
	{ value: "minified", label: "Minified" },
];

/** Others' issues beside the visitor's, so the list reads as a list: sample figures, not this site's. */
const SAMPLE_ISSUES = [
	{
		type: "TypeError",
		message: "Failed to fetch dynamically imported module",
		meta: "38 occurrences · 29 people · 6 min ago",
	},
	{
		type: "Script error.",
		message: "",
		meta: "Cross-origin, no stack · 112 occurrences · 61 people",
	},
];

/** The release this build is, short: a commit's first seven characters. */
const releaseName = () => {
	if (!release) return null;
	const [version = "", build] = release.version.split("+");
	const short = /^[0-9a-f]{12,}$/.test(version) ? version.slice(0, 7) : version;
	return `${release.name}@${short}${build ? `+${build}` : ""}`;
};

const ago = (at: number, now: number) => {
	const s = Math.max(0, Math.round((now - at) / 1000));
	if (s < 5) return "just now";
	if (s < 60) return `${s}s ago`;
	const m = Math.floor(s / 60);
	return m < 60 ? `${m} min ago` : `${Math.floor(m / 60)} h ago`;
};

/** This browser's name and major version, from its user agent, as the client's `$browser` reads it. */
const browserName = () => {
	if (typeof navigator === "undefined") return "This browser";
	const ua = navigator.userAgent;
	const known: ReadonlyArray<readonly [string, RegExp]> = [
		["Edge", /Edg\/(\d+)/],
		["Opera", /OPR\/(\d+)/],
		["Firefox", /Firefox\/(\d+)/],
		["Chrome", /Chrome\/(\d+)/],
		["Safari", /Version\/(\d+)[\d.]* .*Safari\//],
	];
	for (const [name, pattern] of known) {
		const m = pattern.exec(ua);
		if (m) return `${name} ${m[1]}`;
	}
	return "This browser";
};

const useNow = (every: number) => {
	const [now, setNow] = useState(() => Date.now());
	useEffect(() => {
		const timer = setInterval(() => setNow(Date.now()), every);
		return () => clearInterval(timer);
	}, [every]);
	return now;
};

function IssueView({ issue, browser }: { issue: Issue; browser: string }) {
	const [view, setView] = useState("source");
	const now = useNow(1000);
	const mapped = sourceFrames(issue.kind);
	const thrown = thrownFrames(issue.error);
	const hidden = Math.max(0, thrown.filter((f) => f.inApp).length - 2);
	return (
		<Stack gap="l">
			<Stack gap="xs">
				<Row gap="s" alignItems="center" flexWrap>
					<Badge variant="info">Live</Badge>
					<Badge variant="neutral">Active</Badge>
				</Row>
				<KumoText variant="mono" size="lg" as="p">
					<KumoText variant="heading" as="span">
						{issue.error.name}
					</KumoText>
					: {issue.error.message}
				</KumoText>
			</Stack>
			<IssueStats>
				<IssueStat
					label="Occurrences"
					value={fmt.format(issue.count)}
					note={issue.count > 1 ? "Your clicks, one issue" : "Click again: it groups"}
				/>
				<IssueStat label="People" value="1" note="You" />
				<IssueStat label="Sessions" value="1" note="This one" />
			</IssueStats>
			<AboutList
				rows={[
					["First seen", ago(issue.first, now)],
					["Last seen", ago(issue.last, now)],
					["Release", releaseName() ?? "None named by this build"],
					["Browser", browser],
					["Page", typeof location === "undefined" ? "/" : location.pathname],
					["Affected", "You, in this session"],
				]}
			/>
			<Stack gap="s">
				<Row gap="s" alignItems="center" justifyContent="between" flexWrap>
					<KumoText variant="secondary" size="sm">
						Stack trace
					</KumoText>
					<Box as="span" display="contents" data-plovent-no-autocapture>
						<Tabs variant="segmented" size="sm" value={view} onValueChange={setView} tabs={VIEWS} />
					</Box>
				</Row>
				{view === "source" ? (
					<StackFrames
						frames={mapped.frames}
						context={mapped.context}
						more={`${hidden ? `${hidden} more frames` : "More frames"}: the button's click handler, then React's event handling.`}
					/>
				) : (
					<StackFrames
						frames={thrown}
						more="As this browser reported it. A production build's are minified; the source maps your build uploads turn them into the Source view."
					/>
				)}
			</Stack>
		</Stack>
	);
}

export default function ErrorsPanel() {
	const issues = useSyncExternalStore(issueStore.subscribe, issueStore.get, issueStore.getServer);
	const [browser] = useState(browserName);
	const now = useNow(5000);
	const [chosen, setChosen] = useState<SampleKind | null>(() => issues[0]?.kind ?? null);
	const selected = issues.find((issue) => issue.kind === chosen) ?? issues[0];

	const throwIt = (kind: SampleKind, button: HTMLElement) => {
		const issue = issueStore.occur(kind);
		setChosen(kind);
		live.capture("tour_error_thrown", { error: issue.error.name, occurrence: issue.count }, button);
	};

	return (
		<DashboardShell>
			<DashboardBar>
				<DashboardProject
					name="This site"
					badge={<Badge variant="info">Your errors + sample issues</Badge>}
				/>
				<Row gap="s" flexWrap>
					<Button
						variant="primary"
						size="sm"
						data-plovent-no-autocapture
						onClick={(event) => throwIt("type", event.currentTarget)}
					>
						Throw an error
					</Button>
					<Button
						variant="secondary"
						size="sm"
						data-plovent-no-autocapture
						onClick={(event) => throwIt("range", event.currentTarget)}
					>
						Throw a different one
					</Button>
				</Row>
			</DashboardBar>
			<DashboardMain>
				<LayerCard className="col-span-2 max-md:col-span-full">
					<CardHead title="Issues" aside="Active" />
					<LayerCard.Primary className="flex flex-col gap-1">
						{issues.map((issue) => (
							<IssueRow
								key={issue.kind}
								type={issue.error.name}
								message={issue.error.message}
								meta={`${fmt.format(issue.count)} ${issue.count === 1 ? "occurrence" : "occurrences"} · 1 person · ${ago(issue.last, now)}`}
								badge={<Badge variant="success">You</Badge>}
								selected={issue === selected}
								flash={issue.last}
								onSelect={() => setChosen(issue.kind)}
							/>
						))}
						{SAMPLE_ISSUES.map((sample) => (
							<IssueRow
								key={sample.type}
								type={sample.type}
								message={sample.message}
								meta={sample.meta}
								badge={<Badge variant="neutral">Sample</Badge>}
							/>
						))}
					</LayerCard.Primary>
				</LayerCard>
				<LayerCard className="col-span-3 max-md:col-span-full">
					<CardHead
						title="Issue"
						aside={selected ? "Linked within seconds" : "None of yours yet"}
					/>
					<LayerCard.Primary>
						{selected ? (
							<IssueView issue={selected} browser={browser} />
						) : (
							<Stack gap="s" paddingY="xl">
								<KumoText variant="heading" as="p">
									Nothing thrown yet
								</KumoText>
								<KumoText variant="secondary">
									Throw an error and its issue opens here: the message, how often it happened, the
									release that shipped it, and its stack resolved to source. The error is made in
									this page and caught there, so nothing breaks.
								</KumoText>
							</Stack>
						)}
					</LayerCard.Primary>
				</LayerCard>
			</DashboardMain>
		</DashboardShell>
	);
}
