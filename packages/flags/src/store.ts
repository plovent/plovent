/**
 * Where a project's flags and cohorts are kept: one Durable Object per
 * project, its SQLite holding every flag and cohort, deleted ones included
 * (FLAGS.md §5).
 *
 * - **Keys** are unique among flags not deleted, so deleting a flag frees its
 *   key.
 * - **Ids** are integers, one sequence per project, which SDKs are sent as
 *   `metadata.id`.
 * - **The revision** counts every change to the project's flags and
 *   cohorts. It keys the copies evaluation reads (`definitions.ts`), so a
 *   change is never mistaken for the copy before it.
 * - **A write** resolves rule ids and seeds and checks the result against the
 *   flags and cohorts beside it inside the object, so two writes cannot
 *   interleave (`prepare`, `prepareCohort`).
 * - **Group types** get their indexes here, 0 to 4, in the order ingestion
 *   first sees them, as PostHog's group type mapping does; a group flag names
 *   its type by index.
 * - **A static cohort's people** are kept on each person's own object, which
 *   evaluation reads anyway, so a flag naming one costs `/flags` nothing more
 *   and a merge carries it (`@plovent/person`). This object records who
 *   was added, by person id, to count and list them.
 * - **Tallies** are what the flags' behavioural cohorts read (`behaviour.ts`):
 *   kept in step with the flags and cohorts by every write, each with its
 *   incarnation, and seeded from the events table by this object's alarm
 *   (`seed.ts`) once the events before it have landed there.
 * - **Each tally is made again every day**: a new incarnation, seeded while
 *   the one before still answers, and answering in its place once ready. Its
 *   seed reads every event again as the tables now put it on people, so it
 *   counts what the one before missed: a count that never reached a person's
 *   object, and a visitor's events from before they became a person.
 */

import { retryable } from "cloudflare:durable-objects";
import { DurableObject } from "cloudflare:workers";
import { type TallySpec, UTC, Zone } from "@plovent/query";
import { type IngestionWarning, inParts, objectSql, rowBytes, SQL_LIMITS } from "@plovent/schema";
import { MemorySlotRows, type SlotRows, sqlSlotRows, type StoredCatalogue } from "./slots.ts";
import {
	type BrandPut,
	type BrandRows,
	type BrandVersion,
	MemoryBrandRows,
	sqlBrandRows,
	type StoredBrand,
} from "./brandrows.ts";
import type { StoredGraduation, StoredManifest } from "./graduation.ts";
import { type GraduationRows, MemoryGraduationRows, sqlGraduationRows } from "./graduationrows.ts";
import { exceptionAutocaptureOf } from "./capture.ts";
import {
	memorySlotChecks,
	type SlotChecksAnswer,
	type SlotChecksOp,
	sqlSlotChecks,
} from "./slotchecks.ts";
import {
	memorySlotRequests,
	type SlotRequestsAnswer,
	type SlotRequestsOp,
	sqlSlotRequests,
} from "./slotrequests.ts";
import { memoryPages, type PagesAnswer, type PagesOp, sqlPages } from "./pages.ts";
import {
	type EvidenceAnswer,
	type EvidenceOp,
	memoryEvidence,
	sqlEvidence,
} from "./evidencepacks.ts";
import { type DigestAnswer, type DigestOp, memoryDigests, sqlDigests } from "./findingsdigests.ts";
import {
	memorySiteHosts,
	type SeenSiteHost,
	type SiteHostRows,
	sqlSiteHosts,
} from "./sitehosts.ts";
import {
	memoryVariantTriage,
	sqlVariantTriage,
	type TriageAnswer,
	type TriageOp,
} from "./varianttriage.ts";
import { rowRefusal } from "./rowlimit.ts";
import {
	ACTIVITY_BUDGET_BYTES,
	ACTIVITY_SCHEMA,
	type ActivityAnswer,
	type ActivityCall,
	type ActivityDraft,
	type ActivityEntry,
	type ActivityNote,
	activityCall,
	type Exposure,
	experimentSnapshot,
	lifecycleVerb,
	MemoryActivity,
	ownAgent,
	recordActivity,
} from "./activity.ts";
import { type ActivityArchive, archiveDue, archiveOldest, withArchive } from "./activityarchive.ts";
import {
	ensureChangeRequests,
	MemoryChangeRequests,
	type RequestAnswer,
	type RequestCall,
	requestCall,
} from "./changerequests.ts";
import {
	type GuardrailAnswer,
	type GuardrailCall,
	GuardrailDesk,
	type GuardrailRows,
	type GuardrailSettings,
	guardrailCall,
	guardrailSettingsOf,
	MemoryGuardrailRows,
	sqlGuardrailRows,
} from "./guardrails.ts";
import {
	type IngestionWarningSummary,
	listWarnings,
	MemoryWarnings,
	recordWarnings,
} from "./warnings.ts";
import {
	neededTallies,
	planTallies,
	type StoredTally,
	TALLY_PROPAGATION_MS,
	TALLY_SETTLE_MS,
	tallyProblems,
} from "./behaviour.ts";
import type { ActionFields, StoredAction } from "./actions.ts";
import {
	actionConditions,
	actionReferences,
	checkCohortFilters,
	cohortConditions,
	cohortReferences,
	withActions,
} from "./cohorts.ts";
import {
	type ConfigProblem,
	checkConfig,
	cohortsOf,
	dependenciesOf,
	GROUP_TYPES,
} from "./config.ts";
import { groupReads } from "./evaluate.ts";
import {
	type FeatureFields,
	type FeatureFlagWrite,
	type FeaturePlan,
	planFeature,
	type StoredFeature,
	unenrolledWrite,
} from "./features.ts";
import {
	type FlagOwner,
	type FlagWrite,
	flagOwners,
	type PlanContext,
	planLifecycle,
	planSurvey,
	ROLE_FIELDS,
	type StoredSurvey,
	SURVEY_FLAG_PREFIX,
	type SurveyFields,
	type SurveyFlagRole,
	type SurveyPlan,
	surveyFlagIds,
	randomHex,
	uuidV7,
} from "./surveys.ts";
import { holdoutSeedsOf, resolveIdentity } from "./identity.ts";
import {
	type FlagReader,
	newestExperimentFirst,
	type StoredWebExperiment,
	type WebExperimentFields,
	type WebExperimentFlagWrite,
	webExperimentFlagRefusal,
	webViewOf,
} from "./webexperiments.ts";
import {
	type ExperimentAnswer,
	type ExperimentCall,
	ExperimentDesk,
	type ExperimentPointsHook,
	type ExperimentRead,
	ExperimentTooLarge,
	type ExperimentWritten,
	experimentTables,
	type FlagsPort,
	MemoryExperimentState,
	SqlExperimentState,
} from "./experimentdesk.ts";
import {
	banditSchedules,
	cookielessTreatments,
	endedCuts,
	type StoredExperiment,
} from "./experiments.ts";
import type { BanditScheduleOf } from "./bandit.ts";
import { strictCountriesOf } from "./contextual.ts";
import {
	GLOBAL_HOLDOUT_SETTING,
	globalHoldoutFor,
	globalHoldoutSettingsOf,
} from "./globalholdout.ts";
import {
	cohortExposure,
	cohortReaders,
	featureEffect,
	type OwnerCall,
	type OwnerEffectAnswer,
	type PlannedFlag,
	surveyEffect,
} from "./ownereffect.ts";
import { type Seeding, seedPage } from "./seed.ts";
import {
	admitEvaluationRuns,
	COPIED_EVALUATION_KINDS,
	type DailyRuns,
	deleteEvaluationDoc,
	type EvaluationDoc,
	type EvaluationDocKind,
	type EvaluationDocWrite,
	type EvaluationDocWritten,
	evaluationTables,
	type ListedEvaluations,
	listedEvaluations,
	MemoryEvaluationDocs,
	readEvaluationDoc,
	readEvaluationDocs,
	writeEvaluationDoc,
} from "./evaluations.ts";
import type {
	CookielessTreatmentOf,
	CohortDefinition,
	CohortFilters,
	Config,
	FlagDefinition,
	GlobalHoldoutOf,
	NamedAction,
} from "./types.ts";

export interface StoredFlag extends FlagDefinition {
	name: string;
	version: number;
	deleted: boolean;
	evaluation_runtime: "all" | "client" | "server";
	evaluation_contexts: string[];
	created_at: number;
	updated_at: number;
	/** Who made it: a token id, or `admin`. */
	created_by: string;
}

/** What a flag is made from, or changed by: the fields a person writes. */
export interface FlagFields {
	name?: string;
	/** As sent: rule ids and seeds are resolved as it is written. */
	filters?: unknown;
	active?: boolean;
	evaluation_runtime?: StoredFlag["evaluation_runtime"];
	evaluation_contexts?: string[];
	/**
	 * Whether agents may change a person's flag (`activity.ts`): `rollout`, its
	 * rollout and on/off only. Kept beside the flag, not in it.
	 */
	agent_access?: "none" | "rollout";
}

export interface StoredCohort extends CohortDefinition {
	deleted: boolean;
	/**
	 * A static cohort's people as recorded when added; null for a dynamic
	 * one, whose people are worked out when a flag asks.
	 */
	count: number | null;
	created_at: number;
	updated_at: number;
	/** Who made it: a token id, or `admin`. */
	created_by: string;
}

/** What a cohort is made from, or changed by. */
export interface CohortFields {
	name?: string;
	description?: string;
	/** Only when it is made: a cohort stays static or dynamic. */
	is_static?: boolean;
	/** A dynamic cohort's conditions, as sent; a static cohort has none. */
	filters?: unknown;
}

/** Why a write was refused: a clash with what is there (409), or what was sent (400). */
export type Refusal =
	| { status: 409; detail: string; extra?: Record<string, unknown> }
	| { status: 400; problems: ConfigProblem[] };

/**
 * How a flag's write is made: who made it, kept in the activity record with
 * the change (`activity.ts`), and the version the writer read, another being
 * a conflict (409).
 */
export interface FlagWriteOptions {
	note?: ActivityNote;
	ifVersion?: number;
	/**
	 * `update` alone: the experiment the write was judged with, as its writer
	 * read it. Another version of it, or none left, is a conflict (409), as
	 * another of the flag's is. A rollout of an experiment's rule is judged
	 * by the experiment, whether it runs and what it did last, and writes
	 * the flag alone; what changes the experiment and leaves its flag (its
	 * end, a reset, a variant cut, an edit of what its flag does not keep)
	 * moves only the experiment's version, so a write judged on both names
	 * both.
	 */
	ifExperiment?: { id: number; version: number };
	/**
	 * A revert's: the flag's `filters` as the record kept them before the
	 * change put back, whose rules may come back with the ids and seeds they
	 * had (`resolveIdentity`). The server's own, never what a client sends.
	 */
	restores?: unknown;
	/** Checked as it would be written, and nothing written: the flag as it would be, or its refusal. */
	dry?: boolean;
}

/** A cohort's write refused as its writer read another version of it than the one kept. */
export function cohortVersionRefusal(id: number, current: number, expected: number): Refusal {
	return {
		status: 409,
		detail: `The cohort ${id} is at version ${current}, not ${expected}: it changed since it was read. Read it again, and decide again.`,
		extra: { current_version: current },
	};
}

/**
 * The write of a flag something owns, as the record keeps it: whoever wrote
 * the owner wrote its flags, and each entry links the owner, `survey/<id>` or
 * `early_access_feature/<id>` (`activity.ts`).
 */
function ownedWrite(
	write: FlagWriteOptions | undefined,
	owner: string,
): FlagWriteOptions | undefined {
	const note = write?.note;
	return note ? { note: { ...note, links: { ...note.links, owner } } } : undefined;
}

/** A write's note as an experiments call takes it, where it says who made it. */
const notedBy = (write: FlagWriteOptions | undefined) => (write?.note ? { note: write.note } : {});

/** A cohort's change as the record keeps it: the cohort before and after, whole (`activity.ts`). */
function cohortDraft(
	note: ActivityNote,
	verb: ActivityDraft["activity"],
	before: StoredCohort | null,
	after: (StoredCohort & { persons_added?: string[]; persons_removed?: string[] }) | null,
	cohort: StoredCohort,
	now: number,
	exposure: Exposure = "none",
): ActivityDraft {
	return {
		at: now,
		scope: "Cohort",
		item_id: String(cohort.id),
		item_key: cohort.name !== "" ? cohort.name : `cohort ${cohort.id}`,
		activity: note.activity ?? verb,
		note,
		before: before ? (structuredClone(before) as unknown as Record<string, unknown>) : null,
		after: after ? (structuredClone(after) as unknown as Record<string, unknown>) : null,
		before_version: before?.version ?? null,
		after_version: after?.version ?? null,
		experiment_id: null,
		exposure,
	};
}

/** Whom a cohort's change reaches: its running readers', where its conditions changed. */
function definitionExposure(
	before: StoredCohort,
	after: StoredCohort,
	flags: readonly StoredFlag[],
	cohorts: readonly StoredCohort[],
): Exposure {
	if (JSON.stringify(before.filters) === JSON.stringify(after.filters)) return "none";
	return cohortExposure(cohortReaders(after.id, flags, cohorts), "definition");
}

/** A static cohort's people added or taken out, as the record keeps it: the cohort, and who. */
function membersAfter(
	cohort: StoredCohort,
	personIds: readonly string[],
	member: boolean,
): StoredCohort & { persons_added?: string[]; persons_removed?: string[] } {
	return {
		...structuredClone(cohort),
		...(member ? { persons_added: [...personIds] } : { persons_removed: [...personIds] }),
	};
}

/** Prepared flag writes as planned: each flag before and after, as whom it reaches is read from. */
function plannedOf(ready: readonly ReadyWrite[]): PlannedFlag[] {
	return ready.map((write): PlannedFlag => {
		if (write.op === "create") {
			const made = { ...DEFAULTS, ...write.fields };
			return {
				op: "create",
				role: write.role,
				key: write.key,
				after: { active: made.active, filters: made.filters ?? OFF },
			};
		}
		if (write.op === "update") {
			const changed = { ...write.current, ...write.fields };
			return {
				op: "update",
				id: write.current.id,
				key: write.current.key,
				before: write.current,
				after: { active: changed.active, filters: changed.filters },
			};
		}
		return { op: "delete", id: write.current.id, key: write.current.key, before: write.current };
	});
}

/** What a feature's planned write does to whom its flag reaches. */
function featureEffectOf(name: string, planned: PlannedFlag | undefined): OwnerEffectAnswer {
	if (!planned || planned.op === "delete") return featureEffect(name, null, null);
	if (planned.op === "create") {
		return featureEffect(name, null, { id: null, key: planned.key, shape: planned.after });
	}
	return featureEffect(
		name,
		{ id: planned.id, key: planned.key, shape: planned.before },
		{ id: planned.id, key: planned.key, shape: planned.after },
	);
}

/** What an owner's write did to a flag: made it, deleted it, turned it on or off, or changed it. */
function ownedVerb(
	op: "create" | "update" | "delete",
	before: { active?: unknown } | null,
	after: { active?: unknown } | null,
): ActivityDraft["activity"] {
	if (op === "create") return "created";
	if (op === "delete") return "deleted";
	if (before?.active === false && after?.active === true) return "enabled";
	if (before?.active === true && after?.active === false) return "disabled";
	return "updated";
}

/** A write refused as its writer read another version of the flag than the one kept. */
/** The project's guardrails, its global holdout beside them, which a ship's soak reads (API.md §5.55). */
function guardsOf(settings: Readonly<Record<string, unknown>>): GuardrailSettings {
	return {
		...guardrailSettingsOf(settings.guardrails),
		holdout: globalHoldoutSettingsOf(settings[GLOBAL_HOLDOUT_SETTING]),
	};
}

/** The project's global holdout as evaluation reads it, while it runs (API.md §5.55). */
function heldOut(
	settings: Readonly<Record<string, unknown>>,
	experiments: readonly StoredExperiment[],
	flags: readonly StoredFlag[],
	now: number,
): { globalHoldout?: GlobalHoldoutOf } {
	const holdout = globalHoldoutFor(
		globalHoldoutSettingsOf(settings[GLOBAL_HOLDOUT_SETTING]),
		experiments,
		flags,
		now,
	);
	return holdout ? { globalHoldout: holdout } : {};
}

export function versionRefusal(key: string, current: number, expected: number): Refusal {
	return {
		status: 409,
		detail: `The flag ${key} is at version ${current}, not ${expected}: it changed since it was read. Read it again, and decide again.`,
		extra: { current_version: current },
	};
}

/**
 * A flag's write refused as the experiment it was judged with is no longer
 * at the version its writer read (`FlagWriteOptions.ifExperiment`); null
 * where it is, or the writer named none. Its `extra` says the flag's version
 * as every refusal of a flag's write does, and the experiment's beside it.
 */
export function experimentMovedRefusal(
	flag: Pick<StoredFlag, "key" | "version">,
	held: FlagWriteOptions["ifExperiment"],
	experiment: Pick<StoredExperiment, "name" | "version"> | null,
): Refusal | null {
	if (held === undefined || experiment?.version === held.version) return null;
	return {
		status: 409,
		detail: experiment
			? `The experiment '${experiment.name}', whose rule of the flag ${flag.key} this changes, is at version ${experiment.version}, not ${held.version} as when it was read: it changed since. Read it again, and decide again.`
			: `The experiment ${held.id}, whose rule of the flag ${flag.key} this changes, is gone: it changed since it was read. Read the flag again, and decide again.`,
		extra: {
			current_version: flag.version,
			experiment_id: held.id,
			current_experiment_version: experiment?.version ?? null,
		},
	};
}

export type Written = { flag: StoredFlag } | { refused: Refusal };

export type CohortWritten = { cohort: StoredCohort } | { refused: Refusal };

export type ActionWritten = { action: StoredAction } | { refused: Refusal };

/** A delete: done, refused, or null when there is no such flag or cohort. */
export type Deleted = { deleted: true } | { refused: Refusal } | null;

export interface Listed {
	flags: StoredFlag[];
	cohorts: StoredCohort[];
	/** The actions the cohorts name, which evaluation reads them with (`withActions`). */
	actions: StoredAction[];
	/** The project's group types, by index: `{"0": "company"}`. */
	groupTypes: Record<string, string>;
	/** The tallies the flags' behavioural cohorts read, and which are ready. */
	tallies: StoredTally[];
	/** The zone flags answer behavioural conditions in: the one their tallies count days in. */
	tallyZone: string;
	/** The project's surveys, which posthog-js reads with the flags they name (`surveys.ts`). */
	surveys: StoredSurvey[];
	/** The project's settings: remote config reads `surveys_opt_in`. */
	settings: Record<string, unknown>;
	/** The project's early access features, which posthog-js lists (`features.ts`). */
	features: StoredFeature[];
	/** The project's web experiments, which posthog-js reads (`webexperiments.ts`). */
	webExperiments: StoredWebExperiment[];
	/** The project's hog functions that run: enabled, not deleted. */
	hogFunctions: StoredHogFunctionDoc[];
	/** The project's running AI evaluations, its provider keys and its active key (`evaluations.ts`). */
	evaluations?: ListedEvaluations;
	/**
	 * The running experiments' treatment of cookieless visitors, by the id
	 * their rule carries (`cookielessTreatments`, API.md §5.46).
	 */
	cookielessExperiments?: Record<string, CookielessTreatmentOf>;
	/** The variants still cut of each experiment ended unshipped (`endedCuts`, API.md §5.45). */
	endedCuts?: Record<string, string[]>;
	/** The project's global holdout while it runs (`globalHoldoutFor`, API.md §5.55). */
	globalHoldout?: GlobalHoldoutOf;
	/** The bandits' weights versions (`banditSchedules`, API.md §5.59). */
	bandits?: Record<string, BanditScheduleOf>;
	revision: number;
}

export type SurveyWritten = { survey: StoredSurvey } | { refused: Refusal };

export type FeatureWritten = { feature: StoredFeature } | { refused: Refusal };

export type WebExperimentWritten = { experiment: StoredWebExperiment } | { refused: Refusal };

/**
 * A hog function as kept: `@plovent/destinations`' `StoredHogFunction`,
 * which checks and compiles it. Kept here, with the actions and test-account
 * filters its filters compile with, and copied with the definitions ingest
 * reads to match events to it.
 */
export interface StoredHogFunctionDoc {
	id: string;
	enabled: boolean;
	deleted: boolean;
	/** Epoch ms. */
	updated_at: number;
	[field: string]: unknown;
}

export type HogFunctionWritten = { fn: StoredHogFunctionDoc } | { refused: Refusal };

export type SettingsWritten = { settings: Record<string, unknown> } | { refused: Refusal };

