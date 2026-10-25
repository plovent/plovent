import { useEffect, useRef, useState } from "react";

import { BrandMark as Mark } from "../../../components/brand-mark.tsx";
import { Frame } from "../../../components/frame.tsx";
import { Label } from "../../../components/label.tsx";
import { DisclosureButton } from "../../../components/disclosure.tsx";
import { SeeOneMissing } from "../../../components/feedback-prompt.tsx";
import { dearest, formatUsd, PriceBars, type PriceRow } from "../../../components/price-bars.tsx";
import { Range } from "../../../components/range.tsx";
import { Segmented } from "../../../components/segmented.tsx";
import { Section } from "../../../components/section.tsx";
import { Tweak } from "../../../components/tweak.tsx";
import { Box, Grid, Row, Stack } from "../../../components/ui/box.tsx";
import { Text } from "../../../components/ui/text.tsx";
import { openFeedback } from "../../../lib/feedback.ts";
import { live } from "../../../lib/live/live.ts";
import {
	FREE,
	LARGEST,
	MORE_COUNT,
	type Plan,
	POSTHOG_REPLAY,
	RECORDINGS,
	REPLAY,
	type Stop,
	STOPS,
} from "../pricing/prices.gen.ts";

/**
 * Plovent Hosted's estimated pricing, while it is in beta: a base a month with
 * events and recordings included, then events by the million in falling tiers
 * and recordings by the thousand. Modelled on 2026-10-23 from the bench's
 * Cloudflare bill with replay, errors, alerts and destinations, an account a
 * tenant, Stripe's fees and metering, from 10M
 * events a month. Not a price yet: shown as "est." and labelled beta.
 */
const HOSTED = {
	base: 49,
	includedEvents: 1e6,
	includedRecordings: 5_000,
	/** USD a million events past the included, by tier: up to `upTo` events a month. */
	events: [
		{ upTo: 25e6, usd: 5 },
		{ upTo: 100e6, usd: 4 },
		{ upTo: Number.POSITIVE_INFINITY, usd: 3 },
	],
	/** USD a thousand recordings past the included. */
	recordingsPerThousand: 1.5,
} as const;

/** Plovent Hosted's estimated month at `events` and `recordings` a month. */
const hostedAt = (events: number, recordings: number) => {
	let usd = HOSTED.base;
	let from: number = HOSTED.includedEvents;
	for (const tier of HOSTED.events) {
		if (events <= from) break;
		usd += ((Math.min(events, tier.upTo) - from) / 1e6) * tier.usd;
		from = tier.upTo;
	}
	usd +=
		(Math.max(0, recordings - HOSTED.includedRecordings) / 1000) * HOSTED.recordingsPerThousand;
	return Math.round(usd);
};

/** Where each product's own prices are: its calculator where it has one. Read 2026-10-23. */
const LINKS = {
	Cloudflare: "https://developers.cloudflare.com/workers/platform/pricing/",
	PostHog: "https://posthog.com/pricing#calculator",
	Amplitude: "https://amplitude.com/pricing",
	Mixpanel: "https://mixpanel.com/pricing/#pricing-calculator",
	Heap: "https://www.heap.io/pricing",
} as const;

/** Records a visit to a product's pricing from the calculator. */
const visit = (product: string) => (link: HTMLAnchorElement) =>
	live.capture("pricing_link_clicked", { product }, link);

/** 10M events a month: where the slider starts. */
const START = STOPS.findIndex((stop) => stop.events === 10e6);
/** 50k recordings a month, one in 200 of those events: where the second starts. */
const START_RECORDINGS = RECORDINGS.indexOf(50e3);
/** How long the slider rests before the change is recorded, so a drag records once. */
const SETTLE_MS = 600;

/** 0, 100k, 1M, 250M. */
const short = (events: number) =>
	events >= 1e6
		? `${events / 1e6}M`
		: events >= 1e3
			? `${(events / 1e3).toLocaleString("en-US")}k`
			: String(events);
/** "10 million", as a screen reader says it. */
const spoken = (events: number) =>
	events >= 1e6
		? `${events / 1e6} million`
		: events >= 1e3
			? `${events / 1e3} thousand`
			: String(events);

