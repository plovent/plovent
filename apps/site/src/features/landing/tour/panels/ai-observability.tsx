import "../../../../components/dashboard-demo/kumo.css";

import { Text as KumoText } from "@cloudflare/kumo/components/text";
import { useState } from "react";
import { Stack, Text } from "@plovent/ui";
import {
	SampleBars,
	SampleCard,
	SampleChoices,
	SamplePanel,
	SampleStats,
	SampleTrace,
} from "../../../../components/tour/sample-panel.tsx";

const PROMPTS = ["Version 1", "Version 2"] as const;
const TRACES = {
	"Version 1": {
		spans: [
			{ label: "Read support context", duration: 220 },
			{ label: "Retrieve refund policy", duration: 310 },
			{ label: "Generate reply", duration: 1570 },
		],
		tokens: "1,300",
		cost: "$0.0048",
		pass: 78,
	},
	"Version 2": {
		spans: [
			{ label: "Read support context", duration: 180 },
			{ label: "Retrieve refund policy", duration: 260 },
			{ label: "Generate reply", duration: 1100 },
		],
		tokens: "1,056",
		cost: "$0.0039",
		pass: 91,
	},
} as const;

export default function AiObservabilityPanel() {
	const [prompt, setPrompt] = useState<(typeof PROMPTS)[number]>("Version 2");
	const { spans, tokens, cost } = TRACES[prompt];
	const latency = spans.reduce((total, span) => total + span.duration, 0) / 1000;

	return (
		<SamplePanel>
			<SampleCard title="Support reply trace" aside="One request">
				<SampleChoices
					label="Prompt version"
					options={PROMPTS}
					value={prompt}
					onChange={setPrompt}
				/>
				<SampleStats
					values={[
						{ label: "Latency", value: `${latency.toFixed(2)} s` },
						{ label: "Tokens", value: tokens },
						{ label: "Cost", value: cost },
					]}
				/>
				<SampleTrace spans={spans} />
			</SampleCard>
			<SampleCard title="Evaluation results" aside="100 replies per version">
				<Stack gap="xs">
					<Text as="p" variant="small" weight="semibold" tone="strong">
						Refund policy accuracy
					</Text>
					<KumoText as="p" variant="secondary" size="sm">
						An AI judge checks each answer against the policy.
					</KumoText>
				</Stack>
				<SampleBars
					max={100}
					rows={PROMPTS.map((version) => ({
						label: version,
						value: TRACES[version].pass,
						display: `${TRACES[version].pass}% passed`,
					}))}
				/>
				<KumoText variant="secondary" size="sm">
					Version 2 passed 13 more checks and used fewer tokens in the example trace.
				</KumoText>
			</SampleCard>
		</SamplePanel>
	);
}