export interface FlagStore {
	/** Every flag and cohort not deleted, active or not, and the revision they are at. */
	list(): Promise<Listed>;
	get(key: string): Promise<StoredFlag | null>;
	/** Each write kept in the activity record with the change, where `write` says who made it. */
	create(
		key: string,
		fields: FlagFields,
		by: string,
		now: number,
		write?: FlagWriteOptions,
	): Promise<Written>;
	/** Null when there is no such flag. */
	update(
		key: string,
		fields: FlagFields,
		now: number,
		write?: FlagWriteOptions,
	): Promise<Written | null>;
	delete(key: string, now: number, write?: FlagWriteOptions): Promise<Deleted>;
	/**
	 * The activity record of the project's flags and experiments (`activity.ts`):
	 * its entries, what the agent policy reads of them, and who may change what.
	 */
	activity<C extends ActivityCall>(call: C): Promise<ActivityAnswer<C>>;
	/**
	 * A change another object made, kept in the record after it: an insight's
	 * or a dashboard's share link (API.md §5.47), which the library object
	 * keeps. Not in the change's own write, as a flag's is: the two objects
	 * are two transactions. Absent where a store keeps no record of them.
	 */
	recordActivity?(draft: ActivityDraft): Promise<ActivityEntry>;
	/**
	 * Change requests (`changerequests.ts`): what agents asked of a person,
	 * each kept in the activity record with what came of it. Absent where a
	 * store keeps none: the agent policy's refusals then stand.
	 */
	requests?<C extends RequestCall>(call: C): Promise<RequestAnswer<C>>;
	/**
	 * The guardrails on widenings (`guardrails.ts`): each object's own, its
	 * watch, the checks due, a check's plan and its record, which puts a
	 * breaching change back. Absent where a store keeps none.
	 */
	guardrails?<C extends GuardrailCall>(call: C): Promise<GuardrailAnswer<C>>;
	getCohort(id: number): Promise<StoredCohort | null>;
	/**
	 * A cohort's writes, each kept in the activity record with the change
	 * where `write` says who made it; `ifVersion` the version its writer read.
	 */
	createCohort(
		fields: CohortFields,
		by: string,
		now: number,
		write?: FlagWriteOptions,
	): Promise<CohortWritten>;
	/** Null when there is no such cohort. */
	updateCohort(
		id: number,
		fields: CohortFields,
		now: number,
		write?: FlagWriteOptions,
	): Promise<CohortWritten | null>;
	deleteCohort(id: number, now: number, write?: FlagWriteOptions): Promise<Deleted>;
	/** Every action not deleted, by id. */
	listActions(): Promise<StoredAction[]>;
	getAction(id: number): Promise<StoredAction | null>;
	/** Refused when another action has its name, as PostHog refuses it. */
	createAction(fields: ActionFields, by: string, now: number): Promise<ActionWritten>;
	/** Null when there is no such action. */
	updateAction(id: number, fields: ActionFields, now: number): Promise<ActionWritten | null>;
	/** Null when there is no such action; refused while a cohort names it. */
	deleteAction(id: number, now: number): Promise<Deleted>;
	/**
	 * Records people added to a static cohort, or taken out, by person id.
	 * Their own objects hold their membership; this is what the cohort's
	 * people are counted and listed from. Null for no such static cohort.
	 * Kept in the activity record, with whom it reaches, where `write` says
	 * who made it.
	 */
	recordMembers(
		id: number,
		personIds: readonly string[],
		member: boolean,
		now: number,
		write?: FlagWriteOptions,
	): Promise<{ count: number } | null>;
	/**
	 * What a write through a survey or an early access feature would do to
	 * whom their flags reach, planned and not made (`ownereffect.ts`): what
	 * the agent policy judges a limited credential's write by (API.md §5.45).
	 */
	ownerEffect?(call: OwnerCall): Promise<OwnerEffectAnswer>;
	/** A static cohort's people as recorded, by person id, those after `after`; null for no such cohort. */
	members(id: number, after: string | null, limit: number): Promise<string[] | null>;
	/**
	 * Takes erased people out of every static cohort's list, by person id, and
	 * counts each cohort again: how many memberships went. Not kept in the
	 * activity record, which would keep the ids an erasure is forgetting.
	 */
	forgetMembers?(personIds: readonly string[]): Promise<number>;
	/** The project's group types, by index: `{"0": "company"}`. */
	listGroupTypes(): Promise<Record<string, string>>;
	/**
	 * Group types ingestion has seen: each new one gets the next index while
	 * there are fewer than five. The project's group types, by index.
	 */
	seeGroupTypes(names: readonly string[], now: number): Promise<Record<string, string>>;
	/**
	 * Sets the project's group types by hand, so a project moved from
	 * PostHog keeps PostHog's indexes: the whole mapping, by index. Refused
	 * when it leaves out a type events have named (400), or gives an index a
	 * type holds to another while a flag names it (409).
	 */
	setGroupTypes(
		types: Readonly<Record<string, string>>,
		now: number,
	): Promise<{ groupTypes: Record<string, string> } | { refused: Refusal }>;
	/**
	 * A slot variant's checks (API.md §5.52, `slotchecks.ts`): kept by their
	 * id, the proposals rendered since an instant, and a control's render
	 * reused a few hours. Absent where a store keeps none.
	 */
	slotChecks?(asked: SlotChecksOp): Promise<SlotChecksAnswer>;
	/**
	 * The props editor's requests to the developer's agent (API.md §5.67,
	 * `slotrequests.ts`). Absent where a store keeps none.
	 */
	slotRequests?(op: SlotRequestsOp): Promise<SlotRequestsAnswer>;
	/**
	 * Landing pages made without a merge (API.md §5.68, `pages.ts`): each
	 * entry and its versions. Absent where a store keeps none.
	 */
	pages?(op: PagesOp): Promise<PagesAnswer>;
	/**
	 * An opportunity's evidence items (API.md §5.56, `evidencepacks.ts`): kept
	 * by their id as computed, so a cited id is read again. Absent where a
	 * store keeps none.
	 */
	evidence?(op: EvidenceOp): Promise<EvidenceAnswer>;
	/**
	 * The project's findings digests (API.md §5.58, `findingsdigests.ts`):
	 * each kept as computed, the latest read first. Absent where a store
	 * keeps none.
	 */
	digests?(op: DigestOp): Promise<DigestAnswer>;
	/**
	 * Slot variants' triage (API.md §5.57, `varianttriage.ts`): rankings
	 * as planned and voted, and each variant's prediction, kept to be
	 * scored once its experiment decides it. Absent where a store keeps none.
	 */
	variantTriage?(op: TriageOp): Promise<TriageAnswer>;
	/**
	 * The project's settings: what its questions read when they ask for them,
	 * as PostHog's team keeps them (API.md §5.16). Kept as written: the API
	 * checks them.
	 */
	projectSettings(): Promise<Record<string, unknown>>;
	/**
	 * Changes the project's settings, as checked: each sent replaces the one
	 * kept. The settings now, or refused where they would pass what one row
	 * holds.
	 */
	changeProjectSettings(
		change: Readonly<Record<string, unknown>>,
		now: number,
	): Promise<SettingsWritten>;
	/**
	 * Hosts the site's own server served a page on (API.md §5.16,
	 * `sitehosts.ts`): each new one kept, and one last written a day ago or
	 * more marked seen again; how many were written. Only what the site's
	 * server vouched for is sent here, never a host an event names.
	 */
	seeSiteHosts(hosts: readonly string[], now: number): Promise<number>;
	/** The hosts the site's own server has served a page on, as kept, in no order. */
	siteHostsSeen(): Promise<SeenSiteHost[]>;
	/**
	 * Ingestion warnings, as the person objects send them (API.md §4.7,
	 * `warnings.ts`): how many were counted.
	 */
	recordIngestionWarnings(warnings: readonly IngestionWarning[], now: number): Promise<number>;
	/** PostHog's list of them over 30 days, each type's count, days and 50 newest; `q` searches. */
	ingestionWarnings(q: string | null, now: number): Promise<IngestionWarningSummary[]>;
	/** The project's surveys, newest first (API.md §5.19). */
	listSurveys(): Promise<StoredSurvey[]>;
	getSurvey(id: string): Promise<StoredSurvey | null>;
	/**
	 * Makes a survey and the flags it owns, all or none of them. Each flag's
	 * write is kept in the activity record, linking the survey, where `write`
	 * says who made it.
	 */
	createSurvey(
		fields: SurveyFields,
		by: string,
		now: number,
		write?: FlagWriteOptions,
	): Promise<SurveyWritten>;
	/** Changes a survey, and its flags with it; null when there is no such survey. */
	updateSurvey(
		id: string,
		fields: SurveyFields,
		by: string,
		now: number,
		write?: FlagWriteOptions,
	): Promise<SurveyWritten | null>;
	/** Launches or stops a survey now; null when there is no such survey. */
	surveyLifecycle(
		id: string,
		change: "launch" | "stop",
		now: number,
		write?: FlagWriteOptions,
	): Promise<SurveyWritten | null>;
	/** Deletes a survey and the flags it owns; null when there is no such survey. */
	deleteSurvey(id: string, now: number, write?: FlagWriteOptions): Promise<Deleted>;
	/**
	 * Archives a response to a survey, or takes it out of the archive, by its
	 * event's uuid. False when there is no such survey.
	 */
	archiveSurveyResponse(id: string, uuid: string, archived: boolean, now: number): Promise<boolean>;
	/** The archived responses' uuids, of one survey or of all; null when there is no such survey. */
	archivedSurveyResponses(id: string | null): Promise<string[] | null>;
	/** The project's early access features, in the order made (API.md §5.20). */
	listFeatures(): Promise<StoredFeature[]>;
	getFeature(id: string): Promise<StoredFeature | null>;
	/**
	 * Makes a feature, and its flag where it names none, both or neither. Its
	 * flag's writes are kept in the activity record, linking the feature,
	 * where `write` says who made them.
	 */
	createFeature(
		fields: FeatureFields,
		by: string,
		now: number,
		write?: FlagWriteOptions,
	): Promise<FeatureWritten>;
	/** Changes a feature, and its flag as its stage moves; null when there is no such feature. */
	updateFeature(
		id: string,
		fields: FeatureFields,
		by: string,
		now: number,
		write?: FlagWriteOptions,
	): Promise<FeatureWritten | null>;
	/** Deletes a feature, its flag kept, no longer answering opt-ins; null when there is no such feature. */
	deleteFeature(id: string, now: number, write?: FlagWriteOptions): Promise<Deleted>;
	/** The project's web experiments, newest first (API.md §5.21). */
	listWebExperiments(): Promise<StoredWebExperiment[]>;
	getWebExperiment(id: number): Promise<StoredWebExperiment | null>;
	/**
	 * Makes a web experiment, a draft, and its flag, off: both or neither. A
	 * web experiment is an experiment: its writes are kept in the activity
	 * record as one's, with its flag before and after, where `write` says who
	 * made them.
	 */
	createWebExperiment(
		fields: WebExperimentFields,
		by: string,
		now: number,
		write?: FlagWriteOptions,
	): Promise<WebExperimentWritten>;
	/** Changes a web experiment, and its flag's split; null when there is no such experiment. */
	updateWebExperiment(
		id: number,
		fields: WebExperimentFields,
		now: number,
		write?: FlagWriteOptions,
	): Promise<WebExperimentWritten | null>;
	/** Launches a web experiment now, its flag on, or ends it; null when there is no such experiment. */
	webExperimentLifecycle(
		id: number,
		change: "launch" | "end",
		now: number,
		write?: FlagWriteOptions,
	): Promise<WebExperimentWritten | null>;
	/** Deletes a web experiment, its flag kept as it is; null when there is no such experiment. */
	deleteWebExperiment(id: number, now: number, write?: FlagWriteOptions): Promise<Deleted>;
	/**
	 * Saved experiments, their shared metrics, holdouts and points (API.md
	 * §5.39, `experimentdesk.ts`): each call answered whole or not at all, an
	 * action and its flag writes in one transaction.
	 */
	experiments<C extends ExperimentCall>(call: C): Promise<ExperimentAnswer<C>>;
	/** The project's hog functions, deleted ones too, newest change first (API.md §5.25). */
	listHogFunctions(): Promise<StoredHogFunctionDoc[]>;
	getHogFunction(id: string): Promise<StoredHogFunctionDoc | null>;
	/**
	 * Keeps a hog function, new or changed: refused (409) where `ifUpdatedAt`
	 * is given and the one kept was changed after it.
	 */
	putHogFunction(fn: StoredHogFunctionDoc, ifUpdatedAt?: number): Promise<HogFunctionWritten>;
	/** AI evaluations' documents of a kind, newest change first (API.md §5.43, `evaluations.ts`). */
	evaluationDocs(kind: EvaluationDocKind): Promise<EvaluationDoc[]>;
	evaluationDoc(kind: EvaluationDocKind, id: string): Promise<EvaluationDoc | null>;
	/** Keeps one, new or changed: refused (409) where stale, or where its unique key is another's. */
	putEvaluationDoc(
		kind: EvaluationDocKind,
		doc: EvaluationDoc,
		write?: EvaluationDocWrite,
	): Promise<EvaluationDocWritten>;
	/** Whether there was such a document to delete. */
	deleteEvaluationDoc(kind: EvaluationDocKind, id: string): Promise<boolean>;
	/** Admits up to `wanted` judged runs on a UTC `day` under `cap`; the day's counts, those admitted now first. */
	admitEvaluationRuns(day: string, wanted: number, cap: number): Promise<DailyRuns>;
	/** The deployed slot catalogue, the newest uploaded (API.md §5.52, `slots.ts`); null before the first. Absent where a store keeps none. */
	slotCatalogue?(): Promise<StoredCatalogue | null>;
	/** Keeps a catalogue as the deployed one, the oldest past `CATALOGUES_KEPT` dropped. */
	putSlotCatalogue?(catalogue: Omit<StoredCatalogue, "id">): Promise<StoredCatalogue>;
	/** The current brand pack (API.md §5.53, `brandrows.ts`), or a kept one by its hash; null for none. Absent where a store keeps none. */
	brandPack?(hash?: string): Promise<StoredBrand | null>;
	/** Every kept brand pack's version, the current first. */
	brandVersions?(): Promise<BrandVersion[]>;
	/** Makes a checked pack the current one, the oldest past `BRANDS_KEPT` dropped. */
	putBrandPack?(brand: StoredBrand): Promise<BrandPut>;
	/**
	 * The code-reference manifests builds uploaded (API.md §5.54,
	 * `graduation.ts`), the newest first, `MANIFESTS_KEPT` at most. Absent
	 * where a store keeps none, and so the next three.
	 */
	codeManifests?(): Promise<StoredManifest[]>;
	/** Keeps a checked manifest as the latest. */
	putCodeManifest?(manifest: Omit<StoredManifest, "id">): Promise<StoredManifest>;
	/** Every flag marked graduated, archived ones too. */
	flagGraduations?(): Promise<StoredGraduation[]>;
	/** Keeps a flag's graduation, by its key. */
	putFlagGraduation?(graduation: StoredGraduation): Promise<void>;
}

/** The longest group type name kept, PostHog's column's. */
const GROUP_TYPE_LENGTH = 400;

/** The lowest index no group type holds, which the next type seen takes; null when all are held. */
function freeIndex(types: Readonly<Record<string, string>>): number | null {
	for (let index = 0; index < GROUP_TYPES; index++) {
		if (types[String(index)] === undefined) return index;
	}
	return null;
}

/**
 * A mapping set by hand, checked against the one there and the flags that
 * name its indexes: every type kept, each once, each index 0 to 4, and no
 * index a flag names given from one type to another.
 */
function checkGroupTypes(
	next: Readonly<Record<string, string>>,
	current: Readonly<Record<string, string>>,
	flags: readonly StoredFlag[],
): Refusal | null {
	const problems: ConfigProblem[] = [];
	const seen = new Set<string>();
	for (const [index, name] of Object.entries(next)) {
		const attr = `group_types[${index}]`;
		if (!/^[0-4]$/.test(index)) {
			problems.push({ code: "invalid", attr, detail: `An index is 0 to ${GROUP_TYPES - 1}.` });
		} else if (name === "" || name.length > GROUP_TYPE_LENGTH) {
			problems.push({ code: "invalid", attr, detail: "A group type is 1 to 400 characters." });
		} else if (seen.has(name)) {
			problems.push({ code: "not_unique", attr, detail: "Each group type has one index." });
		}
		seen.add(name);
	}
	for (const name of Object.values(current)) {
		if (!seen.has(name)) {
			problems.push({
				code: "required",
				attr: "group_types",
				detail: `Events have named ${name}, so it keeps an index.`,
			});
		}
	}
	if (problems.length > 0) return { status: 400, problems };
	const moved = Object.keys(current).filter((index) => next[index] !== current[index]);
	const naming = flags.filter((flag) => {
		const indexes = [...groupReads(flag).keys()];
		if (flag.filters.aggregation_group_type_index !== undefined) {
			indexes.push(flag.filters.aggregation_group_type_index);
		}
		return indexes.some((index) => moved.includes(String(index)));
	});
	if (naming.length === 0) return null;
	return {
		status: 409,
		detail: `${naming.map((flag) => flag.key).join(", ")} ${naming.length === 1 ? "names" : "name"} a group type index that would change; change ${naming.length === 1 ? "it" : "them"} first`,
	};
}

/** Group type names worth an index: not empty, not too long, each once, in the order seen. */
const groupTypeNames = (names: readonly string[]) => [
	...new Set(names.filter((name) => name !== "" && name.length <= GROUP_TYPE_LENGTH)),
];

/** A new flag's `filters` when none are sent: off for everyone. */
const OFF: Config = { version: 2, return_type: "boolean", default_value: false, rules: [] };

type Prepared = Omit<FlagFields, "filters"> & { filters?: Config };

/**
 * A write's fields made whole: ids and seeds resolved, then checked, and
 * checked against the flags and cohorts beside it. `current` is the flag an
 * update changes; `flags` and `cohorts` are the project's, not deleted.
 */
export function prepare(
	key: string,
	fields: FlagFields,
	current: StoredFlag | null,
	flags: readonly StoredFlag[],
	cohorts: readonly StoredCohort[],
	allocate?: () => string,
	/** A revert's: the config as the record kept it, whose rules' ids and seeds may come back. */
	restores?: unknown,
): { fields: Prepared } | { refused: Refusal } {
	const { filters: sent, ...rest } = fields;
	if (sent === undefined) return done(key, current ? rest : { ...rest, filters: OFF }, current);
	const others = flags.filter((flag) => flag.key !== key);
	const refused = (problems: ConfigProblem[]) => ({ refused: { status: 400, problems } as const });

	const resolved = resolveIdentity(
		sent,
		current?.filters ?? null,
		holdoutSeedsOf(flags.map((flag) => flag.filters)),
		allocate,
		checkConfig(restores).config,
	);
	if (resolved.filters === null) return refused(resolved.problems);
	const { config, problems } = checkConfig(resolved.filters, { writing: true });
	if (config === null) return refused(problems);
	if (current && config.return_type !== current.filters.return_type) {
		return refused([
			{
				code: "invalid",
				attr: "filters.return_type",
				detail: "Cannot be changed after the flag is created.",
			},
		]);
	}

	// Each dependency is a flag here, and none leads back to this one; each cohort is
	// here, and asks nothing of the person's events that tallies cannot answer.
	const cohortIds = new Set(cohorts.map((cohort) => cohort.id));
	const cohortMap = new Map(cohorts.map((cohort) => [cohort.id, cohort]));
	const neighbours = new Map(others.map((flag) => [flag.key, dependenciesOf(flag.filters)]));
	const leadsBack = (from: string, seen: Set<string>): boolean => {
		if (from === key) return true;
		if (seen.has(from)) return false;
		seen.add(from);
		return (neighbours.get(from) ?? []).some((next) => leadsBack(next, seen));
	};
	const dependencyProblems: ConfigProblem[] = [];
	for (const [r, rule] of config.rules.entries()) {
		for (const [p, predicate] of rule.targeting.properties.entries()) {
			if (predicate.type === "cohort" && !cohortIds.has(predicate.value)) {
				dependencyProblems.push({
					code: "invalid",
					attr: `filters.rules[${r}].targeting.properties[${p}].value`,
					detail: "There is no cohort with this id.",
				});
			} else if (predicate.type === "cohort") {
				const problems = tallyProblems(predicate.value, cohortMap);
				if (problems.length > 0) {
					dependencyProblems.push({
						code: "unsupported",
						attr: `filters.rules[${r}].targeting.properties[${p}].value`,
						detail: `A flag cannot use this cohort: ${problems.join("; ")}.`,
					});
				}
			}
			if (predicate.type !== "flag") continue;
			const attr = `filters.rules[${r}].targeting.properties[${p}].key`;
			const detail =
				predicate.key === key
					? "A flag cannot depend on itself."
					: !neighbours.has(predicate.key)
						? "There is no flag with this key."
						: leadsBack(predicate.key, new Set())
							? "Depending on this flag makes a cycle back to this one."
							: null;
			if (detail) dependencyProblems.push({ code: "invalid", attr, detail });
		}
	}
	if (dependencyProblems.length > 0) return refused(dependencyProblems);
	return done(key, { ...rest, filters: config }, current);
}

/** A flag's write prepared, unless its row would pass what one row holds. */
function done(
	key: string,
	fields: Prepared,
	current: StoredFlag | null,
): { fields: Prepared } | { refused: Refusal } {
	const tooLarge = flagTooLarge(key, fields, current);
	return tooLarge ? { refused: tooLarge } : { fields };
}

type PreparedCohort = Omit<CohortFields, "filters"> & { filters?: CohortFilters | null };

/**
 * A cohort's fields checked, and checked against the cohorts beside it:
 * what it names is there, and leads back to it nowhere. `current` is the
 * cohort an update changes; `cohorts` are the project's, not deleted.
 */
export function prepareCohort(
	fields: CohortFields,
	current: StoredCohort | null,
	cohorts: readonly StoredCohort[],
	flags: readonly StoredFlag[] = [],
	/** The project's actions, by id, which its conditions may name. */
	actions: ReadonlyMap<number, NamedAction> = new Map(),
): { fields: PreparedCohort } | { refused: Refusal } {
	const { filters: sent, ...rest } = fields;
	const problems: ConfigProblem[] = [];
	const isStatic = current?.is_static ?? fields.is_static ?? false;
	if (current && fields.is_static !== undefined && fields.is_static !== current.is_static) {
		problems.push({
			code: "invalid",
			attr: "is_static",
			detail: "Cannot be changed after the cohort is made.",
		});
	}
	let filters: CohortFilters | null | undefined = current ? undefined : null;
	if (isStatic) {
		if (sent !== undefined && sent !== null) {
			problems.push({
				code: "invalid",
				attr: "filters",
				detail: "A static cohort is the people added to it, and has no filters.",
			});
		}
	} else if (sent === undefined || sent === null) {
		if (!current || sent === null) {
			problems.push({
				code: "required",
				attr: "filters",
				detail: "A dynamic cohort needs filters: who is in it.",
			});
		}
	} else {
		const found = checkCohortFilters(sent, true);
		problems.push(...found);
		if (found.length === 0) {
			filters = sent as CohortFilters;
			const self = current?.id;
			const others = new Map(
				cohorts.filter((cohort) => cohort.id !== self).map((cohort) => [cohort.id, cohort]),
			);
			const leadsBack = (from: number, seen: Set<number>): boolean => {
				if (from === self) return true;
				if (seen.has(from)) return false;
				seen.add(from);
				const next = others.get(from);
				return next ? cohortReferences(next).some((id) => leadsBack(id, seen)) : false;
			};
			for (const { id, attr } of cohortConditions(filters)) {
				const detail =
					id === self
						? "A cohort cannot include itself."
						: !others.has(id)
							? "There is no cohort with this id."
							: leadsBack(id, new Set())
								? "Including this cohort makes a cycle back to this one."
								: null;
				if (detail) problems.push({ code: "invalid", attr, detail });
			}
			for (const { id, attr } of actionConditions(filters)) {
				if (!actions.has(id)) {
					problems.push({ code: "invalid", attr, detail: "There is no action with this id." });
				}
			}
		}
	}
	if (problems.length > 0) return { refused: { status: 400, problems } };
	// Changed to ask what tallies cannot answer, it must be named by no flag, directly or
	// through a cohort.
	if (current && filters) {
		const after = new Map<number, Pick<StoredCohort, "filters">>(
			cohorts.map((cohort) => [cohort.id, cohort]),
		);
		after.set(current.id, withActions({ filters }, actions));
		const problems = new Set<string>();
		const naming = flags.filter((flag) => {
			const found = cohortsOf(flag.filters).flatMap((id) => tallyProblems(id, after));
			for (const problem of found) problems.add(problem);
			return found.length > 0;
		});
		if (naming.length > 0) {
			return {
				refused: {
					status: 409,
					detail: `${naming.map((flag) => flag.key).join(", ")} ${naming.length === 1 ? "names" : "name"} this cohort, and a flag cannot use it so changed (${[...problems].join("; ")}); change ${naming.length === 1 ? "it" : "them"} first`,
				},
			};
		}
	}
	const prepared = filters === undefined ? rest : { ...rest, filters };
	const tooLarge = cohortTooLarge(prepared, current);
	return tooLarge ? { refused: tooLarge } : { fields: prepared };
}

/** The project's actions as cohorts' conditions read them, by id. */
function namedActions(actions: readonly StoredAction[]): Map<number, NamedAction> {
	return new Map(actions.map((action) => [action.id, { id: action.id, steps: action.steps }]));
}

/** The cohorts as evaluation reads them: each action they name filled in. */
function evaluated(
	cohorts: readonly StoredCohort[],
	actions: ReadonlyMap<number, NamedAction>,
): StoredCohort[] {
	return cohorts.map((cohort) => withActions(cohort, actions));
}

/** The cohorts that name action `id`, which keep it from being deleted. */
function actionUsers(id: number, cohorts: readonly StoredCohort[]): number[] {
	return cohorts.filter((cohort) => actionReferences(cohort).includes(id)).map((c) => c.id);
}

const actionUsersRefusal = (id: number, users: number[]): Refusal => ({
	status: 409,
	detail: `${users.map((u) => `cohort ${u}`).join(", ")} ${users.length === 1 ? "names" : "name"} action ${id}; change ${users.length === 1 ? "it" : "them"} first`,
});

/**
 * Whether flags can still use the cohorts that name action `id`, were it
 * changed to `after`: a refusal naming them, or null.
 */
function actionChangeRefusal(
	id: number,
	after: NamedAction,
	cohorts: readonly StoredCohort[],
	actions: ReadonlyMap<number, NamedAction>,
	flags: readonly StoredFlag[],
): Refusal | null {
	if (actionUsers(id, cohorts).length === 0) return null;
	const changed = new Map(actions).set(id, after);
	const byId = new Map(evaluated(cohorts, changed).map((cohort) => [cohort.id, cohort]));
	const problems = new Set<string>();
	const naming = flags.filter((flag) => {
		const found = cohortsOf(flag.filters).flatMap((cohort) => tallyProblems(cohort, byId));
		for (const problem of found) problems.add(problem);
		return found.length > 0;
	});
	if (naming.length === 0) return null;
	return {
		status: 409,
		detail: `${naming.map((flag) => flag.key).join(", ")} ${naming.length === 1 ? "names a cohort" : "name cohorts"} naming this action, and a flag cannot use ${naming.length === 1 ? "it" : "them"} so changed (${[...problems].join("; ")}); change ${naming.length === 1 ? "it" : "them"} first`,
	};
}

/** What names cohort `id`: flags, then cohorts, which keep it from being deleted. */
function cohortUsers(
	id: number,
	flags: readonly StoredFlag[],
	cohorts: readonly StoredCohort[],
): string[] {
	return [
		...flags.filter((flag) => cohortsOf(flag.filters).includes(id)).map((f) => `flag ${f.key}`),
		...cohorts
			.filter((cohort) => cohort.id !== id && cohortReferences(cohort).includes(id))
			.map((cohort) => `cohort ${cohort.id}`),
	];
}