/** A self-serve plan's facts: free, or billed yearly (its monthly price said), or past its largest, a quote. */
const planFacts = (plan: Plan | null, free: number, largest: number) => {
	if (plan === null) return { note: "", lacks: [`Quote only past ${short(largest)} events`] };
	if (plan.annual === 0) return { note: `Free to ${short(free)} events`, lacks: [] };
	return { note: "", lacks: [] };
};

/** How the prices are billed: month to month, or a year at a time, shown as a month's share. */
type Billing = "monthly" | "yearly";
const BILLING = [
	{ value: "monthly", label: "Monthly" },
	{ value: "yearly", label: "Yearly" },
] as const satisfies ReadonlyArray<{ value: Billing; label: string }>;

/** A self-serve plan's price as billed: yearly where it's sold yearly. */
const planUsd = (plan: Plan, billing: Billing) =>
	billing === "yearly" ? plan.annual : plan.monthly;

/** PostHog's month: product analytics at its anonymous price, session replay and error tracking. */
const posthogAt = (stop: Stop, r: number) =>
	stop.posthog.anonymous + (POSTHOG_REPLAY[r] ?? 0) + stop.posthog.errors;

/** What the deployment saves against PostHog at its dearest, said only where it is so. */
const gap = (stop: Stop, r: number) => {
	const posthog = posthogAt(stop, r);
	const most = stop.plovent[r]?.high ?? 0;
	if (posthog === 0) return { text: "Inside PostHog's free tiers", less: false };
	const times = Math.floor(posthog / most);
	if (times >= 2) return { text: `${times}× cheaper than PostHog`, less: true };
	if (posthog > most)
		return { text: `${formatUsd(posthog - most)} a month less than PostHog`, less: true };
	return null;
};

const rowsAt = (stop: Stop, r: number, billing: Billing): PriceRow[] => [
	{
		name: "Plovent",
		note: "Your own Cloudflare bill: analytics, replay, errors and alerts",
		usd: stop.plovent[r] ?? null,
		hero: true,
		logo: <Mark src="/mark.png" />,
		href: LINKS.Cloudflare,
		onVisit: visit("cloudflare"),
	},
	{
		name: "Plovent Hosted · Beta",
		note: `Estimated beta pricing: from $${HOSTED.base}/mo, 1M events and 5k recordings included`,
		usd: hostedAt(stop.events, RECORDINGS[r] ?? 0),
		estimate: true,
		logo: <Mark src="/mark.png" />,
	},
	{
		name: "PostHog",
		note: posthogAt(stop, r) === 0 ? "Inside its free tiers" : "Analytics, replay and errors",
		lacks:
			posthogAt(stop, r) === 0
				? []
				: [
						`${formatUsd(posthogAt(stop, r) - stop.posthog.anonymous + stop.posthog.identified)} if events are identified`,
					],
		usd: posthogAt(stop, r),
		// PostHog asks for its lockup, not its name set beside its mark.
		wordmark: <Mark src="/logos/posthog.svg" dark="/logos/posthog-dark.svg" wide alt="PostHog" />,
		href: LINKS.PostHog,
		onVisit: visit("posthog"),
	},
	amplitudeRow(stop, RECORDINGS[r] ?? 0, billing),
	mixpanelRow(stop, RECORDINGS[r] ?? 0, billing),
	{
		name: "Heap",
		note: `Free to ${FREE.heapSessions.toLocaleString("en-US")} sessions a month`,
		lacks: ["Paid plans by quote only", "Replay an add-on"],
		usd: null,
		none: "Sales only",
		logo: <Mark src="/logos/heap.svg" dark="/logos/heap-dark.svg" />,
		href: LINKS.Heap,
		onVisit: visit("heap"),
	},
];

type More = (typeof import("../pricing/more.gen.ts"))["MORE"];

/**
 * Sold only by quote, most likely dearest first: the enterprise end, where a
 * price is a conversation. The rest follow, dearest first, by their figure.
 */
const QUOTED_FIRST = [
	"pendo",
	"fullstory",
	"matomo",
	"logrocket",
	"statsig",
	"launchdarkly",
	"hotjar",
];

/** A cell's price as billed, falling back to the way it is sold where it isn't sold the other. */
const priceOf = (
	cell: { monthly: number | null; yearly: number | null } | null,
	billing: Billing,
) =>
	cell === null
		? null
		: billing === "yearly"
			? (cell.yearly ?? cell.monthly)
			: (cell.monthly ?? cell.yearly);

