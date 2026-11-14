/**
 * Guardrails on widenings, as the API answers them (API.md §5.45;
 * `@plovent/flags`' `guardrails.ts`): a flag's or an experiment's own
 * guardrails and its watch read and set, and the gate an agent's widening
 * passes — no rung while the last one's guardrails are unchecked, and none
 * after a guardrail put the change back, until a person decides.
 */

import {
	type ActivityScope,
	checkedSince,
	cutVariantsOf,
	EXCEPTIONS_UNSEEN,
	type ExperimentRead,
	flagArms,
	type FlagStore,
	type GuardrailConfig,
	type GuardrailWatch,
	guardrailsWatch,
	metricNameOf,
	resolvedMetrics,
} from "@plovent/flags";
import * as v from "valibot";
import { mayTouch, quoted, type Refused } from "./agentpolicy.ts";
import type { WritesAsked } from "./agentwrites.ts";
import { noteBody } from "./apicalls.ts";
import { isLimited } from "./auth.ts";
import { ApiError, invalid, json, notFound } from "./errors.ts";
import { problemOf } from "./issues.ts";
import { GuardrailsRequest } from "./schema.ts";

/** The store's guardrails, where it keeps them. */
function guardrailsOf(store: FlagStore) {
	const call = store.guardrails;
	if (!call) {
		throw new ApiError(404, {
			type: "invalid_request",
			code: "not_configured",
			detail: "this deployment keeps no guardrails",
		});
	}
	return call.bind(store);
}

const iso = (at: number | null | undefined) =>
	at === null || at === undefined ? null : new Date(at).toISOString();

/** Why a watch is `unwatched`: no check runs where the deployment binds no Workflow for them. */
export const UNWATCHED =
	"This deployment runs no guardrail checks (`checks_run: false`): nothing has checked this widening, and nothing puts it back on its own.";

/**
 * A watch as the API answers it: its times as ISO 8601. Where no checks run,
 * one still watching is `unwatched`, with no check due, rather than watched
 * by checks that never come.
 */
export function watchJson(watch: GuardrailWatch | null, checksRun = true) {
	if (!watch) return null;
	const unwatched = !checksRun && watch.status === "watching";
	// A plain flag whose rules give its exceptions no arms, and nothing else answering: watched in name only.
	const blind =
		watch.status === "watching" && !checkedSince(watch)
			? watch.last_check?.guardrails.find((one) => one.unwatched === true)
			: undefined;
	// When a check last answered, and when a breach was marked, are the gate's and the retry's to read.
	const { answered_at: _answered, pending_at: _pending, ...said } = watch;
	return {
		...said,
		...(unwatched
			? { status: "unwatched", reason: UNWATCHED }
			: blind
				? { status: "unwatched", reason: blind.detail }
				: {}),
		started_at: iso(watch.started_at),
		last_increase_at: iso(watch.last_increase_at),
		next_check_at: unwatched ? null : iso(watch.next_check_at),
		updated_at: iso(watch.updated_at),
		last_check: watch.last_check ? { ...watch.last_check, at: iso(watch.last_check.at) } : null,
		rollback: watch.rollback ? { ...watch.rollback, at: iso(watch.rollback.at) } : null,
		...(watch.whole_run ? { whole_run: true, phase: watch.phase ?? "run" } : {}),
		...(watch.cuts
			? {
					cuts: watch.cuts.map((cut) => ({
						...cut,
						at: iso(cut.at),
						restored_at: iso(cut.restored_at),
					})),
				}
			: {}),
		...(watch.metrics_at === undefined ? {} : { metrics_at: iso(watch.metrics_at) }),
		...(watch.soak_breached
			? { soak_breached: { ...watch.soak_breached, at: iso(watch.soak_breached.at) } }
			: {}),
	};
}

/** What a run's guardrails are, where it is an experiment: its primary metric's, and how its α is split. */
interface RunGuards {
	/** Its first primary metric, by display order, where it guards it. */
	primary: { uuid: string; name: string; goal: string; margin: number } | null;
	/** Its test variants: what its α is split across beside its guardrails. */
	tests: number;
	/** The variants its guardrails cut that stay cut. */
	cut: string[];
}