const cohortUsersRefusal = (id: number, users: string[]): Refusal => ({
	status: 409,
	detail: `${users.join(", ")} ${users.length === 1 ? "names" : "name"} cohort ${id}; change ${users.length === 1 ? "it" : "them"} first`,
});

/** The flags that depend on `key`, which cannot be deleted before them. */
function dependentsOf(key: string, flags: readonly StoredFlag[]): string[] {
	return flags
		.filter((flag) => flag.key !== key && dependenciesOf(flag.filters).includes(key))
		.map((flag) => flag.key);
}

/** When an action is pinned after a change: PostHog keeps the time of a pin made before. */
function pinnedAt(current: number | null, pinned: boolean | undefined, now: number): number | null {
	if (pinned === undefined) return current;
	return pinned ? (current ?? now) : null;
}

/** Another action named `name`: no two may share one (PostHog's `ActionSerializer.validate`). */
function nameTaken(
	name: string | undefined,
	actions: readonly StoredAction[],
	id?: number,
): Refusal | null {
	if (name === undefined) return null;
	const other = actions.find((action) => action.name === name && action.id !== id);
	return other ? { status: 409, detail: `action ${other.id} has the name ${name} already` } : null;
}

const takenRefusal = (key: string): Refusal => ({
	status: 409,
	detail: `a flag has the key ${key} already`,
});

const dependentsRefusal = (key: string, dependents: string[]): Refusal => ({
	status: 409,
	detail: `${dependents.join(", ")} depend on ${key}; change them first`,
});

/** A survey's flag write, checked as any flag write is. */
type ReadyWrite =
	| { op: "create"; role: SurveyFlagRole; key: string; fields: Prepared }
	| { op: "update"; current: StoredFlag; fields: Prepared }
	| { op: "delete"; current: StoredFlag };

/** A problem with a survey's targeting, said of the field the survey sent it in. */
function asTargeting(refusal: Refusal): Refusal {
	if (refusal.status === 409) return refusal;
	return {
		status: 400,
		problems: refusal.problems.map((problem) => ({
			...problem,
			attr: problem.attr.replace(/^filters/, "targeting_flag_filters"),
		})),
	};
}

/**
 * The flag writes a survey's write takes, each checked as a write through
 * the flags API is: every one ready, or the first refusal and none of them.
 */
function prepareSurveyFlags(
	writes: readonly FlagWrite[],
	flags: readonly StoredFlag[],
	cohorts: readonly StoredCohort[],
	allocate?: () => string,
	said: (refusal: Refusal) => Refusal = asTargeting,
): { ready: ReadyWrite[] } | { refused: Refusal } {
	const ready: ReadyWrite[] = [];
	const deleting = new Set(writes.flatMap((write) => (write.op === "delete" ? [write.id] : [])));
	for (const write of writes) {
		if (write.op === "create") {
			if (flags.some((flag) => flag.key === write.key)) return { refused: takenRefusal(write.key) };
			const prepared = prepare(write.key, write.fields, null, flags, cohorts, allocate);
			if ("refused" in prepared) return { refused: said(prepared.refused) };
			ready.push({ op: "create", role: write.role, key: write.key, fields: prepared.fields });
			continue;
		}
		const current = flags.find((flag) => flag.id === write.id);
		if (!current) continue;
		if (write.op === "update") {
			const prepared = prepare(current.key, write.fields, current, flags, cohorts, allocate);
			if ("refused" in prepared) return { refused: said(prepared.refused) };
			ready.push({ op: "update", current, fields: prepared.fields });
		} else {
			const dependents = dependentsOf(current.key, flags).filter(
				(key) => !deleting.has(flags.find((flag) => flag.key === key)?.id ?? -1),
			);
			if (dependents.length > 0) return { refused: dependentsRefusal(current.key, dependents) };
			ready.push({ op: "delete", current });
		}
	}
	return { ready };
}

/** A key for a survey's flags that none of the project's flags has, with any suffix. */
function surveyKeyFree(flags: readonly StoredFlag[]): () => string {
	const taken = new Set(flags.map((flag) => flag.key));
	return () => {
		for (;;) {
			const key = `${SURVEY_FLAG_PREFIX}${randomHex()}`;
			if (![key, `${key}-custom`, `${key}-sampling`].some((one) => taken.has(one))) {
				taken.add(key);
				return key;
			}
		}
	};
}

/** What owns each flag: surveys their own, features and experiments, saved or web, theirs. */
function ownersOf(
	surveys: readonly StoredSurvey[],
	features: readonly StoredFeature[],
	experiments: readonly FlagReader[],
): Map<number, FlagOwner> {
	const owners = flagOwners(surveys);
	for (const feature of features) {
		if (feature.feature_flag_id !== null)
			owners.set(feature.feature_flag_id, "early_access_feature");
	}
	for (const experiment of experiments) {
		if (experiment.feature_flag_id !== null) owners.set(experiment.feature_flag_id, "experiment");
	}
	return owners;
}

/** A write to a flag a feature gates that PostHog refuses: deleting it, or grouping it. */
/**
 * A flag session replay's settings gate recording on cannot be deleted, as
 * PostHog's cannot (`session_recording_links.py`, at `7ed26223`): SDKs read a
 * flag they cannot find as "do not record", so deleting it would turn replay
 * off without a word. The linked flag names it by id, and a trigger group by
 * key, or by an object holding either.
 */
function replayGateRefusal(
	flag: StoredFlag,
	settings: Readonly<Record<string, unknown>>,
): Refusal | null {
	const idOf = (stored: unknown) => {
		const id = (stored as { id?: unknown } | null)?.id;
		return typeof id === "number" && Number.isInteger(id) ? id : null;
	};
	const names = (stored: unknown) =>
		typeof stored === "string"
			? stored === flag.key
			: stored !== null &&
				typeof stored === "object" &&
				((stored as { key?: unknown }).key === flag.key || idOf(stored) === flag.id);
	const groups = (settings.session_recording_trigger_groups as { groups?: unknown } | null)?.groups;
	const gates =
		idOf(settings.session_recording_linked_flag) === flag.id ||
		(Array.isArray(groups) &&
			groups.some((group) =>
				names((group as { conditions?: { flag?: unknown } })?.conditions?.flag),
			));
	if (!gates) return null;
	return {
		status: 400,
		problems: [
			{
				code: "invalid",
				attr: "key",
				detail:
					"This feature flag is used in session replay settings. Please remove it from replay settings before deleting.",
			},
		],
	};
}

function featureFlagRefusal(
	flag: StoredFlag,
	features: readonly StoredFeature[],
	change: { deleting?: boolean; filters?: unknown },
): Refusal | null {
	if (!features.some((feature) => feature.feature_flag_id === flag.id)) return null;
	if (change.deleting) {
		return {
			status: 400,
			problems: [
				{
					code: "invalid",
					attr: "key",
					detail:
						"Cannot delete a feature flag that is in use with early access features. Please delete the early access feature before deleting the flag.",
				},
			],
		};
	}
	const grouped = (change.filters as { aggregation_group_type_index?: unknown } | undefined)
		?.aggregation_group_type_index;
	if (grouped !== undefined && grouped !== null) {
		return {
			status: 400,
			problems: [
				{
					code: "invalid",
					attr: "filters.aggregation_group_type_index",
					detail:
						"Cannot use group aggregation in any condition set when the flag is linked to an Early Access Feature.",
				},
			],
		};
	}
	return null;
}

/** In the order made, as PostHog's database returns them. */
const madeFirst = (a: StoredFeature, b: StoredFeature) =>
	a.created_at - b.created_at || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0);

/** A feature's or web experiment's flag write as a survey's is checked: the same checks, one write. */
const asSurveyWrite = (write: FeatureFlagWrite | WebExperimentFlagWrite): FlagWrite =>
	write.op === "create"
		? { op: "create", role: "targeting", key: write.key, fields: write.fields }
		: write;

/** A saved experiment's write, as the web experiments API answers it (API.md §5.21). */
const webWritten = (written: ExperimentWritten): WebExperimentWritten =>
	"refused" in written ? written : { experiment: webViewOf(written.read.experiment) };

/** Newest first, as PostHog lists surveys. */
const newestFirst = (a: StoredSurvey, b: StoredSurvey) =>
	b.created_at - a.created_at || (a.id < b.id ? 1 : a.id > b.id ? -1 : 0);

/** The experiment calls that write, and so carry a note for the record: web experiments' too. */
type NotedExperimentCall = Extract<
	ExperimentCall,
	{ op: "create" | "update" | "lifecycle" | "duplicate" | "web_create" | "web_update" | "remove" }
>;

/**
 * A holdout's change's note, as each flag it rewrites is recorded with: whoever
 * changed the holdout wrote its rules, each entry linking it (`activity.ts`).
 */
function holdoutNote(call: ExperimentCall): ActivityNote | undefined {
	if ((call.op !== "holdout_update" && call.op !== "holdout_delete") || !call.note)
		return undefined;
	return { ...call.note, links: { ...call.note.links, owner: `holdout/${call.id}` } };
}

/** The call's note, where it is one that writes and says who makes it. */
function experimentNote(call: ExperimentCall): ActivityNote | undefined {
	return call.op === "create" ||
		call.op === "update" ||
		call.op === "lifecycle" ||
		call.op === "duplicate" ||
		call.op === "web_create" ||
		call.op === "web_update" ||
		call.op === "remove"
		? call.note
		: undefined;
}

/**
 * An experiment's change as the record keeps it: what the call did, the
 * experiment before and after, and its flag before and after where the change
 * wrote the flag. Null where nothing was written: refused, or no such
 * experiment.
 */
function experimentDraft(
	call: NotedExperimentCall,
	before: { experiment: StoredExperiment | null; flag: Record<string, unknown> | null },
	answered: unknown,
	flagAfter: (read: ExperimentRead) => Record<string, unknown> | null,
	flagsWritten: boolean,
): ActivityDraft | null {
	const note = call.note;
	if (!note) return null;
	if (call.op === "remove") {
		// A web experiment deleted: what it was, and nothing after.
		const gone = before.experiment;
		if (answered !== true || !gone) return null;
		return {
			at: call.now ?? Date.now(),
			scope: "Experiment",
			item_id: String(gone.id),
			item_key: gone.name,
			activity: note.activity ?? "deleted",
			note,
			before: experimentSnapshot(gone),
			after: null,
			before_version: gone.version,
			after_version: null,
			experiment_id: gone.id,
		};
	}
	if (!answered || typeof answered !== "object" || !("read" in answered)) return null;
	const read = (answered as { read: ExperimentRead }).read;
	const verb =
		call.op === "lifecycle"
			? lifecycleVerb(call.change.action)
			: call.op === "update" || call.op === "web_update"
				? "updated"
				: "created";
	return {
		// The call's own time, as every other write of it is stamped: the project's clock.
		at: call.now,
		scope: "Experiment",
		item_id: String(read.experiment.id),
		item_key: read.experiment.name,
		activity: note.activity ?? verb,
		note,
		before: experimentSnapshot(call.op === "duplicate" ? null : before.experiment),
		after: experimentSnapshot(read.experiment),
		...(flagsWritten
			? { flag_before: call.op === "duplicate" ? null : before.flag, flag_after: flagAfter(read) }
			: {}),
		before_version: call.op === "duplicate" ? null : (before.experiment?.version ?? null),
		after_version: read.experiment.version,
		experiment_id: read.experiment.id,
	};
}

const SCHEMA = `
CREATE TABLE IF NOT EXISTS flags (
	id INTEGER PRIMARY KEY AUTOINCREMENT,
	key TEXT NOT NULL,
	name TEXT NOT NULL,
	filters TEXT NOT NULL,
	active INTEGER NOT NULL,
	deleted INTEGER NOT NULL DEFAULT 0,
	version INTEGER NOT NULL,
	evaluation_runtime TEXT NOT NULL,
	evaluation_contexts TEXT NOT NULL,
	created_at INTEGER NOT NULL,
	updated_at INTEGER NOT NULL,
	created_by TEXT NOT NULL
);
CREATE UNIQUE INDEX IF NOT EXISTS flags_live_key ON flags (key) WHERE deleted = 0;
CREATE TABLE IF NOT EXISTS revision (one INTEGER PRIMARY KEY CHECK (one = 1), value INTEGER NOT NULL);
INSERT OR IGNORE INTO revision (one, value) VALUES (1, 0);
CREATE TABLE IF NOT EXISTS cohorts (
	id INTEGER PRIMARY KEY AUTOINCREMENT,
	name TEXT NOT NULL,
	description TEXT NOT NULL,
	is_static INTEGER NOT NULL,
	filters TEXT,
	count INTEGER,
	deleted INTEGER NOT NULL DEFAULT 0,
	version INTEGER NOT NULL,
	created_at INTEGER NOT NULL,
	updated_at INTEGER NOT NULL,
	created_by TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS group_types (
	group_type_index INTEGER PRIMARY KEY,
	group_type TEXT NOT NULL UNIQUE,
	created_at INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS cohort_members (
	cohort_id INTEGER NOT NULL,
	person_id TEXT NOT NULL,
	added_at INTEGER NOT NULL,
	PRIMARY KEY (cohort_id, person_id)
) WITHOUT ROWID;
CREATE TABLE IF NOT EXISTS tally_incarnations (
	key TEXT NOT NULL,
	since INTEGER NOT NULL,
	spec TEXT NOT NULL,
	ready INTEGER NOT NULL DEFAULT 0,
	cursor TEXT,
	attempts INTEGER NOT NULL DEFAULT 0,
	retry_at INTEGER,
	error TEXT,
	PRIMARY KEY (key, since)
) WITHOUT ROWID;
CREATE TABLE IF NOT EXISTS tally_zone (one INTEGER PRIMARY KEY CHECK (one = 1), zone TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS project_settings (
	one INTEGER PRIMARY KEY CHECK (one = 1),
	value TEXT NOT NULL,
	updated_at INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS surveys (
	id TEXT PRIMARY KEY,
	doc TEXT NOT NULL,
	created_at INTEGER NOT NULL,
	updated_at INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS early_access_features (
	id TEXT PRIMARY KEY,
	doc TEXT NOT NULL,
	created_at INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS web_experiments (
	id INTEGER PRIMARY KEY,
	doc TEXT NOT NULL,
	created_at INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS web_experiment_ids (
	one INTEGER PRIMARY KEY CHECK (one = 1),
	last INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS survey_archived_responses (
	survey_id TEXT NOT NULL,
	response_uuid TEXT NOT NULL,
	archived_at INTEGER NOT NULL,
	PRIMARY KEY (survey_id, response_uuid)
) WITHOUT ROWID;
CREATE TABLE IF NOT EXISTS hog_functions (
	id TEXT PRIMARY KEY,
	doc TEXT NOT NULL,
	updated_at INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS actions (
	id INTEGER PRIMARY KEY AUTOINCREMENT,
	name TEXT NOT NULL,
	description TEXT NOT NULL,
	steps TEXT NOT NULL,
	tags TEXT NOT NULL DEFAULT '[]',
	pinned_at INTEGER,
	deleted INTEGER NOT NULL DEFAULT 0,
	version INTEGER NOT NULL,
	created_at INTEGER NOT NULL,
	updated_at INTEGER NOT NULL,
	created_by TEXT NOT NULL
);
`;

interface ActionRow {
	id: number;
	name: string;
	description: string;
	steps: string;
	tags: string;
	pinned_at: number | null;
	deleted: number;
	version: number;
	created_at: number;
	updated_at: number;
	created_by: string;
	[column: string]: SqlStorageValue;
}

function actionOf(row: ActionRow): StoredAction {
	return {
		id: row.id,
		name: row.name,
		description: row.description,
		steps: JSON.parse(row.steps),
		tags: JSON.parse(row.tags),
		pinned_at: row.pinned_at,
		deleted: row.deleted === 1,
		version: row.version,
		created_at: row.created_at,
		updated_at: row.updated_at,
		created_by: row.created_by,
	};
}

interface TallyRow {
	key: string;
	spec: string;
	since: number;
	ready: number;
	cursor: string | null;
	attempts: number;
	retry_at: number | null;
	error: string | null;
	[column: string]: SqlStorageValue;
}

function tallyOf(row: TallyRow): StoredTally {
	return {
		key: row.key,
		spec: JSON.parse(row.spec) as TallySpec,
		since: row.since,
		ready: row.ready === 1,
	};
}

/**
 * Pages of seed an alarm reads at most, of every tally together: each folds
 * up to `SEED_PEOPLE` people, a call to each one's object, and an alarm, as
 * any request, has a thousand subrequests.
 */
const SEED_PAGES_PER_ALARM = 3;

/** How long a seed that failed waits, doubling with each failure, to an hour. */
function retryAfter(attempts: number): number {
	return Math.min(60 * 60_000, 60_000 * 2 ** Math.min(attempts, 6));
}

/** How often a tally is made again, by default: a day. */
export const TALLY_RENEW_MS = 24 * 60 * 60_000;

/**
 * How often a tally is made again, from a deployment's setting in hours: a
 * day unless set, or set to something that is not a number of hours; never
 * at 0.
 */
export function renewEveryOf(hours: string | number | undefined): number | null {
	if (hours === undefined || String(hours).trim() === "") return TALLY_RENEW_MS;
	const n = Number(hours);
	if (!Number.isFinite(n) || n < 0) return TALLY_RENEW_MS;
	return n === 0 ? null : n * 60 * 60_000;
}

/**
 * When each tally's next incarnation is due to be made: a renewal after its
 * newest, once that one is ready. None while one is still being seeded.
 */
function renewals(tallies: readonly StoredTally[], every: number): Map<string, number> {
	const newest = new Map<string, StoredTally>();
	for (const tally of tallies) {
		const known = newest.get(tally.key);
		if (!known || tally.since > known.since) newest.set(tally.key, tally);
	}
	const due = new Map<string, number>();
	for (const [key, tally] of newest) if (tally.ready) due.set(key, tally.since + every);
	return due;
}

interface FlagRow {
	id: number;
	key: string;
	name: string;
	filters: string;
	active: number;
	deleted: number;
	version: number;
	evaluation_runtime: string;
	evaluation_contexts: string;
	created_at: number;
	updated_at: number;
	created_by: string;
	[column: string]: SqlStorageValue;
}

function flagOf(row: FlagRow): StoredFlag {
	return {
		id: row.id,
		key: row.key,
		name: row.name,
		filters: JSON.parse(row.filters) as Config,
		active: row.active === 1,
		deleted: row.deleted === 1,
		version: row.version,
		evaluation_runtime: row.evaluation_runtime as StoredFlag["evaluation_runtime"],
		evaluation_contexts: JSON.parse(row.evaluation_contexts) as string[],
		created_at: row.created_at,
		updated_at: row.updated_at,
		created_by: row.created_by,
	};
}

interface CohortRow {
	id: number;
	name: string;
	description: string;
	is_static: number;
	filters: string | null;
	count: number | null;
	deleted: number;
	version: number;
	created_at: number;
	updated_at: number;
	created_by: string;
	[column: string]: SqlStorageValue;
}

function cohortOf(row: CohortRow): StoredCohort {
	return {
		id: row.id,
		name: row.name,
		description: row.description,
		is_static: row.is_static === 1,
		filters: row.filters === null ? null : (JSON.parse(row.filters) as CohortFilters),
		count: row.count,
		deleted: row.deleted === 1,
		version: row.version,
		created_at: row.created_at,
		updated_at: row.updated_at,
		created_by: row.created_by,
	};
}

const DEFAULTS = {
	name: "",
	active: true,
	evaluation_runtime: "all",
	evaluation_contexts: [],
} as const;

/**
 * How many people one call may add to a static cohort, or take out: each
 * costs its person object a call or more, and a Worker's calls are counted.
 */
export const MEMBERS_PER_CALL = 100;

export class FlagsDO<Env = Cloudflare.Env> extends DurableObject<Env> implements FlagStore {
	private ready = false;
	private held: SqlStorage | null = null;

	/** The project's IANA time zone, whose days tallies count in. UTC unless a deployment says. */
	protected zone(): string {
		return "UTC";
	}

	/** What seeding tallies reads and writes; null where the deployment has no events table to read. */
	protected seeding(): Seeding | null {
		return null;
	}

	/**
	 * How often a tally is made again, to count what its incarnation missed;
	 * null never to. A day unless a deployment says.
	 */
	protected renewEvery(): number | null {
		return TALLY_RENEW_MS;
	}

	/**
	 * Brings the tallies in step with the flags and cohorts: each one a flag
	 * now needs is kept, a new one from a little after now, when every copy of
	 * the definitions ingest reads will have it; one no longer needed goes,
	 * every incarnation of it. Whether anything changed.
	 */
	private syncTallies(sql: SqlStorage, now: number): boolean {
		let zone = UTC;
		try {
			zone = Zone.of(this.zone());
		} catch {
			// An unknown zone is the API's to report; tallies count UTC's days meanwhile.
		}
		const answered = this.answeringZone(sql);
		const plan = planTallies({
			flags: this.live(sql),
			cohorts: this.evaluatedCohorts(sql),
			zone,
			answering: answered === null ? null : Zone.of(answered),
			tallies: this.tallyRows(sql).map(tallyOf),
			now,
		});
		const needed = plan.keep;
		const kept = new Set(
			sql
				.exec<{ key: string }>("SELECT DISTINCT key FROM tally_incarnations")
				.toArray()
				.map((row) => row.key),
		);
		let changed = false;
		for (const [key, spec] of needed) {
			if (kept.has(key)) continue;
			this.incarnate(sql, key, JSON.stringify(spec), now);
			changed = true;
		}
		for (const key of kept) {
			if (needed.has(key)) continue;
			sql.exec("DELETE FROM tally_incarnations WHERE key = ?", key);
			changed = true;
		}
		if (plan.answering !== answered) {
			sql.exec(
				`INSERT INTO tally_zone (one, zone) VALUES (1, ?)
				 ON CONFLICT (one) DO UPDATE SET zone = excluded.zone`,
				plan.answering,
			);
			changed = true;
		}
		return changed;
	}

	/** The zone flags answer behavioural conditions in, as kept; null before any was. */
	private answeringZone(sql: SqlStorage): string | null {
		return (
			sql.exec<{ zone: string }>("SELECT zone FROM tally_zone WHERE one = 1").toArray()[0]?.zone ??
			null
		);
	}

	/** A new incarnation of a tally, counting live from a little after now. */
	private incarnate(sql: SqlStorage, key: string, spec: string, now: number): void {
		sql.exec(
			"INSERT OR IGNORE INTO tally_incarnations (key, since, spec) VALUES (?, ?, ?)",
			key,
			now + TALLY_PROPAGATION_MS,
			spec,
		);
	}

	private tallyRows(sql: SqlStorage): TallyRow[] {
		return sql
			.exec<TallyRow>("SELECT * FROM tally_incarnations ORDER BY key, since DESC")
			.toArray();
	}

	/** Each tally whose renewal is due made again. Whether any was. */
	private renew(sql: SqlStorage, now: number): boolean {
		const every = this.renewEvery();
		if (every === null) return false;
		const rows = this.tallyRows(sql);
		let made = false;
		for (const [key, due] of renewals(rows.map(tallyOf), every)) {
			if (due > now) continue;
			const row = rows.find((r) => r.key === key) as TallyRow;
			this.incarnate(sql, key, row.spec, now);
			made = true;
		}
		return made;
	}

	/**
	 * An alarm for what is due next, unless one is set sooner: an incarnation
	 * to seed once its events have landed, or a tally to make again.
	 */
	private async seedLater(sql: SqlStorage, at?: number): Promise<void> {
		let due = at ?? null;
		if (due === null) {
			const rows = this.tallyRows(sql);
			const times = rows
				.filter((row) => row.ready === 0)
				.map((row) => Math.max(row.since + TALLY_SETTLE_MS, row.retry_at ?? 0));
			const every = this.renewEvery();
			if (every !== null) times.push(...renewals(rows.map(tallyOf), every).values());
			if (times.length > 0) due = Math.min(...times);
		}
		// A flag's widening may have started a watch: its first check is the alarm's too.
		const guarded = this.guardrailNext(sql);
		if (guarded !== null) due = due === null ? guarded : Math.min(due, guarded);
		if (due === null) return;
		const set = await this.ctx.storage.getAlarm();
		if (set === null || set > due) await this.ctx.storage.setAlarm(due);
	}

