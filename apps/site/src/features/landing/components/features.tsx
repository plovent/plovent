import {
	Bell,
	BellRing,
	Bot,
	Bug,
	ChartColumn,
	ChartLine,
	Flag,
	FlaskConical,
	GitCommitHorizontal,
	Play,
	Rewind,
	Wrench,
} from "lucide";

import { Cell, CellGrid } from "../../../components/cells.tsx";
import { Section } from "../../../components/section.tsx";
import { Tweak } from "../../../components/tweak.tsx";
import { Text } from "@plovent/ui";

/** What Plovent does, by the job each part does in the loop. */
export function Features() {
	return (
		<Section id="features" title="What it does">
			<CellGrid>
				<Cell icon={{ rest: ChartColumn, hover: ChartLine }} title="Web and product analytics">
					<Text as="p">
						Visitors, sources and pages, then trends, funnels, retention and paths. Ask in the
						dashboard, over the API, or in SQL.
					</Text>
				</Cell>
				<Cell
					icon={{ rest: Bug, hover: GitCommitHorizontal }}
					title="Errors, with the release behind them"
				>
					<Text as="p">
						Browser errors, source-mapped to your code and tied to the release that shipped them.
						Your Workers&apos; own errors stay in Cloudflare&apos;s Issues, linked by trace.
					</Text>
				</Cell>
				<Cell icon={{ rest: Play, hover: Rewind }} title="Session replay">
					<Text as="p">
						Watch what led up to an error or a drop-off. The recorder loads only when it records,
						and waits for consent where the law asks for it.
					</Text>
				</Cell>
				<Cell icon={{ rest: Flag, hover: FlaskConical }} title="Flags and experiments">
					<Text as="p">
						Roll out in steps, run A/B tests, and roll back on their own when a guardrail metric
						drops. Already on Cloudflare&apos;s Flagship? Keep your flags there; Plovent measures
						them.
					</Text>
				</Cell>
				<Cell icon={{ rest: Bell, hover: BellRing }} title="Told when it moves">
					<Text as="p">
						Alerts on any insight, delivered by webhook, and deploys marked on your charts, so a
						change and its effect sit side by side.
					</Text>
				</Cell>
				<Cell icon={{ rest: Bot, hover: Wrench }} title="Your agent, within limits">
					<Tweak slot="features-agent">
						{(variant, { made }) => (
							<Text as="p">
								{variant === 0
									? "An MCP server gives your coding agent the view you have. It widens a rollout a step at a time, up to the cap you set, and every change it makes is recorded and can be undone."
									: `An MCP server gives your coding agent the view you have. It widens a rollout a step at a time, up to your cap, and records every change, undoable like the ${made === "1" ? "one" : made} on this page.`}
							</Text>
						)}
					</Tweak>
				</Cell>
			</CellGrid>
		</Section>
	);
}
