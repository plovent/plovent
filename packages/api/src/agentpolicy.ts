/**
 * The agent policy (API.md §5.45): what a limited credential may change of a project's flags and
 * experiments, and how fast. Limits are the credential's, never a guess at
 * who is behind it: the `agent` template, an OAuth grant without full
 * access, or any token issued without it (API.md §3.2). Nothing else about
 * its writes differs.
 *
 * The limits are the project's to set, with the user's defaults of
 * 2026-10-08: on, a 50% ceiling, rungs of 1, 5, 10, 25, 50 and 100%, and 30
 * minutes between increases. Making exposure safer never waits: turning off,
 * pausing, lowering a rollout and putting a change back are judged only for
 * who may touch the object — save a running experiment's, where the project
 * leaves stopping one to a person (`stop_experiments`).
 */

import type { ActivityStats, AgentAccess } from "@plovent/flags";

export interface AgentWritesSettings {
	enabled: boolean;
	/** The rungs a rollout rises by, one at a time, rising. */
	ladder: number[];
	/** How far an agent may widen a rollout on its own, a percentage. */
	ceiling: number;
	dwell_minutes: number;
	increases_per_hour: number;
	creates_per_day: number;
	/**
	 * Whether what this policy refuses an agent becomes a change request a
	 * person approves instead (`approvals.ts`): an escalation path, not a gate.
	 */
	approvals: boolean;
	/** How long a request waits for a person. */
	approval_ttl_minutes: number;
	/**
	 * Insight alerts limited credentials make in a day, at most (API.md
	 * §5.29): those made in the last 24 hours that still stand. Below the
	 * deployment's `ALERTS_MAX`, which is everyone's.
	 */
	alerts_per_day: number;
	/**
	 * Enabled real-time alerts limited credentials made, at most: below the
	 * deployment's `REAL_TIME_ALERTS_MAX`, which is everyone's.
	 */
	real_time_alerts: number;
	/**
	 * Enabled live alerts limited credentials made, at most (API.md §5.29):
	 * below the deployment's `LIVE_ALERTS_MAX`, which is everyone's.
	 */
	live_alerts: number;
	/**
	 * Whether limited credentials may pause, end or ship a running
	 * experiment, or narrow whom it reaches, on their own: on unless set.
	 * Off, each is refused (`agent_no_stop`), a change request where
	 * approvals are on, so a run is never cut short but by a person, or by
	 * a guardrail's rollback, which is Plovent's, not an agent's.
	 */
	stop_experiments: boolean;
	/**
	 * Whether a limited credential's launch of variants an agent generated (a
	 * Generative Slot's) waits for a
	 * person, as a change request where approvals are on: on unless set. The
	 * hook slot experiments call is `generatedLaunch`; a variant in code needs
	 * none, its pull request being its approval.
	 */
	generated_variants_need_approval: boolean;
	/**
	 * Whether the credential that asked for a change is refused deciding it:
	 * on unless set (`approvals.ts`). The same token, or a person deciding in
	 * the app what they asked in the app; an assistant signed in as a person
	 * is another credential than the person's own sign-in.
	 */
	approver_must_differ: boolean;
	/**
	 * Whether the person a request was asked for is refused deciding it too:
	 * off unless set. On, an assistant signed in as a person (`oauth:<person>`)
	 * asks for that person, and a token for whoever issued it, so another
	 * person decides: for a team whose every agent's change a second person
	 * sees. Off, a person approves what their own assistant asked.
	 */
	approver_other_person: boolean;
}

export const AGENT_WRITES_DEFAULTS: AgentWritesSettings = {
	enabled: true,
	ladder: [1, 5, 10, 25, 50, 100],
	ceiling: 50,
	dwell_minutes: 30,
	increases_per_hour: 12,
	creates_per_day: 20,
	approvals: true,
	approval_ttl_minutes: 24 * 60,
	alerts_per_day: 10,
	real_time_alerts: 2,
	live_alerts: 5,
	stop_experiments: true,
	generated_variants_need_approval: true,
	approver_must_differ: true,
	approver_other_person: false,
};

const numberIn = (value: unknown, low: number, high: number, fallback: number) =>
	typeof value === "number" && Number.isFinite(value) && value >= low && value <= high
		? value
		: fallback;

