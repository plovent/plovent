import "../../../../components/dashboard-demo/kumo.css";

import { Text as KumoText } from "@cloudflare/kumo/components/text";
import { useState } from "react";
import { Box, Stack, Text } from "@plovent/ui";
import {
	SampleBars,
	SampleCard,
	SampleChoices,
	SampleDocsLink,
	SamplePanel,
	SampleStats,
} from "../../../../components/tour/sample-panel.tsx";

const ENGINES = ["ChatGPT", "Perplexity", "Gemini"] as const;
const DATA = {
	ChatGPT: {
		pages: ["/guides/solo-support", "/pricing"],
		visits: 148,
		signups: 12,
	},
	Perplexity: {
		pages: ["/guides/solo-support"],
		visits: 86,
		signups: 5,
	},
	Gemini: {
		pages: [],
		visits: 31,
		signups: 1,
	},
} as const;

const percent = new Intl.NumberFormat("en", {
	style: "percent",
	maximumFractionDigits: 1,
});

export default function AiVisibilityPanel() {
	const [engine, setEngine] = useState<(typeof ENGINES)[number]>("ChatGPT");
	const { pages, visits, signups } = DATA[engine];
	const rate = percent.format(signups / visits);

	return (
		<SamplePanel>
			<SampleCard title="AI answers" aside="Latest check">
				<Stack gap="xs">
					<KumoText variant="secondary" size="sm">
						Buyer question
					</KumoText>
					<Text as="p" variant="small" weight="semibold" tone="strong">
						“What’s the best lightweight help desk for a small team?”
					</Text>
				</Stack>
				<SampleChoices
					label="Answer engine"
					options={ENGINES}
					value={engine}
					onChange={setEngine}
				/>
				<Stack gap="s">
					<KumoText variant="secondary" size="sm">
						Pages cited by {engine}
					</KumoText>
					{pages.length > 0 ? (
						<Stack as="ul" gap="xs">
							{pages.map((path) => (
								<Box as="li" key={path}>
									<code>{path}</code>
								</Box>
							))}
						</Stack>
					) : (
						<KumoText as="p" size="sm">
							The latest answer cited no pages from this site.
						</KumoText>
					)}
				</Stack>
				<SampleDocsLink href="/docs/search#ai-visibility">Read about AI visibility</SampleDocsLink>
			</SampleCard>
			<SampleCard title={`Traffic from ${engine}`} aside="Example week">
				<SampleStats values={[{ label: "Signup rate", value: rate }]} />
				<SampleBars
					rows={[
						{ label: "Referred visits", display: String(visits), value: visits },
						{ label: "Signups", display: String(signups), value: signups },
					]}
				/>
				<KumoText variant="secondary" size="sm">
					Citations come from answer checks. Traffic comes from recorded referrals.
				</KumoText>
			</SampleCard>
		</SamplePanel>
	);
}