/** What a flag or an experiment is guarded by, its own and the project's together. */
async function answerOf(
	w: WritesAsked,
	scope: ActivityScope,
	itemId: string,
	key: string,
	metrics: { uuid: string; name: string; goal: string; role: string }[] | null,
	run: RunGuards | null = null,
) {
	const { config, watch, settings, exceptions_captured } = await guardrailsOf(w.store)({
		op: "status",
		scope,
		item_id: itemId,
	});
	const exceptions = config.exceptions ?? settings.exceptions;
	const primaryOn = run !== null && (config.primary ?? settings.primary);
	const primary =
		primaryOn && run.primary
			? { ...run.primary, margin: config.primary_margin ?? settings.primary_margin }
			: null;
	const chosen =
		metrics === null || config.metrics === null
			? []
			: metrics.filter(
					(metric) => config.metrics?.includes(metric.uuid) && metric.uuid !== primary?.uuid,
				);
	const pageSpeed = run !== null && settings.web_vitals;
	const guardrails = (exceptions ? 1 : 0) + (primary ? 1 : 0) + (pageSpeed ? 1 : 0) + chosen.length;
	return {
		scope,
		item_id: itemId,
		item_key: key,
		config,
		effective: {
			watches: {
				limited: guardrailsWatch(settings, config, true),
				full_access: guardrailsWatch(settings, config, false),
			},
			metrics: chosen,
			exceptions,
			exceptions_captured,
			alerts: config.alerts,
			alpha: settings.alpha,
			min_exposures: settings.min_exposures,
			check_minutes: settings.check_minutes,
			watch_hours: settings.watch_hours,
			// An experiment's whole run (§5.45): every test variant against its control, every credential.
			...(run
				? {
						whole_run: settings.enabled && settings.whole_run && config.enabled !== false,
						primary,
						page_speed: pageSpeed,
						srm: settings.srm,
						ab_action: config.ab_action ?? settings.ab_action,
						// The one-sided level each guardrail judges each test variant at.
						alpha_each: settings.alpha / Math.max(1, guardrails * Math.max(1, run.tests)),
						cut: run.cut,
					}
				: {}),
		},
		// Never nothing against nothing unsaid: a guardrail blind to what it guards says so.
		warnings: exceptions && !exceptions_captured ? [EXCEPTIONS_UNSEEN] : [],
		// Checks run only where the deployment binds the Workflow that runs them.
		checks_run: w.guardrailsRun === true,
		watch: watchJson(watch, w.guardrailsRun === true),
	};
}

async function flagOf(w: WritesAsked) {
	const flag = await w.store.get(w.id);
	if (!flag) throw notFound(`there is no flag with the key ${w.id}`);
	return flag;
}

async function experimentOf(w: WritesAsked) {
	const id = Number(w.id);
	const found =
		Number.isSafeInteger(id) && id > 0 ? await w.store.experiments({ op: "get", id }) : null;
	if (!found) throw notFound(`there is no experiment with the id ${w.id}`);
	return found;
}

/** An experiment's metrics as guardrails can name them. */
function metricsOf(found: Awaited<ReturnType<typeof experimentOf>>) {
	return resolvedMetrics(found.experiment, found.saved).map((metric) => ({
		uuid: metric.uuid,
		name: metricNameOf(metric),
		goal: metric.goal,
		role: metric.role,
	}));
}

/** What an experiment's run is guarded by beside its metrics: its first primary metric, its test variants, its cuts. */
function runOf(found: ExperimentRead): RunGuards {
	const e = found.experiment;
	const order = e.primary_metrics_ordered_uuids ?? [];
	const rank = (uuid: string) => {
		const i = order.indexOf(uuid);
		return i === -1 ? order.length : i;
	};
	const first = resolvedMetrics(e, found.saved)
		.filter((metric) => metric.role === "primary")
		.sort((a, b) => rank(a.uuid) - rank(b.uuid))[0];
	const keys = (found.flag?.filters.rules ?? [])
		.filter((rule) => rule.rule_type === "experiment")
		.flatMap((rule) => ("variants" in rule ? rule.variants.map((variant) => variant.key) : []));
	const variants = e.snapshot?.variants.map((variant) => variant.key) ?? keys;
	const control = e.baseline ?? (variants.includes("control") ? "control" : variants[0]);
	return {
		primary: first
			? { uuid: first.uuid, name: metricNameOf(first), goal: first.goal, margin: 0 }
			: null,
		tests: Math.max(
			1,
			variants.filter((key) => key !== control && !(e.excluded_variants ?? []).includes(key))
				.length,
		),
		cut: cutVariantsOf(e),
	};
}

/** `GET /v0/flags/{key}/guardrails`. */
export async function flagGuardrails(w: WritesAsked): Promise<Response> {
	const flag = await flagOf(w);
	return json(await answerOf(w, "FeatureFlag", String(flag.id), flag.key, null));
}

/** `GET /v0/experiments/{id}/guardrails`. */
export async function experimentGuardrails(w: WritesAsked): Promise<Response> {
	const found = await experimentOf(w);
	return json(
		await answerOf(
			w,
			"Experiment",
			String(found.experiment.id),
			found.experiment.name,
			metricsOf(found),
			runOf(found),
		),
	);
}

/** What a guardrails write sends: its own guardrails, and an experiment's cut variants to restore. */
type ConfigSent = Partial<GuardrailConfig> & { restore?: string[] };