	/**
	 * Seeds what is due: each incarnation not ready whose events have all
	 * landed, a few pages an alarm, then the alarm again for what is left. A
	 * ready one replaces those before it; and a tally due to be made again is.
	 * First, saved experiments' points due start (`experimentAlarm`).
	 */
	override async alarm(): Promise<void> {
		await this.archiveActivity();
		await this.experimentAlarm();
		await this.guardrailAlarm();
		const seeding = this.seeding();
		if (!seeding) return;
		const sql = this.sql();
		if (this.renew(sql, Date.now())) this.bump(sql);
		let pages = SEED_PAGES_PER_ALARM;
		for (const row of sql
			.exec<TallyRow>("SELECT * FROM tally_incarnations WHERE ready = 0 ORDER BY since")
			.toArray()) {
			const now = Date.now();
			if (row.since + TALLY_SETTLE_MS > now || (row.retry_at ?? 0) > now) continue;
			let after = row.cursor;
			while (pages > 0) {
				pages--;
				try {
					const page = await seedPage(tallyOf(row), after, seeding);
					after = page.after;
				} catch (error) {
					// The page folds the same when run again, from where it began.
					sql.exec(
						`UPDATE tally_incarnations SET attempts = attempts + 1, retry_at = ?, error = ?
						 WHERE key = ? AND since = ?`,
						Date.now() + retryAfter(row.attempts),
						error instanceof Error ? error.message.slice(0, 500) : "seed failed",
						row.key,
						row.since,
					);
					break;
				}
				// A write while this page was read may have dropped the tally, or made it again.
				if (after === null) {
					const marked = sql.exec(
						`UPDATE tally_incarnations
						 SET ready = 1, cursor = NULL, attempts = 0, retry_at = NULL, error = NULL
						 WHERE key = ? AND since = ?`,
						row.key,
						row.since,
					).rowsWritten;
					// Ready, it answers in place of those before it; and, the last a new zone
					// needed, flags answer in that zone from now.
					if (marked > 0) {
						sql.exec(
							"DELETE FROM tally_incarnations WHERE key = ? AND since < ?",
							row.key,
							row.since,
						);
						this.syncTallies(sql, Date.now());
					}
					this.bump(sql);
					break;
				}
				sql.exec(
					`UPDATE tally_incarnations SET cursor = ?, attempts = 0, retry_at = NULL, error = NULL
					 WHERE key = ? AND since = ?`,
					after,
					row.key,
					row.since,
				);
			}
			if (pages === 0) break;
		}
		await this.seedLater(sql, pages === 0 ? Date.now() + 1000 : undefined);
	}

	/** The object's SQL, held to Cloudflare's limits where its env sets `SQL_LIMITS_STRICT`. */
	private sql(): SqlStorage {
		const sql = (this.held ??= objectSql(this.ctx.storage.sql, this.env));
		if (!this.ready) {
			sql.exec(SCHEMA);
			sql.exec(ACTIVITY_SCHEMA);
			ensureChangeRequests(sql);
			this.ready = true;
		}
		return sql;
	}

	/** A flag as the record keeps it: as stored, with whether agents may change it. */
	private flagSnapshot(sql: SqlStorage, flag: StoredFlag | null): Record<string, unknown> | null {
		if (!flag) return null;
		const access = activityCall(sql, {
			op: "access",
			scope: "FeatureFlag",
			item_id: String(flag.id),
		});
		return {
			...structuredClone(flag),
			agent_access: access.access,
			agent_owned: access.owner === "limited",
		};
	}

	/** Keeps a flag's change in the record, in the same synchronous stretch as the change itself. */
	private recordFlag(
		sql: SqlStorage,
		write: FlagWriteOptions | undefined,
		verb: ActivityDraft["activity"],
		before: Record<string, unknown> | null,
		after: StoredFlag | null,
		now: number,
	): void {
		const note = write?.note;
		if (!note) return;
		const flag = (after ?? before) as { id: number; key: string };
		const entry = recordActivity(
			sql,
			{
				at: now,
				scope: "FeatureFlag",
				item_id: String(flag.id),
				item_key: flag.key,
				activity: note.activity ?? verb,
				note,
				before,
				after: this.flagSnapshot(sql, after),
				before_version: (before?.version as number | undefined) ?? null,
				after_version: after?.version ?? null,
				experiment_id: note.experimentId ?? null,
			},
			this.activityBudget(),
			this.activityArchive() !== null,
		);
		this.archiveSoon(sql);
		new GuardrailDesk(this.guardrailRows(sql)).note(entry, this.guardrailSettings());
	}

	private guardrailTables: GuardrailRows | null = null;

	/** The guardrails' watches and each object's own, in this object's SQLite. */
	private guardrailRows(sql: SqlStorage): GuardrailRows {
		this.guardrailTables ??= sqlGuardrailRows(sql);
		return this.guardrailTables;
	}

	/** The project's guardrails, from its settings. */
	private guardrailSettings(): GuardrailSettings {
		return guardsOf(this.settingsNow());
	}

	/** When the next guardrail check is due, where checks can run. */
	private guardrailNext(sql: SqlStorage): number | null {
		if (!this.experimentPoints()) return null;
		return new GuardrailDesk(this.guardrailRows(sql)).next();
	}

	/**
	 * The guardrails on widenings (`guardrails.ts`): a check's plan and its
	 * record, which puts a breaching change back through this object's own
	 * writes; each object's own; and its watch. The alarm is set for the next
	 * check after each.
	 */
	async guardrails<C extends GuardrailCall>(call: C): Promise<GuardrailAnswer<C>> {
		const sql = this.sql();
		const answer = await guardrailCall(
			this,
			this.guardrailRows(sql),
			this.guardrailSettings(),
			this.zone(),
			call,
			exceptionAutocaptureOf(this.settingsNow()),
		);
		await this.armPoints(sql);
		return answer;
	}

	/**
	 * Each guardrail check due started as a Workflow instance of the
	 * deployment's `EXPERIMENT_POINTS`, the points' own: one per watch and
	 * check, whatever starts it again. Without the Workflow, no check runs.
	 */
	private async guardrailAlarm(): Promise<void> {
		const hook = this.experimentPoints();
		if (!hook) return;
		const sql = this.sql();
		const now = Date.now();
		const settings = this.guardrailSettings();
		const desk = new GuardrailDesk(this.guardrailRows(sql));
		// Running experiments launched before whole runs were watched: watched from now (§5.45).
		if (settings.enabled && settings.whole_run) {
			desk.adopt(
				this.experimentState(sql)
					.experiments()
					.filter(
						(one) =>
							!one.deleted && !one.external && one.start_date !== null && one.end_date === null,
					),
				now,
				settings,
			);
		}
		const due = desk.due(now, settings);
		for (const run of due) {
			try {
				await hook.workflow.create({
					id: run.instance,
					params: {
						project: hook.project,
						experimentId: run.scope === "Experiment" ? Number(run.item_id) : 0,
						day: "",
						as_of: now,
						guardrail: { scope: run.scope, item_id: run.item_id, check: run.check },
					},
				});
			} catch (error) {
				const message = error instanceof Error ? error.message : String(error);
				// Started already, by an alarm that ran before: nothing to do.
				if (/already exists/i.test(message)) continue;
				// The watch was moved on: the check is started again at its next.
				console.error("guardrail check not started", run.scope, run.item_id, message);
			}
		}
		await this.armPoints(sql);
	}

	private bump(sql: SqlStorage): void {
		sql.exec("UPDATE revision SET value = value + 1 WHERE one = 1");
	}

	private live(sql: SqlStorage): StoredFlag[] {
		return sql
			.exec<FlagRow>("SELECT * FROM flags WHERE deleted = 0 ORDER BY key")
			.toArray()
			.map(flagOf);
	}

	private liveCohorts(sql: SqlStorage): StoredCohort[] {
		return sql
			.exec<CohortRow>("SELECT * FROM cohorts WHERE deleted = 0 ORDER BY id")
			.toArray()
			.map(cohortOf);
	}

	private liveActions(sql: SqlStorage): StoredAction[] {
		return sql
			.exec<ActionRow>("SELECT * FROM actions WHERE deleted = 0 ORDER BY id")
			.toArray()
			.map(actionOf);
	}

	/** The cohorts as evaluation reads them: each action they name filled in. */
	private evaluatedCohorts(sql: SqlStorage): StoredCohort[] {
		return evaluated(this.liveCohorts(sql), namedActions(this.liveActions(sql)));
	}

	private groupTypes(sql: SqlStorage): Record<string, string> {
		const types: Record<string, string> = {};
		for (const row of sql.exec<{ group_type_index: number; group_type: string }>(
			"SELECT group_type_index, group_type FROM group_types ORDER BY group_type_index",
		)) {
			types[String(row.group_type_index)] = row.group_type;
		}
		return types;
	}

	async list(): Promise<Listed> {
		const sql = this.sql();
		// In step already, unless the zone or what tallies can answer changed since the last write.
		if (this.syncTallies(sql, Date.now())) {
			this.bump(sql);
			await this.seedLater(sql);
		}
		const revision = sql.exec<{ value: number }>("SELECT value FROM revision").one().value;
		const cohorts = this.liveCohorts(sql);
		const surveys = this.liveSurveys(sql);
		const named = new Set([
			...cohorts.flatMap(actionReferences),
			...surveys.flatMap((survey) => survey.actions),
		]);
		return {
			flags: this.live(sql),
			cohorts,
			actions: this.liveActions(sql).filter((action) => named.has(action.id)),
			groupTypes: this.groupTypes(sql),
			tallies: this.tallyRows(sql).map(tallyOf),
			tallyZone: this.answeringZone(sql) ?? this.zone(),
			surveys,
			settings: this.settingsNow(),
			features: this.liveFeatures(sql),
			webExperiments: this.liveWebExperiments(sql),
			hogFunctions: this.hogFunctionDocs(sql).filter((fn) => fn.enabled && !fn.deleted),
			evaluations: listedEvaluations(evaluationTables(sql)),
			cookielessExperiments: cookielessTreatments(
				this.experimentState(sql).experiments(),
				this.live(sql),
			),
			endedCuts: endedCuts(this.experimentState(sql).experiments(), this.live(sql)),
			bandits: banditSchedules(
				this.experimentState(sql).experiments(),
				this.live(sql),
				strictCountriesOf(this.settingsNow()),
			),
			...heldOut(
				this.settingsNow(),
				this.experimentState(sql).experiments(),
				this.live(sql),
				Date.now(),
			),
			revision,
		};
	}

	async listGroupTypes(): Promise<Record<string, string>> {
		return this.groupTypes(this.sql());
	}

	private slotCheckRows: ((asked: SlotChecksOp) => SlotChecksAnswer) | null = null;

	/** A slot variant's checks, in this object's SQLite (API.md §5.52). */
	async slotChecks(asked: SlotChecksOp): Promise<SlotChecksAnswer> {
		this.slotCheckRows ??= sqlSlotChecks(this.sql());
		return this.slotCheckRows(asked);
	}

	private slotRequestRows: ((op: SlotRequestsOp) => SlotRequestsAnswer) | null = null;

	/** The props editor's requests to the developer's agent, in this object's SQLite (API.md §5.67). */
	async slotRequests(op: SlotRequestsOp): Promise<SlotRequestsAnswer> {
		this.slotRequestRows ??= sqlSlotRequests(this.sql());
		return this.slotRequestRows(op);
	}

	private pageRows: ((op: PagesOp) => PagesAnswer) | null = null;

	/** Landing pages made without a merge, and their versions, in this object's SQLite (API.md §5.68). */
	async pages(op: PagesOp): Promise<PagesAnswer> {
		this.pageRows ??= sqlPages(this.sql());
		return this.pageRows(op);
	}

	private evidenceRows: ((op: EvidenceOp) => EvidenceAnswer) | null = null;

	/** An opportunity's evidence items, in this object's SQLite (API.md §5.56). */
	async evidence(op: EvidenceOp): Promise<EvidenceAnswer> {
		this.evidenceRows ??= sqlEvidence(this.sql());
		return this.evidenceRows(op);
	}

	private digestRows: ((op: DigestOp) => DigestAnswer) | null = null;

	/** The project's findings digests, in this object's SQLite (API.md §5.58). */
	async digests(op: DigestOp): Promise<DigestAnswer> {
		this.digestRows ??= sqlDigests(this.sql());
		return this.digestRows(op);
	}

	private triageRows: ((op: TriageOp) => TriageAnswer) | null = null;

	/** Slot variants' rankings and predictions, in this object's SQLite (API.md §5.57). */
	async variantTriage(op: TriageOp): Promise<TriageAnswer> {
		this.triageRows ??= sqlVariantTriage(this.sql());
		return this.triageRows(op);
	}

	async projectSettings(): Promise<Record<string, unknown>> {
		return this.settingsNow();
	}

	private settingsNow(): Record<string, unknown> {
		const row = this.sql()
			.exec<{ value: string }>("SELECT value FROM project_settings")
			.toArray()[0];
		return row ? (JSON.parse(row.value) as Record<string, unknown>) : {};
	}

	async changeProjectSettings(
		change: Readonly<Record<string, unknown>>,
		now: number,
	): Promise<SettingsWritten> {
		const settings = { ...this.settingsNow(), ...change };
		const tooLarge = settingsTooLarge(settings, now);
		if (tooLarge) return { refused: tooLarge };
		this.sql().exec(
			"INSERT INTO project_settings (one, value, updated_at) VALUES (1, ?, ?) ON CONFLICT (one) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at",
			JSON.stringify(settings),
			now,
		);
		return { settings };
	}

	private siteHostRows: SiteHostRows | null = null;

	/** The hosts the site's own server served a page on, in this object's SQLite (API.md §5.16). */
	private siteHosts(): SiteHostRows {
		this.siteHostRows ??= sqlSiteHosts(this.sql());
		return this.siteHostRows;
	}

	async seeSiteHosts(hosts: readonly string[], now: number): Promise<number> {
		const rows = this.siteHosts();
		return this.ctx.storage.transactionSync(() => rows.see(hosts, now));
	}

	async siteHostsSeen(): Promise<SeenSiteHost[]> {
		return this.siteHosts().seen();
	}

	async recordIngestionWarnings(
		warnings: readonly IngestionWarning[],
		now: number,
	): Promise<number> {
		const sql = this.sql();
		return this.ctx.storage.transactionSync(() => recordWarnings(sql, warnings, now));
	}

	async ingestionWarnings(q: string | null, now: number): Promise<IngestionWarningSummary[]> {
		return listWarnings(this.sql(), q, now);
	}

	async seeGroupTypes(names: readonly string[], now: number): Promise<Record<string, string>> {
		const sql = this.sql();
		const types = this.groupTypes(sql);
		const known = new Set(Object.values(types));
		let added = false;
		for (const name of groupTypeNames(names)) {
			if (known.has(name)) continue;
			const index = freeIndex(types);
			if (index === null) break;
			sql.exec(
				"INSERT INTO group_types (group_type_index, group_type, created_at) VALUES (?, ?, ?)",
				index,
				name,
				now,
			);
			types[String(index)] = name;
			known.add(name);
			added = true;
		}
		if (added) this.bump(sql);
		return types;
	}

	async setGroupTypes(
		next: Readonly<Record<string, string>>,
		now: number,
	): Promise<{ groupTypes: Record<string, string> } | { refused: Refusal }> {
		const sql = this.sql();
		const current = this.groupTypes(sql);
		const refused = checkGroupTypes(next, current, this.live(sql));
		if (refused) return { refused };
		const same =
			Object.keys(next).length === Object.keys(current).length &&
			Object.entries(next).every(([index, name]) => current[index] === name);
		if (!same) {
			const created = new Map(
				sql
					.exec<{ group_type: string; created_at: number }>(
						"SELECT group_type, created_at FROM group_types",
					)
					.toArray()
					.map((row) => [row.group_type, row.created_at]),
			);
			sql.exec("DELETE FROM group_types");
			for (const [index, name] of Object.entries(next)) {
				sql.exec(
					"INSERT INTO group_types (group_type_index, group_type, created_at) VALUES (?, ?, ?)",
					Number(index),
					name,
					created.get(name) ?? now,
				);
			}
			this.bump(sql);
		}
		return { groupTypes: this.groupTypes(sql) };
	}

	async get(key: string): Promise<StoredFlag | null> {
		return this.live(this.sql()).find((flag) => flag.key === key) ?? null;
	}

	async create(
		key: string,
		fields: FlagFields,
		by: string,
		now: number,
		write?: FlagWriteOptions,
	): Promise<Written> {
		const sql = this.sql();
		const flags = this.live(sql);
		if (flags.some((flag) => flag.key === key)) return { refused: takenRefusal(key) };
		const { agent_access, ...flagFields } = fields;
		const prepared = prepare(key, flagFields, null, flags, this.evaluatedCohorts(sql));
		if ("refused" in prepared) return prepared;
		const f = { ...DEFAULTS, ...prepared.fields };
		sql.exec(
			`INSERT INTO flags (key, name, filters, active, version, evaluation_runtime,
			 evaluation_contexts, created_at, updated_at, created_by)
			 VALUES (?, ?, ?, ?, 1, ?, ?, ?, ?, ?)`,
			key,
			f.name,
			JSON.stringify(f.filters),
			f.active ? 1 : 0,
			f.evaluation_runtime,
			JSON.stringify(f.evaluation_contexts),
			now,
			now,
			by,
		);
		const made = this.live(sql).find((flag) => flag.key === key) as StoredFlag;
		if (agent_access !== undefined) {
			activityCall(sql, {
				op: "set_access",
				scope: "FeatureFlag",
				item_id: String(made.id),
				access: agent_access,
			});
		}
		this.recordFlag(sql, write, "created", null, made, now);
		this.bump(sql);
		this.syncTallies(sql, now);
		await this.seedLater(sql);
		return { flag: (await this.get(key)) as StoredFlag };
	}

	async update(
		key: string,
		fields: FlagFields,
		now: number,
		write?: FlagWriteOptions,
	): Promise<Written | null> {
		const sql = this.sql();
		const flags = this.live(sql);
		const current = flags.find((flag) => flag.key === key);
		if (!current) return null;
		if (write?.ifVersion !== undefined && current.version !== write.ifVersion) {
			return { refused: versionRefusal(key, current.version, write.ifVersion) };
		}
		const moved =
			write?.ifExperiment &&
			experimentMovedRefusal(
				current,
				write.ifExperiment,
				this.experimentState(sql).experiment(write.ifExperiment.id),
			);
		if (moved) return { refused: moved };
		const { agent_access, ...flagFields } = fields;
		const gated = featureFlagRefusal(current, this.liveFeatures(sql), {
			filters: flagFields.filters,
		});
		if (gated) return { refused: gated };
		const prepared = prepare(
			key,
			flagFields,
			current,
			flags,
			this.evaluatedCohorts(sql),
			undefined,
			write?.restores,
		);
		if ("refused" in prepared) return prepared;
		const running = webExperimentFlagRefusal(current, this.experimentReaders(sql), {
			filters: prepared.fields.filters,
		});
		if (running) return { refused: running };
		const f = { ...current, ...prepared.fields };
		if (write?.dry) return { flag: f };
		sql.exec(
			`UPDATE flags SET name = ?, filters = ?, active = ?, evaluation_runtime = ?,
			 evaluation_contexts = ?, version = version + 1, updated_at = ?
			 WHERE id = ?`,
			f.name,
			JSON.stringify(f.filters),
			f.active ? 1 : 0,
			f.evaluation_runtime,
			JSON.stringify(f.evaluation_contexts),
			now,
			current.id,
		);
		const before = this.flagSnapshot(sql, current);
		if (agent_access !== undefined) {
			activityCall(sql, {
				op: "set_access",
				scope: "FeatureFlag",
				item_id: String(current.id),
				access: agent_access,
			});
		}
		const changed = this.live(sql).find((flag) => flag.id === current.id) as StoredFlag;
		this.recordFlag(sql, write, "updated", before, changed, now);
		this.bump(sql);
		this.syncTallies(sql, now);
		await this.seedLater(sql);
		return { flag: (await this.get(key)) as StoredFlag };
	}

	async delete(key: string, now: number, write?: FlagWriteOptions): Promise<Deleted> {
		const sql = this.sql();
		const flags = this.live(sql);
		const current = flags.find((flag) => flag.key === key);
		if (!current) return null;
		if (write?.ifVersion !== undefined && current.version !== write.ifVersion) {
			return { refused: versionRefusal(key, current.version, write.ifVersion) };
		}
		const gated =
			featureFlagRefusal(current, this.liveFeatures(sql), { deleting: true }) ??
			webExperimentFlagRefusal(current, this.experimentReaders(sql), { deleting: true }) ??
			replayGateRefusal(current, this.settingsNow());
		if (gated) return { refused: gated };
		const dependents = dependentsOf(key, flags);
		if (dependents.length > 0) return { refused: dependentsRefusal(key, dependents) };
		sql.exec("UPDATE flags SET deleted = 1, updated_at = ? WHERE id = ?", now, current.id);
		this.recordFlag(
			sql,
			write,
			"deleted",
			this.flagSnapshot(sql, current),
			{
				...current,
				deleted: true,
				updated_at: now,
			},
			now,
		);
		this.bump(sql);
		this.syncTallies(sql, now);
		await this.seedLater(sql);
		return { deleted: true };
	}

	async activity<C extends ActivityCall>(call: C): Promise<ActivityAnswer<C>> {
		const sql = this.sql();
		const answer = activityCall(sql, call);
		// An entry, or a page, past what the object keeps: read on into the archive.
		const archive = this.activityArchive();
		return archive ? await withArchive(sql, archive, call, answer) : answer;
	}

	/** A share link's change (API.md §5.47), the library object's, kept in the record after it. */
	async recordActivity(draft: ActivityDraft): Promise<ActivityEntry> {
		const sql = this.sql();
		const entry = recordActivity(
			sql,
			draft,
			this.activityBudget(),
			this.activityArchive() !== null,
		);
		this.archiveSoon(sql);
		return entry;
	}

	/** Change requests (`changerequests.ts`), each kept in the record with what came of it. */
	async requests<C extends RequestCall>(call: C): Promise<RequestAnswer<C>> {
		const sql = this.sql();
		const answer = requestCall(sql, call, {
			budget: this.activityBudget(),
			archiving: this.activityArchive() !== null,
		});
		this.archiveSoon(sql);
		return answer;
	}

	/**
	 * Where the record's oldest entries move past its budget
	 * (`activityarchive.ts`): null, where a deployment gives none, drops them.
	 */
	protected activityArchive(): ActivityArchive | null {
		return null;
	}

	/** The record's budget in bytes: a tenth of the object's 10 GB, unless a deployment says. */
	protected activityBudget(): number {
		return ACTIVITY_BUDGET_BYTES;
	}

	private archiveScheduled = false;

	/**
	 * Past its budget, the record's oldest move to the archive on an alarm a
	 * second from now. Not awaited: setting an alarm is a storage write, kept
	 * in order with the change's own.
	 */
	private archiveSoon(sql: SqlStorage): void {
		if (this.archiveScheduled || !this.activityArchive()) return;
		if (!archiveDue(sql, this.activityBudget())) return;
		this.archiveScheduled = true;
		void this.ctx.storage.setAlarm(Date.now() + 1000);
	}

	/** The record's oldest moved to the archive while it is past its budget; then the next alarm if it still is. */
	private async archiveActivity(): Promise<void> {
		this.archiveScheduled = false;
		const archive = this.activityArchive();
		if (!archive) return;
		const sql = this.sql();
		if (!archiveDue(sql, this.activityBudget())) return;
		try {
			await archiveOldest(sql, archive, this.activityBudget());
		} catch {
			// A chunk not written drops nothing: the entries stay, and the next alarm tries again.
		}
		if (archiveDue(sql, this.activityBudget())) {
			this.archiveScheduled = true;
			await this.ctx.storage.setAlarm(Date.now() + 60_000);
		}
	}

	async getCohort(id: number): Promise<StoredCohort | null> {
		return this.cohortNow(this.sql(), id);
	}

	/** A cohort as kept now, read in the same synchronous stretch as a write to it. */
	private cohortNow(sql: SqlStorage, id: number): StoredCohort | null {
		const row = sql
			.exec<CohortRow>("SELECT * FROM cohorts WHERE id = ? AND deleted = 0", id)
			.toArray()[0];
		return row ? cohortOf(row) : null;
	}

	/** A live flag by id, read in the same synchronous stretch as a write to it. */
	private liveFlag(sql: SqlStorage, id: number): StoredFlag | null {
		return this.live(sql).find((flag) => flag.id === id) ?? null;
	}

