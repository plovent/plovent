/**
 * Variant triage before traffic (API.md §5.57, the internal plan's
 * D2): `POST /v0/slots/{key}/rankings` plans a counterbalanced panel of a
 * slot experiment's rendered variants against the control, from the
 * screenshots their gates kept (B3); the calling agent's own model judges
 * each trial and `POST /v0/slots/rankings/{id}/votes` takes its votes; once
 * every trial is voted each variant is likely better, likely worse or can't
 * tell, kept as a prediction and scored when its experiment decides it
 * (`varianttriage.ts` in `@plovent/flags` holds the rules).
 *
 * Never a predicted winner, and never in the way: a ranking writes no flag
 * and no experiment, so it orders the arms' entry and sets a bandit's
 * prior, and nothing else reads it.
 */

import {
	entryOrder,
	type FlagStore,
	panelPositionBias,
	plannedTrials,
	rankingResults,
	slotEntry,
	specHash,
	TRIAGE_ALPHA,
	TRIAGE_CALIBRATION_LEAST,
	TRIAGE_PRIOR_LIFT,
	TRIAGE_PRIOR_MOST,
	TRIAGE_PROMPT,
	TRIAGE_PUBLISHED,
	TRIAGE_VOTES_LEAST,
	type TriageCalibration,
	type TriagePair,
	type TriagePrediction,
	type TriageRanking,
	type TriageVoteRefused,
	triageCalibration,
	triagePrior,
	cutVariantsOf,
} from "@plovent/flags";
import * as v from "valibot";
import { ApiError, conflict, invalid, json, notFound } from "./errors.ts";
import { problemOf } from "./issues.ts";
import { slotExperimentOf } from "./proposals.ts";
import { slotVariantChecks } from "./slotlaunch.ts";
import { SlotRankingRequest, SlotRankingVotes } from "./slotrankingschema.ts";
import { deployedCatalogue } from "./slots.ts";

type Json = Record<string, unknown>;

/** What every answer says of its use. */
const USE = `Advisory, never a predicted winner. Used only for the order in which arms enter and, where the predictor is on, a bandit's prior worth at most ${TRIAGE_PRIOR_MOST} pseudo-observations. It never skips traffic and never blocks a launch: launch as you would without it.`;

/** The rule, said. */
const RULE = {
	votes_least: TRIAGE_VOTES_LEAST,
	alpha: TRIAGE_ALPHA,
	decided_when:
		"every vote in, in both orders; the variant's arm preferred in each order alone; the exact two-sided sign test over decisive votes at p ≤ alpha",
	calibration_least: TRIAGE_CALIBRATION_LEAST,
	off_when: `${TRIAGE_CALIBRATION_LEAST} or more decisive predictions on decisive outcomes, the Wilson 95% lower bound of their accuracy under 0.5 (chance)`,
	prior_most: TRIAGE_PRIOR_MOST,
	prior_lift: TRIAGE_PRIOR_LIFT,
};

const iso = (ms: number | null) => (ms === null ? null : new Date(ms).toISOString());

/** The store's triage, or why there is none. */
function triageOf(store: FlagStore): NonNullable<FlagStore["variantTriage"]> {
	if (!store.variantTriage) {
		throw new ApiError(501, {
			type: "server_error",
			code: "not_configured",
			detail: "this deployment keeps no rankings",
		});
	}
	return store.variantTriage.bind(store);
}

/** The predictor as answered: its calibration, without the prior's working. */
function predictorOf(calibration: TriageCalibration) {
	const { reliability: _reliability, ...said } = calibration;
	return said;
}

