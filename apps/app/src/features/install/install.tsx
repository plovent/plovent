/**
 * Getting events in: whether any are arriving, what a site adds to send
 * them, by what it's built with (`snippets.ts`), the project's proxy
 * secrets, and whether local development is counted.
 */

import { Badge } from "@cloudflare/kumo/components/badge";
import { Banner } from "@cloudflare/kumo/components/banner";
import { ClipboardText } from "@cloudflare/kumo/components/clipboard-text";
import { Link } from "@cloudflare/kumo/components/link";
import { Switch } from "@cloudflare/kumo/components/switch";
import { Row, Stack, Text } from "@plovent/ui";
import { useSuspenseQuery } from "@tanstack/react-query";
import { useState } from "react";

import { Scrolls, Snippet } from "../../components/bits.tsx";
import { Card, CardTabs } from "../../components/cards.tsx";
import { CopyButton } from "../../components/list-tools.tsx";
import { LOCAL_HOSTS, useCountLocal } from "../../components/local-development.tsx";
import { LineChart } from "../../components/line-chart.tsx";
import { PageBody, PageHeader } from "../../components/shell.tsx";
import { Asked, Placeholder } from "../../components/states.tsx";
import { DEPLOYMENT, mayChange } from "../../lib/api.ts";
import { formatCount, formatPlural } from "../../lib/format.ts";
import { leavesOutLocal } from "../../lib/local.ts";
import { answer, settings } from "../../lib/queries.ts";
import { useProject } from "../../lib/search.ts";
import { ProxySecrets } from "./proxy-secrets.tsx";
import { type Framework, FRAMEWORKS, stepsFor } from "./snippets.ts";

export function Install() {
	const project = useProject();
	return (
		<>
			<PageHeader
				title="Install"
				description="Add Plovent to a site, and see that its events arrive."
			/>
			<PageBody>
				<Card title="Receiving" wide>
					<Asked fallback={<Placeholder height="chart" />}>
						<Arriving />
					</Asked>
				</Card>
				<Card title="Add it to your site" wide>
					<AddToSite deployment={DEPLOYMENT} token={project.token} />
				</Card>
				<Card title="Proxy secrets" wide>
					<Stack gap="l">
						<Text variant="small" tone="muted">
							To serve capture from your own domain through Next.js, Netlify, nginx or a Worker on
							another Cloudflare account, give that proxy a secret of its own and follow{" "}
							<Link
								href="https://plovent.com/docs/platforms#a-proxy-of-your-own"
								target="_blank"
								rel="noreferrer"
							>
								its recipe
							</Link>
							. With it, the proxy passes on each visitor's address and country.
						</Text>
						<Asked fallback={<Placeholder height="list" />}>
							<ProxySecrets project={project.id} />
						</Asked>
					</Stack>
				</Card>
				<Card title="Local development" wide>
					<Asked fallback={<Placeholder height="kpi" />}>
						<LocalDevelopment />
					</Asked>
				</Card>
			</PageBody>
		</>
	);
}

/**
 * What a site adds, by what it's built with, its address and token in
 * place: each step copied whole. Kept on the page, as it's read once.
 */