	/** Keeps a cohort's change in the record, in the same synchronous stretch as the change itself. */
	private recordCohort(
		sql: SqlStorage,
		write: FlagWriteOptions | undefined,
		verb: ActivityDraft["activity"],
		before: StoredCohort | null,
		after: StoredCohort | null,
		now: number,
		exposure: Exposure = "none",
	): void {
		const note = write?.note;
		if (!note) return;
		const cohort = (after ?? before) as StoredCohort;
		recordActivity(
			sql,
			cohortDraft(note, verb, before, after, cohort, now, exposure),
			this.activityBudget(),
			this.activityArchive() !== null,
		);
		this.archiveSoon(sql);
	}

	async createCohort(
		fields: CohortFields,
		by: string,
		now: number,
		write?: FlagWriteOptions,
	): Promise<CohortWritten> {
		const sql = this.sql();
		const actions = namedActions(this.liveActions(sql));
		const prepared = prepareCohort(fields, null, this.liveCohorts(sql), [], actions);
		if ("refused" in prepared) return prepared;
		const f = prepared.fields;
		const isStatic = f.is_static ?? false;
		const id = sql
			.exec<{ id: number }>(
				`INSERT INTO cohorts (name, description, is_static, filters, count, version,
				 created_at, updated_at, created_by)
				 VALUES (?, ?, ?, ?, ?, 1, ?, ?, ?) RETURNING id`,
				f.name ?? "",
				f.description ?? "",
				isStatic ? 1 : 0,
				f.filters ? JSON.stringify(f.filters) : null,
				isStatic ? 0 : null,
				now,
				now,
				by,
			)
			.one().id;
		const made = this.cohortNow(sql, id) as StoredCohort;
		this.recordCohort(sql, write, "created", null, made, now);
		this.bump(sql);
		return { cohort: made };
	}

	async updateCohort(
		id: number,
		fields: CohortFields,
		now: number,
		write?: FlagWriteOptions,
	): Promise<CohortWritten | null> {
		const sql = this.sql();
		const actions = namedActions(this.liveActions(sql));
		const cohorts = this.liveCohorts(sql);
		const current = cohorts.find((cohort) => cohort.id === id);
		if (!current) return null;
		if (write?.ifVersion !== undefined && current.version !== write.ifVersion) {
			return { refused: cohortVersionRefusal(id, current.version, write.ifVersion) };
		}
		const prepared = prepareCohort(
			fields,
			current,
			evaluated(cohorts, actions),
			this.live(sql),
			actions,
		);
		if ("refused" in prepared) return prepared;
		const f = { ...current, ...prepared.fields };
		sql.exec(
			`UPDATE cohorts SET name = ?, description = ?, filters = ?, version = version + 1,
			 updated_at = ? WHERE id = ?`,
			f.name,
			f.description,
			f.filters ? JSON.stringify(f.filters) : null,
			now,
			id,
		);
		const changed = this.cohortNow(sql, id) as StoredCohort;
		this.recordCohort(
			sql,
			write,
			"updated",
			structuredClone(current),
			changed,
			now,
			definitionExposure(current, changed, this.live(sql), this.liveCohorts(sql)),
		);
		this.bump(sql);
		this.syncTallies(sql, now);
		await this.seedLater(sql);
		return { cohort: changed };
	}

	async deleteCohort(id: number, now: number, write?: FlagWriteOptions): Promise<Deleted> {
		const sql = this.sql();
		const cohorts = this.liveCohorts(sql);
		const current = cohorts.find((cohort) => cohort.id === id);
		if (!current) return null;
		if (write?.ifVersion !== undefined && current.version !== write.ifVersion) {
			return { refused: cohortVersionRefusal(id, current.version, write.ifVersion) };
		}
		const users = cohortUsers(id, this.live(sql), cohorts);
		if (users.length > 0) return { refused: cohortUsersRefusal(id, users) };
		sql.exec("UPDATE cohorts SET deleted = 1, updated_at = ? WHERE id = ?", now, id);
		this.recordCohort(
			sql,
			write,
			"deleted",
			structuredClone(current),
			{ ...structuredClone(current), deleted: true, updated_at: now },
			now,
		);
		// The people's own objects keep the id, which nothing can name again.
		sql.exec("DELETE FROM cohort_members WHERE cohort_id = ?", id);
		this.bump(sql);
		this.syncTallies(sql, now);
		await this.seedLater(sql);
		return { deleted: true };
	}

	async listActions(): Promise<StoredAction[]> {
		return this.sql()
			.exec<ActionRow>("SELECT * FROM actions WHERE deleted = 0 ORDER BY id")
			.toArray()
			.map(actionOf);
	}

	async getAction(id: number): Promise<StoredAction | null> {
		const row = this.sql()
			.exec<ActionRow>("SELECT * FROM actions WHERE id = ? AND deleted = 0", id)
			.toArray()[0];
		return row ? actionOf(row) : null;
	}

	async createAction(fields: ActionFields, by: string, now: number): Promise<ActionWritten> {
		const taken = nameTaken(fields.name, await this.listActions());
		if (taken) return { refused: taken };
		const id = this.sql()
			.exec<{ id: number }>(
				`INSERT INTO actions (name, description, steps, tags, pinned_at, version, created_at, updated_at, created_by)
				 VALUES (?, ?, ?, ?, ?, 1, ?, ?, ?) RETURNING id`,
				fields.name ?? "",
				fields.description ?? "",
				JSON.stringify(fields.steps ?? []),
				JSON.stringify(fields.tags ?? []),
				fields.pinned ? now : null,
				now,
				now,
				by,
			)
			.one().id;
		return { action: (await this.getAction(id)) as StoredAction };
	}

	async updateAction(id: number, fields: ActionFields, now: number): Promise<ActionWritten | null> {
		const sql = this.sql();
		const current = await this.getAction(id);
		if (!current) return null;
		const taken = nameTaken(fields.name, await this.listActions(), id);
		if (taken) return { refused: taken };
		const cohorts = this.liveCohorts(sql);
		const steps = fields.steps ?? current.steps;
		const refused = actionChangeRefusal(
			id,
			{ id, steps },
			cohorts,
			namedActions(this.liveActions(sql)),
			this.live(sql),
		);
		if (refused) return { refused };
		const { pinned, ...changed } = fields;
		const next = { ...current, ...changed, pinned_at: pinnedAt(current.pinned_at, pinned, now) };
		this.sql().exec(
			`UPDATE actions SET name = ?, description = ?, steps = ?, tags = ?, pinned_at = ?,
			   version = version + 1, updated_at = ?
			 WHERE id = ?`,
			next.name,
			next.description,
			JSON.stringify(next.steps),
			JSON.stringify(next.tags),
			next.pinned_at,
			now,
			id,
		);
		// A cohort naming it reads it anew: what flags evaluate, and the tallies they count.
		if (actionUsers(id, cohorts).length > 0) {
			this.bump(sql);
			this.syncTallies(sql, now);
			await this.seedLater(sql);
		}
		return { action: (await this.getAction(id)) as StoredAction };
	}

	async deleteAction(id: number, now: number): Promise<Deleted> {
		const sql = this.sql();
		if (!(await this.getAction(id))) return null;
		const users = actionUsers(id, this.liveCohorts(sql));
		if (users.length > 0) return { refused: actionUsersRefusal(id, users) };
		sql.exec("UPDATE actions SET deleted = 1, updated_at = ? WHERE id = ?", now, id);
		return { deleted: true };
	}

	async recordMembers(
		id: number,
		personIds: readonly string[],
		member: boolean,
		now: number,
		write?: FlagWriteOptions,
	): Promise<{ count: number } | null> {
		const sql = this.sql();
		const cohort = await this.getCohort(id);
		if (!cohort?.is_static) return null;
		for (const personId of personIds) {
			if (member) {
				sql.exec(
					"INSERT OR IGNORE INTO cohort_members (cohort_id, person_id, added_at) VALUES (?, ?, ?)",
					id,
					personId,
					now,
				);
			} else {
				sql.exec("DELETE FROM cohort_members WHERE cohort_id = ? AND person_id = ?", id, personId);
			}
		}
		const count = sql
			.exec<{ n: number }>("SELECT COUNT(*) AS n FROM cohort_members WHERE cohort_id = ?", id)
			.one().n;
		sql.exec("UPDATE cohorts SET count = ?, updated_at = ? WHERE id = ?", count, now, id);
		if (personIds.length > 0) {
			const change = member ? "members_added" : "members_removed";
			this.recordCohort(
				sql,
				write,
				change,
				cohort,
				membersAfter({ ...cohort, count, updated_at: now }, personIds, member),
				now,
				cohortExposure(cohortReaders(id, this.live(sql), this.liveCohorts(sql)), change),
			);
		}
		return { count };
	}

	async forgetMembers(personIds: readonly string[]): Promise<number> {
		const sql = this.sql();
		const cohorts = new Set<number>();
		let removed = 0;
		for (const part of inParts(personIds)) {
			const gone = sql.exec<{ cohort_id: number }>(
				`DELETE FROM cohort_members WHERE person_id IN (${part.map(() => "?").join(", ")})
				 RETURNING cohort_id`,
				...part,
			);
			for (const row of gone) {
				cohorts.add(row.cohort_id);
				removed++;
			}
		}
		for (const id of cohorts) {
			sql.exec(
				"UPDATE cohorts SET count = (SELECT COUNT(*) FROM cohort_members WHERE cohort_id = ?) WHERE id = ?",
				id,
				id,
			);
		}
		return removed;
	}

	async members(id: number, after: string | null, limit: number): Promise<string[] | null> {
		const sql = this.sql();
		if (!(await this.getCohort(id))?.is_static) return null;
		return sql
			.exec<{ person_id: string }>(
				`SELECT person_id FROM cohort_members WHERE cohort_id = ? AND person_id > ?
				 ORDER BY person_id LIMIT ?`,
				id,
				after ?? "",
				limit,
			)
			.toArray()
			.map((row) => row.person_id);
	}

	private liveSurveys(sql: SqlStorage): StoredSurvey[] {
		return sql
			.exec<{ doc: string }>("SELECT doc FROM surveys")
			.toArray()
			.map((row) => JSON.parse(row.doc) as StoredSurvey)
			.sort(newestFirst);
	}

	/** What planning a survey's write reads: the project's surveys, flags and actions now. */
	private surveyContext(
		sql: SqlStorage,
		current: StoredSurvey | null,
		by: string,
		now: number,
	): PlanContext {
		const flags = this.live(sql);
		const surveys = this.liveSurveys(sql);
		return {
			current,
			surveys,
			flags,
			owners: ownersOf(surveys, this.liveFeatures(sql), this.experimentReaders(sql)),
			actions: this.liveActions(sql),
			now,
			by,
			ids: {
				survey: uuidV7(now),
				question: () => crypto.randomUUID(),
				flagKey: surveyKeyFree(flags),
			},
		};
	}

	/**
	 * A planned survey write, done: its flags checked, then the flags and the
	 * survey written together, with no await between them, so all or none.
	 */
	private async writeSurvey(
		sql: SqlStorage,
		plan: SurveyPlan,
		by: string,
		now: number,
		write?: FlagWriteOptions,
	): Promise<SurveyWritten> {
		const prepared = prepareSurveyFlags(plan.flags, this.live(sql), this.evaluatedCohorts(sql));
		if ("refused" in prepared) return prepared;
		const tooLarge = surveyTooLarge(plan.survey, now);
		if (tooLarge) return { refused: tooLarge };
		const { survey } = plan;
		// Each flag's write kept in the record with it, linking the survey (`activity.ts`).
		const owned = ownedWrite(write, `survey/${survey.id}`);
		for (const ready of prepared.ready) {
			if (ready.op === "create") {
				const id = this.insertFlag(sql, ready.key, ready.fields, by, now);
				survey[ROLE_FIELDS[ready.role]] = id;
				this.recordFlag(sql, owned, "created", null, this.liveFlag(sql, id), now);
			} else if (ready.op === "update") {
				const before = this.flagSnapshot(sql, ready.current);
				this.rewriteFlag(sql, ready.current, ready.fields, now);
				const after = this.liveFlag(sql, ready.current.id);
				this.recordFlag(sql, owned, ownedVerb("update", before, after), before, after, now);
			} else {
				const before = this.flagSnapshot(sql, ready.current);
				sql.exec(
					"UPDATE flags SET deleted = 1, updated_at = ? WHERE id = ?",
					now,
					ready.current.id,
				);
				this.recordFlag(
					sql,
					owned,
					"deleted",
					before,
					{ ...ready.current, deleted: true, updated_at: now },
					now,
				);
			}
		}
		sql.exec(
			`INSERT INTO surveys (id, doc, created_at, updated_at) VALUES (?, ?, ?, ?)
			 ON CONFLICT (id) DO UPDATE SET doc = excluded.doc, updated_at = excluded.updated_at`,
			survey.id,
			JSON.stringify(survey),
			survey.created_at,
			now,
		);
		// posthog-js reads its surveys with the flags: their copies go with any change.
		this.bump(sql);
		if (prepared.ready.length > 0) {
			this.syncTallies(sql, now);
			await this.seedLater(sql);
		}
		return { survey };
	}

	/** A new flag's row, as `create` writes one: its id. */
	private insertFlag(
		sql: SqlStorage,
		key: string,
		fields: Prepared,
		by: string,
		now: number,
	): number {
		const f = { ...DEFAULTS, ...fields };
		return sql
			.exec<{ id: number }>(
				`INSERT INTO flags (key, name, filters, active, version, evaluation_runtime,
				 evaluation_contexts, created_at, updated_at, created_by)
				 VALUES (?, ?, ?, ?, 1, ?, ?, ?, ?, ?) RETURNING id`,
				key,
				f.name,
				JSON.stringify(f.filters ?? OFF),
				f.active ? 1 : 0,
				f.evaluation_runtime,
				JSON.stringify(f.evaluation_contexts),
				now,
				now,
				by,
			)
			.one().id;
	}

	/** A flag's row changed, as `update` changes one, its version with it. */
	private rewriteFlag(sql: SqlStorage, current: StoredFlag, fields: Prepared, now: number): void {
		const f = { ...current, ...fields };
		sql.exec(
			`UPDATE flags SET name = ?, filters = ?, active = ?, evaluation_runtime = ?,
			 evaluation_contexts = ?, version = version + 1, updated_at = ?
			 WHERE id = ?`,
			f.name,
			JSON.stringify(f.filters),
			f.active ? 1 : 0,
			f.evaluation_runtime,
			JSON.stringify(f.evaluation_contexts),
			now,
			current.id,
		);
	}

	private surveyAt(sql: SqlStorage, id: string): StoredSurvey | null {
		const row = sql.exec<{ doc: string }>("SELECT doc FROM surveys WHERE id = ?", id).toArray()[0];
		return row ? (JSON.parse(row.doc) as StoredSurvey) : null;
	}

	async listSurveys(): Promise<StoredSurvey[]> {
		return this.liveSurveys(this.sql());
	}

	async getSurvey(id: string): Promise<StoredSurvey | null> {
		return this.surveyAt(this.sql(), id);
	}

	async createSurvey(
		fields: SurveyFields,
		by: string,
		now: number,
		write?: FlagWriteOptions,
	): Promise<SurveyWritten> {
		const sql = this.sql();
		const planned = planSurvey(fields, this.surveyContext(sql, null, by, now));
		if ("refused" in planned) return planned;
		return this.writeSurvey(sql, planned.plan, by, now, write);
	}

	async updateSurvey(
		id: string,
		fields: SurveyFields,
		by: string,
		now: number,
		write?: FlagWriteOptions,
	): Promise<SurveyWritten | null> {
		const sql = this.sql();
		const current = this.surveyAt(sql, id);
		if (!current) return null;
		const planned = planSurvey(fields, this.surveyContext(sql, current, by, now));
		if ("refused" in planned) return planned;
		return this.writeSurvey(sql, planned.plan, by, now, write);
	}

	async surveyLifecycle(
		id: string,
		change: "launch" | "stop",
		now: number,
		write?: FlagWriteOptions,
	): Promise<SurveyWritten | null> {
		const sql = this.sql();
		const current = this.surveyAt(sql, id);
		if (!current) return null;
		const planned = planLifecycle(current, change, this.surveyContext(sql, current, "system", now));
		if ("refused" in planned) return planned;
		return this.writeSurvey(sql, planned.plan, current.created_by, now, write);
	}

	async deleteSurvey(id: string, now: number, write?: FlagWriteOptions): Promise<Deleted> {
		const sql = this.sql();
		const current = this.surveyAt(sql, id);
		if (!current) return null;
		const writes = surveyFlagIds(current).map((flag): FlagWrite => ({ op: "delete", id: flag }));
		const prepared = prepareSurveyFlags(writes, this.live(sql), this.evaluatedCohorts(sql));
		if ("refused" in prepared) return prepared;
		const owned = ownedWrite(write, `survey/${id}`);
		for (const ready of prepared.ready) {
			if (ready.op !== "delete") continue;
			const before = this.flagSnapshot(sql, ready.current);
			sql.exec("UPDATE flags SET deleted = 1, updated_at = ? WHERE id = ?", now, ready.current.id);
			this.recordFlag(
				sql,
				owned,
				"deleted",
				before,
				{ ...ready.current, deleted: true, updated_at: now },
				now,
			);
		}
		sql.exec("DELETE FROM surveys WHERE id = ?", id);
		sql.exec("DELETE FROM survey_archived_responses WHERE survey_id = ?", id);
		this.bump(sql);
		if (prepared.ready.length > 0) {
			this.syncTallies(sql, now);
			await this.seedLater(sql);
		}
		return { deleted: true };
	}

	async archiveSurveyResponse(
		id: string,
		uuid: string,
		archived: boolean,
		now: number,
	): Promise<boolean> {
		const sql = this.sql();
		if (!this.surveyAt(sql, id)) return false;
		if (archived) {
			sql.exec(
				"INSERT OR IGNORE INTO survey_archived_responses (survey_id, response_uuid, archived_at) VALUES (?, ?, ?)",
				id,
				uuid,
				now,
			);
		} else {
			sql.exec(
				"DELETE FROM survey_archived_responses WHERE survey_id = ? AND response_uuid = ?",
				id,
				uuid,
			);
		}
		return true;
	}

	async archivedSurveyResponses(id: string | null): Promise<string[] | null> {
		const sql = this.sql();
		if (id !== null && !this.surveyAt(sql, id)) return null;
		const rows =
			id === null
				? sql.exec<{ response_uuid: string }>(
						"SELECT response_uuid FROM survey_archived_responses ORDER BY archived_at, response_uuid",
					)
				: sql.exec<{ response_uuid: string }>(
						"SELECT response_uuid FROM survey_archived_responses WHERE survey_id = ? ORDER BY archived_at, response_uuid",
						id,
					);
		return rows.toArray().map((row) => row.response_uuid);
	}

	private liveFeatures(sql: SqlStorage): StoredFeature[] {
		return sql
			.exec<{ doc: string }>("SELECT doc FROM early_access_features")
			.toArray()
			.map((row) => JSON.parse(row.doc) as StoredFeature)
			.sort(madeFirst);
	}

	private featureAt(sql: SqlStorage, id: string): StoredFeature | null {
		const row = sql
			.exec<{ doc: string }>("SELECT doc FROM early_access_features WHERE id = ?", id)
			.toArray()[0];
		return row ? (JSON.parse(row.doc) as StoredFeature) : null;
	}

	/** A planned feature write, done: its flag's write checked, then both written together. */
	private async writeFeature(
		sql: SqlStorage,
		plan: FeaturePlan,
		by: string,
		now: number,
		write?: FlagWriteOptions,
	): Promise<FeatureWritten> {
		const writes = plan.flag ? [asSurveyWrite(plan.flag)] : [];
		const prepared = prepareSurveyFlags(writes, this.live(sql), this.evaluatedCohorts(sql));
		if ("refused" in prepared) return prepared;
		const tooLarge = featureTooLarge(plan.feature);
		if (tooLarge) return { refused: tooLarge };
		const { feature } = plan;
		// Its flag's write kept in the record with it, linking the feature (`activity.ts`).
		const owned = ownedWrite(write, `early_access_feature/${feature.id}`);
		for (const ready of prepared.ready) {
			if (ready.op === "create") {
				const id = this.insertFlag(sql, ready.key, ready.fields, by, now);
				feature.feature_flag_id = id;
				this.recordFlag(sql, owned, "created", null, this.liveFlag(sql, id), now);
			} else if (ready.op === "update") {
				const before = this.flagSnapshot(sql, ready.current);
				this.rewriteFlag(sql, ready.current, ready.fields, now);
				const after = this.liveFlag(sql, ready.current.id);
				this.recordFlag(sql, owned, ownedVerb("update", before, after), before, after, now);
			}
		}
		sql.exec(
			`INSERT INTO early_access_features (id, doc, created_at) VALUES (?, ?, ?)
			 ON CONFLICT (id) DO UPDATE SET doc = excluded.doc`,
			feature.id,
			JSON.stringify(feature),
			feature.created_at,
		);
		this.bump(sql);
		if (prepared.ready.length > 0) {
			this.syncTallies(sql, now);
			await this.seedLater(sql);
		}
		return { feature };
	}

	private featureContext(sql: SqlStorage, current: StoredFeature | null, by: string, now: number) {
		const features = this.liveFeatures(sql);
		return {
			current,
			features,
			flags: this.live(sql),
			owners: ownersOf(this.liveSurveys(sql), features, this.experimentReaders(sql)),
			now,
			by,
			id: uuidV7(now),
		};
	}

	async listFeatures(): Promise<StoredFeature[]> {
		return this.liveFeatures(this.sql());
	}

	async getFeature(id: string): Promise<StoredFeature | null> {
		return this.featureAt(this.sql(), id);
	}

	async createFeature(
		fields: FeatureFields,
		by: string,
		now: number,
		write?: FlagWriteOptions,
	): Promise<FeatureWritten> {
		const sql = this.sql();
		const planned = planFeature(fields, this.featureContext(sql, null, by, now));
		if ("refused" in planned) return planned;
		return this.writeFeature(sql, planned.plan, by, now, write);
	}

	async updateFeature(
		id: string,
		fields: FeatureFields,
		by: string,
		now: number,
		write?: FlagWriteOptions,
	): Promise<FeatureWritten | null> {
		const sql = this.sql();
		const current = this.featureAt(sql, id);
		if (!current) return null;
		const planned = planFeature(fields, this.featureContext(sql, current, by, now));
		if ("refused" in planned) return planned;
		return this.writeFeature(sql, planned.plan, by, now, write);
	}

	async ownerEffect(call: OwnerCall): Promise<OwnerEffectAnswer> {
		const sql = this.sql();
		const live = this.live(sql);
		if (call.op === "create_feature" || call.op === "update_feature") {
			const current = call.op === "create_feature" ? null : this.featureAt(sql, call.id);
			if (call.op === "update_feature" && !current) return null;
			const planned = planFeature(
				call.fields as FeatureFields,
				this.featureContext(sql, current, call.by, call.now),
			);
			if ("refused" in planned) return { refused: planned.refused };
			const flag = planned.plan.flag;
			const prepared = prepareSurveyFlags(
				flag ? [asSurveyWrite(flag)] : [],
				live,
				this.evaluatedCohorts(sql),
			);
			if ("refused" in prepared) return { refused: prepared.refused };
			return featureEffectOf(planned.plan.feature.name, plannedOf(prepared.ready)[0]);
		}
		const current = call.op === "create_survey" ? null : this.surveyAt(sql, call.id);
		if (call.op !== "create_survey" && !current) return null;
		const planned =
			call.op === "survey_lifecycle"
				? planLifecycle(
						current as StoredSurvey,
						call.change,
						this.surveyContext(sql, current, "system", call.now),
					)
				: planSurvey(
						call.fields as SurveyFields,
						this.surveyContext(sql, current, call.by, call.now),
					);
		if ("refused" in planned) return { refused: planned.refused };
		const prepared = prepareSurveyFlags(planned.plan.flags, live, this.evaluatedCohorts(sql));
		if ("refused" in prepared) return { refused: prepared.refused };
		return surveyEffect(
			current,
			planned.plan.survey,
			new Map(live.map((flag) => [flag.id, flag])),
			plannedOf(prepared.ready),
		);
	}

