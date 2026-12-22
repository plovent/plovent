/**
 * The Usage page's Bots card (API.md §4.9): what capture left out and
 * marked as bots' this month and today, with their share of the daily
 * quota; the bots and networks that sent the most; and the project's bot
 * filter, with how to change it. Shown only where the deployment answers
 * `GET /v0/bots` by bot and network (`features.bots`).
 */

import { Link } from "@cloudflare/kumo/components/link";
import { Stack, Text } from "@plovent/ui";
import { useSuspenseQuery } from "@tanstack/react-query";
import { useEffect, useState } from "react";

import { BreakdownList, Card, Facts, Mono, Pair } from "../../components/cards.tsx";
import { Asked, Placeholder } from "../../components/states.tsx";
import type { BotAudit } from "../../lib/api.ts";
import { formatCount } from "../../lib/format.ts";
import { bots, discovery } from "../../lib/queries.ts";
import { useProject } from "../../lib/search.ts";
import { botSpend, monthStart, networkLabel, senderLabel, type Spent } from "./bots.ts";

/** The bots and networks the card lists, the most events first. */
const LISTED = 6;

const DOCS = "https://plovent.com/docs/ai-bots";

const percent = new Intl.NumberFormat("en", { style: "percent", maximumFractionDigits: 1 });

/** A share, 0 to 1, as a percent; under a tenth of one said so, rather than as none. */
const shareText = (share: number) =>
	share > 0 && share < 0.001 ? "under 0.1%" : percent.format(share);

/** Events, and their share of the quota where the project has one. */
const spentText = ({ events, quota }: Spent) =>
	quota === null ? formatCount(events) : `${formatCount(events)} · ${shareText(quota)} of quota`;

const FILTERS = {
	drop: "drop: a bot that says what it is is left out, one that only looks like one is marked",
	mark: "mark: every bot's events are stored, marked",
	off: "off: no event is read for bots",
} as const;

export function BotsCard({ now }: { now: number }) {
	const { data } = useSuspenseQuery(discovery());
	// A deployment that keeps no audit, or one from before it was kept by bot: no card.
	if (!data.features.bots) return null;
	return (
		<Asked
			fallback={
				<Card title="Bots" wide>
					<Counting />
				</Card>
			}
		>
			<Bots now={now} aiBots={data.features.ai_bots === true} />
		</Asked>
	);
}

/** How long the card may count before it says it still is. */
const SLOW_MS = 4000;

/** The card while it's counted, and, once that's slow, that it still is, so it isn't taken for stuck. */
function Counting() {
	const [slow, setSlow] = useState(false);
	useEffect(() => {
		const timer = setTimeout(() => setSlow(true), SLOW_MS);
		return () => clearTimeout(timer);
	}, []);
	return (
		<Stack gap="s">
			<Placeholder height="list" />
			<Text variant="small" tone="muted" aria-live="polite">
				{slow ? "Still counting the month's bots. A busy month takes longer." : ""}
			</Text>
		</Stack>
	);
}

function Bots({ now, aiBots }: { now: number; aiBots: boolean }) {
	const project = useProject();
	const { data: audit } = useSuspenseQuery(bots(project.id, monthStart(now)));
	if (!audit) return null;
	const spend = botSpend(audit);
	const any = audit.totals.dropped + audit.totals.marked + audit.totals.refused > 0;
	return (
		<Card
			title="Bots"
			wide
			aside={
				<Text variant="small" tone="muted">
					This month, UTC
				</Text>
			}
		>
			<Stack gap="m">
				<Facts
					facts={[
						{ label: "Left out this month", value: spentText(spend.month.dropped) },
						{ label: "Marked this month", value: spentText(spend.month.marked) },
						{ label: "Left out today", value: spentText(spend.today.dropped) },
						{ label: "Marked today", value: spentText(spend.today.marked) },
						...(audit.totals.refused > 0
							? [
									{
										label: "Refused by the rate limits",
										value: formatCount(audit.totals.refused),
									},
								]
							: []),
						{ label: "Bot filter", value: FILTERS[audit.bot_filter] },
					]}
				/>
				{any ? (
					<Pair>
						<BreakdownList head={["Bot", "Events · of all"]} rows={senders(audit)} />
						<BreakdownList head={["Network", "Events · of all"]} rows={networks(audit)} />
					</Pair>
				) : (
					<Text as="p" variant="small" tone="muted" wrap="pretty">
						No bot has sent this project anything this month.
					</Text>
				)}
				<Turnstile turnstile={audit.turnstile} />
				<Text as="p" variant="small" tone="muted" wrap="pretty">
					{switching(audit.bot_filter)}
				</Text>
				<Text as="p" variant="small" tone="muted" wrap="pretty">
					AI companies' crawlers run no JavaScript, so they seldom reach capture and aren't here:{" "}
					{aiBots ? (
						<Link href="/">see the overview's AI bots card</Link>
					) : (
						<Link href={DOCS} target="_blank" rel="noreferrer">
							see how Cloudflare counts them
						</Link>
					)}
					.
				</Text>
			</Stack>
		</Card>
	);
}