/** The project's limits as kept, each one not kept, or not one, its default. */
export function agentWritesOf(stored: unknown): AgentWritesSettings {
	const kept =
		stored !== null && typeof stored === "object" && !Array.isArray(stored)
			? (stored as Record<string, unknown>)
			: {};
	const ladder =
		Array.isArray(kept.ladder) &&
		kept.ladder.length > 0 &&
		kept.ladder.every(
			(rung, i, all) =>
				typeof rung === "number" &&
				rung >= 0 &&
				rung <= 100 &&
				(i === 0 || rung > (all[i - 1] as number)),
		)
			? (kept.ladder as number[])
			: AGENT_WRITES_DEFAULTS.ladder;
	return {
		enabled: typeof kept.enabled === "boolean" ? kept.enabled : AGENT_WRITES_DEFAULTS.enabled,
		ladder: [...ladder],
		ceiling: numberIn(kept.ceiling, 0, 100, AGENT_WRITES_DEFAULTS.ceiling),
		dwell_minutes: numberIn(kept.dwell_minutes, 0, 10_080, AGENT_WRITES_DEFAULTS.dwell_minutes),
		increases_per_hour: numberIn(
			kept.increases_per_hour,
			0,
			10_000,
			AGENT_WRITES_DEFAULTS.increases_per_hour,
		),
		creates_per_day: numberIn(
			kept.creates_per_day,
			0,
			10_000,
			AGENT_WRITES_DEFAULTS.creates_per_day,
		),
		approvals:
			typeof kept.approvals === "boolean" ? kept.approvals : AGENT_WRITES_DEFAULTS.approvals,
		approval_ttl_minutes: numberIn(
			kept.approval_ttl_minutes,
			1,
			10_080,
			AGENT_WRITES_DEFAULTS.approval_ttl_minutes,
		),
		alerts_per_day: numberIn(kept.alerts_per_day, 0, 10_000, AGENT_WRITES_DEFAULTS.alerts_per_day),
		real_time_alerts: numberIn(
			kept.real_time_alerts,
			0,
			10_000,
			AGENT_WRITES_DEFAULTS.real_time_alerts,
		),
		live_alerts: numberIn(kept.live_alerts, 0, 10_000, AGENT_WRITES_DEFAULTS.live_alerts),
		stop_experiments:
			typeof kept.stop_experiments === "boolean"
				? kept.stop_experiments
				: AGENT_WRITES_DEFAULTS.stop_experiments,
		generated_variants_need_approval:
			typeof kept.generated_variants_need_approval === "boolean"
				? kept.generated_variants_need_approval
				: AGENT_WRITES_DEFAULTS.generated_variants_need_approval,
		approver_must_differ:
			typeof kept.approver_must_differ === "boolean"
				? kept.approver_must_differ
				: AGENT_WRITES_DEFAULTS.approver_must_differ,
		approver_other_person:
			typeof kept.approver_other_person === "boolean"
				? kept.approver_other_person
				: AGENT_WRITES_DEFAULTS.approver_other_person,
	};
}

/** The rung above a rollout: where the next increase may go at most. */
export function nextRung(ladder: readonly number[], from: number): number {
	return ladder.find((rung) => rung > from) ?? 100;
}

/** Why the policy refuses: a code, words a model can act on, and when to try again. */
export interface Refused {
	code:
		| "agent_writes_off"
		| "agent_not_yours"
		| "agent_ceiling"
		| "agent_ladder"
		| "agent_dwell"
		| "agent_rate"
		| "agent_creates"
		| "agent_no_ship"
		| "agent_no_stop"
		| "agent_no_reset"
		| "agent_no_delete"
		| "agent_narrow_only"
		| "agent_no_limits"
		| "agent_guardrail_pending"
		| "agent_guardrail_breached"
		| "agent_guardrail_unwatched"
		| "agent_unmeasured"
		| "agent_cohort_read"
		| "agent_skill_review"
		| "agent_destination_review"
		| "agent_share_review"
		| "agent_alert_creates"
		| "agent_real_time_alerts"
		| "agent_live_alerts"
		| "agent_budget_raise"
		| "agent_budget_floor"
		| "agent_suppression_review"
		| "agent_threshold_off"
		| "agent_generated_review"
		// A draft edited by hand in the props editor, launched only once a person approves it (§5.67).
		| "slot_edit_review"
		// A landing page made without a merge, made live only once a person approves it (§5.68).
		| "page_publish_review"
		// A campaign link to a host that is neither the project's nor one a person listed (§5.71).
		| "agent_link_host";
	detail: string;
	/** 429 where waiting is the answer, else 403. */
	status: 403 | 429;
	/** When it would be allowed, epoch ms, where waiting is the answer. */
	retryAt?: number;
	extra?: Record<string, unknown>;
}