	async deleteFeature(id: string, now: number, write?: FlagWriteOptions): Promise<Deleted> {
		const sql = this.sql();
		const current = this.featureAt(sql, id);
		if (!current) return null;
		// Its flag stays, no longer answering opt-ins: a cleanup that must not fail.
		const unenrolled = unenrolledWrite(current, this.live(sql));
		const prepared = prepareSurveyFlags(
			unenrolled ? [asSurveyWrite(unenrolled)] : [],
			this.live(sql),
			this.evaluatedCohorts(sql),
		);
		if (!("refused" in prepared)) {
			const owned = ownedWrite(write, `early_access_feature/${id}`);
			for (const ready of prepared.ready) {
				if (ready.op !== "update") continue;
				const before = this.flagSnapshot(sql, ready.current);
				this.rewriteFlag(sql, ready.current, ready.fields, now);
				const after = this.liveFlag(sql, ready.current.id);
				this.recordFlag(sql, owned, ownedVerb("update", before, after), before, after, now);
			}
		}
		sql.exec("DELETE FROM early_access_features WHERE id = ?", id);
		this.bump(sql);
		this.syncTallies(sql, now);
		await this.seedLater(sql);
		return { deleted: true };
	}

	// Saved experiments (API.md §5.39), web experiments among them: kept by `experimentdesk.ts`.

	/** The experiments' tables, ready: web experiments kept before them moved in. */
	private experimentState(sql: SqlStorage): SqlExperimentState {
		experimentTables(sql, this.live(sql));
		return new SqlExperimentState(sql);
	}

	/** Every experiment not deleted, saved or web: what the flags API's refusals and flags' owners read. */
	private experimentReaders(sql: SqlStorage): FlagReader[] {
		return this.experimentState(sql)
			.experiments()
			.filter((experiment) => !experiment.deleted);
	}

	/** The project's web experiments not deleted, newest first: `/v0/web_experiments` and posthog-js's. */
	private liveWebExperiments(sql: SqlStorage): StoredWebExperiment[] {
		return this.experimentState(sql)
			.experiments()
			.filter((experiment) => experiment.type === "web" && !experiment.deleted)
			.map(webViewOf)
			.sort(newestExperimentFirst);
	}

	/** What the desk writes flags and cohorts through: this object's own writes, unawaited. */
	private flagsPort(sql: SqlStorage, holdout?: ActivityNote): FlagsPort {
		return {
			live: () => this.live(sql),
			prepare: (key, fields, current) =>
				prepare(key, fields, current, this.live(sql), this.evaluatedCohorts(sql)),
			owners: () => ownersOf(this.liveSurveys(sql), this.liveFeatures(sql), []),
			insert: (key, fields, by, now) => this.insertFlag(sql, key, fields, by, now),
			rewrite: (current, fields, now) => {
				const before = holdout ? this.flagSnapshot(sql, current) : null;
				this.rewriteFlag(sql, current, fields, now);
				// A holdout's change, written to a rule naming it: kept in the record as any flag's write is.
				if (holdout) {
					const after = this.liveFlag(sql, current.id);
					this.recordFlag(sql, { note: holdout }, "updated", before, after, now);
				}
			},
			createCohort: (fields, by, now, note) => {
				const prepared = prepareCohort(
					fields,
					null,
					this.liveCohorts(sql),
					[],
					namedActions(this.liveActions(sql)),
				);
				if ("refused" in prepared) return prepared;
				const f = prepared.fields;
				const row = sql
					.exec<CohortRow>(
						`INSERT INTO cohorts (name, description, is_static, filters, count, version,
						 created_at, updated_at, created_by)
						 VALUES (?, ?, 0, ?, NULL, 1, ?, ?, ?) RETURNING *`,
						f.name ?? "",
						f.description ?? "",
						f.filters ? JSON.stringify(f.filters) : null,
						now,
						now,
						by,
					)
					.one();
				const made = cohortOf(row);
				// An experiment's exposure cohort, recorded as every cohort made is (API.md §5.45).
				this.recordCohort(sql, note ? { note } : undefined, "created", null, made, now);
				this.bump(sql);
				return { cohort: made };
			},
			uuid: () => crypto.randomUUID(),
		};
	}

	/** A call to the experiments' desk, in one transaction. */
	private async experimentCall<C extends ExperimentCall>(
		sql: SqlStorage,
		call: C,
	): Promise<ExperimentAnswer<C>> {
		const state = this.experimentState(sql);
		const desk = new ExperimentDesk(state, this.flagsPort(sql, holdoutNote(call)), this.zone());
		const now = Date.now();
		let answer: ExperimentAnswer<C>;
		try {
			answer = this.ctx.storage.transactionSync(() => {
				const note = experimentNote(call);
				const id = "id" in call && typeof call.id === "number" ? call.id : null;
				const prior = note && id !== null ? state.experiment(id) : null;
				const priorFlag =
					prior?.feature_flag_id === null || prior === null
						? null
						: (this.live(sql).find((flag) => flag.id === prior.feature_flag_id) ?? null);
				const before = {
					experiment: prior ? structuredClone(prior) : null,
					flag: this.flagSnapshot(sql, priorFlag),
				};
				const answered = desk.run(call);
				if (desk.flagsWritten || desk.feedChanged) this.bump(sql);
				if (desk.flagsWritten) this.syncTallies(sql, now);
				if (note) {
					const draft = experimentDraft(
						call as NotedExperimentCall,
						before,
						answered,
						(read) => this.flagSnapshot(sql, read.flag),
						desk.flagsWritten,
					);
					if (draft) {
						const entry = recordActivity(
							sql,
							draft,
							this.activityBudget(),
							this.activityArchive() !== null,
						);
						this.archiveSoon(sql);
						new GuardrailDesk(this.guardrailRows(sql)).note(entry, this.guardrailSettings());
						const read = (answered as { read: ExperimentRead }).read;
						// The flag made for it is a limited credential's too; one it adopted or shares stays whose it was.
						if (
							note.limited &&
							draft.activity === "created" &&
							read.flag &&
							desk.flagMade === read.flag.id
						) {
							ownAgent(sql, "FeatureFlag", String(read.flag.id));
						}
					}
				}
				return answered;
			});
		} catch (error) {
			// Too large to keep, its flags put back with the rest: the refusal is the answer.
			if (error instanceof ExperimentTooLarge)
				return { refused: error.refused } as ExperimentAnswer<C>;
			throw error;
		}
		if (desk.flagsWritten) await this.seedLater(sql);
		return answer;
	}

	async experiments<C extends ExperimentCall>(call: C): Promise<ExperimentAnswer<C>> {
		const sql = this.sql();
		const answer = await this.experimentCall(sql, call);
		await this.armPoints(sql);
		return answer;
	}

	/**
	 * Where saved experiments' points are asked (API.md §5.39): each due
	 * experiment-day a Workflow instance, and the project it is. Null here,
	 * where a deployment has none: no point is ever asked.
	 */
	protected experimentPoints(): ExperimentPointsHook | null {
		return null;
	}

	/** The alarm set for when the next point is due, unless one is set sooner. */
	private async armPoints(sql: SqlStorage, at?: number): Promise<void> {
		const hook = this.experimentPoints();
		if (!hook) return;
		const point = at ?? (await this.experimentCall(sql, { op: "points_next", now: Date.now() }));
		// And the next guardrail check, which the same Workflow runs.
		const times = [point, this.guardrailNext(sql)].filter((time): time is number => time !== null);
		if (times.length === 0) return;
		const due = Math.min(...times);
		const set = await this.ctx.storage.getAlarm();
		if (set === null || set > due) await this.ctx.storage.setAlarm(due);
	}

	/**
	 * The points due, each experiment-day started as a Workflow instance; one
	 * that would not start is tried again in a minute. Then the alarm for the
	 * next.
	 */
	private async experimentAlarm(): Promise<void> {
		const hook = this.experimentPoints();
		if (!hook) return;
		const sql = this.sql();
		const now = Date.now();
		const { due } = await this.experimentCall(sql, { op: "runs_due", now, project: hook.project });
		let retry = false;
		for (const run of due) {
			try {
				await hook.workflow.create({
					id: run.instance,
					params: {
						project: hook.project,
						experimentId: run.experiment_id,
						day: run.day,
						as_of: run.as_of,
					},
				});
			} catch (error) {
				const message = error instanceof Error ? error.message : String(error);
				// Started already, by an alarm that ran before: nothing to do.
				if (/already exists/i.test(message)) continue;
				console.error("experiment points not started", run.experiment_id, run.day, message);
				await this.experimentCall(sql, { op: "run_failed", id: run.experiment_id, day: run.day });
				retry = true;
			}
		}
		// Each bandit's update due, one instance an hour at most (§5.59): one that would not start
		// is started again by the alarm after, which the bandit's next update arms.
		const bandits = await this.experimentCall(sql, {
			op: "bandits_due",
			now,
			project: hook.project,
		});
		for (const run of bandits.due) {
			try {
				await hook.workflow.create({
					id: run.instance,
					params: {
						project: hook.project,
						experimentId: run.experiment_id,
						day: "",
						as_of: now,
						bandit: { at: now },
					},
				});
			} catch (error) {
				const message = error instanceof Error ? error.message : String(error);
				if (/already exists/i.test(message)) continue;
				console.error("bandit update not started", run.experiment_id, message);
			}
		}
		await this.armPoints(sql, retry ? now + 60_000 : undefined);
	}

	async listWebExperiments(): Promise<StoredWebExperiment[]> {
		return this.liveWebExperiments(this.sql());
	}

	async getWebExperiment(id: number): Promise<StoredWebExperiment | null> {
		const found = this.experimentState(this.sql()).experiment(id);
		return found?.type === "web" ? webViewOf(found) : null;
	}

	async createWebExperiment(
		fields: WebExperimentFields,
		by: string,
		now: number,
		write?: FlagWriteOptions,
	): Promise<WebExperimentWritten> {
		return webWritten(
			await this.experiments({ op: "web_create", fields, by, now, ...notedBy(write) }),
		);
	}

	async updateWebExperiment(
		id: number,
		fields: WebExperimentFields,
		now: number,
		write?: FlagWriteOptions,
	): Promise<WebExperimentWritten | null> {
		const written = await this.experiments({
			op: "web_update",
			id,
			fields,
			now,
			...notedBy(write),
		});
		return written && webWritten(written);
	}

	async webExperimentLifecycle(
		id: number,
		change: "launch" | "end",
		now: number,
		write?: FlagWriteOptions,
	): Promise<WebExperimentWritten | null> {
		if (!(await this.getWebExperiment(id))) return null;
		const written = await this.experiments({
			op: "lifecycle",
			id,
			change: { action: change },
			now,
			...notedBy(write),
		});
		return written && webWritten(written);
	}

	async deleteWebExperiment(id: number, now: number, write?: FlagWriteOptions): Promise<Deleted> {
		if (!(await this.getWebExperiment(id))) return null;
		// Its flag stays, as PostHog's does, free for anything to take.
		await this.experiments({ op: "remove", id, now, ...notedBy(write) });
		return { deleted: true };
	}

	private hogFunctionDocs(sql: SqlStorage): StoredHogFunctionDoc[] {
		return sql
			.exec<{ doc: string }>("SELECT doc FROM hog_functions ORDER BY updated_at DESC, id")
			.toArray()
			.map((row) => JSON.parse(row.doc) as StoredHogFunctionDoc);
	}

	async listHogFunctions(): Promise<StoredHogFunctionDoc[]> {
		return this.hogFunctionDocs(this.sql());
	}

	async getHogFunction(id: string): Promise<StoredHogFunctionDoc | null> {
		const row = this.sql()
			.exec<{ doc: string }>("SELECT doc FROM hog_functions WHERE id = ?", id)
			.toArray()[0];
		return row ? (JSON.parse(row.doc) as StoredHogFunctionDoc) : null;
	}

	async putHogFunction(
		fn: StoredHogFunctionDoc,
		ifUpdatedAt?: number,
	): Promise<HogFunctionWritten> {
		const sql = this.sql();
		const kept = sql
			.exec<{ updated_at: number }>("SELECT updated_at FROM hog_functions WHERE id = ?", fn.id)
			.toArray()[0];
		if (ifUpdatedAt !== undefined && kept && kept.updated_at > ifUpdatedAt)
			return { refused: STALE_HOG_FUNCTION };
		const doc = JSON.stringify(fn);
		const tooLarge = hogFunctionTooLarge(fn.id, doc, fn.updated_at);
		if (tooLarge) return { refused: tooLarge };
		sql.exec(
			`INSERT INTO hog_functions (id, doc, updated_at) VALUES (?, ?, ?)
			 ON CONFLICT (id) DO UPDATE SET doc = excluded.doc, updated_at = excluded.updated_at`,
			fn.id,
			doc,
			fn.updated_at,
		);
		this.bump(sql);
		return { fn };
	}

	async evaluationDocs(kind: EvaluationDocKind): Promise<EvaluationDoc[]> {
		return readEvaluationDocs(evaluationTables(this.sql()), kind);
	}

	async evaluationDoc(kind: EvaluationDocKind, id: string): Promise<EvaluationDoc | null> {
		return readEvaluationDoc(evaluationTables(this.sql()), kind, id);
	}

	async putEvaluationDoc(
		kind: EvaluationDocKind,
		doc: EvaluationDoc,
		write?: EvaluationDocWrite,
	): Promise<EvaluationDocWritten> {
		const sql = this.sql();
		const written = writeEvaluationDoc(evaluationTables(sql), kind, doc, write);
		// The definitions copy carries running evaluations and keys: a change to one is a new revision.
		if ("doc" in written && COPIED_EVALUATION_KINDS.has(kind)) this.bump(sql);
		return written;
	}

	async deleteEvaluationDoc(kind: EvaluationDocKind, id: string): Promise<boolean> {
		const sql = this.sql();
		const deleted = deleteEvaluationDoc(evaluationTables(sql), kind, id);
		if (deleted && COPIED_EVALUATION_KINDS.has(kind)) this.bump(sql);
		return deleted;
	}

	async admitEvaluationRuns(day: string, wanted: number, cap: number): Promise<DailyRuns> {
		return admitEvaluationRuns(evaluationTables(this.sql()), day, wanted, cap);
	}

	private slotTables: SlotRows | null = null;

	/** The slot catalogues kept, in this object's SQLite (API.md §5.52). */
	private slotRows(): SlotRows {
		this.slotTables ??= sqlSlotRows(this.sql());
		return this.slotTables;
	}

	async slotCatalogue(): Promise<StoredCatalogue | null> {
		return this.slotRows().current();
	}

	async putSlotCatalogue(catalogue: Omit<StoredCatalogue, "id">): Promise<StoredCatalogue> {
		return this.slotRows().put(catalogue);
	}

	private brandTables: BrandRows | null = null;

	/** The brand packs kept, in this object's SQLite (API.md §5.53). */
	private brandRows(): BrandRows {
		this.brandTables ??= sqlBrandRows(this.sql());
		return this.brandTables;
	}

	async brandPack(hash?: string): Promise<StoredBrand | null> {
		return hash === undefined ? this.brandRows().current() : this.brandRows().get(hash);
	}

	async brandVersions(): Promise<BrandVersion[]> {
		return this.brandRows().versions();
	}

	async putBrandPack(brand: StoredBrand): Promise<BrandPut> {
		return this.brandRows().put(brand);
	}

	private graduationTables: GraduationRows | null = null;

	/** The code-reference manifests and flags' graduations, in this object's SQLite (API.md §5.54). */
	private graduationRows(): GraduationRows {
		this.graduationTables ??= sqlGraduationRows(this.sql());
		return this.graduationTables;
	}

	async codeManifests(): Promise<StoredManifest[]> {
		return this.graduationRows().manifests();
	}

	async putCodeManifest(manifest: Omit<StoredManifest, "id">): Promise<StoredManifest> {
		return this.graduationRows().putManifest(manifest);
	}

	async flagGraduations(): Promise<StoredGraduation[]> {
		return this.graduationRows().graduations();
	}

	async putFlagGraduation(graduation: StoredGraduation): Promise<void> {
		this.graduationRows().putGraduation(graduation);
	}

	// Safe to run again where the runtime cannot tell a call arrived: reads
	// (`list` brings tallies in step, which a second run finds done, and
	// `ownerEffect` only plans), and writes that set what they are given and
	// answer the same again. Not creates (a second finds the first's key or
	// makes another), version bumps and conditional writes (a second is
	// refused as stale or finds nothing to delete), what is recorded in the
	// activity log, counted, or admitted against a cap.
	static {
		/* oxlint-disable typescript/unbound-method -- retryable() is given the methods themselves and calls none of them */
		retryable(
			this.prototype.list,
			this.prototype.listGroupTypes,
			this.prototype.projectSettings,
			this.prototype.changeProjectSettings,
			this.prototype.ingestionWarnings,
			this.prototype.seeGroupTypes,
			this.prototype.seeSiteHosts,
			this.prototype.siteHostsSeen,
			this.prototype.setGroupTypes,
			this.prototype.get,
			this.prototype.getCohort,
			this.prototype.listActions,
			this.prototype.getAction,
			this.prototype.members,
			this.prototype.listSurveys,
			this.prototype.getSurvey,
			this.prototype.archiveSurveyResponse,
			this.prototype.archivedSurveyResponses,
			this.prototype.listFeatures,
			this.prototype.getFeature,
			this.prototype.ownerEffect,
			this.prototype.listWebExperiments,
			this.prototype.getWebExperiment,
			this.prototype.listHogFunctions,
			this.prototype.getHogFunction,
			this.prototype.evaluationDocs,
			this.prototype.evaluationDoc,
			this.prototype.slotCatalogue,
			// Evidence items: a put keeps what each said first, and notes it seen again.
			this.prototype.evidence,
			// Digests: a put replaces its id's, so a second is the first again.
			this.prototype.digests,
			this.prototype.brandPack,
			this.prototype.brandVersions,
			this.prototype.codeManifests,
			this.prototype.flagGraduations,
			this.prototype.putFlagGraduation,
		);
		/* oxlint-enable typescript/unbound-method */
	}
}

/** PostHog's `StaleHogFunctionUpdateError`. */
const STALE_HOG_FUNCTION: Refusal = {
	status: 409,
	detail: "This function was changed since you loaded it. Reload it and apply your changes again.",
};

/** A flag's row as it would be written with these fields: `created_by` in the row's room. */
function flagTooLarge(key: string, fields: Prepared, current: StoredFlag | null): Refusal | null {
	const f = { ...DEFAULTS, ...current, ...fields };
	const filters = f.filters ?? OFF;
	return rowRefusal(
		"A flag",
		[
			0,
			key,
			f.name,
			JSON.stringify(filters),
			1,
			0,
			1,
			f.evaluation_runtime,
			JSON.stringify(f.evaluation_contexts),
			0,
			0,
			current?.created_by ?? "",
		],
		{ filters, name: f.name, evaluation_contexts: f.evaluation_contexts },
	);
}

/** A cohort's row as it would be written with these fields: `created_by` in the row's room. */
function cohortTooLarge(fields: PreparedCohort, current: StoredCohort | null): Refusal | null {
	const f = {
		name: current?.name ?? "",
		description: current?.description ?? "",
		filters: current?.filters ?? null,
		...fields,
	};
	return rowRefusal(
		"A cohort",
		[
			0,
			f.name ?? "",
			f.description ?? "",
			1,
			f.filters ? JSON.stringify(f.filters) : null,
			0,
			0,
			1,
			0,
			0,
			current?.created_by ?? "",
		],
		{ filters: f.filters, name: f.name, description: f.description },
	);
}

/** A survey's row as `writeSurvey` would write it: the ids of flags it makes in the row's room. */
function surveyTooLarge(survey: StoredSurvey, now: number): Refusal | null {
	return rowRefusal(
		"A survey",
		[survey.id, JSON.stringify(survey), survey.created_at, now],
		survey,
	);
}

/** A feature's row as `writeFeature` would write it: the id of a flag it makes in the row's room. */
function featureTooLarge(feature: StoredFeature): Refusal | null {
	return rowRefusal(
		"An early access feature",
		[feature.id, JSON.stringify(feature), feature.created_at],
		feature,
	);
}

/** The project's settings' row as `changeProjectSettings` would write it. */
function settingsTooLarge(settings: Record<string, unknown>, now: number): Refusal | null {
	return rowRefusal("The project's settings", [1, JSON.stringify(settings), now], settings);
}

/**
 * Why a function cannot be kept, where its row would pass a Durable Object's
 * 2 MB: its program is kept compiled beside its source, and a 256 KiB source
 * can compile to more than that again.
 */
function hogFunctionTooLarge(id: string, doc: string, updatedAt: number): Refusal | null {
	const bytes = rowBytes(id, doc, updatedAt);
	return bytes <= SQL_LIMITS.rowBytes
		? null
		: {
				status: 400,
				problems: [
					{
						code: "limit_exceeded",
						detail: `A function, its compiled program among it, holds at most ${SQL_LIMITS.rowBytes} bytes, what one row of the project's object holds; this one would hold ${bytes}.`,
						attr: "hog",
					},
				],
			};
}