/**
 * Turnstile's challenges on the project's hosts this month, as Cloudflare
 * counts them: what a bot it stopped never sent here. Nothing where the
 * deployment doesn't read Cloudflare; why, where Cloudflare refused.
 */
function Turnstile({ turnstile }: { turnstile: BotAudit["turnstile"] | undefined }) {
	if (!turnstile || turnstile.status === "not_configured") return null;
	if (turnstile.status === "unavailable") {
		return (
			<Text as="p" variant="small" tone="muted" wrap="pretty">
				Turnstile's challenges couldn't be read from Cloudflare: {turnstile.detail}
			</Text>
		);
	}
	if (turnstile.issued === 0 && turnstile.events.length === 0) {
		return (
			<Text as="p" variant="small" tone="muted" wrap="pretty">
				Turnstile issued no challenges on {turnstile.hosts.join(", ")} this month.
			</Text>
		);
	}
	return (
		<Stack gap="xs">
			<Text weight="medium">Turnstile</Text>
			<Facts
				facts={[
					{ label: "Challenges issued", value: formatCount(turnstile.issued) },
					{
						label: "Solved",
						value:
							turnstile.solve_rate === null
								? formatCount(turnstile.solved)
								: `${formatCount(turnstile.solved)} · ${percent.format(turnstile.solve_rate)}`,
					},
					{ label: "Not solved", value: formatCount(turnstile.unsolved) },
					{
						label: "Refused by your server's check",
						value: formatCount(turnstile.siteverify.refused),
					},
				]}
			/>
			{turnstile.detail ? (
				<Text as="p" variant="small" tone="muted" wrap="pretty">
					{turnstile.detail}
				</Text>
			) : null}
		</Stack>
	);
}

/** How to change the filter from the one the project has. */
function switching(filter: BotAudit["bot_filter"]) {
	const how = (to: string) => (
		<>
			set <Mono>{`"bot_filter": "${to}"`}</Mono> on the project in <Mono>PROJECTS</Mono>, or{" "}
			<Mono>{`BOT_FILTER=${to}`}</Mono> for every project.
		</>
	);
	if (filter === "drop")
		return <>To store bots' events marked rather than leave them out, {how("mark")}</>;
	if (filter === "mark")
		return <>To leave out the events of bots that say what they are, {how("drop")}</>;
	return <>To read events for bots again, {how("drop")}</>;
}

/** Each listed row's events, and its share of what capture had. */
const valueOf = (row: { events: number; share: number | null }) =>
	row.share === null
		? formatCount(row.events)
		: `${formatCount(row.events)} · ${shareText(row.share)}`;

function senders(audit: BotAudit) {
	const rows = audit.bots.slice(0, LISTED);
	const most = Math.max(1, ...rows.map((row) => row.events));
	return rows.map((row) => ({
		key: `${row.kind} ${row.name ?? ""}`,
		label: senderLabel(row),
		fill: row.events / most,
		value: valueOf(row),
	}));
}

function networks(audit: BotAudit) {
	const rows = audit.networks.slice(0, LISTED);
	const most = Math.max(1, ...rows.map((row) => row.events));
	return rows.map((row) => ({
		key: `${row.kind} ${row.asn ?? ""}`,
		label: networkLabel(row),
		fill: row.events / most,
		value: valueOf(row),
	}));
}