/** A ranking as answered: its trials (with their images) while asked, its results and predictor. */
function rankingAnswer(
	ranking: TriageRanking,
	calibration: TriageCalibration,
	predictions: readonly TriagePrediction[],
	origin: string,
	withTrials: boolean,
): Json {
	const voted = ranking.trials.filter((one) => one.choice !== null).length;
	const complete = ranking.completed_at !== null;
	const kept = new Map(
		predictions.filter((one) => one.ranking === ranking.id).map((one) => [one.variant, one]),
	);
	const results = rankingResults(ranking).map((one) => {
		// A complete ranking's verdict and prior as kept when it completed.
		const prediction = kept.get(one.variant);
		return {
			...one,
			verdict: prediction?.verdict ?? one.verdict,
			prior: prediction?.prior ?? null,
		};
	});
	const enabledThen = complete ? [...kept.values()].some((one) => one.enabled) : false;
	const images = (pair: TriagePair, arm: "control" | "variant") =>
		pair.images.map((one) => ({ viewport: one.viewport, url: `${origin}${one[arm]}` }));
	const pairs = new Map(ranking.pairs.map((pair) => [pair.variant, pair]));
	return {
		id: ranking.id,
		slot: ranking.slot,
		experiment_id: ranking.experiment_id,
		flag: ranking.flag,
		status: complete ? "complete" : "collecting",
		votes_per_pair: ranking.votes_per_pair,
		prompt: TRIAGE_PROMPT,
		...(withTrials
			? {
					trials: ranking.trials.map((one) => {
						const pair = pairs.get(one.pair) as TriagePair;
						const variantFirst = one.order === "variant_first";
						return {
							trial: one.trial,
							pair: one.pair,
							order: one.order,
							first: { images: images(pair, variantFirst ? "variant" : "control") },
							second: { images: images(pair, variantFirst ? "control" : "variant") },
							choice: one.choice,
						};
					}),
				}
			: {
					open: ranking.trials.filter((one) => one.choice === null).map((one) => one.trial),
				}),
		voted,
		needed: ranking.trials.length,
		skipped: ranking.skipped,
		results,
		position_bias: panelPositionBias(ranking),
		entry_order: complete ? entryOrder(results, enabledThen) : null,
		predictor: predictorOf(calibration),
		published: TRIAGE_PUBLISHED,
		use: USE,
		next: complete
			? enabledThen
				? "Done. Launch as you would anyway: `entry_order` is the order arms enter where they enter one at a time, and each result's `prior` is its bandit arm's. Nothing is skipped or held."
				: "Done. The predictor is off for this project, so this ranking orders nothing and sets no prior: it is kept to measure the predictor. Launch as you would anyway."
			: `Judge each open trial with your own model in a fresh context: send \`prompt\`, then the first's images, then the second's; never say which is the control. Then vote: \`rank_variants\` with \`action: "vote"\`, \`id\` and \`{trial, choice}\`s (REST: \`POST /v0/slots/rankings/${ranking.id}/votes\`). ${ranking.trials.length - voted} to go.`,
	};
}

/** The rendered screenshots of a variant's checks, paired by viewport: each arm's at each. */
function pairedImages(
	shots: readonly { viewport: string; arm: string; url: string | null; source?: string }[],
): TriagePair["images"] {
	const by = new Map<string, { control?: string; variant?: string }>();
	for (const one of shots) {
		if (!one.url || one.source === "requester" || !one.url.startsWith("/v0/slots/screenshots/"))
			continue;
		const kept = by.get(one.viewport) ?? {};
		if (one.arm === "control" || one.arm === "variant") kept[one.arm] ??= one.url;
		by.set(one.viewport, kept);
	}
	return [...by.entries()]
		.filter(([, one]) => one.control && one.variant)
		.sort(([a], [b]) => (a === "desktop" ? -1 : b === "desktop" ? 1 : a < b ? -1 : 1))
		.map(([viewport, one]) => ({
			viewport,
			control: one.control as string,
			variant: one.variant as string,
		}));
}

/** What a ranking is made with. */
export interface RankAsked {
	store: FlagStore;
	key: string;
	body: unknown;
	by: string;
	now: number;
	origin: string;
}

/** `POST /v0/slots/{key}/rankings`: a panel planned from the slot's rendered variants. */
export async function rankVariants(asked: RankAsked): Promise<Response> {
	const { store, key, now } = asked;
	const parsed = v.safeParse(SlotRankingRequest, asked.body ?? {});
	if (!parsed.success) throw problemOf(parsed.issues, "a ranking");
	const body = parsed.output;
	const triage = triageOf(store);
	const catalogue = await deployedCatalogue(store);
	const entry = slotEntry(catalogue, key);
	if (!entry) throw notFound(`the deployed catalogue has no slot \`${key}\``);
	const current = await slotExperimentOf(store, entry.key);
	if (!current) {
		throw notFound(
			`the slot \`${entry.key}\` has no experiment that has not ended: propose a variant first (\`propose_variant\`)`,
		);
	}
	const { read } = current;
	const judged = await slotVariantChecks(store, read, now);
	const known = new Set(judged.map((one) => one.variant));
	for (const [i, asked] of (body.variants ?? []).entries()) {
		if (!known.has(asked))
			throw invalid(
				"invalid_value",
				`the slot's experiment has no test variant \`${asked}\``,
				`variants[${i}]`,
			);
	}
	const cut = new Set(cutVariantsOf(read.experiment));
	const pairs: TriagePair[] = [];
	const skipped: { variant: string; reason: string }[] = [];
	for (const one of judged) {
		if (body.variants && !body.variants.includes(one.variant)) continue;
		const skip = (reason: string) => skipped.push({ variant: one.variant, reason });
		if (cut.has(one.variant)) {
			skip("cut by the experiment's guardrails");
			continue;
		}
		if (one.state !== "checked" || !one.record) {
			skip(
				one.state === "changed"
					? "its props changed since it was checked: propose it again to render it"
					: "never proposed through its gates, so nothing was rendered to judge",
			);
			continue;
		}
		if (one.record.status === "pending") {
			skip("its page is still being rendered: rank once its checks are final");
			continue;
		}
		if (one.record.status === "fail") {
			skip("a check failed, so it never launches");
			continue;
		}
		const images = pairedImages(one.record.screenshots);
		if (images.length === 0) {
			skip("not rendered, so there are no screenshots of it and the control to judge");
			continue;
		}
		pairs.push({ variant: one.variant, spec: specHash(one.value), checks: one.record.id, images });
	}
	if (pairs.length === 0) {
		throw conflict(
			`Nothing to rank on the slot \`${entry.key}\`: ${
				skipped.map((one) => `\`${one.variant}\` ${one.reason}`).join("; ") ||
				"its experiment has no test variant"
			}.`,
		);
	}
	const perPair = body.votes_per_pair ?? TRIAGE_VOTES_LEAST;
	const ranking: TriageRanking = {
		id: `rk_${crypto.randomUUID().replaceAll("-", "").slice(0, 24)}`,
		slot: entry.key,
		experiment_id: read.experiment.id,
		flag: read.experiment.feature_flag_key,
		votes_per_pair: perPair,
		pairs,
		trials: plannedTrials(
			pairs.map((one) => one.variant),
			perPair,
		),
		skipped,
		at: now,
		by: asked.by,
		completed_at: null,
	};
	await triage({ op: "put", ranking });
	const { calibration } = await triageCalibration(store, now);
	return json(rankingAnswer(ranking, calibration, [], asked.origin, true), 201);
}

/** `GET /v0/slots/rankings/{id}`: a ranking, its trials and where it stands. */
export async function rankingAt(
	store: FlagStore,
	id: string,
	now: number,
	origin: string,
): Promise<Response> {
	const triage = triageOf(store);
	const ranking = (await triage({ op: "get", id })) as TriageRanking | null;
	if (!ranking) throw notFound(`no ranking \`${id}\` in this project`);
	const { calibration } = await triageCalibration(store, now);
	const predictions = (await triage({
		op: "predictions",
		experiment_id: ranking.experiment_id,
	})) as TriagePrediction[];
	return json(rankingAnswer(ranking, calibration, predictions, origin, true));
}

