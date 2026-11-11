/**
 * Getting events in: where a site sends them and with what token, the
 * project's proxy secrets, and whether any events are arriving.
 */

import { ClipboardText } from "@cloudflare/kumo/components/clipboard-text";
import { Link } from "@cloudflare/kumo/components/link";
import { Stack, Text } from "@plovent/ui";
import { useSuspenseQuery } from "@tanstack/react-query";

import { Card } from "../../components/cards.tsx";
import { LineChart } from "../../components/line-chart.tsx";
import { PageBody, PageHeader } from "../../components/shell.tsx";
import { Asked, Placeholder } from "../../components/states.tsx";
import { DEPLOYMENT } from "../../lib/api.ts";
import { formatCount } from "../../lib/format.ts";
import { answer } from "../../lib/queries.ts";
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
									Under a kilobyte, without cookies: page views, visitors and where they came from.
									On a domain that serves capture at /_p, use src="/_p/beacon.js".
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

function Arriving() {
	const project = useProject();
	const { data } = useSuspenseQuery(
		answer(project.id, {
			kind: "trend",
			series: [{ event: null, math: "total" }],
			interval: "hour",
			window: { from: "-24h" },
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