const iso = (at: number) => new Date(at).toISOString();

/**
 * Refusals no person is asked to lift: agents shut out, what an agent may
 * never set, and agents' own cap on real-time alerts, which the agent meets
 * by asking less often or turning one of theirs off: an alert never waits
 * for a person (API.md §5.29), and one a person made as theirs would no
 * longer be the agent's to change. A change request is never made for one.
 */
export const STANDING: ReadonlySet<Refused["code"]> = new Set([
	"agent_writes_off",
	"agent_no_limits",
	"agent_real_time_alerts",
	"agent_live_alerts",
]);

/**
 * Refusals waiting answers, where no person is asked either: the dwell, which
 * guardrails' checks lean on, the hourly rate, and the daily makes of flags
 * and experiments and of alerts. A guardrail's hold, though it says when to
 * try again, is a person's to lift.
 */
export const WAITED: ReadonlySet<Refused["code"]> = new Set([
	"agent_dwell",
	"agent_rate",
	"agent_creates",
	"agent_alert_creates",
]);

/** Whether a person may lift a refusal by approving a change request (`approvals.ts`). */
export const approvable = (refused: Refused): boolean =>
	!STANDING.has(refused.code) && !WAITED.has(refused.code);

/**
 * The order a write's blockers are said in, and cleared in: what no wait
 * lifts — who may change it, how far — then a guardrail's hold, then what
 * time alone lifts. The first is the refusal a write answers with.
 */
const RANK: Record<Refused["code"], number> = {
	agent_writes_off: 0,
	agent_no_limits: 1,
	agent_not_yours: 2,
	agent_narrow_only: 3,
	agent_no_delete: 4,
	agent_no_reset: 5,
	agent_cohort_read: 6,
	agent_skill_review: 9,
	agent_destination_review: 9,
	agent_budget_raise: 9,
	agent_budget_floor: 9,
	agent_suppression_review: 9,
	agent_threshold_off: 9,
	agent_generated_review: 9,
	slot_edit_review: 9,
	page_publish_review: 9,
	agent_link_host: 9,
	agent_share_review: 9,
	agent_no_ship: 7,
	agent_no_stop: 7,
	agent_unmeasured: 8,
	agent_ceiling: 10,
	agent_ladder: 11,
	agent_guardrail_breached: 12,
	agent_guardrail_unwatched: 12,
	agent_guardrail_pending: 20,
	agent_dwell: 21,
	agent_rate: 22,
	agent_creates: 23,
	agent_real_time_alerts: 13,
	agent_live_alerts: 13,
	agent_alert_creates: 24,
};

/** A write's blockers in the order they are said: the first is what it answers with. */
export function ordered(blockers: readonly Refused[]): Refused[] {
	return blockers
		.map((refused, at) => ({ refused, at }))
		.sort((a, b) => RANK[a.refused.code] - RANK[b.refused.code] || a.at - b.at)
		.map(({ refused }) => refused);
}

/** Off for the deployment, or the project: nothing an agent writes is taken. */
export function admit(settings: AgentWritesSettings, killed: boolean): Refused | null {
	if (killed) {
		return {
			code: "agent_writes_off",
			status: 403,
			detail:
				"Limited credentials may not change flags or experiments on this deployment: AGENT_WRITES is off. One with full access can.",
		};
	}
	if (!settings.enabled) {
		return {
			code: "agent_writes_off",
			status: 403,
			detail:
				"Limited credentials may not change flags or experiments in this project: its `agent_writes.enabled` is false. One with full access can, or can turn it on.",
		};
	}
	return null;
}

/** Whether a limited credential may change this object: one a limited credential made, or one made with full access opened to them for a rollout. */
export function mayTouch(
	access: AgentAccess,
	what: "any" | "rollout",
	thing: string,
): Refused | null {
	if (access.owner === "limited") return null;
	if (what === "rollout" && access.access === "rollout") return null;
	return {
		code: "agent_not_yours",
		status: 403,
		detail:
			access.access === "rollout"
				? `${thing} was made with full access, and opened to limited credentials for its rollout and on/off only: this change needs full access.`
				: `${thing} was made with full access, and not opened to limited credentials: one with full access can make this change, or set its \`agent_access\` to \`rollout\`.`,
	};
}