function AddToSite({
	deployment,
	token,
}: {
	deployment: string;
	token: string | null | undefined;
}) {
	const [framework, setFramework] = useState<Framework>("start");
	const chosen = FRAMEWORKS.find((one) => one.value === framework) ?? FRAMEWORKS[0];
	return (
		<Stack gap="l">
			<Scrolls>
				<CardTabs
					tabs={FRAMEWORKS.map(({ value, label }) => ({ value, label }))}
					value={framework}
					onChange={setFramework}
				/>
			</Scrolls>
			{stepsFor(framework, deployment.replace(/\/$/u, ""), token ?? "phc_…").map((step) => (
				<Stack key={step.title} gap="xs" minWidth="0">
					<Row alignItems="center" justifyContent="between">
						<Text variant="small" weight="medium">
							{step.title}
						</Text>
						<CopyButton text={step.code} label={`Copy: ${step.title}`} />
					</Row>
					<Snippet>{step.code}</Snippet>
				</Stack>
			))}
			<Text variant="small" tone="muted" wrap="pretty">
				{framework === "beacon"
					? 'About 1.2 KB, without cookies: page views, visitors and where they came from. On a domain that serves capture at /_p, use src="/_p/v.js". '
					: "The token is public: it ships in every page and only sends events. "}
				<Link
					href={`https://plovent.com/docs/install${chosen.docs}`}
					target="_blank"
					rel="noreferrer"
				>
					{framework === "beacon" ? "The install guide" : `The ${chosen.label} guide`}
				</Link>{" "}
				has the rest, and{" "}
				<Link href="https://plovent.com/docs/platforms" target="_blank" rel="noreferrer">
					other platforms
				</Link>{" "}
				have their own.
			</Text>
			<Field label="Deployment URL" value={deployment} />
			{token && <Field label="Project token" value={token} />}
		</Stack>
	);
}

function Field({ label, value }: { label: string; value: string }) {
	return (
		<Stack gap="xs">
			<Text variant="small" tone="muted">
				{label}
			</Text>
			<ClipboardText text={value} />
		</Stack>
	);
}

/**
 * Whether the project counts its site tried on a development host: left out
 * by default, as test traffic, so testing is never counted as visitors.
 */
function LocalDevelopment() {
	const project = useProject();
	const { data: known } = useSuspenseQuery(settings(project.id));
	const counting = useCountLocal(project.id);
	const counted = !leavesOutLocal(known);
	return (
		<Stack gap="m">
			<Switch
				label="Count events from local development"
				checked={counted}
				disabled={counting.isPending || !mayChange("project:write")}
				transitioning={counting.isPending}
				onCheckedChange={(count) => counting.mutate({ known, count })}
			/>
			<Text variant="small" tone="muted">
				Events from {LOCAL_HOSTS} are test traffic, left out of every count until you count them
				here: useful while you build, and best left out once your site is live. Each question can
				still ask with them or without them.
			</Text>
			{counting.isError && (
				<Banner variant="error" title="Not changed" description={counting.error.message} />
			)}
		</Stack>
	);
}

/** Every event arriving, local development's too: whether the site sends, not what it counts. */
function Arriving() {
	const project = useProject();
	const { data } = useSuspenseQuery({
		...answer(project.id, {
			kind: "trend",
			series: [{ event: null, math: "total" }],
			interval: "hour",
			window: { from: "-24h" },
			filter_test_accounts: false,
		}),
		// Asked again while there are none, so the page says so itself once the first arrive.
		refetchInterval: ({ state }) => (state.data?.results?.series[0]?.total ? false : 60_000),
	});
	const line = data.results?.series[0];
	const total = line?.total ?? 0;
	if (total === 0)
		return (
			<Stack gap="xs">
				<Row>
					<Badge variant="warning">No events yet</Badge>
				</Row>
				<Text variant="small" tone="muted" wrap="pretty">
					Nothing has arrived in the last 24 hours. Add the code below, deploy, and open a page of
					your site: its first events show here within a few minutes, without reloading.
				</Text>
			</Stack>
		);
	return (
		<Stack gap="m">
			<Row gap="s" alignItems="center" flexWrap>
				<Badge variant="success">Receiving events</Badge>
				<Text variant="small" tone="muted">
					{formatPlural(total, "event")} in the last 24 hours
				</Text>
			</Row>
			<LineChart
				label="Events each hour over the last 24 hours"
				periods={data.results?.periods ?? []}
				interval="hour"
				timeZone={data.meta.timezone}
				current={line?.values ?? []}
				format={formatCount}
				currentName="Events"
				previousName=""
			/>
		</Stack>
	);
}