/** A project's flag object, as a `FlagStore`. */
export function objectFlagStore(
	namespace: DurableObjectNamespace<FlagsDO>,
	project: string,
): FlagStore {
	const stub = () => namespace.getByName(`flags:${project}`);
	return {
		list: async () => (await stub().list()) as Listed,
		get: async (key) => (await stub().get(key)) as StoredFlag | null,
		create: async (key, fields, by, now, write) =>
			(await stub().create(key, fields, by, now, write)) as Written,
		update: async (key, fields, now, write) =>
			(await stub().update(key, fields, now, write)) as Written | null,
		delete: async (key, now, write) => (await stub().delete(key, now, write)) as Deleted,
		activity: async (call) => (await stub().activity(call)) as never,
		recordActivity: async (draft) =>
			(await stub().recordActivity(structuredClone(draft))) as ActivityEntry,
		requests: async (call) => (await stub().requests(call)) as never,
		guardrails: async (call) => (await stub().guardrails(call)) as never,
		getCohort: async (id) => (await stub().getCohort(id)) as StoredCohort | null,
		createCohort: async (fields, by, now, write) =>
			(await stub().createCohort(fields, by, now, write)) as CohortWritten,
		updateCohort: async (id, fields, now, write) =>
			(await stub().updateCohort(id, fields, now, write)) as CohortWritten | null,
		deleteCohort: async (id, now, write) => (await stub().deleteCohort(id, now, write)) as Deleted,
		listActions: async () => (await stub().listActions()) as StoredAction[],
		getAction: async (id) => (await stub().getAction(id)) as StoredAction | null,
		createAction: async (fields, by, now) =>
			(await stub().createAction(fields, by, now)) as ActionWritten,
		updateAction: async (id, fields, now) =>
			(await stub().updateAction(id, fields, now)) as ActionWritten | null,
		deleteAction: async (id, now) => (await stub().deleteAction(id, now)) as Deleted,
		recordMembers: async (id, personIds, member, now, write) =>
			await stub().recordMembers(id, [...personIds], member, now, write),
		ownerEffect: async (call) =>
			(await stub().ownerEffect(structuredClone(call))) as OwnerEffectAnswer,
		members: async (id, after, limit) => await stub().members(id, after, limit),
		forgetMembers: async (personIds) => await stub().forgetMembers([...personIds]),
		listGroupTypes: async () => await stub().listGroupTypes(),
		seeGroupTypes: async (names, now) => await stub().seeGroupTypes([...names], now),
		setGroupTypes: async (types, now) =>
			(await stub().setGroupTypes({ ...types }, now)) as
				| { groupTypes: Record<string, string> }
				| { refused: Refusal },
		projectSettings: async () => (await stub().projectSettings()) as Record<string, unknown>,
		changeProjectSettings: async (change, now) =>
			(await stub().changeProjectSettings({ ...change }, now)) as SettingsWritten,
		seeSiteHosts: async (hosts, now) => await stub().seeSiteHosts([...hosts], now),
		siteHostsSeen: async () => (await stub().siteHostsSeen()) as SeenSiteHost[],
		recordIngestionWarnings: async (warnings, now) =>
			await stub().recordIngestionWarnings([...warnings], now),
		ingestionWarnings: async (q, now) =>
			(await stub().ingestionWarnings(q, now)) as IngestionWarningSummary[],
		listSurveys: async () => (await stub().listSurveys()) as StoredSurvey[],
		getSurvey: async (id) => (await stub().getSurvey(id)) as StoredSurvey | null,
		createSurvey: async (fields, by, now, write) =>
			(await stub().createSurvey(structuredClone(fields), by, now, write)) as SurveyWritten,
		updateSurvey: async (id, fields, by, now, write) =>
			(await stub().updateSurvey(
				id,
				structuredClone(fields),
				by,
				now,
				write,
			)) as SurveyWritten | null,
		surveyLifecycle: async (id, change, now, write) =>
			(await stub().surveyLifecycle(id, change, now, write)) as SurveyWritten | null,
		deleteSurvey: async (id, now, write) => (await stub().deleteSurvey(id, now, write)) as Deleted,
		archiveSurveyResponse: async (id, uuid, archived, now) =>
			await stub().archiveSurveyResponse(id, uuid, archived, now),
		archivedSurveyResponses: async (id) => await stub().archivedSurveyResponses(id),
		listFeatures: async () => (await stub().listFeatures()) as StoredFeature[],
		getFeature: async (id) => (await stub().getFeature(id)) as StoredFeature | null,
		createFeature: async (fields, by, now, write) =>
			(await stub().createFeature(structuredClone(fields), by, now, write)) as FeatureWritten,
		updateFeature: async (id, fields, by, now, write) =>
			(await stub().updateFeature(
				id,
				structuredClone(fields),
				by,
				now,
				write,
			)) as FeatureWritten | null,
		deleteFeature: async (id, now, write) =>
			(await stub().deleteFeature(id, now, write)) as Deleted,
		listWebExperiments: async () => (await stub().listWebExperiments()) as StoredWebExperiment[],
		getWebExperiment: async (id) =>
			(await stub().getWebExperiment(id)) as StoredWebExperiment | null,
		createWebExperiment: async (fields, by, now, write) =>
			(await stub().createWebExperiment(
				structuredClone(fields),
				by,
				now,
				write,
			)) as WebExperimentWritten,
		updateWebExperiment: async (id, fields, now, write) =>
			(await stub().updateWebExperiment(
				id,
				structuredClone(fields),
				now,
				write,
			)) as WebExperimentWritten | null,
		webExperimentLifecycle: async (id, change, now, write) =>
			(await stub().webExperimentLifecycle(id, change, now, write)) as WebExperimentWritten | null,
		deleteWebExperiment: async (id, now, write) =>
			(await stub().deleteWebExperiment(id, now, write)) as Deleted,
		experiments: async (call) =>
			(await stub().experiments(structuredClone(call) as never)) as never,
		slotChecks: async (asked) =>
			(await stub().slotChecks(structuredClone(asked))) as SlotChecksAnswer,
		slotRequests: async (op) =>
			(await stub().slotRequests(structuredClone(op))) as SlotRequestsAnswer,
		pages: async (op) => (await stub().pages(structuredClone(op))) as PagesAnswer,
		evidence: async (op) => (await stub().evidence(structuredClone(op))) as EvidenceAnswer,
		digests: async (op) => (await stub().digests(structuredClone(op))) as DigestAnswer,
		variantTriage: async (op) => (await stub().variantTriage(structuredClone(op))) as TriageAnswer,
		listHogFunctions: async () => (await stub().listHogFunctions()) as StoredHogFunctionDoc[],
		getHogFunction: async (id) => (await stub().getHogFunction(id)) as StoredHogFunctionDoc | null,
		putHogFunction: async (fn, ifUpdatedAt) =>
			(await stub().putHogFunction(structuredClone(fn), ifUpdatedAt)) as HogFunctionWritten,
		evaluationDocs: async (kind) => (await stub().evaluationDocs(kind)) as EvaluationDoc[],
		evaluationDoc: async (kind, id) =>
			(await stub().evaluationDoc(kind, id)) as EvaluationDoc | null,
		putEvaluationDoc: async (kind, doc, write) =>
			(await stub().putEvaluationDoc(kind, structuredClone(doc), write)) as EvaluationDocWritten,
		deleteEvaluationDoc: async (kind, id) => await stub().deleteEvaluationDoc(kind, id),
		admitEvaluationRuns: async (day, wanted, cap) =>
			await stub().admitEvaluationRuns(day, wanted, cap),
		slotCatalogue: async () => (await stub().slotCatalogue()) as StoredCatalogue | null,
		putSlotCatalogue: async (catalogue) =>
			(await stub().putSlotCatalogue(structuredClone(catalogue))) as StoredCatalogue,
		brandPack: async (hash) => (await stub().brandPack(hash)) as StoredBrand | null,
		brandVersions: async () => await stub().brandVersions(),
		putBrandPack: async (brand) => (await stub().putBrandPack(structuredClone(brand))) as BrandPut,
		codeManifests: async () => (await stub().codeManifests()) as StoredManifest[],
		putCodeManifest: async (manifest) =>
			(await stub().putCodeManifest(structuredClone(manifest))) as StoredManifest,
		flagGraduations: async () => (await stub().flagGraduations()) as StoredGraduation[],
		putFlagGraduation: async (graduation) => {
			await stub().putFlagGraduation(structuredClone(graduation));
		},
	};
}

/** A `FlagStore` in memory, for tests that do not need workerd. */
export class MemoryFlagStore implements FlagStore {
	private readonly flags: StoredFlag[] = [];
	/** The activity record (`activity.ts`), as the flags object keeps it. */
	private readonly activityLog: MemoryActivity;
	/** Change requests (`changerequests.ts`), kept in the record as the flags object keeps them. */
	private readonly changeRequests: MemoryChangeRequests;
	private readonly cohorts: StoredCohort[] = [];
	private readonly actions: StoredAction[] = [];

	/** Each static cohort's people, by person id. */
	private readonly memberships = new Map<number, Set<string>>();
	private types: Record<string, string> = {};
	private revision = 0;
	private readonly allocate: (() => string) | undefined;
	private readonly zone: Zone;
	private readonly renewEvery: number | null;
	private tallies: (StoredTally & { cursor: string | null })[] = [];

	/**
	 * `allocate` stands in for random ids and seeds, where a test needs to
	 * know them; `zone` is the project's, whose days tallies count in; and
	 * `renewEvery` how often a tally is made again, null never.
	 */
	constructor(
		allocate?: () => string,
		options: {
			zone?: string;
			renewEvery?: number | null;
			/** The record's budget, and whether its oldest move to an archive past it: as a deployment's object. */
			activityBudget?: number;
			archiveActivity?: boolean;
		} = {},
	) {
		this.activityLog = new MemoryActivity(options.activityBudget, {
			archive: options.archiveActivity === true,
		});
		this.changeRequests = new MemoryChangeRequests(this.activityLog);
		this.allocate = allocate;
		this.zone = Zone.of(options.zone ?? "UTC");
		this.renewEvery = options.renewEvery === undefined ? TALLY_RENEW_MS : options.renewEvery;
	}

	/** As the flags object keeps its tallies in step with each write. */
	private syncTallies(now: number): void {
		const needed = neededTallies(this.live(), this.evaluatedCohorts(), this.zone, {
			now,
			weekStart: "sunday",
			zone: this.zone,
		});
		const kept = new Set(this.tallies.map((tally) => tally.key));
		for (const [key, spec] of needed) {
			if (!kept.has(key)) this.incarnate(key, spec, now);
		}
		this.tallies = this.tallies.filter((tally) => needed.has(tally.key));
	}

	private incarnate(key: string, spec: StoredTally["spec"], now: number): void {
		this.tallies.push({ key, spec, since: now + TALLY_PROPAGATION_MS, ready: false, cursor: null });
	}

	/**
	 * As the flags object's alarm does at `now`: each tally due to be made
	 * again is, and each incarnation whose events have landed is seeded,
	 * whole, then answers in place of those before it.
	 */
	async seed(seeding: Seeding, now: number): Promise<void> {
		if (this.renewEvery !== null) {
			for (const [key, due] of renewals(this.tallies, this.renewEvery)) {
				const newest = this.tallies.find((tally) => tally.key === key && tally.ready);
				if (due <= now && newest) this.incarnate(key, newest.spec, now);
			}
		}
		for (const tally of [...this.tallies].sort((a, b) => a.since - b.since)) {
			if (tally.ready || tally.since + TALLY_SETTLE_MS > now) continue;
			do {
				tally.cursor = (await seedPage(tally, tally.cursor, seeding)).after;
			} while (tally.cursor !== null);
			tally.ready = true;
			this.tallies = this.tallies.filter((t) => t.key !== tally.key || t.since >= tally.since);
			this.revision++;
		}
	}

	private live(): StoredFlag[] {
		return this.flags.filter((f) => !f.deleted).sort((a, b) => (a.key < b.key ? -1 : 1));
	}

	private liveCohorts(): StoredCohort[] {
		return this.cohorts.filter((c) => !c.deleted);
	}

	/** The cohorts as evaluation reads them: each action they name filled in. */
	private evaluatedCohorts(): StoredCohort[] {
		return evaluated(this.liveCohorts(), namedActions(this.liveActions()));
	}

	private liveActions(): StoredAction[] {
		return this.actions.filter((action) => !action.deleted);
	}

	private groupTypes(): Record<string, string> {
		return Object.fromEntries(Object.entries(this.types).sort(([a], [b]) => Number(a) - Number(b)));
	}

	async list(): Promise<Listed> {
		const named = new Set([
			...this.liveCohorts().flatMap(actionReferences),
			...this.surveys.flatMap((survey) => survey.actions),
		]);
		return {
			flags: structuredClone(this.live()),
			cohorts: structuredClone(this.liveCohorts()),
			actions: structuredClone(this.liveActions().filter((action) => named.has(action.id))),
			groupTypes: this.groupTypes(),
			tallies: this.tallies
				.map(({ cursor: _cursor, ...tally }) => structuredClone(tally))
				.sort((a, b) => (a.key === b.key ? b.since - a.since : a.key < b.key ? -1 : 1)),
			tallyZone: this.zone.name,
			surveys: structuredClone([...this.surveys].sort(newestFirst)),
			settings: structuredClone(this.settings),
			features: structuredClone([...this.features].sort(madeFirst)),
			webExperiments: this.webExperimentViews(),
			hogFunctions: structuredClone(
				[...this.hogFunctions.values()].filter((fn) => fn.enabled && !fn.deleted),
			),
			evaluations: this.evaluationStore.listed(),
			cookielessExperiments: cookielessTreatments(this.experimentStore.experiments(), this.live()),
			endedCuts: endedCuts(this.experimentStore.experiments(), this.live()),
			bandits: banditSchedules(
				this.experimentStore.experiments(),
				this.live(),
				strictCountriesOf(this.settings),
			),
			...heldOut(this.settings, this.experimentStore.experiments(), this.live(), Date.now()),
			revision: this.revision,
		};
	}

	async listGroupTypes() {
		return this.groupTypes();
	}

	private readonly slotCheckRows = memorySlotChecks();

	async slotChecks(asked: SlotChecksOp) {
		return this.slotCheckRows(asked);
	}

	private readonly slotRequestRows = memorySlotRequests();

	async slotRequests(op: SlotRequestsOp) {
		return this.slotRequestRows(op);
	}

	private readonly pageRows = memoryPages();

	async pages(op: PagesOp) {
		return this.pageRows(op);
	}

	private readonly evidenceRows = memoryEvidence();

	async evidence(op: EvidenceOp) {
		return this.evidenceRows(op);
	}

	private readonly digestRows = memoryDigests();

	async digests(op: DigestOp) {
		return this.digestRows(op);
	}

	private readonly triageRows = memoryVariantTriage();

	async variantTriage(op: TriageOp) {
		return this.triageRows(op);
	}

	private settings: Record<string, unknown> = {};

	async projectSettings() {
		return structuredClone(this.settings);
	}

	async changeProjectSettings(
		change: Readonly<Record<string, unknown>>,
		now: number,
	): Promise<SettingsWritten> {
		const settings = structuredClone({ ...this.settings, ...change });
		const tooLarge = settingsTooLarge(settings, now);
		if (tooLarge) return { refused: tooLarge };
		this.settings = settings;
		return { settings: structuredClone(settings) };
	}

	private readonly siteHostRows = memorySiteHosts();

	async seeSiteHosts(hosts: readonly string[], now: number): Promise<number> {
		return this.siteHostRows.see(hosts, now);
	}

	async siteHostsSeen(): Promise<SeenSiteHost[]> {
		return this.siteHostRows.seen();
	}

	private readonly warnings = new MemoryWarnings();

	async recordIngestionWarnings(
		warnings: readonly IngestionWarning[],
		now: number,
	): Promise<number> {
		return this.warnings.record(structuredClone(warnings), now);
	}

	async ingestionWarnings(q: string | null, now: number): Promise<IngestionWarningSummary[]> {
		return structuredClone(this.warnings.list(q, now));
	}

	async seeGroupTypes(names: readonly string[], _now: number) {
		let added = false;
		for (const name of groupTypeNames(names)) {
			if (Object.values(this.types).includes(name)) continue;
			const index = freeIndex(this.types);
			if (index === null) break;
			this.types[String(index)] = name;
			added = true;
		}
		if (added) this.revision++;
		return this.groupTypes();
	}

	async setGroupTypes(next: Readonly<Record<string, string>>, _now: number) {
		const current = this.groupTypes();
		const refused = checkGroupTypes(next, current, this.live());
		if (refused) return { refused };
		const same =
			Object.keys(next).length === Object.keys(current).length &&
			Object.entries(next).every(([index, name]) => current[index] === name);
		if (!same) {
			this.types = { ...next };
			this.revision++;
		}
		return { groupTypes: this.groupTypes() };
	}

	async get(key: string) {
		const found = this.live().find((f) => f.key === key);
		return found ? structuredClone(found) : null;
	}

	/** A flag as the record keeps it: as stored, with whether agents may change it. */
	private flagSnapshot(flag: StoredFlag | null): Record<string, unknown> | null {
		if (!flag) return null;
		const access = this.activityLog.call({
			op: "access",
			scope: "FeatureFlag",
			item_id: String(flag.id),
		});
		return {
			...structuredClone(flag),
			agent_access: access.access,
			agent_owned: access.owner === "limited",
		};
	}

	private recordFlag(
		write: FlagWriteOptions | undefined,
		verb: ActivityDraft["activity"],
		before: Record<string, unknown> | null,
		after: StoredFlag | null,
		now: number,
	): void {
		const note = write?.note;
		if (!note) return;
		const flag = (after ?? before) as { id: number; key: string };
		const entry = this.activityLog.record({
			at: now,
			scope: "FeatureFlag",
			item_id: String(flag.id),
			item_key: flag.key,
			activity: note.activity ?? verb,
			note,
			before,
			after: this.flagSnapshot(after),
			before_version: (before?.version as number | undefined) ?? null,
			after_version: after?.version ?? null,
			experiment_id: note.experimentId ?? null,
		});
		new GuardrailDesk(this.guardrailRows).note(entry, guardsOf(this.settings));
	}

	async activity<C extends ActivityCall>(call: C): Promise<ActivityAnswer<C>> {
		return this.activityLog.call(call);
	}

	/** A share link's change, as the flags object records it. */
	async recordActivity(draft: ActivityDraft): Promise<ActivityEntry> {
		return this.activityLog.record(structuredClone(draft));
	}

	/** Change requests, as the flags object answers them. */
	async requests<C extends RequestCall>(call: C): Promise<RequestAnswer<C>> {
		return this.changeRequests.call(call);
	}

	/** How many entries the record has moved to its archive: what a test reads. */
	get archivedActivity(): number {
		return this.activityLog.archivedCount;
	}

	/** The guardrails' watches and each object's own, in memory. */
	private readonly guardrailRows = new MemoryGuardrailRows();

	/** The guardrails on widenings, as the flags object answers them; no alarm: `due` starts nothing. */
	async guardrails<C extends GuardrailCall>(call: C): Promise<GuardrailAnswer<C>> {
		return guardrailCall(
			this,
			this.guardrailRows,
			guardsOf(this.settings),
			this.zone.name,
			call,
			exceptionAutocaptureOf(this.settings),
		);
	}

	async create(
		key: string,
		fields: FlagFields,
		by: string,
		now: number,
		write?: FlagWriteOptions,
	): Promise<Written> {
		const flags = this.live();
		if (flags.some((f) => f.key === key)) return { refused: takenRefusal(key) };
		const { agent_access, ...flagFields } = fields;
		const prepared = prepare(
			key,
			structuredClone(flagFields),
			null,
			flags,
			this.evaluatedCohorts(),
			this.allocate,
		);
		if ("refused" in prepared) return prepared;
		const flag: StoredFlag = {
			...DEFAULTS,
			...prepared.fields,
			filters: prepared.fields.filters as Config,
			evaluation_contexts: [...(prepared.fields.evaluation_contexts ?? [])],
			id: this.flags.length + 1,
			key,
			version: 1,
			deleted: false,
			created_at: now,
			updated_at: now,
			created_by: by,
		};
		this.flags.push(flag);
		if (agent_access !== undefined) {
			this.activityLog.call({
				op: "set_access",
				scope: "FeatureFlag",
				item_id: String(flag.id),
				access: agent_access,
			});
		}
		this.recordFlag(write, "created", null, flag, now);
		this.revision++;
		this.syncTallies(now);
		return { flag: structuredClone(flag) };
	}

	async update(
		key: string,
		fields: FlagFields,
		now: number,
		write?: FlagWriteOptions,
	): Promise<Written | null> {
		const flag = this.live().find((f) => f.key === key);
		if (!flag) return null;
		if (write?.ifVersion !== undefined && flag.version !== write.ifVersion) {
			return { refused: versionRefusal(key, flag.version, write.ifVersion) };
		}
		const moved =
			write?.ifExperiment &&
			experimentMovedRefusal(
				flag,
				write.ifExperiment,
				this.experimentStore.experiment(write.ifExperiment.id),
			);
		if (moved) return { refused: moved };
		const { agent_access, ...flagFields } = fields;
		const gated = featureFlagRefusal(flag, this.features, { filters: flagFields.filters });
		if (gated) return { refused: gated };
		const prepared = prepare(
			key,
			structuredClone(flagFields),
			flag,
			this.live(),
			this.evaluatedCohorts(),
			this.allocate,
			write?.restores,
		);
		if ("refused" in prepared) return prepared;
		const running = webExperimentFlagRefusal(flag, this.experimentReaders(), {
			filters: prepared.fields.filters,
		});
		if (running) return { refused: running };
		if (write?.dry) return { flag: structuredClone({ ...flag, ...prepared.fields }) };
		const before = this.flagSnapshot(flag);
		Object.assign(flag, prepared.fields, { version: flag.version + 1, updated_at: now });
		if (agent_access !== undefined) {
			this.activityLog.call({
				op: "set_access",
				scope: "FeatureFlag",
				item_id: String(flag.id),
				access: agent_access,
			});
		}
		this.recordFlag(write, "updated", before, flag, now);
		this.revision++;
		this.syncTallies(now);
		return { flag: structuredClone(flag) };
	}

	async delete(key: string, now: number, write?: FlagWriteOptions) {
		const flags = this.live();
		const flag = flags.find((f) => f.key === key);
		if (!flag) return null;
		if (write?.ifVersion !== undefined && flag.version !== write.ifVersion) {
			return { refused: versionRefusal(key, flag.version, write.ifVersion) };
		}
		const gated =
			featureFlagRefusal(flag, this.features, { deleting: true }) ??
			webExperimentFlagRefusal(flag, this.experimentReaders(), { deleting: true }) ??
			replayGateRefusal(flag, this.settings);
		if (gated) return { refused: gated };
		const dependents = dependentsOf(key, flags);
		if (dependents.length > 0) return { refused: dependentsRefusal(key, dependents) };
		const before = this.flagSnapshot(flag);
		flag.deleted = true;
		flag.updated_at = now;
		this.recordFlag(write, "deleted", before, flag, now);
		this.revision++;
		this.syncTallies(now);
		return { deleted: true } as const;
	}

	async getCohort(id: number) {
		const found = this.liveCohorts().find((c) => c.id === id);
		return found ? structuredClone(found) : null;
	}

	/** Keeps a cohort's change in the record, as the flags object does. */
	private recordCohort(
		write: FlagWriteOptions | undefined,
		verb: ActivityDraft["activity"],
		before: StoredCohort | null,
		after: StoredCohort | null,
		now: number,
		exposure: Exposure = "none",
	): void {
		const note = write?.note;
		if (!note) return;
		this.activityLog.record(
			cohortDraft(note, verb, before, after, (after ?? before) as StoredCohort, now, exposure),
		);
	}

	async createCohort(
		fields: CohortFields,
		by: string,
		now: number,
		write?: FlagWriteOptions,
	): Promise<CohortWritten> {
		const prepared = prepareCohort(
			structuredClone(fields),
			null,
			this.liveCohorts(),
			[],
			namedActions(this.liveActions()),
		);
		if ("refused" in prepared) return prepared;
		const f = prepared.fields;
		const isStatic = f.is_static ?? false;
		const cohort: StoredCohort = {
			id: this.cohorts.length + 1,
			name: f.name ?? "",
			description: f.description ?? "",
			is_static: isStatic,
			filters: f.filters ?? null,
			count: isStatic ? 0 : null,
			deleted: false,
			version: 1,
			created_at: now,
			updated_at: now,
			created_by: by,
		};
		this.cohorts.push(cohort);
		this.recordCohort(write, "created", null, cohort, now);
		this.revision++;
		return { cohort: structuredClone(cohort) };
	}

	async updateCohort(id: number, fields: CohortFields, now: number, write?: FlagWriteOptions) {
		const cohort = this.liveCohorts().find((c) => c.id === id);
		if (!cohort) return null;
		if (write?.ifVersion !== undefined && cohort.version !== write.ifVersion) {
			return { refused: cohortVersionRefusal(id, cohort.version, write.ifVersion) };
		}
		const before = structuredClone(cohort);
		const actions = namedActions(this.liveActions());
		const prepared = prepareCohort(
			structuredClone(fields),
			cohort,
			evaluated(this.liveCohorts(), actions),
			this.live(),
			actions,
		);
		if ("refused" in prepared) return prepared;
		Object.assign(cohort, prepared.fields, {
			is_static: cohort.is_static,
			version: cohort.version + 1,
			updated_at: now,
		});
		this.recordCohort(
			write,
			"updated",
			before,
			cohort,
			now,
			definitionExposure(before, cohort, this.live(), this.liveCohorts()),
		);
		this.revision++;
		this.syncTallies(now);
		return { cohort: structuredClone(cohort) };
	}

	async deleteCohort(id: number, now: number, write?: FlagWriteOptions): Promise<Deleted> {
		const cohort = this.liveCohorts().find((c) => c.id === id);
		if (!cohort) return null;
		if (write?.ifVersion !== undefined && cohort.version !== write.ifVersion) {
			return { refused: cohortVersionRefusal(id, cohort.version, write.ifVersion) };
		}
		const users = cohortUsers(id, this.live(), this.liveCohorts());
		if (users.length > 0) return { refused: cohortUsersRefusal(id, users) };
		const before = structuredClone(cohort);
		cohort.deleted = true;
		cohort.updated_at = now;
		this.recordCohort(write, "deleted", before, cohort, now);
		this.memberships.delete(id);
		this.revision++;
		this.syncTallies(now);
		return { deleted: true } as const;
	}

	async listActions() {
		return structuredClone(this.actions.filter((action) => !action.deleted));
	}

	async getAction(id: number) {
		const found = this.actions.find((action) => action.id === id && !action.deleted);
		return found ? structuredClone(found) : null;
	}

	async createAction(fields: ActionFields, by: string, now: number): Promise<ActionWritten> {
		const taken = nameTaken(fields.name, await this.listActions());
		if (taken) return { refused: taken };
		const action: StoredAction = {
			id: this.actions.length + 1,
			name: fields.name ?? "",
			description: fields.description ?? "",
			steps: structuredClone(fields.steps ?? []),
			tags: [...(fields.tags ?? [])],
			pinned_at: fields.pinned ? now : null,
			deleted: false,
			version: 1,
			created_at: now,
			updated_at: now,
			created_by: by,
		};
		this.actions.push(action);
		return { action: structuredClone(action) };
	}