/**
 * An increase in who sees something, judged: at most the ceiling; where it
 * climbs the ladder, at most the rung above where it was; and, where it
 * reaches people now, after the dwell since the last increase, and within the
 * project's increases an hour.
 */
export function judgeIncrease(
	settings: AgentWritesSettings,
	stats: ActivityStats,
	now: number,
	increase: { from: number; to: number; ladder: boolean; live: boolean; thing: string },
): Refused | null {
	return increaseBlockers(settings, stats, now, increase)[0] ?? null;
}

/** Every way the policy holds an increase, in the order they are said: none where it is allowed. */
export function increaseBlockers(
	settings: AgentWritesSettings,
	stats: ActivityStats,
	now: number,
	increase: { from: number; to: number; ladder: boolean; live: boolean; thing: string },
): Refused[] {
	const { from, to, thing } = increase;
	const held: Refused[] = [];
	if (to > settings.ceiling) {
		held.push({
			code: "agent_ceiling",
			status: 403,
			detail: `${to}% is past this project's ceiling for limited credentials, ${settings.ceiling}%: one with full access must take ${thing} further, or raise \`agent_writes.ceiling\`.`,
			extra: { ceiling: settings.ceiling },
		});
	}
	if (increase.ladder) {
		const rung = nextRung(settings.ladder, from);
		if (to > rung) {
			held.push({
				code: "agent_ladder",
				status: 403,
				detail: `A limited credential widens ${thing} one rung at a time: from ${from}%, the next rung is ${rung}%.`,
				extra: { next_rung: rung, ladder: settings.ladder },
			});
		}
	}
	if (!increase.live) return held;
	const dwell = settings.dwell_minutes * 60_000;
	if (stats.last_increase_at !== null && now - stats.last_increase_at < dwell) {
		const at = stats.last_increase_at + dwell;
		held.push({
			code: "agent_dwell",
			status: 429,
			detail: `${capitalized(thing)} was last widened at ${iso(stats.last_increase_at)}; the next increase may come at ${iso(at)}, ${settings.dwell_minutes} minutes on, so that its alerts and metrics can see the last one.`,
			retryAt: at,
			extra: { allowed_at: iso(at) },
		});
	}
	if (stats.increases_last_hour >= settings.increases_per_hour) {
		held.push({
			code: "agent_rate",
			status: 429,
			detail: `Limited credentials have widened ${settings.increases_per_hour} things in this project in the last hour, its limit: try again later, or one with full access can.`,
			retryAt: now + 10 * 60_000,
		});
	}
	return held;
}

/**
 * A name a person gave, such as an experiment's, quoted where words are
 * written around it: it may hold spaces, and end as a word would.
 */
export const quoted = (name: string): string => JSON.stringify(name);

/** A sentence's opening words, its first letter a capital: `the flag x` as `The flag x`. */
export const capitalized = (words: string): string =>
	words.charAt(0).toUpperCase() + words.slice(1);

/** A flag or an experiment an agent makes: within the project's makes a day. */
export function judgeCreate(
	settings: AgentWritesSettings,
	stats: ActivityStats,
	now: number,
): Refused | null {
	if (stats.creates_last_day < settings.creates_per_day) return null;
	return {
		code: "agent_creates",
		status: 429,
		detail: `Limited credentials have made ${settings.creates_per_day} flags and experiments in this project in the last day, its limit: try again later, or one with full access can.`,
		retryAt: now + 60 * 60_000,
	};
}

/**
 * A widening no rung measures: one that lets a survey, an early access
 * feature or a flag reach people by rules, a launch to everyone it targets,
 * or anything but shares rising (API.md §5.45). A person decides it.
 */
export function unmeasured(why: string): Refused {
	return {
		code: "agent_unmeasured",
		status: 403,
		detail: `This change ${why}: a widening with no percentage to take one rung at a time, which one with full access makes.`,
	};
}

/**
 * A project skill a limited credential writes (API.md §5.44): every later
 * agent reads it as guidance, so an agent fooled by text planted in events
 * or errors could save the trick for all of them. Never made directly: a
 * person with full access approves it, where the project has approvals on.
 */