/** The other products at a stop, dearest first: loaded only when the longer list opens. */
const moreRowsAt = (more: More, e: number, r: number, billing: Billing) =>
	more
		.map((product) => {
			const cell = product.grid[e]?.[r] ?? null;
			const row: PriceRow = {
				name: product.name,
				note: product.note,
				// Sold only one way: its price that way, said where it's the other way that's missing.
				lacks:
					billing === "monthly" && cell && cell.monthly === null
						? [...product.lacks, "Yearly only"]
						: product.lacks,
				usd: priceOf(cell, billing),
				none: "Quote",
				...(cell?.from ? { prefix: "from" } : {}),
				logo: <Mark src={`/logos/${product.slug}.svg`} dark={`/logos/${product.slug}-dark.svg`} />,
				href: product.link,
				onVisit: visit(product.slug),
			};
			const quoted = QUOTED_FIRST.indexOf(product.slug);
			return {
				row,
				// Quotes above every figure, in the order above; then figures, dearest first.
				rank:
					cell === null
						? -1e9 + (quoted === -1 ? QUOTED_FIRST.length : quoted)
						: -(priceOf(cell, billing) ?? 0),
			};
		})
		.sort((a, b) => a.rank - b.rank)
		.map(({ row }) => row);

/**
 * Amplitude Plus: its events plan, with 10k recordings included. It sells no
 * more on Plus; past them, Growth's add-on, by quote.
 */
const amplitudeRow = (stop: Stop, recordings: number, billing: Billing): PriceRow => {
	const base = {
		name: "Amplitude Plus",
		none: "Quote",
		logo: <Mark src="/logos/amplitude.svg" dark="/logos/amplitude-dark.svg" />,
		href: LINKS.Amplitude,
		onVisit: visit("amplitude"),
	};
	if (stop.amplitude === null)
		return { ...base, ...planFacts(null, FREE.amplitude, LARGEST.amplitude), usd: null };
	const included = `${short(REPLAY.amplitude.included)} recordings included`;
	if (recordings > REPLAY.amplitude.included)
		return {
			...base,
			note: included,
			lacks: ["More recordings need Growth, by quote"],
			usd: null,
		};
	const plan = planFacts(stop.amplitude, FREE.amplitude, LARGEST.amplitude);
	return {
		...base,
		note: [plan.note, included].filter(Boolean).join("; "),
		lacks: plan.lacks,
		usd: planUsd(stop.amplitude, billing),
	};
};

/**
 * Mixpanel Growth: its events plan, with 20k recordings included; to 500k, a
 * replay add-on whose price only its signed-in plan builder shows, so the
 * figure is a floor; past that, Enterprise, by quote.
 */
const mixpanelRow = (stop: Stop, recordings: number, billing: Billing): PriceRow => {
	const base = {
		name: "Mixpanel Growth",
		none: "Quote",
		logo: <Mark src="/logos/mixpanel.svg" dark="/logos/mixpanel-dark.svg" />,
		href: LINKS.Mixpanel,
		onVisit: visit("mixpanel"),
	};
	if (stop.mixpanel === null)
		return { ...base, ...planFacts(null, FREE.mixpanel, LARGEST.mixpanel), usd: null };
	const included = `${short(REPLAY.mixpanel.included)} recordings included`;
	if (recordings > REPLAY.mixpanel.addOnUpTo)
		return {
			...base,
			note: included,
			lacks: [`Past ${short(REPLAY.mixpanel.addOnUpTo)} recordings, Enterprise by quote`],
			usd: null,
		};
	const plan = planFacts(stop.mixpanel, FREE.mixpanel, LARGEST.mixpanel);
	const note = [plan.note, included].filter(Boolean).join("; ");
	if (recordings > REPLAY.mixpanel.included)
		return {
			...base,
			note,
			lacks: [
				`Replay add-on past ${short(REPLAY.mixpanel.included)}, priced only after sign-up`,
				...plan.lacks,
			],
			usd: planUsd(stop.mixpanel, billing),
			prefix: "from",
		};
	return { ...base, note, lacks: plan.lacks, usd: planUsd(stop.mixpanel, billing) };
};

