/**
 * Cookieless mode without the Workers runtime: everything but the Durable
 * Object, for the router, the API and Node.
 */

export type { CarriedVisit } from "./carry.ts";
export { carryKeyFor, decodeCarryKey, encodeCarryKey, openCarry, sealCarry } from "./carry.ts";
export type {
	BeforeAnswer,
	ConsentAnswer,
	ConsentRequired,
	ConsentRule,
	CookielessPolicy,
	CountingMode,
	PrivacySignalRule,
	StrictCounting,
} from "./consent.ts";
export {
	actingStrictCountries,
	COOKIE_COUNTRIES,
	COUNT_ID_PROPERTY,
	CONSENT_COUNTRIES,
	consentFor,
	consentRuleOf,
	cookielessTreatment,
	countingFor,
	countsByCountry,
	DEFAULT_BEFORE_ANSWER,
	DEFAULT_COOKIELESS_POLICY,
	DEFAULT_PRIVACY_SIGNAL,
	DEFAULT_STRICT_COUNTING,
	STRICT_COUNTRIES,
	countryCode,
	HASH_COUNTRIES,
	isCountId,
	keepsVisit,
	namedCountry,
	readConsentRule,
	sendsPrivacySignal,
	truncatedAddress,
	VISIT_COUNTRIES,
	visitorCountry,
} from "./consent.ts";
export type { EdgeCookieless, EdgeCookielessInput } from "./edge.ts";
export { edgeCookielessId, projectSaltsFor, readEdgeCookieless } from "./edge.ts";
export type { CookielessFlagsId, CookielessFlagsInput } from "./flags.ts";
export { cookielessDistinctId } from "./flags.ts";
export {
	baseHashToDeviceId,
	COOKIELESS_EXTRA_PROPERTY,
	createStatelessSessionId,
	doHash,
	extractRootDomain,
	hashToDistinctId,
	isCalendarDateValid,
	saltWindow,
	toStartOfDayInTimezoneSafe,
	toYYYYMMDDInTimezoneSafe,
	unpadded,
	uuidv7,
} from "./hash.ts";
export type { HashScheme, RelayKind, SaltKind, VisitorNetwork } from "./identity.ts";
export {
	addressForHash,
	CURRENT_SCHEME,
	inputsForHash,
	isRelayNetwork,
	networkOf,
	POSTHOG_SCHEME,
	RELAY_ASNS,
	RELAY_NETWORKS,
	relayKindOf,
	saltKindOf,
	schemeOf,
	userAgentForHash,
} from "./identity.ts";
export { projectSaltFor, saltForHash } from "./project-salt.ts";
export { MemoryCookielessStore, MemoryStateStorage } from "./memory.ts";
export type { Session, StateStorage, Track, Tracked } from "./state.ts";
export { SESSION_INACTIVITY_MS, track } from "./state.ts";
export type {
	CookielessContext,
	CookielessMode,
	CookielessProcessorOptions,
	CookielessStore,
	DaySalt,
} from "./step.ts";
export {
	applyCookieless,
	cookielessProcessor,
	DEFAULT_COOKIELESS_MODE,
	stripPIIProperties,
} from "./step.ts";
