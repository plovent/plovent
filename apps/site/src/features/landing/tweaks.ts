/**
 * The changes your agent can make to this page, and when. Each one answers
 * something the visitor did, read from the events that have landed: tapping
 * the rack, clicking in a hurry, moving the calculator's sliders, opening
 * questions, or just reading, which the page records too (../use-engagement.ts). The agent makes one only where its slot is on screen, at most one
 * every few seconds, and each once: undone, it stays undone.
 *
 * The rack asks for the next change when your agent has read a roll
 * (`nextChange`), and makes it when the change reaches the device. Until the
 * rack is drawn, or where it never is (a visitor who lands on a section further
 * down), the page runs your agent itself (`runAgent`).
 */

import { live, type LiveEntry } from "../../lib/live/live.ts";
import { tweaks } from "../../lib/tweaks.ts";

/** A change your agent has decided on, on its way to the page. */
export interface AgentChange {
	readonly slot: string;
	/** On the device's terminal: ten characters at most, for the phone's. */
	readonly short: string;
	readonly variant: number;
	readonly why: string;
	readonly vars: Readonly<Record<string, string>>;
}

/** What the agent has read: every event that has landed so far. */
interface Read {
	readonly landed: readonly LiveEntry[];
	/** How many landed events are called `event`. */
	readonly count: (event: string) => number;
	/** The last landed `event`'s property `key`, as text. */
	readonly last: (event: string, key: string) => string;
	/** Seconds since the page opened. */
	readonly secs: number;
}

type Decision = { readonly why: string; readonly vars?: Readonly<Record<string, string>> } | null;

interface Preset {
	readonly slot: string;
	readonly short: string;
	readonly variant?: number;
	readonly when: (read: Read) => Decision;
}

const plural = (n: number, one: string, many: string) => `${n} ${n === 1 ? one : many}`;

/** First match wins: the ones a visitor's action asks for come before the ones reading alone does. */
const PRESETS: readonly Preset[] = [
	{
		slot: "hero-actions",
		short: "↑ new cta",
		when: ({ count }) => {
			const taps = count("rack_tapped");
			if (taps >= 2)
				return {
					why: `you tapped the rack ${taps} times, so the second button opens the live dashboard.`,
				};
			return count("$rageclick") > 0
				? { why: "you clicked fast and often, so the second button opens the live dashboard." }
				: null;
		},
	},
	{
		slot: "nav-pricing",
		short: "+ nav link",
		when: ({ count }) =>
			count("calculator_changed") + count("calculator_billing") + count("pricing_link_clicked") > 0
				? { why: "you went looking at prices, so Pricing joins the nav." }
				: null,
	},
	{
		slot: "cost-lede",
		short: "↑ new copy",
		when: ({ count }) => {
			const moves = count("calculator_changed");
			return moves >= 3
				? { why: `you moved the sliders ${moves} times, so this says where the prices come from.` }
				: null;
		},
	},
	{
		slot: "faq-ask",
		short: "+ ask link",
		when: ({ count, last }) => {
			const opened = count("faq_opened");
			return opened >= 2
				? {
						why: `you opened ${opened} questions, the last “${last("faq_opened", "question")}”, so there's a way to ask your own.`,
					}
				: null;
		},
	},
	{
		slot: "proof-this-page",
		short: "↑ new copy",
		when: ({ landed }) => {
			const paint = landed.findLast((entry) => entry.event === "$web_vitals")?.properties
				.$web_vitals_LCP_value;
			return typeof paint === "number"
				? {
						why: `this page's largest paint took ${paint} ms for you, so it says so.`,
						vars: { seconds: (paint / 1000).toFixed(1) },
					}
				: null;
		},
	},
	{
		slot: "hero-lede",
		short: "↑ new copy",
		when: ({ count, secs }) =>
			secs >= 5 && count("scrolled") === 0 && window.scrollY < 40
				? { why: `${secs} seconds here and no scroll yet, so the lede gets shorter.` }
				: null,
	},
	{
		slot: "facts-roll",
		short: "↑ stat",
		when: ({ landed }) =>
			landed.length >= 5
				? {
						why: `${plural(landed.length, "event", "events")} of yours have landed, so the stat counts them.`,
						vars: { landed: String(landed.length) },
					}
				: null,
	},
	{
		slot: "features-agent",
		short: "↑ new copy",
		when: () => {
			const made = tweaks.count();
			return made >= 1
				? {
						why: `you've seen ${plural(made, "change", "changes")} already, so this cell points at ${made === 1 ? "it" : "them"}.`,
						vars: { made: String(made) },
					}
				: null;
		},
	},
	{
		slot: "closing-title",
		short: "↑ headline",
		when: () => {
			const events = live.getSnapshot().entries.length;
			return events >= 8
				? {
						why: `you've made ${events} events on this page, so the headline counts them.`,
						vars: { events: String(events) },
					}
				: null;
		},
	},
];

/** The fewest ms between two changes: enough to read the last one's note. */
const GAP_MS = 9_000;
let lastAt = -Infinity;
const made = new Set<string>();

/**
 * Your agent's next change, once it has read a roll: the first preset whose
 * slot is on screen and whose moment has come, or nothing.
 */
export const nextChange = (): AgentChange | null => {
	const now = performance.now();
	if (now - lastAt < GAP_MS) return null;
	const landed = live.getSnapshot().entries.filter((entry) => entry.stage === "landed");
	const read: Read = {
		landed,
		count: (event) => landed.filter((entry) => entry.event === event).length,
		last: (event, key) => {
			const value = landed.findLast((entry) => entry.event === event)?.properties[key];
			return typeof value === "string" ? value : "";
		},
		secs: Math.round(now / 1000),
	};
	for (const preset of PRESETS) {
		if (made.has(preset.slot) || !tweaks.onScreen(preset.slot)) continue;
		const decision = preset.when(read);
		if (!decision) continue;
		made.add(preset.slot);
		lastAt = now;
		return {
			slot: preset.slot,
			short: preset.short,
			variant: preset.variant ?? 1,
			why: decision.why,
			vars: decision.vars ?? {},
		};
	}
	return null;
};

/** How long your agent works on a roll before it changes anything, as the rack draws it too. */
export const THINK_MS = 1800;

/** Racks drawing your agent right now. */
let drawn = 0;

/** The rack draws your agent while mounted: the page leaves each roll to it. Returns a release. */
export const drawAgent = () => {
	drawn++;
	return () => {
		drawn--;
	};
};

/**
 * Runs your agent while no rack draws it: after each roll that lands events, it
 * reads them and may change the page. Returns a stop.
 */
export const runAgent = () => {
	const timers = new Set<number>();
	const off = live.on("roll", ({ landed }) => {
		if (drawn || !landed.length) return;
		const timer = window.setTimeout(() => {
			timers.delete(timer);
			if (drawn) return;
			const next = nextChange();
			if (next) makeChange(next);
		}, THINK_MS);
		timers.add(timer);
	});
	return () => {
		off();
		for (const timer of timers) clearTimeout(timer);
	};
};

/** Puts a change on the page. */
export const makeChange = ({ slot, variant, why, vars }: AgentChange) =>
	tweaks.apply(slot, { variant, why, vars });
