/**
 * The tour's replay panel: the visitor's own last minute on this page,
 * played back over a wireframe of it, with their events on the timeline.
 * The recorder starts when this module loads and keeps everything in the
 * tab's memory; nothing of it is sent.
 */

import "../../../../components/dashboard-demo/kumo.css";

import { Badge } from "@cloudflare/kumo/components/badge";
import { Button } from "@cloudflare/kumo/components/button";
import { LayerCard } from "@cloudflare/kumo/components/layer-card";
import { Text as KumoText } from "@cloudflare/kumo/components/text";
import { useEffect, useRef, useState, useSyncExternalStore } from "react";

import { CardHead } from "../../../../components/dashboard/cards.tsx";
import {
	DashboardBar,
	DashboardMain,
	DashboardProject,
	DashboardShell,
} from "../../../../components/dashboard/shell.tsx";
import {
	type ReplayMarker,
	ReplayEvents,
	ReplayPlayer,
} from "../../../../components/tour/replay-player.tsx";
import {
	type Recording,
	snapshot,
	startRecorder,
} from "../../../../components/tour/replay-recorder.ts";
import { captureWireframe, type Wireframe } from "../../../../components/tour/replay-wireframe.ts";
import { Box, Stack } from "@plovent/ui";
import { live } from "../../../../lib/live/live.ts";

// As early as this panel's code arrives: the tour preloads it when its tab is pointed at.
startRecorder();

interface Take {
	readonly n: number;
	readonly recording: Recording;
	readonly wire: Wireframe;
}

const useLiveEntries = () =>
	useSyncExternalStore(
		live.subscribe,
		() => live.getSnapshot().entries,
		() => live.getServerSnapshot().entries,
	);

export default function ReplayPanel() {
	const root = useRef<HTMLElement>(null);
	const [take, setTake] = useState<Take | null>(null);
	const [seek, setSeek] = useState<{ t: number } | null>(null);
	const [time, setTime] = useState(0);
	const entries = useLiveEntries();

	const record = (n: number) => {
		setTake({ n, recording: snapshot(), wire: captureWireframe(root.current) });
		setSeek(null);
		setTime(0);
		// Measured again once the panel has its own height, so the page under it is where it is.
		requestAnimationFrame(() =>
			setTake((prev) => (prev ? { ...prev, wire: captureWireframe(root.current) } : prev)),
		);
	};
	useEffect(() => {
		record(1);
		// oxlint-disable-next-line react-hooks/exhaustive-deps, react/exhaustive-effect-dependencies -- once, on opening
	}, []);

	const recording = take?.recording;
	const markers: ReplayMarker[] = recording
		? entries
				.filter((e) => e.recordedAt >= recording.from && e.recordedAt <= recording.to)
				.map((e) => ({ id: e.id, t: e.recordedAt, label: e.event }))
		: [];
	const seconds = recording ? Math.round((recording.to - recording.from) / 1000) : 0;

	return (
		<Box ref={root}>
			<DashboardShell>
				<DashboardBar>
					<DashboardProject
						name="Your visit"
						badge={<Badge variant="info">Kept in this tab only</Badge>}
					/>
					<Button
						variant="secondary"
						size="sm"
						data-plovent-no-autocapture
						onClick={() => record((take?.n ?? 0) + 1)}
					>
						Load the latest
					</Button>
				</DashboardBar>
				<DashboardMain>
					<LayerCard className="col-span-3 max-md:col-span-full">
						<CardHead title="Replay" aside={`Your last ${seconds} seconds on this page`} />
						<LayerCard.Primary>
							{take ? (
								<ReplayPlayer
									key={take.n}
									recording={take.recording}
									wire={take.wire}
									markers={markers}
									seek={seek}
									autoplay
									onTime={setTime}
									onPlay={(speed) =>
										live.capture("tour_replay_played", { seconds, speed }, root.current)
									}
								/>
							) : (
								<Box paddingY="5xl" />
							)}
						</LayerCard.Primary>
					</LayerCard>
					<LayerCard className="col-span-2 max-md:col-span-full">
						<CardHead title="What happened" aside={`${markers.length} events`} />
						<LayerCard.Primary className="flex flex-col gap-3">
							{recording && (
								<ReplayEvents
									markers={markers}
									from={recording.from}
									time={time}
									onSeek={(t) => setSeek({ t })}
								/>
							)}
							<Stack gap="xs">
								<KumoText variant="secondary" size="sm">
									Drawn from your last {seconds} seconds here: where your pointer went, your clicks
									and your scroll, over the page as boxes. It was held in this tab&rsquo;s memory
									and never left your browser.
								</KumoText>
								<KumoText variant="secondary" size="sm">
									Plovent&rsquo;s own recorder rebuilds the page itself, with every input masked.
								</KumoText>
							</Stack>
						</LayerCard.Primary>
					</LayerCard>
				</DashboardMain>
			</DashboardShell>
		</Box>
	);
}