async function readConfig(request: Request): Promise<ConfigSent> {
	const text = await request.text();
	if (text.length > 64 * 1024) {
		throw new ApiError(413, {
			type: "invalid_request",
			code: "too_large",
			detail: "the body is over 65536 bytes",
		});
	}
	let body: unknown = {};
	if (text.trim() !== "") {
		try {
			body = JSON.parse(text);
		} catch {
			throw invalid("invalid_json", "the body is not JSON");
		}
	}
	noteBody(request, body);
	const parsed = v.safeParse(GuardrailsRequest, body);
	if (!parsed.success) throw problemOf(parsed.issues, "guardrails");
	return parsed.output as ConfigSent;
}

/**
 * What an agent may set of an object's guardrails: of what it may change
 * at all, only more of them. Taking one away, or turning them off, is a
 * person's.
 */
async function judgeAgentConfig(
	w: WritesAsked,
	scope: ActivityScope,
	itemId: string,
	thing: string,
	change: Partial<GuardrailConfig>,
): Promise<void> {
	if (!isLimited(w.caller)) return;
	const access = await w.store.activity({ op: "access", scope, item_id: itemId });
	const refused = mayTouch(access, "any", thing);
	if (refused) {
		throw new ApiError(refused.status, {
			type: "permission_denied",
			code: refused.code,
			detail: refused.detail,
		});
	}
	const { config, settings } = await guardrailsOf(w.store)({
		op: "status",
		scope,
		item_id: itemId,
	});
	const fewer = (kept: readonly string[] | null, sent: readonly string[] | null | undefined) =>
		sent !== undefined && kept !== null && !kept.every((one) => (sent ?? []).includes(one));
	// A wider margin lets a worse variant run longer: a person's, as turning one off is.
	const margin = config.primary_margin ?? settings.primary_margin;
	// Null is the project's default, which may be off: taking a guardrail set on back to it is
	// taking it away, unless the default is on whoever made the object.
	const toDefault = (
		kept: boolean | null | undefined,
		sent: boolean | null | undefined,
		on: boolean,
	) => sent === null && kept === true && !on;
	if (
		change.enabled === false ||
		change.exceptions === false ||
		change.primary === false ||
		toDefault(
			config.enabled,
			change.enabled,
			settings.enabled && settings.limited && settings.full_access,
		) ||
		toDefault(config.exceptions, change.exceptions, settings.exceptions) ||
		toDefault(config.primary, change.primary, settings.primary) ||
		(change.primary_margin !== undefined &&
			(change.primary_margin ?? settings.primary_margin) > margin) ||
		(change.ab_action !== undefined && change.ab_action !== config.ab_action) ||
		fewer(config.alerts, change.alerts) ||
		fewer(config.metrics, change.metrics)
	) {
		throw new ApiError(403, {
			type: "permission_denied",
			code: "agent_no_limits",
			detail:
				"A limited credential adds guardrails, and never takes one away or turns them off: one with full access can.",
		});
	}
}

/** `PUT /v0/flags/{key}/guardrails`: its own guardrails, each field sent replacing its own. */
export async function setFlagGuardrails(w: WritesAsked): Promise<Response> {
	const change = await readConfig(w.request);
	const flag = await flagOf(w);
	if (change.metrics !== undefined && change.metrics !== null && change.metrics.length > 0) {
		throw invalid(
			"invalid_value",
			"a flag has no metrics of its own: name an experiment's metrics on the experiment",
			"metrics",
		);
	}
	for (const field of ["primary", "primary_margin", "ab_action", "restore"] as const) {
		if (change[field] !== undefined) {
			throw invalid(
				"invalid_value",
				`\`${field}\` is an experiment's: a flag has no variants of its own`,
				field,
			);
		}
	}
	await judgeAgentConfig(w, "FeatureFlag", String(flag.id), `The flag ${flag.key}`, change);
	await guardrailsOf(w.store)({
		op: "configure",
		scope: "FeatureFlag",
		item_id: String(flag.id),
		config: change,
	});
	return json(await answerOf(w, "FeatureFlag", String(flag.id), flag.key, null));
}

/**
 * `PUT /v0/experiments/{id}/guardrails`. With `restore`, variants its
 * guardrails cut are split as before, through `restore` (the agent policy's,
 * `restoreCutVariants`, which a limited credential's call asks of a person).
 */