	async updateAction(id: number, fields: ActionFields, now: number): Promise<ActionWritten | null> {
		const action = this.actions.find((a) => a.id === id && !a.deleted);
		if (!action) return null;
		const taken = nameTaken(fields.name, await this.listActions(), id);
		if (taken) return { refused: taken };
		const refused = actionChangeRefusal(
			id,
			{ id, steps: fields.steps ?? action.steps },
			this.liveCohorts(),
			namedActions(this.liveActions()),
			this.live(),
		);
		if (refused) return { refused };
		const { pinned, ...changed } = fields;
		Object.assign(action, structuredClone(changed), {
			pinned_at: pinnedAt(action.pinned_at, pinned, now),
			version: action.version + 1,
			updated_at: now,
		});
		if (actionUsers(id, this.liveCohorts()).length > 0) {
			this.revision++;
			this.syncTallies(now);
		}
		return { action: structuredClone(action) };
	}

	async deleteAction(id: number, now: number): Promise<Deleted> {
		const action = this.actions.find((a) => a.id === id && !a.deleted);
		if (!action) return null;
		const users = actionUsers(id, this.liveCohorts());
		if (users.length > 0) return { refused: actionUsersRefusal(id, users) };
		action.deleted = true;
		action.updated_at = now;
		return { deleted: true };
	}

	async recordMembers(
		id: number,
		personIds: readonly string[],
		member: boolean,
		now: number,
		write?: FlagWriteOptions,
	) {
		const cohort = this.liveCohorts().find((c) => c.id === id);
		if (!cohort?.is_static) return null;
		const before = structuredClone(cohort);
		const people = this.memberships.get(id) ?? new Set<string>();
		this.memberships.set(id, people);
		for (const personId of personIds) {
			if (member) people.add(personId);
			else people.delete(personId);
		}
		cohort.count = people.size;
		cohort.updated_at = now;
		if (personIds.length > 0) {
			const change = member ? "members_added" : "members_removed";
			this.recordCohort(
				write,
				change,
				before,
				membersAfter(cohort, personIds, member),
				now,
				cohortExposure(cohortReaders(id, this.live(), this.liveCohorts()), change),
			);
		}
		return { count: people.size };
	}

	async forgetMembers(personIds: readonly string[]) {
		let removed = 0;
		for (const [id, people] of this.memberships) {
			const before = people.size;
			for (const personId of personIds) people.delete(personId);
			if (people.size === before) continue;
			removed += before - people.size;
			const cohort = this.cohorts.find((c) => c.id === id);
			if (cohort) cohort.count = people.size;
		}
		return removed;
	}

	async members(id: number, after: string | null, limit: number) {
		const cohort = this.liveCohorts().find((c) => c.id === id);
		if (!cohort?.is_static) return null;
		return [...(this.memberships.get(id) ?? [])]
			.sort()
			.filter((personId) => personId > (after ?? ""))
			.slice(0, limit);
	}

	private surveys: StoredSurvey[] = [];
	/** Each survey's archived responses, by uuid: when each was archived. */
	private readonly archived = new Map<string, Map<string, number>>();

	private surveyContext(current: StoredSurvey | null, by: string, now: number): PlanContext {
		const flags = this.live();
		return {
			current: current ? structuredClone(current) : null,
			surveys: structuredClone(this.surveys),
			flags: structuredClone(flags),
			owners: ownersOf(this.surveys, this.features, this.experimentReaders()),
			actions: structuredClone(this.liveActions()),
			now,
			by,
			ids: {
				survey: uuidV7(now),
				question: () => crypto.randomUUID(),
				flagKey: surveyKeyFree(flags),
			},
		};
	}

	/** As the flags object writes a planned survey: its flags checked, then all of it or none. */
	private writeSurvey(
		plan: SurveyPlan,
		by: string,
		now: number,
		write?: FlagWriteOptions,
	): SurveyWritten {
		const prepared = prepareSurveyFlags(
			plan.flags,
			this.live(),
			this.evaluatedCohorts(),
			this.allocate,
		);
		if ("refused" in prepared) return prepared;
		const tooLarge = surveyTooLarge(plan.survey, now);
		if (tooLarge) return { refused: tooLarge };
		const survey = structuredClone(plan.survey);
		const owned = ownedWrite(write, `survey/${survey.id}`);
		for (const ready of prepared.ready) {
			if (ready.op === "create") {
				const flag: StoredFlag = {
					...DEFAULTS,
					...ready.fields,
					filters: (ready.fields.filters ?? OFF) as Config,
					evaluation_contexts: [...(ready.fields.evaluation_contexts ?? [])],
					id: this.flags.length + 1,
					key: ready.key,
					version: 1,
					deleted: false,
					created_at: now,
					updated_at: now,
					created_by: by,
				};
				this.flags.push(flag);
				survey[ROLE_FIELDS[ready.role]] = flag.id;
				this.recordFlag(owned, "created", null, flag, now);
			} else {
				const flag = this.flags.find((one) => one.id === ready.current.id) as StoredFlag;
				const before = this.flagSnapshot(flag);
				if (ready.op === "update") {
					Object.assign(flag, ready.fields, { version: flag.version + 1, updated_at: now });
					this.recordFlag(owned, ownedVerb("update", before, flag), before, flag, now);
				} else {
					flag.deleted = true;
					flag.updated_at = now;
					this.recordFlag(owned, "deleted", before, flag, now);
				}
			}
		}
		this.surveys = [...this.surveys.filter((one) => one.id !== survey.id), survey];
		this.revision++;
		if (prepared.ready.length > 0) this.syncTallies(now);
		return { survey: structuredClone(survey) };
	}

	async listSurveys() {
		return structuredClone([...this.surveys].sort(newestFirst));
	}

	async getSurvey(id: string) {
		const found = this.surveys.find((survey) => survey.id === id);
		return found ? structuredClone(found) : null;
	}

	async createSurvey(
		fields: SurveyFields,
		by: string,
		now: number,
		write?: FlagWriteOptions,
	): Promise<SurveyWritten> {
		const planned = planSurvey(structuredClone(fields), this.surveyContext(null, by, now));
		if ("refused" in planned) return planned;
		return this.writeSurvey(planned.plan, by, now, write);
	}

	async updateSurvey(
		id: string,
		fields: SurveyFields,
		by: string,
		now: number,
		write?: FlagWriteOptions,
	): Promise<SurveyWritten | null> {
		const current = this.surveys.find((survey) => survey.id === id);
		if (!current) return null;
		const planned = planSurvey(structuredClone(fields), this.surveyContext(current, by, now));
		if ("refused" in planned) return planned;
		return this.writeSurvey(planned.plan, by, now, write);
	}

	async surveyLifecycle(
		id: string,
		change: "launch" | "stop",
		now: number,
		write?: FlagWriteOptions,
	): Promise<SurveyWritten | null> {
		const current = this.surveys.find((survey) => survey.id === id);
		if (!current) return null;
		const planned = planLifecycle(current, change, this.surveyContext(current, "system", now));
		if ("refused" in planned) return planned;
		return this.writeSurvey(planned.plan, current.created_by, now, write);
	}

	async deleteSurvey(id: string, now: number, write?: FlagWriteOptions): Promise<Deleted> {
		const current = this.surveys.find((survey) => survey.id === id);
		if (!current) return null;
		const writes = surveyFlagIds(current).map((flag): FlagWrite => ({ op: "delete", id: flag }));
		const prepared = prepareSurveyFlags(writes, this.live(), this.evaluatedCohorts());
		if ("refused" in prepared) return prepared;
		const owned = ownedWrite(write, `survey/${id}`);
		for (const ready of prepared.ready) {
			if (ready.op !== "delete") continue;
			const flag = this.flags.find((one) => one.id === ready.current.id) as StoredFlag;
			const before = this.flagSnapshot(flag);
			flag.deleted = true;
			flag.updated_at = now;
			this.recordFlag(owned, "deleted", before, flag, now);
		}
		this.surveys = this.surveys.filter((survey) => survey.id !== id);
		this.archived.delete(id);
		this.revision++;
		if (prepared.ready.length > 0) this.syncTallies(now);
		return { deleted: true };
	}

	async archiveSurveyResponse(id: string, uuid: string, archived: boolean, now: number) {
		if (!this.surveys.some((survey) => survey.id === id)) return false;
		const kept = this.archived.get(id) ?? new Map<string, number>();
		this.archived.set(id, kept);
		if (!archived) kept.delete(uuid);
		else if (!kept.has(uuid)) kept.set(uuid, now);
		return true;
	}

	async archivedSurveyResponses(id: string | null) {
		if (id !== null && !this.surveys.some((survey) => survey.id === id)) return null;
		const entries = [...this.archived]
			.filter(([survey]) => id === null || survey === id)
			.flatMap(([, kept]) => [...kept]);
		return entries
			.sort(([a, at], [b, bt]) => at - bt || (a < b ? -1 : a > b ? 1 : 0))
			.map(([uuid]) => uuid);
	}

	private features: StoredFeature[] = [];

	private featureContext(current: StoredFeature | null, by: string, now: number) {
		return {
			current: current ? structuredClone(current) : null,
			features: structuredClone(this.features),
			flags: structuredClone(this.live()),
			owners: ownersOf(this.surveys, this.features, this.experimentReaders()),
			now,
			by,
			id: uuidV7(now),
		};
	}

	/** As the flags object writes a planned feature: its flag's write checked, then both. */
	private writeFeature(
		plan: FeaturePlan,
		by: string,
		now: number,
		write?: FlagWriteOptions,
	): FeatureWritten {
		const writes = plan.flag ? [asSurveyWrite(plan.flag)] : [];
		const prepared = prepareSurveyFlags(
			writes,
			this.live(),
			this.evaluatedCohorts(),
			this.allocate,
		);
		if ("refused" in prepared) return prepared;
		const tooLarge = featureTooLarge(plan.feature);
		if (tooLarge) return { refused: tooLarge };
		const feature = structuredClone(plan.feature);
		const owned = ownedWrite(write, `early_access_feature/${feature.id}`);
		for (const ready of prepared.ready) {
			if (ready.op === "create") {
				const flag: StoredFlag = {
					...DEFAULTS,
					...ready.fields,
					filters: (ready.fields.filters ?? OFF) as Config,
					evaluation_contexts: [...(ready.fields.evaluation_contexts ?? [])],
					id: this.flags.length + 1,
					key: ready.key,
					version: 1,
					deleted: false,
					created_at: now,
					updated_at: now,
					created_by: by,
				};
				this.flags.push(flag);
				feature.feature_flag_id = flag.id;
				this.recordFlag(owned, "created", null, flag, now);
			} else if (ready.op === "update") {
				const flag = this.flags.find((one) => one.id === ready.current.id) as StoredFlag;
				const before = this.flagSnapshot(flag);
				Object.assign(flag, ready.fields, { version: flag.version + 1, updated_at: now });
				this.recordFlag(owned, ownedVerb("update", before, flag), before, flag, now);
			}
		}
		this.features = [...this.features.filter((one) => one.id !== feature.id), feature];
		this.revision++;
		if (prepared.ready.length > 0) this.syncTallies(now);
		return { feature: structuredClone(feature) };
	}

	async listFeatures() {
		return structuredClone([...this.features].sort(madeFirst));
	}

	async getFeature(id: string) {
		const found = this.features.find((feature) => feature.id === id);
		return found ? structuredClone(found) : null;
	}

	async createFeature(
		fields: FeatureFields,
		by: string,
		now: number,
		write?: FlagWriteOptions,
	): Promise<FeatureWritten> {
		const planned = planFeature(structuredClone(fields), this.featureContext(null, by, now));
		if ("refused" in planned) return planned;
		return this.writeFeature(planned.plan, by, now, write);
	}

	async updateFeature(
		id: string,
		fields: FeatureFields,
		by: string,
		now: number,
		write?: FlagWriteOptions,
	): Promise<FeatureWritten | null> {
		const current = this.features.find((feature) => feature.id === id);
		if (!current) return null;
		const planned = planFeature(structuredClone(fields), this.featureContext(current, by, now));
		if ("refused" in planned) return planned;
		return this.writeFeature(planned.plan, by, now, write);
	}

	async ownerEffect(call: OwnerCall): Promise<OwnerEffectAnswer> {
		const live = this.live();
		if (call.op === "create_feature" || call.op === "update_feature") {
			const current =
				call.op === "create_feature"
					? null
					: (this.features.find((feature) => feature.id === call.id) ?? null);
			if (call.op === "update_feature" && !current) return null;
			const planned = planFeature(
				structuredClone(call.fields) as FeatureFields,
				this.featureContext(current, call.by, call.now),
			);
			if ("refused" in planned) return { refused: planned.refused };
			const flag = planned.plan.flag;
			const prepared = prepareSurveyFlags(
				flag ? [asSurveyWrite(flag)] : [],
				live,
				this.evaluatedCohorts(),
			);
			if ("refused" in prepared) return { refused: prepared.refused };
			return featureEffectOf(planned.plan.feature.name, plannedOf(prepared.ready)[0]);
		}
		const current =
			call.op === "create_survey"
				? null
				: (this.surveys.find((survey) => survey.id === call.id) ?? null);
		if (call.op !== "create_survey" && !current) return null;
		const planned =
			call.op === "survey_lifecycle"
				? planLifecycle(
						current as StoredSurvey,
						call.change,
						this.surveyContext(current, "system", call.now),
					)
				: planSurvey(
						structuredClone(call.fields) as SurveyFields,
						this.surveyContext(current, call.by, call.now),
					);
		if ("refused" in planned) return { refused: planned.refused };
		const prepared = prepareSurveyFlags(planned.plan.flags, live, this.evaluatedCohorts());
		if ("refused" in prepared) return { refused: prepared.refused };
		return surveyEffect(
			current ? structuredClone(current) : null,
			planned.plan.survey,
			new Map(live.map((flag) => [flag.id, flag])),
			plannedOf(prepared.ready),
		);
	}

	async deleteFeature(id: string, now: number, write?: FlagWriteOptions): Promise<Deleted> {
		const current = this.features.find((feature) => feature.id === id);
		if (!current) return null;
		const unenrolled = unenrolledWrite(current, this.live());
		const prepared = prepareSurveyFlags(
			unenrolled ? [asSurveyWrite(unenrolled)] : [],
			this.live(),
			this.evaluatedCohorts(),
			this.allocate,
		);
		if (!("refused" in prepared)) {
			const owned = ownedWrite(write, `early_access_feature/${id}`);
			for (const ready of prepared.ready) {
				if (ready.op !== "update") continue;
				const flag = this.flags.find((one) => one.id === ready.current.id) as StoredFlag;
				const before = this.flagSnapshot(flag);
				Object.assign(flag, ready.fields, { version: flag.version + 1, updated_at: now });
				this.recordFlag(owned, ownedVerb("update", before, flag), before, flag, now);
			}
		}
		this.features = this.features.filter((feature) => feature.id !== id);
		this.revision++;
		this.syncTallies(now);
		return { deleted: true } as const;
	}

	// Saved experiments (API.md §5.39), web experiments among them, as the flags object keeps them.
	private readonly experimentStore = new MemoryExperimentState();

	/** Every experiment not deleted, saved or web: what the flags API's refusals and flags' owners read. */
	private experimentReaders(): FlagReader[] {
		return this.experimentStore.experiments().filter((experiment) => !experiment.deleted);
	}

	/** The project's web experiments not deleted, newest first. */
	private webExperimentViews(): StoredWebExperiment[] {
		return this.experimentStore
			.experiments()
			.filter((experiment) => experiment.type === "web" && !experiment.deleted)
			.map(webViewOf)
			.sort(newestExperimentFirst);
	}

	/** As the flags object's port: its flags and cohorts written here. */
	private flagsPort(holdout?: ActivityNote): FlagsPort {
		return {
			live: () => this.live(),
			prepare: (key, fields, current) =>
				prepare(
					key,
					structuredClone(fields),
					current,
					this.live(),
					this.evaluatedCohorts(),
					this.allocate,
				),
			owners: () => ownersOf(this.surveys, this.features, []),
			insert: (key, fields, by, now) => {
				const flag: StoredFlag = {
					...DEFAULTS,
					...fields,
					filters: (fields.filters ?? OFF) as Config,
					evaluation_contexts: [...(fields.evaluation_contexts ?? [])],
					id: this.flags.length + 1,
					key,
					version: 1,
					deleted: false,
					created_at: now,
					updated_at: now,
					created_by: by,
				};
				this.flags.push(flag);
				return flag.id;
			},
			rewrite: (current, fields, now) => {
				const flag = this.flags.find((one) => one.id === current.id) as StoredFlag;
				const before = holdout ? this.flagSnapshot(flag) : null;
				Object.assign(flag, fields, { version: flag.version + 1, updated_at: now });
				// A holdout's change, written to a rule naming it: kept in the record as any flag's write is.
				if (holdout) this.recordFlag({ note: holdout }, "updated", before, flag, now);
			},
			createCohort: (fields, by, now, note) => {
				const prepared = prepareCohort(
					fields,
					null,
					this.liveCohorts(),
					[],
					namedActions(this.liveActions()),
				);
				if ("refused" in prepared) return prepared;
				const cohort: StoredCohort = {
					id: this.cohorts.length + 1,
					name: prepared.fields.name ?? "",
					description: prepared.fields.description ?? "",
					is_static: false,
					filters: prepared.fields.filters ?? null,
					count: null,
					deleted: false,
					version: 1,
					created_at: now,
					updated_at: now,
					created_by: by,
				};
				this.cohorts.push(cohort);
				// An experiment's exposure cohort, recorded as every cohort made is (API.md §5.45).
				this.recordCohort(note ? { note } : undefined, "created", null, cohort, now);
				this.revision++;
				return { cohort: structuredClone(cohort) };
			},
			uuid: () => crypto.randomUUID(),
		};
	}

	async experiments<C extends ExperimentCall>(call: C): Promise<ExperimentAnswer<C>> {
		const desk = new ExperimentDesk(
			this.experimentStore,
			this.flagsPort(holdoutNote(call)),
			this.zone.name,
		);
		// All of it or none, as the object's transaction: what a failing call wrote is put back.
		const before = {
			experiments: this.experimentStore.snapshot(),
			flags: structuredClone(this.flags),
			cohorts: structuredClone(this.cohorts),
		};
		try {
			const note = experimentNote(call);
			const id = "id" in call && typeof call.id === "number" ? call.id : null;
			const prior = note && id !== null ? this.experimentStore.experiment(id) : null;
			const priorFlag =
				prior === null || prior.feature_flag_id === null
					? null
					: (this.live().find((flag) => flag.id === prior.feature_flag_id) ?? null);
			const recorded = {
				experiment: prior ? structuredClone(prior) : null,
				flag: this.flagSnapshot(priorFlag),
			};
			const answer = desk.run(structuredClone(call));
			if (desk.flagsWritten || desk.feedChanged) this.revision++;
			if (desk.flagsWritten) this.syncTallies(Date.now());
			if (note) {
				const draft = experimentDraft(
					call as NotedExperimentCall,
					recorded,
					answer,
					(read) => this.flagSnapshot(read.flag),
					desk.flagsWritten,
				);
				if (draft) {
					const entry = this.activityLog.record(draft);
					new GuardrailDesk(this.guardrailRows).note(entry, guardsOf(this.settings));
					const read = (answer as { read: ExperimentRead }).read;
					// The flag made for it is a limited credential's too; one it adopted or shares stays whose it was.
					if (
						note.limited &&
						draft.activity === "created" &&
						read.flag &&
						desk.flagMade === read.flag.id
					) {
						this.activityLog.own("FeatureFlag", String(read.flag.id));
					}
				}
			}
			return structuredClone(answer);
		} catch (error) {
			this.experimentStore.restore(before.experiments);
			this.flags.splice(0, this.flags.length, ...before.flags);
			this.cohorts.splice(0, this.cohorts.length, ...before.cohorts);
			if (error instanceof ExperimentTooLarge)
				return { refused: error.refused } as ExperimentAnswer<C>;
			throw error;
		}
	}

	async listWebExperiments() {
		return this.webExperimentViews();
	}

	async getWebExperiment(id: number) {
		const found = this.experimentStore.experiment(id);
		return found?.type === "web" ? webViewOf(found) : null;
	}

	async createWebExperiment(
		fields: WebExperimentFields,
		by: string,
		now: number,
		write?: FlagWriteOptions,
	): Promise<WebExperimentWritten> {
		return webWritten(
			await this.experiments({ op: "web_create", fields, by, now, ...notedBy(write) }),
		);
	}

	async updateWebExperiment(
		id: number,
		fields: WebExperimentFields,
		now: number,
		write?: FlagWriteOptions,
	): Promise<WebExperimentWritten | null> {
		const written = await this.experiments({
			op: "web_update",
			id,
			fields,
			now,
			...notedBy(write),
		});
		return written && webWritten(written);
	}

	async webExperimentLifecycle(
		id: number,
		change: "launch" | "end",
		now: number,
		write?: FlagWriteOptions,
	): Promise<WebExperimentWritten | null> {
		if (!(await this.getWebExperiment(id))) return null;
		const written = await this.experiments({
			op: "lifecycle",
			id,
			change: { action: change },
			now,
			...notedBy(write),
		});
		return written && webWritten(written);
	}

	async deleteWebExperiment(id: number, now: number, write?: FlagWriteOptions): Promise<Deleted> {
		if (!(await this.getWebExperiment(id))) return null;
		await this.experiments({ op: "remove", id, now, ...notedBy(write) });
		return { deleted: true } as const;
	}

	private readonly hogFunctions = new Map<string, StoredHogFunctionDoc>();

	async listHogFunctions() {
		return structuredClone(
			[...this.hogFunctions.values()].sort((a, b) =>
				a.updated_at === b.updated_at ? (a.id < b.id ? -1 : 1) : b.updated_at - a.updated_at,
			),
		);
	}

	async getHogFunction(id: string) {
		const found = this.hogFunctions.get(id);
		return found ? structuredClone(found) : null;
	}

	async putHogFunction(
		fn: StoredHogFunctionDoc,
		ifUpdatedAt?: number,
	): Promise<HogFunctionWritten> {
		const kept = this.hogFunctions.get(fn.id);
		if (ifUpdatedAt !== undefined && kept && kept.updated_at > ifUpdatedAt)
			return { refused: STALE_HOG_FUNCTION };
		const tooLarge = hogFunctionTooLarge(fn.id, JSON.stringify(fn), fn.updated_at);
		if (tooLarge) return { refused: tooLarge };
		this.hogFunctions.set(fn.id, structuredClone(fn));
		this.revision++;
		return { fn: structuredClone(fn) };
	}

	private readonly evaluationStore = new MemoryEvaluationDocs();

	async evaluationDocs(kind: EvaluationDocKind) {
		return this.evaluationStore.list(kind);
	}

	async evaluationDoc(kind: EvaluationDocKind, id: string) {
		return this.evaluationStore.get(kind, id);
	}

	async putEvaluationDoc(
		kind: EvaluationDocKind,
		doc: EvaluationDoc,
		write?: EvaluationDocWrite,
	): Promise<EvaluationDocWritten> {
		const written = this.evaluationStore.put(kind, doc, write);
		if ("doc" in written && COPIED_EVALUATION_KINDS.has(kind)) this.revision++;
		return written;
	}

	async deleteEvaluationDoc(kind: EvaluationDocKind, id: string) {
		const deleted = this.evaluationStore.delete(kind, id);
		if (deleted && COPIED_EVALUATION_KINDS.has(kind)) this.revision++;
		return deleted;
	}

	async admitEvaluationRuns(day: string, wanted: number, cap: number) {
		return this.evaluationStore.admit(day, wanted, cap);
	}

	private readonly slotRows = new MemorySlotRows();

	async slotCatalogue() {
		return this.slotRows.current();
	}

	async putSlotCatalogue(catalogue: Omit<StoredCatalogue, "id">) {
		return this.slotRows.put(catalogue);
	}

	private readonly brandRows = new MemoryBrandRows();

	async brandPack(hash?: string) {
		return hash === undefined ? this.brandRows.current() : this.brandRows.get(hash);
	}

	async brandVersions() {
		return this.brandRows.versions();
	}

	async putBrandPack(brand: StoredBrand) {
		return this.brandRows.put(brand);
	}

	private readonly graduationRows = new MemoryGraduationRows();

	async codeManifests() {
		return this.graduationRows.manifests();
	}

	async putCodeManifest(manifest: Omit<StoredManifest, "id">) {
		return this.graduationRows.putManifest(manifest);
	}

	async flagGraduations() {
		return this.graduationRows.graduations();
	}

	async putFlagGraduation(graduation: StoredGraduation) {
		this.graduationRows.putGraduation(graduation);
	}
}
