import "../../../../components/dashboard-demo/kumo.css";

import { Text as KumoText } from "@cloudflare/kumo/components/text";
import { useState } from "react";
import {
	SampleBars,
	SampleCard,
	SampleChoices,
	SampleDocsLink,
	SampleJourney,
	SamplePanel,
} from "../../../../components/tour/sample-panel.tsx";

const METRICS = ["Signups", "Revenue"] as const;
const CAMPAIGNS = [
	{ label: "Paid search", signups: 72, revenue: 2160 },
	{ label: "Newsletter", signups: 48, revenue: 2880 },
	{ label: "Partner referral", signups: 39, revenue: 3120 },
] as const;
const JOURNEY = [
	{ label: "Visited the landing page", detail: "Partner referral campaign" },
	{ label: "Submitted the signup form", detail: "Signup counted as a conversion" },
	{ label: "Paid $120 through Stripe", detail: "Synced payment credited to the campaign" },
] as const;

const dollars = new Intl.NumberFormat("en-US", {
	style: "currency",
	currency: "USD",
	maximumFractionDigits: 0,
});

export default function RevenuePanel() {
	const [metric, setMetric] = useState<(typeof METRICS)[number]>("Signups");
	const rows = CAMPAIGNS.map((campaign) => ({
		label: campaign.label,
		value: metric === "Signups" ? campaign.signups : campaign.revenue,
		display: metric === "Signups" ? String(campaign.signups) : dollars.format(campaign.revenue),
	}));

	return (
		<SamplePanel>
			<SampleCard title="From landing page to payment">
				<SampleJourney steps={JOURNEY} />
				<SampleDocsLink href="/docs/attribution">Read about attribution</SampleDocsLink>
			</SampleCard>
			<SampleCard title="Campaign performance" aside="Example week · last touch">
				<SampleChoices
					label="Campaign metric"
					options={METRICS}
					value={metric}
					onChange={setMetric}
				/>
				<SampleBars rows={rows} />
				<KumoText variant="secondary" size="sm">
					Paid search brings the most signups. Partner referrals bring the most revenue.
				</KumoText>
			</SampleCard>
		</SamplePanel>
	);
}