export async function setExperimentGuardrails(
	w: WritesAsked,
	restore?: (w: WritesAsked, read: ExperimentRead, variants: readonly string[]) => Promise<void>,
): Promise<Response> {
	const { restore: restoring, ...change } = await readConfig(w.request);
	const found = await experimentOf(w);
	const metrics = metricsOf(found);
	const cut = cutVariantsOf(found.experiment);
	for (const [i, key] of (restoring ?? []).entries()) {
		if (!cut.includes(key)) {
			throw invalid(
				"invalid_value",
				`the experiment's guardrails have not cut \`${key}\`${cut.length > 0 ? `: they cut ${cut.join(", ")}` : ""}`,
				`restore[${i}]`,
			);
		}
	}
	for (const [i, uuid] of (change.metrics ?? []).entries()) {
		if (!metrics.some((metric) => metric.uuid === uuid)) {
			throw invalid(
				"invalid_value",
				`the experiment has no metric ${uuid}: name its metrics by their \`uuid\``,
				`metrics[${i}]`,
			);
		}
	}
	const itemId = String(found.experiment.id);
	await judgeAgentConfig(
		w,
		"Experiment",
		itemId,
		`The experiment ${quoted(found.experiment.name)}`,
		change,
	);
	// Restored first: a limited credential's is refused, or asked of a person, before anything is kept.
	if (restoring && restoring.length > 0) {
		if (!restore) throw notFound("this deployment restores no variants");
		await restore(w, found, restoring);
	}
	await guardrailsOf(w.store)({
		op: "configure",
		scope: "Experiment",
		item_id: itemId,
		config: change,
	});
	const read = restoring && restoring.length > 0 ? await experimentOf(w) : found;
	return json(await answerOf(w, "Experiment", itemId, read.experiment.name, metrics, runOf(read)));
}

/**
 * The refusal of a limited credential's widening of a plain flag no guardrail
 * of its own could watch (§5.45): exceptions per exposed one guard it, its
 * rules give them no arms to compare (`flagArms`), and no alert is named for
 * it. Neither held forever by a watch that can never answer, nor let through
 * unwatched and unsaid: a person makes it, or approves it where the project
 * has approvals on; or its rule is given misses that read as its own, or an
 * alert is named for it. Where the deployment checks nothing, or the project
 * or the flag watches no such widening, nothing is refused: that is said as
 * `unwatched` already, and was a person's choice.
 */
export async function unwatchedGate(
	w: WritesAsked,
	flag: { key: string; filters?: unknown },
	itemId: string,
): Promise<Refused | null> {
	if (!isLimited(w.caller) || !w.guardrailsRun || !w.store.guardrails) return null;
	const { config, settings } = await w.store.guardrails({
		op: "status",
		scope: "FeatureFlag",
		item_id: itemId,
	});
	if (!guardrailsWatch(settings, config, true)) return null;
	if (!(config.exceptions ?? settings.exceptions) || config.alerts.length > 0) return null;
	const arms = flagArms(flag);
	if (!("blind" in arms)) return null;
	return {
		code: "agent_guardrail_unwatched",
		status: 403,
		detail: `The guardrails of the flag ${flag.key} could not watch this widening: ${arms.blind}. Nothing would check it for exceptions or put it back, so one with full access makes it. Or give its rollout rule \`on_rollout_miss: "return_default"\`, as \`create_flag\` makes one, or name an alert for it (\`set_guardrails\`).`,
		extra: { unwatched: arms.blind },
	};
}

/**
 * The gate an agent's widening passes, where the deployment checks
 * guardrails: none after a guardrail put the change back, until a person
 * changes it; and none while the last widening's guardrails are unchecked.
 * Unclear evidence holds nothing up. A refusal is the policy's, which a
 * project with approvals asks of a person instead (`approvals.ts`).
 */
export async function guardrailGate(
	w: WritesAsked,
	scope: ActivityScope,
	itemId: string,
	thing: string,
): Promise<Refused | null> {
	if (!isLimited(w.caller) || !w.guardrailsRun || !w.store.guardrails) return null;
	const { watch } = await w.store.guardrails({ op: "status", scope, item_id: itemId });
	if (!watch) return null;
	if (watch.status === "rolled_back" || watch.status === "rolling_back") {
		return {
			code: "agent_guardrail_breached",
			status: 403,
			detail: `Guardrails rolled ${thing} back at ${iso(watch.rollback?.at ?? watch.updated_at)}: ${watch.rollback?.breach.detail ?? "a guardrail breached."} Full access decides whether it goes out again: a change made with it lifts this.`,
			extra: { watch: watchJson(watch) },
		};
	}
	if (watch.status !== "watching") return null;
	// A check whose every question failed, a budget's refusal or a query's error, checked nothing.
	if (checkedSince(watch)) return null;
	const at = watch.next_check_at ?? w.now() + 60_000;
	return {
		code: "agent_guardrail_pending",
		status: 429,
		detail: `The guardrails of ${thing} have not been checked since it was last widened, at ${iso(watch.last_increase_at)}: the next check is due at ${iso(at)}. Widen it again once one has.`,
		retryAt: at,
		extra: { next_check_at: iso(at) },
	};
}