export const SKILL_REVIEW: Refused = {
	code: "agent_skill_review",
	status: 403,
	detail:
		"A project skill is guidance every later agent reads, so a limited credential's write to one is made only once a person with full access approves it, as a change request where the project has approvals on.",
};

/**
 * A destination a limited credential makes, or changes where or what it
 * sends (API.md §5.25): the project's events or notices would go somewhere a
 * person never chose. Never made directly: a person with full access
 * approves it, where the project has approvals on. Turning one off, deleting
 * it and a mocked test never wait.
 */
export const DESTINATION_REVIEW: Refused = {
	code: "agent_destination_review",
	status: 403,
	detail:
		"A destination sends the project's data out, so a limited credential's write that makes one, or changes where or what it sends, or turns it back on, is made only once a person with full access approves it, as a change request where the project has approvals on. Turning one off and deleting it are made at once.",
};

/**
 * Exceptions a limited credential would have dropped at ingest (API.md
 * §5.22): a suppression rule it makes or changes, or an issue it suppresses,
 * itself or by merging others into one that is. Dropped, they reach no issue,
 * notice or alert, so an agent could hide the errors its own change causes.
 * Made once a person with full access approves it, as a change request where
 * the project has approvals on. Deleting a rule, reordering them, and setting
 * an issue to any other status are made at once.
 */
export const SUPPRESSION_REVIEW: Refused = {
	code: "agent_suppression_review",
	status: 403,
	detail:
		"Suppressed exceptions are dropped at ingest, and reach no issue, notice or alert, so a limited credential's suppression rule, made or changed, and an issue it suppresses, itself or by merging others into one that is, are made only once a person with full access approves, as a change request where the project has approvals on. Deleting a rule and any other status are made at once.",
};

/**
 * The threshold turned off by a limited credential (API.md §5.22): no issue
 * would then say it reached its threshold, so an agent could quiet what its
 * own change sets off. Made once a person with full access approves it, as a
 * change request where the project has approvals on. Its numbers, the spike
 * detection's, and an issue's severity are triage, changed at once.
 */
export const THRESHOLD_OFF_REVIEW: Refused = {
	code: "agent_threshold_off",
	status: 403,
	detail:
		"Turned off, no issue says it reached its threshold, so a limited credential turning the threshold off is made only once a person with full access approves, as a change request where the project has approvals on. Its numbers, spike detection's and an issue's severity are changed at once.",
};

/**
 * A limited credential's raise of the project's monthly budget (API.md
 * §3.10): what its owner is told past is theirs to move up, so it is made
 * once a person with full access approves it, as a change request where the
 * project has approvals on. Lowering it is made at once.
 */
export const budgetRaise = (from: number | null, to: number | null): Refused => ({
	code: "agent_budget_raise",
	status: 403,
	detail: `The project's monthly budget is ${from === null ? "none" : `$${from}`}: a limited credential lowers it at once, but raises it${to === null ? " to none" : ` to $${to}`} only once a person with full access approves, as a change request where the project has approvals on.`,
	extra: { monthly_budget: from, asked: to },
});

/**
 * A limited credential's budget under the one whose daily quota is the
 * floor (API.md §3.10): the quota holds there, but the project's visitors
 * are sampled from so low a spend that most of a real site's could be left
 * out, which an agent misled by text planted in events could set. Made once
 * a person with full access approves it.
 */
export const budgetFloor = (to: number, floor: number): Refused => ({
	code: "agent_budget_floor",
	status: 403,
	detail: `A monthly budget under $${Math.ceil(floor)} samples the project's visitors from so low a spend that most of a site's could be left out: a limited credential sets $${to} only once a person with full access approves, as a change request where the project has approvals on.`,
	extra: { asked: to, floor: Math.ceil(floor) },
});

/**
 * An insight, a dashboard or an alert a person made (API.md §5.45): a
 * limited credential changes, turns off and deletes only those limited
 * credentials made, so that an agent fooled by text planted in events or
 * errors cannot quietly silence a person's alerts or rewrite the numbers they
 * watch. A change to one a person made is made once a person with full
 * access approves it.
 */
