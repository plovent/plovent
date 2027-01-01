import {
	ArrowRightIcon,
	ChartLineUpIcon,
	DatabaseIcon,
	PaperPlaneTiltIcon,
	SparkleIcon,
} from "@phosphor-icons/react";
import { Box, Stack, Text } from "@plovent/ui";

const GROUPS = [
	{
		title: "Data",
		icon: DatabaseIcon,
		products: [
			["Data warehouse", "Sync Stripe data into Iceberg and query it alongside events."],
			["Data modeling", "Save reusable SQL views and materialize them on a schedule."],
			["Batch exports", "Send events regularly to S3 or Cloudflare R2."],
		],
	},
	{
		title: "Growth",
		icon: ChartLineUpIcon,
		products: [
			["Revenue analytics", "Track revenue across currencies, customers, and accounts."],
			["Surveys", "Ask targeted questions in your product and analyze responses."],
			["Early access", "Let users opt into features before a wider rollout."],
		],
	},
	{
		title: "Reporting",
		icon: PaperPlaneTiltIcon,
		products: [
			["Notebooks", "Bring notes, insights, and recordings together."],
			["Subscriptions", "Schedule delivery of saved insights and dashboards."],
			["Query endpoints", "Give apps a versioned API for saved queries."],
		],
	},
	{
		title: "AI",
		icon: SparkleIcon,
		products: [
			["AI observability", "Inspect model calls, traces, and sessions."],
			["Prompt management", "Version prompts and fetch them at runtime."],
			["AI evaluations", "Score AI output with judges, rules, or classifiers."],
		],
	},
] as const;

export function ProductSuite() {
	return (
		<Box
			as="section"
			id="products"
			aria-labelledby="products-title"
			scrollMarginTop="nav"
			paddingX="gutter"
			paddingBottom="4xl"
		>
			<Box maxWidth="content" marginX="auto">
				<Stack gap="l" alignItems="start">
					<Text as="h2" id="products-title" variant="h2" tone="strong">
						Data, growth, reporting, and AI
					</Text>
					<Text as="p" tone="muted" maxWidth="measure">
						Deploy from the current repository to get all twelve products by default. Existing
						deployments can enable the products they need.
					</Text>
					<a
						href="/docs/deploy#product-selection"
						className="inline-flex min-h-11 items-center gap-2 text-small font-medium text-accent-ink underline-offset-4 hover:underline focus-visible:underline"
					>
						See deployment options
						<ArrowRightIcon size={16} aria-hidden="true" />
					</a>
				</Stack>
				<ul className="product-suite">
					{GROUPS.map(({ title, icon: Icon, products }) => (
						<li key={title}>
							<Stack gap="l" alignItems="start">
								<span className="product-suite-icon">
									<Icon size={21} aria-hidden="true" />
								</span>
								<Text as="h3" weight="semibold" tone="strong">
									{title}
								</Text>
								<dl>
									{products.map(([name, description]) => (
										<div key={name}>
											<dt>{name}</dt>
											<dd>{description}</dd>
										</div>
									))}
								</dl>
							</Stack>
						</li>
					))}
				</ul>
			</Box>
		</Box>
	);
}
