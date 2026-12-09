/**
 * Getting events in: where a site sends them and with what token, the
 * project's proxy secrets, whether local development is counted, and
 * whether any events are arriving.
 */

import { Banner } from "@cloudflare/kumo/components/banner";
import { ClipboardText } from "@cloudflare/kumo/components/clipboard-text";
import { Link } from "@cloudflare/kumo/components/link";
import { Switch } from "@cloudflare/kumo/components/switch";
import { Stack, Text } from "@plovent/ui";
import { useSuspenseQuery } from "@tanstack/react-query";

import { Card } from "../../components/cards.tsx";
import { LOCAL_HOSTS, useCountLocal } from "../../components/local-development.tsx";
import { LineChart } from "../../components/line-chart.tsx";
import { PageBody, PageHeader } from "../../components/shell.tsx";
import { Asked, Placeholder } from "../../components/states.tsx";
import { DEPLOYMENT, mayChange } from "../../lib/api.ts";
import { formatCount } from "../../lib/format.ts";
import { leavesOutLocal } from "../../lib/local.ts";
import { answer, settings } from "../../lib/queries.ts";
import { useProject } from "../../lib/search.ts";
import { ProxySecrets } from "./proxy-secrets.tsx";

export function Install() {
	const project = useProject();
	return (
		<>
			<PageHeader title="Install" />
			<PageBody>
				<Card title="Where your site sends" wide>
					<Stack gap="l">
						<Field label="Deployment URL" value={DEPLOYMENT} />
						{project.token && <Field label="Project token" value={project.token} />}
						<Text variant="small" tone="muted">
							The token is public: it ships in every page and only sends events. The{" "}
							<Link href="https://plovent.com/docs/install" target="_blank" rel="noreferrer">
								install guide
							</Link>{" "}
							has the Vite plugin, the Astro integration and a script tag.
						</Text>
						{project.token && (
							<>
								<Field
									label="Page views alone: the beacon's tag"
									value={`<script defer src="${new URL("/posthog/beacon.js", DEPLOYMENT).href}" data-token="${project.token}"></script>`}
								/>
								<Text variant="small" tone="muted">
									About 1.2 KB, without cookies: page views, visitors and where they came from. On a
									domain that serves capture at /_p, use src="/_p/beacon.js".
								</Text>
							</>
						)}
					</Stack>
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
				<Card title="Arriving" wide>
					<Asked fallback={<Placeholder height="chart" />}>
						<Arriving />
					</Asked>
				</Card>
			</PageBody>
		</>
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
	const { data } = useSuspenseQuery(
		answer(project.id, {
			kind: "trend",
			series: [{ event: null, math: "total" }],
			interval: "hour",
			window: { from: "-24h" },
			filter_test_accounts: false,
		}),
	);
	const line = data.results?.series[0];
	return (
		<Stack gap="m">
			<Text variant="small" tone="muted">
				{formatCount(line?.total ?? 0)} events in the last 24 hours
			</Text>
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