/**
 * What a month of product analytics costs at a volume of events: the
 * deployment's Cloudflare bill as the bench works it out, beside the hosted
 * products' list prices (pricing/prices.gen.ts, written by `pnpm bench:prices`).
 */
export function CostCalculator() {
	const [index, setIndex] = useState(START);
	const [r, setR] = useState(START_RECORDINGS);
	const [open, setOpen] = useState(false);
	const [billing, setBilling] = useState<Billing>("monthly");
	const [more, setMore] = useState<More | null>(null);
	const toggle = () => {
		setOpen((was) => !was);
		if (!more)
			void import("../pricing/more.gen.ts")
				.then((module) => setMore(module.MORE))
				.catch(() => setOpen(false));
	};
	const settle = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
	useEffect(() => () => clearTimeout(settle.current), []);
	const stop = STOPS[index] ?? STOPS[START];
	if (!stop) return null;
	const saving = gap(stop, r);
	const main = rowsAt(stop, r, billing);
	const extra = open && more ? moreRowsAt(more, index, r, billing) : null;
	// One scale for every bar, so a long bar in the longer list reads against the rest.
	const scale = Math.max(dearest(main), extra ? dearest(extra) : 0);
	const recordings = RECORDINGS[r] ?? 0;
	/** Records the calculator's state once a drag has rested. */
	const record = (events: number, recorded: number, input: HTMLInputElement) => {
		clearTimeout(settle.current);
		settle.current = setTimeout(() => {
			live.capture("calculator_changed", { events, recordings: recorded }, input);
		}, SETTLE_MS);
	};

	return (
		<Section id="cost" title="What a month costs">
			<Box marginBottom="l">
				<Tweak slot="cost-lede">
					{(variant) => (
						<Text as="p" variant="lede" tone="muted" wrap="balance">
							{variant === 0
								? "Compare all you like. We'll save you the trouble: Plovent was literally engineered to be the best."
								: "Still comparing? Fair. Every price here is read off the product's own pricing page."}
						</Text>
					)}
				</Tweak>
			</Box>
			<Frame>
				<Grid gap="2xl">
					{/* The sliders and billing send events of their own: autocapture leaves them be. */}
					<Grid gap="m" data-plovent-no-autocapture>
						<Range
							label="Events a month"
							unit="events a month"
							stops={STOPS.map((each) => short(each.events))}
							index={index}
							display={short(stop.events)}
							valueText={`${spoken(stop.events)} events a month`}
							onChange={(next, input) => {
								setIndex(next);
								record(STOPS[next]?.events ?? 0, recordings, input);
							}}
						/>
						<Range
							label="Session recordings a month"
							unit="session recordings a month"
							stops={RECORDINGS.map(short)}
							index={r}
							display={short(recordings)}
							valueText={`${spoken(recordings)} session recordings a month`}
							onChange={(next, input) => {
								setR(next);
								record(stop.events, RECORDINGS[next] ?? 0, input);
							}}
						/>
						<Row flexWrap alignItems="center" justifyContent="between" gapX="l" gapY="s">
							{/* A flex box, so the label sets the line's height with its dot or without. */}
							<Box display="flex" aria-live="polite">
								<Label tone={saving?.less ? "accent" : "muted"} dot={saving?.less}>
									{saving?.text ?? "\u00a0"}
								</Label>
							</Box>
							<Segmented
								label="Billing"
								options={BILLING}
								value={billing}
								onChange={(next) => {
									setBilling(next);
									live.capture("calculator_billing", { billing: next });
								}}
							/>
						</Row>
					</Grid>
					<PriceBars rows={main} per="/mo" scale={scale} />
					<Stack gap="2xl">
						<Row flexWrap alignItems="center" gapX="l" gapY="s">
							<DisclosureButton open={open} controls="more-products" onToggle={toggle}>
								{open ? "Hide" : "Show"} {MORE_COUNT} more products
							</DisclosureButton>
						</Row>
						{open && extra && (
							<Box id="more-products" minWidth="0">
								<PriceBars rows={extra} per="/mo" scale={scale} />
							</Box>
						)}
					</Stack>
				</Grid>
			</Frame>
			<Box marginTop="xl">
				<SeeOneMissing onOpen={() => openFeedback("competitor")} />
			</Box>
		</Section>
	);
}
