/**
 * One flag: its rules in order, as it decides, what it returns otherwise,
 * and every change to it, whoever made it, an agent's with its reason
 * (API.md §5.45).
 */

import { Badge } from "@cloudflare/kumo/components/badge";
import { Link } from "@cloudflare/kumo/components/link";
import { Stack, Text } from "@plovent/ui";
import { useQuery, useSuspenseQuery } from "@tanstack/react-query";
import { getRouteApi } from "@tanstack/react-router";

import { Card, Facts, Mono } from "../../components/cards.tsx";
import { PageBody, PageHeader } from "../../components/shell.tsx";
import { Asked, Failed, Nothing, Placeholder } from "../../components/states.tsx";
import { ApiError, type Activity } from "../../lib/api.ts";
import { formatAgo, formatMoment } from "../../lib/format.ts";
import { flag as flagQuery, flagChanges } from "../../lib/queries.ts";
import { useProject } from "../../lib/search.ts";
import { type Rule, valueOf, whatOf, whoOf } from "./rules.ts";

const route = getRouteApi("/flags/$key");

const UP = { href: "/flags", label: "Flags" };

const RUNTIMES = { all: "Browser and server", client: "Browser only", server: "Server only" };

export function Flag() {
	const { key } = route.useParams();
	return (
		<Asked fallback={<PageHeader title={key} up={UP} />}>
			<FlagShown flagKey={key} />
		</Asked>
	);
}

function FlagShown({ flagKey }: { flagKey: string }) {
	const project = useProject();
	const { data: flag } = useSuspenseQuery(flagQuery(project.id, flagKey));
	const rules = flag.filters.rules as Rule[];
	return (
		<>
			<PageHeader title={flag.key} up={UP} description={flag.name || undefined}>
				<Badge variant={flag.active ? "success" : "secondary"}>{flag.active ? "On" : "Off"}</Badge>
			</PageHeader>
			<PageBody>
				<Card title="Rules" wide>
					<Stack gap="m">
						{!flag.active && (
							<Text variant="small" tone="muted">
								Off: everyone gets {valueOf(flag.filters.default_value)}, whatever the rules say.
							</Text>
						)}
						{rules.length === 0 ? (
							<Text variant="small">No rules: everyone gets the default.</Text>
						) : (
							<Stack as="ol" gap="s">
								{rules.map((rule, index) => (
									<Stack as="li" key={rule.id} gap="2xs">
										<Text variant="small" tone="muted">
											{index === 0 ? "First" : "Then"}
										</Text>
										<Text weight="medium">{whoOf(rule)}</Text>
										<Text variant="small">
											{whatOf(rule)}
											{rule.rule_type === "experiment" && (
												<>
													{" · "}
													<Link href={`/experiments/${rule.experiment_id}`}>
														See the experiment
													</Link>
												</>
											)}
										</Text>
									</Stack>
								))}
								<Stack as="li" gap="2xs">
									<Text variant="small" tone="muted">
										Anyone else
									</Text>
									<Text variant="small">gets {valueOf(flag.filters.default_value)}</Text>
								</Stack>
							</Stack>
						)}
					</Stack>
				</Card>
				<Card title="About">
					<Facts
						facts={[
							{ label: "Returns", value: flag.filters.return_type },
							{ label: "Evaluated in", value: RUNTIMES[flag.evaluation_runtime] },
							{ label: "Version", value: flag.version },
							{ label: "Made", value: <When at={flag.created_at} /> },
							{ label: "Changed", value: <When at={flag.updated_at} /> },
							{ label: "Made by", value: <Mono>{flag.created_by}</Mono> },
						]}
					/>
				</Card>
				<Card title="Changes">
					<Changes flagKey={flag.key} />
				</Card>
			</PageBody>
		</>
	);
}

/** A moment as how long ago, in full on hover. */
function When({ at }: { at: string }) {
	return (
		<time dateTime={at} title={formatMoment(at)}>
			{formatAgo(at)}
		</time>
	);
}

const DONE: Partial<Record<Activity["entries"][number]["activity"], string>> = {
	created: "Made",
	updated: "Changed",
	deleted: "Deleted",
	rolled_out: "Rollout changed",
	enabled: "Turned on",
	disabled: "Turned off",
	reverted: "Put back",
	requested: "Asked for approval",
	denied: "Refused",
	expired: "Approval expired",
	failed: "Failed",
};

/** The flag's change record: asked apart, as a person may read flags and not it. */
function Changes({ flagKey }: { flagKey: string }) {
	const project = useProject();
	const changes = useQuery({
		...flagChanges(project.id, flagKey),
		retry: (count, error) => !(error instanceof ApiError && error.status === 403) && count < 2,
	});
	if (changes.isPending) return <Placeholder height="list" />;
	if (changes.isError) {
		const error = changes.error;
		if (error instanceof ApiError && error.status === 403)
			return (
				<Nothing title="No access" description="Your access doesn't include the change record." />
			);
		return <Failed error={error} retry={() => void changes.refetch()} />;
	}
	const entries = changes.data.entries;
	if (!entries.length) return <Nothing title="No changes" description="It's as it was made." />;
	return (
		<Stack as="ol" gap="m">
			{entries.map((entry) => (
				<Stack as="li" key={entry.id} gap="2xs">
					<Text variant="small">
						<Text weight="medium">{DONE[entry.activity] ?? entry.activity}</Text>
						{" by "}
						{entry.principal.label}
						{entry.via === "mcp" && (entry.client ? `, through ${entry.client}` : ", through MCP")}
					</Text>
					{entry.reason && (
						<Text variant="small" tone="muted" wrap="pretty">
							“{entry.reason}”
						</Text>
					)}
					<Text variant="small" tone="muted">
						<When at={entry.at} />
					</Text>
				</Stack>
			))}
		</Stack>
	);
}
