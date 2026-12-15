/**
 * A project's flag object as a `FlagStore`, by its stub: a module of its own,
 * apart from the object's code (store.ts), so that a Worker that only calls
 * the object never loads what the object runs.
 */

import type { StoredCatalogue } from "./slots.ts";
import type { BrandPut, StoredBrand } from "./brandrows.ts";
import type { StoredGraduation, StoredManifest } from "./graduation.ts";
import type { SlotChecksAnswer } from "./slotchecks.ts";
import type { SlotRequestsAnswer } from "./slotrequests.ts";
import type { PagesAnswer } from "./pages.ts";
import type { EvidenceAnswer } from "./evidencepacks.ts";
import type { DigestAnswer } from "./findingsdigests.ts";
import type { SeenSiteHost } from "./sitehosts.ts";
import type { TriageAnswer } from "./varianttriage.ts";
import type { ActivityEntry } from "./activity.ts";
import type { IngestionWarningSummary } from "./warnings.ts";
import type { StoredAction } from "./actions.ts";
import type { StoredFeature } from "./features.ts";
import type { StoredSurvey } from "./surveys.ts";
import type { StoredWebExperiment } from "./webexperiments.ts";
import type { OwnerEffectAnswer } from "./ownereffect.ts";
import type { EvaluationDoc, EvaluationDocWritten } from "./evaluations.ts";
import type {
	ActionWritten,
	CohortWritten,
	Deleted,
	FeatureWritten,
	FlagStore,
	FlagsDO,
	HogFunctionWritten,
	Listed,
	Refusal,
	SettingsWritten,
	StoredCohort,
	StoredFlag,
	StoredHogFunctionDoc,
	SurveyWritten,
	WebExperimentWritten,
	Written,
} from "./store.ts";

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
		putLiveAlerts: async (alerts, now) => {
			await stub().putLiveAlerts(structuredClone([...alerts]), now);
		},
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