export const notMadeByAgents = (thing: string): Refused => ({
	code: "agent_not_yours",
	status: 403,
	detail: `${capitalized(thing)} was made by a person, and a limited credential changes only the insights, dashboards, alerts and links limited credentials made: this change is made once a person with full access approves it, as a change request where the project has approvals on.`,
});

/**
 * A campaign link a limited credential would point at a host that is neither
 * the project's own nor one a person listed (API.md §5.71): a link is posted
 * under the project's name and leads whoever follows it there, so an agent
 * fooled by text planted in events cannot aim one at a page of its choosing.
 * A person approves it, or lists the host for every link after.
 */
export const foreignLinkHost = (host: string): Refused => ({
	code: "agent_link_host",
	status: 403,
	detail: `A limited credential's link leads only to the project's own hosts or one listed in \`links.agent_hosts\`, and \`${host}\` is neither: this link is made once a person with full access approves it, as a change request where the project has approvals on; or a person adds the host to \`links.agent_hosts\` (\`PATCH /v0/project/settings\`, with full access) for every link after.`,
	extra: { host, setting: "links.agent_hosts" },
});

/**
 * An insight's or a dashboard's share link a limited credential would open
 * (API.md §5.47): anyone with the link sees it, so it is a person's to
 * approve, as a destination is. Turning it off never waits.
 */
export const SHARE_REVIEW: Refused = {
	code: "agent_share_review",
	status: 403,
	detail:
		"A share link shows the insight or dashboard to anyone who has it, so a limited credential's turning one on, or taking its password off, is made only once a person with full access approves it, as a change request where the project has approvals on. Turning it off is made at once.",
};

/**
 * The hook a Generative Slot's launch calls
 * (`generated_variants_need_approval`): a limited credential's launch of
 * variants an agent generated, refused so it is asked of a person as a
 * change request where approvals are on, with its evidence (`approvals.ts`).
 * Null where nothing holds it: full access, a launch of no generated variant,
 * or a project that lets agents launch what they generate. A slot
 * experiment's launch by a limited credential calls it (`agentwrites.ts`),
 * its variants' props being an agent's (§5.52).
 */
export function generatedLaunch(
	settings: AgentWritesSettings,
	launch: { limited: boolean; generated: boolean; thing: string },
): Refused | null {
	if (!launch.limited || !launch.generated || !settings.generated_variants_need_approval) {
		return null;
	}
	return {
		code: "agent_generated_review",
		status: 403,
		detail: `${capitalized(launch.thing)} launches variants an agent generated, and this project has a person see those first (\`agent_writes.generated_variants_need_approval\`): it is made once a person approves it, as a change request where the project has approvals on, with its diff, checks and preview links.`,
	};
}

/**
 * Agents' own limits on insight alerts (API.md §5.29), the project's
 * `agent_writes`, below the deployment's caps: what the library object holds
 * an alert a limited credential makes or changes to, in the write's own
 * transaction.
 */
export const agentAlertCaps = (settings: AgentWritesSettings) => ({
	per_day: settings.alerts_per_day,
	real_time: settings.real_time_alerts,
	live: settings.live_alerts,
});

/** The words of agents' alert limits, by the code the library object refuses with. */
export function alertCapRefusal(
	code: string,
	caps: { per_day: number; real_time: number; live?: number },
	retryAt?: number,
): Refused | null {
	if (code === "agent_alert_creates") {
		return {
			code,
			status: 429,
			detail: `Limited credentials have made ${caps.per_day} alerts in this project in the last day, its limit (\`agent_writes.alerts_per_day\`): try again later, or one with full access can.`,
			...(retryAt === undefined ? {} : { retryAt }),
		};
	}
	if (code === "agent_real_time_alerts") {
		return {
			code,
			status: 403,
			detail: `Limited credentials' alerts check in real time ${caps.real_time} at a time in this project (\`agent_writes.real_time_alerts\`), and that many already do: check this one every 15 minutes or less often, or turn off one of theirs. One with full access can make it real time.`,
			extra: { real_time_alerts: caps.real_time },
		};
	}
	if (code === "agent_live_alerts") {
		return {
			code,
			status: 403,
			detail: `Limited credentials' live alerts are ${caps.live ?? 0} at a time in this project (\`agent_writes.live_alerts\`), and that many are on: turn off one of theirs. One with full access can turn this one on.`,
			extra: { live_alerts: caps.live ?? 0 },
		};
	}
	return null;
}
