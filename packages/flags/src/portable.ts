/**
 * Flags without the Workers runtime: everything but the flag object and the
 * stores, for Node, and for what only reads flags: the SDK routes, the trace.
 */

export {
	answerBehaviour,
	type BehaviourReading,
	behaviourOf,
	cohortTallyKeys,
	currentTallies,
	dayOf,
	type LeafPlan,
	leafPlan,
	neededTallies,
	planTallies,
	type StoredTally,
	TALLY_PROPAGATION_MS,
	TALLY_SETTLE_MS,
	type TallyDelta,
	tallyDeltas,
	type TallyPlan,
	tallyKey,
	type TallyReading,
	tallyProblems,
} from "./behaviour.ts";
export { type EventRow, eventRow, matchEvent, runnable } from "./match.ts";
export { type TallyCounter, tallyCounter } from "./counter.ts";
export { type Seeding, SEED_PEOPLE, SEED_ROWS, seedPage } from "./seed.ts";
export {
	type CohortContext,
	type CohortFailure,
	checkCohortFilters,
	cohortReferences,
	inCohort,
	MAX_COHORT_DEPTH,
} from "./cohorts.ts";
export {
	type Checked,
	checkConfig,
	cohortsOf,
	type ConfigProblem,
	GROUP_TYPES,
	dependenciesOf,
	hasExperiment,
	LIMITS,
	type ProblemCode,
} from "./config.ts";
export {
	type Evaluation,
	evaluateFlags,
	evaluateRules,
	flagsFor,
	groupKeyOf,
	groupOf,
	groupReads,
	needsStoredPerson,
	type RuleContext,
	type Selection,
	SURVEY_TARGETING_PREFIX,
} from "./evaluate.ts";
export {
	type DefinitionsEntry,
	type DefinitionsFeed,
	definitionsFeed,
	legacyFeed,
} from "./feed.ts";
export { forgetGroupTypesSent, type GroupTypeRegistry, groupTypeRegistry } from "./grouptypes.ts";
export { hash01 } from "./hash.ts";
export { HOLDOUT_BUCKETS, holdoutBucket, holdoutCohort, sizeBuckets } from "./holdoutbucket.ts";
export { md5Hex } from "./md5.ts";
export { holdoutSeedsOf, resolveIdentity } from "./identity.ts";
export { mergePersonProperties } from "./person.ts";
export { type MatchError, matchProperty } from "./properties.ts";
export { type Pattern, pattern } from "./regex.ts";
export { BEHAVIOURS, INTERVALS, OPERATORS } from "./types.ts";
export type * from "./types.ts";
export {
	type Definitions,
	DEFINITIONS_TTL_MS,
	definitionsOf,
	forgetDefinitions,
} from "./definitions.ts";
export type {
	CohortFields,
	CohortWritten,
	Deleted,
	FlagFields,
	FlagStore,
	Listed,
	Refusal,
	StoredCohort,
	StoredFlag,
	Written,
} from "./store.ts";
export { type CloudflareLocation, geoipProperties } from "./geo.ts";
export {
	AD_PARAMETERS,
	CLICK_ID_KINDS,
	DEVICES,
	isRequestKey,
	type PageFacts,
	REFERRER_CLASSES,
	type ReferrerClass,
	REQUEST_PREFIX,
	REQUEST_PROPERTIES,
	type RequestFacts,
	type RequestPlace,
	type RequestPropertySpec,
	readPage,
	requestPropertiesOf,
} from "./request.ts";
export { pagePath, routeMatches } from "./routes.ts";
export { type Runtime, runtimeOf } from "./runtime.ts";
export {
	answerFlags,
	answerFrom,
	type Evaluable,
	type FlagsAsk,
	type FlagsPort,
	FlagsRequestError,
	linksOfParam,
	linksParamOf,
	readFlagsRequest,
	readLinksKept,
	ROUTE_LINKS_PARAM,
} from "./serve.ts";
export {
	answerLocally,
	indexNowKeyOf,
	type LocalAnswer,
	type LocalFeed,
	LOCAL_FEED_VERSION,
	localFeed,
	readLocalFeed,
} from "./local.ts";
export { INDEXNOW_KEY } from "./indexnow.ts";
export {
	decodePreviewKey,
	EDIT_PREFIX,
	EDIT_SESSION_DEFAULT_SECONDS,
	EDIT_SESSION_MAX_SECONDS,
	type EditGrant,
	editorOriginOk,
	encodePreviewKey,
	isEditToken,
	mintEditSession,
	mintPreview,
	PREVIEW_DEFAULT_SECONDS,
	PREVIEW_EXIT,
	PREVIEW_MAX_SECONDS,
	PREVIEW_MIN_SECONDS,
	PREVIEW_PARAMETER,
	type PreviewGrant,
	type PreviewRefusal,
	previewKeyFor,
	readEditSession,
	readPreview,
} from "./preview.ts";
export {
	isPagePreview,
	PAGE_PREVIEW_PARAMETER,
	type PagePreviewGrant,
	readPagePreview,
} from "./pagepreview.ts";
export {
	type ComparedText,
	NEAR_DUPLICATE_FAIL,
	NEAR_DUPLICATE_WARN,
	type NearDuplicate,
	type NearDuplicateOptions,
	nearDuplicates,
	proseOf,
} from "./neardup.ts";
export {
	type PageContent,
	type PageIndexEntry,
	type PageSection,
	pageCanonical,
	pageHash,
} from "./pages.ts";
