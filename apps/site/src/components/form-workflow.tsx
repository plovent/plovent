import { ArrowRightIcon, ChartBarIcon, ClipboardTextIcon, LayoutIcon } from "@phosphor-icons/react";
import { Box, Stack, Text } from "@plovent/ui";

const STEPS = [
	{
		icon: ClipboardTextIcon,
		title: "Start with a waitlist form",
		detail: "Pick the template, write a thank-you message, and try a test submission.",
	},
	{
		icon: LayoutIcon,
		title: "Add it to a landing page",
		detail: "Choose the form in Pages, preview it on your site, and publish after approval.",
	},
	{
		icon: ChartBarIcon,
		title: "Measure signups",
		detail: "Read responses in Forms and use submissions as a conversion goal.",
	},
] as const;

export function FormWorkflow() {
	return (
		<section id="forms-and-pages" aria-labelledby="forms-and-pages-title" className="form-workflow">
			<Stack alignItems="start" gap="m">
				<Text as="h2" id="forms-and-pages-title" variant="h2" tone="strong">
					Build a page. Count the signups.
				</Text>
				<Text as="p" tone="muted">
					Turn a landing page into a waitlist with Forms, Pages, and conversion tracking.
				</Text>
				<a
					href="/docs/guides/landing-pages"
					className="inline-flex min-h-11 items-center gap-2 text-small font-medium text-accent-ink underline-offset-4 hover:underline focus-visible:underline"
				>
					See the landing pages guide
					<ArrowRightIcon size={16} aria-hidden="true" />
				</a>
			</Stack>
			<ol className="form-workflow-steps">
				{STEPS.map(({ icon: Icon, title, detail }) => (
					<li key={title}>
						<span className="form-workflow-icon">
							<Icon size={19} aria-hidden="true" />
						</span>
						<Box minWidth="0">
							<Text as="h3" weight="medium" tone="strong">
								{title}
							</Text>
							<Text as="p" variant="small" tone="muted">
								{detail}
							</Text>
						</Box>
					</li>
				))}
			</ol>
		</section>
	);
}