/** What a ranking's votes are taken with. */
export interface VoteAsked {
	store: FlagStore;
	id: string;
	body: unknown;
	now: number;
	origin: string;
}

/** `POST /v0/slots/rankings/{id}/votes`: votes taken, and the ranking's predictions kept once complete. */
export async function voteRanking(asked: VoteAsked): Promise<Response> {
	const { store, id, now } = asked;
	const parsed = v.safeParse(SlotRankingVotes, asked.body ?? {});
	if (!parsed.success) throw problemOf(parsed.issues, "votes");
	const triage = triageOf(store);
	const applied = (await triage({ op: "vote", id, votes: parsed.output.votes, at: now })) as {
		ranking: TriageRanking;
		refused: TriageVoteRefused[];
	} | null;
	if (!applied) throw notFound(`no ranking \`${id}\` in this project`);
	let { ranking } = applied;
	const { refused } = applied;
	const { calibration } = await triageCalibration(store, now);
	if (ranking.completed_at === null && ranking.trials.every((one) => one.choice !== null)) {
		// Complete: each variant's verdict kept as a prediction, with the predictor as it is now.
		const predictions: TriagePrediction[] = rankingResults(ranking).map((one) => {
			const pair = ranking.pairs.find((p) => p.variant === one.variant) as TriagePair;
			return {
				ranking: ranking.id,
				slot: ranking.slot,
				experiment_id: ranking.experiment_id,
				variant: one.variant,
				spec: pair.spec,
				verdict: one.verdict,
				reason: one.reason,
				preference: one.preference,
				p_value: one.p_value,
				enabled: calibration.enabled,
				prior: triagePrior(one.verdict, calibration),
				at: now,
				outcome: null,
				scored_at: null,
			};
		});
		ranking = ((await triage({ op: "complete", id, predictions, at: now })) ??
			ranking) as TriageRanking;
	}
	const kept = (await triage({
		op: "predictions",
		experiment_id: ranking.experiment_id,
	})) as TriagePrediction[];
	const taken = parsed.output.votes.length - refused.length;
	const answer = {
		...rankingAnswer(ranking, calibration, kept, asked.origin, false),
		...(refused.length > 0 ? { refused } : {}),
	};
	if (taken === 0 && refused.length > 0) {
		throw new ApiError(409, {
			type: "invalid_request",
			code: "conflict",
			detail:
				`No vote taken: ${refused.map((one) => `[${one.index}] ${one.reason}`).join("; ")}`.slice(
					0,
					2000,
				),
			extra: { refused },
		});
	}
	return json(answer);
}

/** `GET /v0/slots/rankings`: the project's predictor, its predictions as scored, and whether it is on. */
export async function rankingCalibration(store: FlagStore, now: number): Promise<Response> {
	triageOf(store);
	const { calibration, predictions } = await triageCalibration(store, now);
	return json({
		predictor: predictorOf(calibration),
		rule: RULE,
		published: TRIAGE_PUBLISHED,
		predictions: predictions.slice(0, 50).map((one) => ({
			ranking: one.ranking,
			slot: one.slot,
			experiment_id: one.experiment_id,
			variant: one.variant,
			verdict: one.verdict,
			enabled: one.enabled,
			at: iso(one.at),
			outcome: one.outcome,
			scored_at: iso(one.scored_at),
		})),
	});
}
