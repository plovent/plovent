/**
 * The HTTP surface a PostHog SDK sees. Shared by both deploy shapes — the only
 * difference between them is how `IngestDeps` gets built.
 *
 * Current SDKs disagree about paths — posthog-js uses `/e/`, the server SDKs
 * `/batch/`, PostHog's documented capture API `/i/v0/e/` — so all three carry
 * the same payload. What no current SDK uses is not routed: `/decide/`, which
 * posthog-js replaced with `/flags/` in 2025 (only the deprecated posthog-java
 * still calls it), and the Mixpanel-era `/capture/`, `/track/` and `/engage/`.
 * See decode.ts for the payload forms left out on the same terms.
 */

import {
	type CookielessMode,
	type CookielessStore,
	type ConsentRequired,
	consentFor,
	keepsVisit,
	consentRuleOf,
	actingStrictCountries,
	type CookielessPolicy,
	type CountingMode,
	cookielessDistinctId,
	cookielessTreatment,
	countingFor,
	type PrivacySignalRule,
	cookielessProcessor,
	countryCode,
	DEFAULT_BEFORE_ANSWER,
	DEFAULT_COOKIELESS_POLICY,
	namedCountry,
	carryKeyFor,
	networkOf,
	openCarry,
	sealCarry,
	sendsPrivacySignal,
	STRICT_COUNTRIES,
	DEFAULT_STRICT_COUNTING,
	type VisitorNetwork,
	visitorCountry,
} from "@plovent/cookieless/portable";
import {
	answerFlags,
	type Definitions,
	type FlagsAsk,
	type FlagsPort,
	FlagsRequestError,
	type RequestPlace,
	readFlagsRequest,
	requestPropertiesOf,
	runtimeOf,
	type StoredFlag,
} from "@plovent/flags/portable";
import {
	type BotFilter,
	type BotSample,
	type BotTally,
	type BotVerdict,
	type EventOutcome,
	type GeoContext,
	type IngestDeps,
	IngestError,
	type IngestResult,
	ingest,
	keepsEvent,
	payloadToken,
	sampleOf,
	type Tenant,
	type TenantQuota,
	type TenantResolver,
} from "@plovent/ingest";
import {
	AD_OPT_OUT_COUNTRIES,
	adPartnersOf,
	ARM_SEPARATOR,
	type IngestionWarning,
	RECORDINGS_PER_ARM,
} from "@plovent/schema";
import {
	AI_LIMITS,
	ANALYTICS_LIMITS,
	billingLimited,
	capturePerformanceConfig,
	captureOk,
	COOKIELESS_SENTINEL,
	corsHeaders,
	type DecodeLimits,
	decodeRequest,
	decodeJson,
	errorResponse,
	FLAGS_LIMITS,
	flagsRateLimited,
	flagsResponse,
	isCookieless,
	OTLP_PATHS,
	onlyAiEvents,
	otlpOk,
	otlpRejected,
	parseSentAtQueryParam,
	preflight,
	rateLimited,
	readOtlpExport,
	readV1Batch,
	readV1Context,
	configTokenProblem,
	type RemoteConfigOptions,
	type ReplayTeamSettings,
	remoteConfigResponse,
	remoteConfigScriptResponse,
	HEATMAPS_CONFIG,
	sessionRecordingConfig,
	V1_AI_LIMITS,
	V1_AI_PATHS,
	V1_LIMITS,
	V1_PATHS,
	V1Error,
	type V1Outcome,
	type WireEvent,
	withNameAskable,
	v1ErrorResponse,
	v1Preflight,
	v1Response,
	WireDecodeError,
	type WirePayload,
} from "@plovent/wire-posthog";
import {
	askedFromBrowser,
	askingBot,
	type BotReason,
	type BotRequest,
	botRequestOf,
	type CloudflareBotVerdict,
	cloudflareVerdictOf,
	markedEvent,
	requestBotName,
	screenEvent,
	senderOf,
} from "./bots.ts";
import {
	BEACON_PATH,
	BEACON_SCRIPT_FORMER_PATH,
	BEACON_SCRIPT_PATH,
	beaconAnswer,
	beaconBatch,
	beaconScriptResponse,
} from "./beacon.ts";
import { SERVED_PATH, type ServedCounter, servedPage } from "./served.ts";
import { clientAddress, type IngestLimits, type RateLimited } from "./limits.ts";
import { handleRecordings, type RecordingsPort } from "./recordings.ts";
import { handleScript, isScriptPath, type ScriptFetcher } from "./scripts.ts";
import { v2Details, v3Records } from "./records.ts";

/**
 * Every path that carries events in the first protocol. All equivalent, but
 * that `/i/v0/ai/batch/` takes AI-sized batches. It stays only because
 * posthog-node and posthog-python still send AI events there; it goes once
 * they move to `/i/v1/ai/events`.
 */
const CAPTURE_PATHS = new Set([
	"/e",
	"/e/",
	"/i/v0/e",
	"/i/v0/e/",
	"/batch",
	"/batch/",
	"/i/v0/ai/batch",
	"/i/v0/ai/batch/",
]);

/** The AI endpoint of the first protocol, which takes AI-sized batches. */
const V0_AI_PATHS = new Set(["/i/v0/ai/batch", "/i/v0/ai/batch/"]);

const FLAGS_PATHS = new Set(["/flags", "/flags/"]);

/** Session replay's recordings (REPLAY.md). */
const SNAPSHOT_PATHS = new Set(["/s", "/s/"]);

export interface EdgeOptions {
	deps: IngestDeps;
	/** Each capture answer says where its time went, in a `Server-Timing` header: for measuring. */
	serverTiming?: boolean;
	/**
	 * For measuring the deduplicator against none on one deployment: a capture
	 * request sent with `X-Plovent-Dedupe: off` skips it. Only while measuring:
	 * such a request's copies are stored.
	 */
	dedupeBypass?: boolean;
	/**
	 * Where a capture request's batch goes to be ingested, where the
	 * deployment ingests behind a queue (ARCHITECTURE.md §2): the request is
	 * answered once `handoff` has taken it, its project checked first as
	 * ingest would, and the queue's consumer ingests it (`ingestCaptured`).
	 * It is handed the project that check admitted, as read then. Unset, each
	 * batch is ingested inline, before the answer, as the conformance harness
	 * and hosted ingest do.
	 */
	handoff?: (batch: CapturedBatch, tenant: Tenant) => Promise<void>;
	/**
	 * The ingest lab only: a capture request's
	 * `X-Plovent-Lab-Arm` names how its batch is ingested, in place of
	 * `handoff`. Unset, or an arm not named here, as the deployment does.
	 */
	lab?: Record<string, LabArm>;
	/**
	 * A queue consumer's batch, the same object for each of its messages:
	 * their exceptions' issues are linked in one call a project
	 * (`@plovent/error-tracking`'s `links.ts`). Never shared across requests.
	 */
	batch?: object;
	/** For non-blocking work; `ctx.waitUntil` in a Worker. */
	waitUntil?: (promise: Promise<unknown>) => void;
	/** Feature flags, for a project, where the deployment has them (FLAGS.md). */
	flags?: (project: string) => FlagsPort;
	/**
	 * Where recordings are kept, where the deployment keeps them (REPLAY.md).
	 * Without it, `/s/` tells every SDK it is over quota, and remote config
	 * says recording is off.
	 */
	recordings?: RecordingsPort;
	/**
	 * How the scripts posthog-js loads from here are fetched from npm: `fetch`,
	 * cached by Cloudflare, unless a test says otherwise.
	 */
	fetchScript?: ScriptFetcher;
	/**
	 * The suppression rules posthog-js applies itself, for a project, where
	 * the deployment tracks errors: remote config's `errorTracking`.
	 */
	exceptionRules?: (project: string) => Promise<Record<string, unknown>[]>;
	/**
	 * PostHog's cookieless mode (API.md §5.46), where the deployment keeps its
	 * salts: each capture's cookieless events under their daily hash, and
	 * `/flags` evaluating a cookieless visitor under the same id. Without it,
	 * a cookieless event is dropped, and `/flags` evaluates the sentinel, as
	 * PostHog does with cookieless mode off everywhere.
	 */
	cookieless?: CookielessOptions;
	/**
	 * The visitor's network, where the request's own `cf` is not the
	 * visitor's: a first-party proxy passing on its visitor's ASN and
	 * organisation. Cookieless mode groups a relay network's addresses by it
	 * (`@plovent/cookieless`'s `identity.ts`). Unset, the request's
	 * `cf.asn` and `cf.asOrganization`; null, none, every address hashed as
	 * a home's or a phone's.
	 */
	network?: VisitorNetwork | null;
	/**
	 * The project a trusted proxy's secret is for, where the request came
	 * through one (API.md §5.46): a request naming another project's token is
	 * refused, 401 `invalid_proxy_secret`, as the proxy may make up visitors'
	 * addresses for its own project alone.
	 */
	proxiedFor?: string;
	/**
	 * The request is a visitor's, passed on by their site's own server through
	 * the `Site` entrypoint or with a proxy secret: what may count a page served
	 * (`served.ts`).
	 */
	passedOn?: boolean;
	/** Where pages served are counted (`served.ts`): absent, each is taken and counted nowhere. */
	served?: ServedCounter;
	/**
	 * Where the host of a page served is kept as one of the site's own
	 * (`@plovent/flags`' `siteHostRegistry`, API.md §5.16): told only of a
	 * count the site's own server passed on, for its own project. Absent,
	 * none is kept.
	 */
	siteHosts?: { see(project: string, host: string): void };
	/**
	 * The rate limits capture, flags and replay are held to (API.md §3.10),
	 * where the deployment has bound them: `rateLimits` over Workers Rate
	 * Limiting. Without it, none.
	 */
	limits?: IngestLimits;
	/**
	 * Bot filtering at capture (API.md §4.9), where the deployment runs it:
	 * each event of a bot left out or marked by its project's `bot_filter`,
	 * and what was, with what the rate limits refused, counted toward the
	 * project's audit through the meter. Without it, no event is read for
	 * bots, and nothing is counted.
	 */
	bots?: BotOptions;
}

/** What the deployment says of a request, for bot filtering (`bots.ts`). */
export interface BotOptions {
	/**
	 * The request is a visitor's own, from the internet or passed on by
	 * their site's first-party proxy; false for a site's own server through
	 * the `Site` entrypoint, whose headers and network are its own.
	 */
	visitor: boolean;
	/**
	 * Cloudflare Bot Management's verdict on the visitor, where the
	 * request's own `cf` is not theirs: a first-party proxy passing on its
	 * visitor's. Unset, the request's own `cf.botManagement`; null, none.
	 */
	cloudflare?: CloudflareBotVerdict | null;
}

/** What capture does with a bot's events where a project says nothing (API.md §4.9). */
export const DEFAULT_BOT_FILTER: BotFilter = "drop";

/** What cookieless mode is run with, beside each request's address and user agent. */
export interface CookielessOptions {
	store: CookielessStore;
	/** A project's `cookieless_server_hash_mode`; throws where it cannot be read. */
	mode(project: string): Promise<CookielessMode>;
	/** A project's time zone, for a visitor whose own is unknown. */
	timezone(project: string): string;
	/**
	 * A project's consent settings, which say how a visitor's cookieless events
	 * are kept by their country (`CookielessPolicy`); throws where they cannot
	 * be read. Without it, the defaults.
	 */
	policy?(project: string): Promise<CookielessPolicy>;
	/** Where ingestion warnings go, off the response path. */
	warn?: (project: string, warnings: IngestionWarning[]) => void;
}

/**
 * Where PostHog's SDK protocol is served: its own paths, at its own versions,
 * under this prefix, so an SDK's host setting names it
 * (`https://analytics.example.com/posthog`). The rest of the root is ours
 * (API.md §3.1).
 */
export const POSTHOG_PREFIX = "/posthog";

/**
 * Paths PostHog's SDKs reach at the root whatever their host setting says.
 * posthog-ruby's capture keeps only the host of its URL (`transport.rb`), so
 * its batches come to `/batch/`; its flags keep the prefix.
 */
const ROOT_PATHS = new Set(["/batch", "/batch/"]);

/** The PostHog path a request asks for, or null for one outside PostHog's protocol. */
function posthogPath(pathname: string): string | null {
	if (pathname.startsWith(`${POSTHOG_PREFIX}/`)) return pathname.slice(POSTHOG_PREFIX.length);
	return ROOT_PATHS.has(pathname) ? pathname : null;
}

/**
 * A trusted proxy's refusal (API.md §5.46): PostHog's JSON error, code
 * `invalid_proxy_secret`, so a proxy sent with the wrong secret is noticed
 * rather than its visitors run together.
 */
export function invalidProxySecret(request: Request, detail: string): Response {
	return flagsAuthError(request, "invalid_proxy_secret", detail);
}

/**
 * Whether `handleRequest` has a route for a path: PostHog's capture, flags,
 * beacon, recordings, scripts, remote config and the endpoints it answers
 * empty, under `/posthog` or at the root PostHog's SDKs reach. Its root and
 * health check are left out, as is every path it answers 404. What a
 * deployment answers at once, before any other route of its own, none of
 * which takes one of these paths (edge-self's `src/index.ts`).
 */
export function isEdgePath(pathname: string): boolean {
	const path = posthogPath(pathname);
	if (path === null) return false;
	return (
		V1_PATHS.has(path) ||
		V1_AI_PATHS.has(path) ||
		CAPTURE_PATHS.has(path) ||
		path === BEACON_PATH ||
		path === BEACON_SCRIPT_PATH ||
		path === BEACON_SCRIPT_FORMER_PATH ||
		path === SERVED_PATH ||
		OTLP_PATHS.has(path) ||
		FLAGS_PATHS.has(path) ||
		SNAPSHOT_PATHS.has(path) ||
		isScriptPath(path) ||
		CONFIG_PATH.test(path) ||
		SURVEYS_PATHS.has(path) ||
		path === "/api/early_access_features" ||
		path === "/api/early_access_features/" ||
		path === "/api/web_experiments" ||
		path === "/api/web_experiments/" ||
		path.startsWith("/api/product_tours")
	);
}

/** A project's remote config, as posthog-js asks for it: `/array/<token>/config`, and as a script. */
const CONFIG_PATH = /^\/array\/([^/]*)\/config(\.js)?$/;

export async function handleRequest(request: Request, options: EdgeOptions): Promise<Response> {
	if (options.proxiedFor !== undefined) return heldToProxy(request, options, options.proxiedFor);
	const url = new URL(request.url);
	if (url.pathname === "/" || url.pathname === "/_health") {
		return new Response(JSON.stringify({ service: "plovent", status: "ok" }), {
			status: 200,
			headers: { "content-type": "application/json" },
		});
	}
	const path = posthogPath(url.pathname);
	if (path === null) return errorResponse(request, 404, "Not found");

	// PostHog's v1 protocol keeps its own CORS, and takes POST only.
	if (V1_PATHS.has(path) || V1_AI_PATHS.has(path)) {
		if (request.method === "OPTIONS") return v1Preflight(request);
		if (request.method !== "POST") return errorResponse(request, 405, "Method not allowed");
		return handleV1Capture(request, options, V1_AI_PATHS.has(path));
	}

	// Preflight first: an SDK that cannot preflight cannot send anything at all,
	// and uncompressed JSON POSTs always preflight.
	if (request.method === "OPTIONS") return preflight(request);

	if (CAPTURE_PATHS.has(path)) {
		return handleCapture(request, options, V0_AI_PATHS.has(path) ? AI_LIMITS : ANALYTICS_LIMITS);
	}

	// A page's view as its beacon reports it, taken as the batch it is (beacon.ts); and its script.
	if (path === BEACON_PATH) {
		const batch = await beaconBatch(request, (token) => beaconCounting(token, options));
		if (batch instanceof Response) return batch;
		return beaconAnswer(await handleCapture(batch.request, options, ANALYTICS_LIMITS), batch.keep);
	}
	if (path === BEACON_SCRIPT_PATH || path === BEACON_SCRIPT_FORMER_PATH) {
		return beaconScriptResponse(request);
	}
	// A page a site's own server served, counted as a number (served.ts).
	if (path === SERVED_PATH) return servedPage(request, options);

	if (OTLP_PATHS.has(path)) return handleOtlp(request, options);

	if (FLAGS_PATHS.has(path)) return handleFlags(request, options);

	if (SNAPSHOT_PATHS.has(path)) {
		return handleRecordings(request, options.deps, options.recordings, options.limits);
	}

	if (isScriptPath(path)) return handleScript(request, path, options.fetchScript);

	const configMatch = CONFIG_PATH.exec(path);
	if (configMatch)
		return handleRemoteConfig(request, options, configMatch[1] as string, !!configMatch[2]);

	// Endpoints whose features are off in v0. An empty, well-formed body stops
	// the SDK retrying and stops it logging errors at the customer.
	if (SURVEYS_PATHS.has(path)) return handleSurveys(request, options);
	if (path === "/api/early_access_features" || path === "/api/early_access_features/") {
		return handleFeatures(request, options);
	}
	if (path === "/api/web_experiments" || path === "/api/web_experiments/") {
		return handleWebExperiments(request, options);
	}
	if (path.startsWith("/api/product_tours")) return emptyJson(request, { product_tours: [] });

	return errorResponse(request, 404, "Not found");
}

/**
 * A trusted proxy's request, answered as any, but for its secret's project
 * alone: every route resolves its project through `tenants`, so a token of
 * another project resolves to none there, which every route refuses before
 * taking anything, and the refusal is then said as the secret's.
 */
async function heldToProxy(
	request: Request,
	options: EdgeOptions,
	project: string,
): Promise<Response> {
	const { tenants } = options.deps;
	let another = false;
	const held: TenantResolver = {
		byToken: async (token) => {
			const tenant = await tenants.byToken(token);
			if (tenant && tenant.project_id !== project) {
				another = true;
				return null;
			}
			return tenant;
		},
	};
	const { proxiedFor: _held, ...rest } = options;
	const response = await handleRequest(request, {
		...rest,
		deps: { ...options.deps, tenants: held },
	});
	if (!another) return response;
	await response.body?.cancel().catch(() => undefined);
	return invalidProxySecret(
		request,
		`this proxy secret is for project \`${project}\`, and the request names another project's token`,
	);
}

/**
 * The address, user agent and network cookieless mode hashes: the
 * request's, never what an event says; the network the deployment was
 * given for its visitor, else the request's own.
 */
function clientOf(request: Request, options: EdgeOptions): RequestSource["client"] {
	return {
		ip: request.headers.get("cf-connecting-ip"),
		userAgent: request.headers.get("user-agent"),
		network: options.network !== undefined ? options.network : networkOf(request.cf),
		// A site's own server passes its visitor's on (`@plovent/worker`'s `visitorHeaders`).
		signal: sendsPrivacySignal(request.headers),
	};
}

/**
 * The page a request came from, by its `Origin`, which a browser sets on a
 * capture request and a page cannot change; else its `Referer`'s origin.
 * Null for a server's request, which says neither.
 */
function pageOrigin(request: Request): string | null {
	const origin = request.headers.get("origin");
	if (origin && origin !== "null") return origin;
	const referer = request.headers.get("referer");
	if (!referer) return null;
	try {
		return new URL(referer).origin;
	} catch {
		return null;
	}
}

/**
 * What one request ingests with: the deployment's deps; error tracking told
 * the page the request came from, whose site's source maps it may fetch
 * (API.md §5.22); and cookieless mode's processor reading this request's
 * address and user agent (API.md §5.46), where the deployment keeps its
 * salts and the deps name none.
 */
function depsFor(request: Request, options: EdgeOptions): IngestDeps {
	const bypassed =
		options.dedupeBypass === true && request.headers.get("x-plovent-dedupe") === "off";
	const { dedupe: _skipped, ...undeduped } = options.deps;
	const arm = labArmOf(request, options);
	const given = bypassed ? undeduped : options.deps;
	return depsFrom(
		{ origin: pageOrigin(request), client: clientOf(request, options) },
		arm && "inline" in arm ? arm.inline(given) : given,
		options,
	);
}

/** What ingest reads of a request, besides its batch. */
interface RequestSource {
	/** The page it came from, for error tracking's in-app frames. */
	origin: string | null;
	/**
	 * What cookieless mode hashes. `network` is absent from a batch queued
	 * before it was carried, whose relay addresses are then hashed exact: as
	 * its day's salt says to anyway where that salt was made before
	 * addresses were grouped (`@plovent/cookieless`'s `HashScheme`).
	 */
	client: {
		ip: string | null;
		userAgent: string | null;
		network?: VisitorNetwork | null;
		/** Whether the visitor's browser sends its privacy signal; absent from a batch queued before, as none. */
		signal?: boolean;
	};
}

/**
 * A capture request's batch, handed off to be ingested elsewhere (the ingest
 * queue's consumer; a lab arm's object): with it travels what ingest reads of
 * the request, so `ingestCaptured` ingests it as the request would have.
 */
export interface CapturedBatch extends RequestSource {
	payload: WirePayload;
	/** Where the request came from, as Cloudflare placed it. */
	geo: GeoContext | null;
	/** When the edge took it, epoch milliseconds. */
	received: number;
}

/**
 * How a lab arm ingests: inline, with its own deps (no deduplicator, one
 * kind or another); or handed off, the request answered once `handoff` has
 * taken the batch.
 */
export type LabArm =
	| { inline: (deps: IngestDeps) => IngestDeps }
	| { handoff: (batch: CapturedBatch) => Promise<void> };

/** The lab arm a request names, where the deployment runs the lab. */
function labArmOf(request: Request, options: EdgeOptions): LabArm | undefined {
	if (!options.lab) return undefined;
	const name = request.headers.get("x-plovent-lab-arm");
	return name ? options.lab[name] : undefined;
}

/** Where a request's batch is handed off: its lab arm's, the deployment's queue, or nowhere (inline). */
function handoffOf(request: Request, options: EdgeOptions): EdgeOptions["handoff"] {
	const arm = labArmOf(request, options);
	if (arm) return "handoff" in arm ? arm.handoff : undefined;
	return options.handoff;
}

/**
 * A handed-off batch, ingested as its request would have been: where the
 * request came from, and on its clock, so an event's time is corrected for
 * its device's skew against when the edge took it, not when a queue let it
 * go, and its `ingested_at` is that time, as a request's is.
 */
export function ingestCaptured(batch: CapturedBatch, options: EdgeOptions): Promise<IngestResult> {
	const deps: IngestDeps = {
		...options.deps,
		...(batch.geo ? { geo: batch.geo } : {}),
		clock: { now: () => batch.received },
	};
	return ingest(batch.payload, depsFrom(batch, deps, options));
}

function depsFrom(source: RequestSource, given: IngestDeps, options: EdgeOptions): IngestDeps {
	const cookieless = options.cookieless;
	const exceptions = given.exceptions;
	const deps: IngestDeps = exceptions
		? {
				...given,
				exceptions: {
					process: (project, events) =>
						exceptions.process(project, events, {
							origin: source.origin,
							...(options.batch ? { batch: options.batch } : {}),
							...(given.waitUntil ? { waitUntil: given.waitUntil } : {}),
						}),
				},
			}
		: given;
	if (!cookieless || deps.cookieless) return deps;
	return {
		...deps,
		cookieless: cookielessProcessor({
			store: cookieless.store,
			mode: (project) => cookieless.mode(project),
			timezone: (project) => cookieless.timezone(project),
			...(cookieless.policy
				? {
						policy: (project: string) =>
							(cookieless.policy as NonNullable<CookielessOptions["policy"]>)(project),
					}
				: {}),
			// Placed by Cloudflare, as the batch's events are.
			request: { ...source.client, country: countryCode(deps.geo?.country) },
			...(cookieless.warn ? { warn: cookieless.warn } : {}),
		}),
	};
}

/**
 * Whether a request is over its project's rate limits (API.md §3.10): the
 * project its token names, held to them, its events counted as `limits.ts`
 * counts them. Null where it may go on: no limits bound, or a token no
 * project has, which is refused as it always was.
 */
async function overRate(
	request: Request,
	options: EdgeOptions,
	token: string | null,
	events: number,
	wires: readonly WireEvent[] = [],
	bytes = 0,
): Promise<RateLimited | null> {
	if (!options.limits || !token) return null;
	const tenant = await options.deps.tenants.byToken(token);
	if (!tenant?.enabled) return null;
	const limited = await options.limits.admit(tenant, request, events, bytes);
	// Counted in the project's audit, where the deployment keeps one: what was refused, and why.
	if (limited && options.bots && events > 0) {
		const reason: BotReason = limited.scope === "client" ? "rate_client" : "rate_project";
		const first = wires[0];
		const read = botRequestFor(request, options.bots, options);
		// By who sent the request: its user agent's name, and its network, whoever's it is.
		options.deps.meter.record(tenant.project_id, {
			events: 0,
			bytes_in: 0,
			do_touches: 0,
			bots: {
				counts: [{ verdict: "refused", reason, events }],
				names: [{ verdict: "refused", name: requestBotName(read) ?? reason, reason, events }],
				networks: [{ verdict: "refused", ...networkCounted(read.network), events }],
				samples: [botSample(first ?? {}, "refused", [reason], read)],
			},
		});
	}
	return limited;
}

async function handleCapture(
	request: Request,
	options: EdgeOptions,
	decodeLimits: DecodeLimits,
): Promise<Response> {
	try {
		const payload = await decodeRequest(request, decodeLimits);
		const limited = await overRate(
			request,
			options,
			payloadToken(payload),
			payload.events.length,
			payload.events,
			payload.bytes,
		);
		if (limited) return rateLimited(request, limited.retryAfter);
		const handoff = handoffOf(request, options);
		if (handoff) {
			// Its project is checked now, as ingest would: handed off, an
			// unknown or over-quota project would be answered taken and dropped.
			const admitted = await admittedForHandoff(payloadToken(payload), options);
			if (admitted === "over_limit") return billingLimited(request);
			if (admitted instanceof IngestError) throw admitted;
			// A batch all of whose visitors are left out is answered as taken, as it was.
			const events = screenedAtCapture(admitted, request, payload, options);
			if (events.length === 0 && payload.events.length > 0) return captureOk(request);
			// Taken once the queue has all of it: a send that fails is a 503,
			// which the SDK sends again, and what of it did go is then a copy,
			// which the deduplicator drops.
			const started = performance.now();
			await handoff(capturedOf(request, options, { ...payload, events }), admitted);
			return handedOff(captureOk(request), performance.now() - started, options);
		}
		const events = screenedAtCapture(
			await tenantOf(payloadToken(payload), options),
			request,
			payload,
			options,
		);
		if (events.length === 0 && payload.events.length > 0) return captureOk(request);
		const result = await ingest({ ...payload, events }, depsFor(request, options));
		await chargeStamped(request, options, payloadToken(payload), result, payload);

		// Over its daily quota (API.md §3.10): taken and dropped, as PostHog's
		// capture answers a billing limit, so no SDK sends it again.
		if (result.over_limit) return billingLimited(request);

		// v0 cannot say which events to send again, so any the sink refused
		// means the whole batch: a 503, which the SDK retries. Events that did
		// land are written twice; event_id is what deduplicates them.
		if (result.unsent > 0) return errorResponse(request, 503, "Temporarily unavailable");

		// An event too big to ever store gets PostHog's EventTooBig: 413 for the
		// request, after the rest of the batch is stored. posthog-node halves the
		// batch and sends it again until the event is alone, then drops it; its
		// resends of the rest are written twice, and event_id deduplicates them.
		// posthog-python and posthog-js drop the batch, which is already stored.
		// After the 503: a retry could still save the unsent.
		if (result.too_big > 0) {
			return errorResponse(request, 413, "maximum event size exceeded");
		}

		// Past what one request's events carry of their persons between them
		// (`STAMPED_MAX_BYTES`), after the events within it are stored. Where the
		// same batch sent again gets further (`advances`: the deduplicator drops
		// what was stored, and the rest are the ones stamped), the 503 every SDK
		// sends again, each send a request's worth more while the deduplicator
		// remembers the first (ten minutes): posthog-node's three (three seconds
		// apart), and the first seven of posthog-js's ten, whose wait doubles
		// from three seconds (posthog-js 1.435.6's `retry-queue`, @posthog/core
		// 1.55.3). Where it would not, the same events stored again and the
		// rest never, the 413 of an event too big: posthog-node halves its
		// batch until each half is within it; posthog-js and posthog-python
		// send no status below 500 again, so they keep what was stored and stop.
		if (result.too_many > 0) {
			return result.advances
				? errorResponse(request, 503, "Temporarily unavailable")
				: errorResponse(request, 413, "maximum person snapshot size exceeded");
		}

		return timed(captureOk(request), result, options);
	} catch (error) {
		return toResponse(request, error);
	}
}

/**
 * What a request's events carried of their persons, and what its heatmap
 * points took as rows, counted against its address's rate limit once ingest
 * has made them (API.md §3.10): capture knows a request's own bytes as it
 * admits it, never those, and a few small events of a person holding all
 * they may are megabytes of rows, as a few hundred points under one long URL
 * are. `admitted` is the request as `overRate` counted it. Nothing of this
 * request is refused for it; the address's next ones are, while it is past
 * its limit. Behind the queue the consumer charges it (ingest-queue.ts).
 */
async function chargeStamped(
	request: Request,
	options: EdgeOptions,
	token: string | null,
	result: Pick<IngestResult, "stamped_bytes" | "heatmap_bytes">,
	admitted: { events: readonly unknown[]; bytes: number },
): Promise<void> {
	const made = result.stamped_bytes + result.heatmap_bytes;
	if (!options.limits?.charge || !token || made <= 0) return;
	const tenant = await options.deps.tenants.byToken(token);
	if (!tenant) return;
	await options.limits.charge(
		tenant,
		clientAddress(request),
		made,
		admitted.events.length,
		admitted.bytes,
	);
}

/**
 * The project a batch is for, asked before it is handed off, or why ingest
 * would refuse it before reading it: its project unknown or disabled (thrown
 * as ingest throws it), or over its day's quota.
 */
async function admittedForHandoff(
	token: string | null,
	options: EdgeOptions,
): Promise<Tenant | IngestError | "over_limit"> {
	if (!token) return new IngestError("No project token in request", 401);
	const tenant = await options.deps.tenants.byToken(token);
	if (!tenant) return new IngestError("Unknown project token", 401);
	if (!tenant.enabled) return new IngestError("Project disabled", 403);
	return tenant.quota?.over_limit ? "over_limit" : tenant;
}

/**
 * How the project a beacon names counts its visitor before they answer
 * (`countingFor`), by where Cloudflare placed them, as ingest counts their
 * events: undefined where it names none, or its consent settings cannot be
 * read, so that no count cookie is kept on a guess.
 */
async function beaconCounting(
	token: string,
	options: EdgeOptions,
): Promise<CountingMode | undefined> {
	try {
		const tenant = await tenantOf(token, options);
		if (!tenant) return undefined;
		const policy = options.cookieless?.policy
			? await options.cookieless.policy(tenant.project_id)
			: DEFAULT_COOKIELESS_POLICY;
		return countingFor(countryCode(options.deps.geo?.country), policy);
	} catch {
		return undefined;
	}
}

/** The project a token names, where it has one; ingest refuses the rest as it always did. */
async function tenantOf(token: string | null, options: EdgeOptions): Promise<Tenant | null> {
	return token ? options.deps.tenants.byToken(token) : null;
}

/**
 * A batch's events without those of the visitors its project leaves out past
 * its budget (API.md §3.10), by ingest's own rule (`keepsEvent`), so they
 * cost no queue and no Worker reading it: what is handed on, or ingested
 * inline. Each counted toward the project's day as ingest counts one
 * (`sampled_out`), as taken, and only here, as ingest never sees it; and,
 * where none is left, the request's bytes, which ingest would have counted.
 * A cookieless event is left for ingest, which knows its visitor only once
 * it has their daily hash. Where the project keeps every visitor, or isn't
 * one ingest would take, the events as they came.
 */
function sampledAtCapture(
	tenant: Tenant | null,
	payload: Pick<WirePayload, "events" | "bytes">,
	options: EdgeOptions,
): WireEvent[] {
	return screenedAtCapture(tenant, null, payload, options);
}

/**
 * A batch's events as capture keeps them: a bot's left out or marked by its
 * project's filter (API.md §4.9), where the deployment reads bots and a
 * request is given; then those of the visitors the project leaves out past
 * its budget, as `sampledAtCapture` says. What was left out, of either, is
 * counted toward the project's day in one record, a bot's toward its audit
 * too, and, where none is left, the request's bytes, which ingest would
 * have counted. A project over its quota, or none ingest would take, keeps
 * its events as they came: ingest refuses them whole.
 */
function screenedAtCapture(
	tenant: Tenant | null,
	request: Request | null,
	payload: Pick<WirePayload, "events" | "bytes">,
	options: EdgeOptions,
): WireEvent[] {
	if (!tenant?.enabled || tenant.quota?.over_limit) return payload.events;
	const screened = request
		? botsAtCapture(tenant, request, payload.events, options)
		: { kept: payload.events, tally: undefined };
	const sample = sampleOf(tenant.sample);
	const kept =
		sample === 1
			? screened.kept
			: screened.kept.filter(
					(wire) => isCookieless(wire) || keepsEvent(tenant.project_id, wire, sample),
				);
	const sampledOut = screened.kept.length - kept.length;
	if (sampledOut > 0 || screened.tally) {
		options.deps.meter.record(tenant.project_id, {
			events: 0,
			bytes_in: kept.length === 0 ? payload.bytes : 0,
			do_touches: 0,
			...(sampledOut > 0 ? { sampled_out: sampledOut } : {}),
			...(screened.tally ? { bots: screened.tally } : {}),
		});
	}
	return kept;
}

/**
 * A batch's events read for bots (`bots.ts`), by the project's filter: a
 * certain bot's left out where it is `drop`, but an exception, which error
 * tracking sees whoever threw it, and an event its SDK was told to keep;
 * every other one that looks like a bot's kept marked. And what was done,
 * each event counted under its first reason, with the first of each to
 * show. Where the deployment reads no bots, or the project's filter is
 * `off`, the events as they came.
 */
function botsAtCapture(
	tenant: Tenant,
	request: Request,
	events: readonly WireEvent[],
	options: EdgeOptions,
): { kept: WireEvent[]; tally: BotTally | undefined } {
	const filter = tenant.bot_filter ?? DEFAULT_BOT_FILTER;
	if (!options.bots || filter === "off" || events.length === 0) {
		return { kept: [...events], tally: undefined };
	}
	const read = botRequestFor(request, options.bots, options);
	const kept: WireEvent[] = [];
	const counts = new Map<string, { verdict: BotVerdict; reason: string; events: number }>();
	const names = new Map<string, NonNullable<BotTally["names"]>[number]>();
	const networks = new Map<string, NonNullable<BotTally["networks"]>[number]>();
	const samples: BotSample[] = [];
	for (const wire of events) {
		const screen = screenEvent(wire, read);
		if (!screen) {
			kept.push(wire);
			continue;
		}
		const verdict: BotVerdict =
			filter === "drop" && screen.certain && !screen.labelled && wire.event !== "$exception"
				? "dropped"
				: "marked";
		if (verdict === "marked") kept.push(markedEvent(wire, screen.reasons));
		const reason = screen.reasons[0] as BotReason;
		// Counted by who sent it too: its name, else its reason; and its own network.
		const sender = senderOf(wire, read);
		const name = sender.name ?? reason;
		const named = names.get(`${verdict}\t${name}\t${reason}`);
		if (named) named.events += 1;
		else names.set(`${verdict}\t${name}\t${reason}`, { verdict, name, reason, events: 1 });
		const network = networkCounted(sender.network);
		const from = networks.get(`${verdict}\t${network.asn}`);
		if (from) from.events += 1;
		else networks.set(`${verdict}\t${network.asn}`, { verdict, ...network, events: 1 });
		const key = `${verdict} ${reason}`;
		const counted = counts.get(key);
		if (counted) {
			counted.events += 1;
			continue;
		}
		counts.set(key, { verdict, reason, events: 1 });
		samples.push(botSample(wire, verdict, screen.reasons, read));
	}
	return {
		kept,
		tally:
			counts.size > 0
				? {
						counts: [...counts.values()],
						names: [...names.values()],
						networks: [...networks.values()],
						samples,
					}
				: undefined,
	};
}

/** A network as the audit counts it: its ASN and organisation, each null where unknown. */
function networkCounted(network: VisitorNetwork | null): {
	asn: number | null;
	as_organization: string | null;
} {
	return {
		asn: network?.asn ?? null,
		as_organization: network?.asn != null ? shown(network.asOrganization, 200) : null,
	};
}

/** What is read of a request for bots: its visitor's network and Cloudflare's verdict, as given. */
function botRequestFor(request: Request, bots: BotOptions, options: EdgeOptions): BotRequest {
	return botRequestOf(
		request,
		bots.visitor,
		clientOf(request, options).network ?? null,
		bots.cloudflare !== undefined ? bots.cloudflare : cloudflareVerdictOf(request.cf),
	);
}

/** Text from an event kept to show, cut to `max` characters; null for none. */
function shown(value: unknown, max: number): string | null {
	if (typeof value !== "string" || value === "") return null;
	return value.length > max ? value.slice(0, max) : value;
}

/**
 * One event as the audit shows it: what it was, its user agent and host,
 * and where it came from, never its visitor's address or distinct id.
 */
function botSample(
	wire: WireEvent,
	verdict: BotVerdict,
	reasons: readonly BotReason[],
	read: BotRequest,
): BotSample {
	const properties = wire.properties ?? {};
	return {
		at: Date.now(),
		verdict,
		reasons: [...reasons],
		// As ingest names the event it stores, where it stores it: no NUL in it.
		event: shown(withNameAskable(wire).event, 200),
		lib: shown(properties.$lib, 100),
		user_agent: shown(properties.$raw_user_agent, 500) ?? shown(read.userAgent, 500),
		host: shown(properties.$host, 200),
		country: read.country,
		asn: read.network?.asn ?? null,
		as_organization: shown(read.network?.asOrganization, 200),
		cloudflare_score: read.cloudflare?.score ?? null,
	};
}

function capturedOf(request: Request, options: EdgeOptions, payload: WirePayload): CapturedBatch {
	return {
		payload,
		origin: pageOrigin(request),
		client: clientOf(request, options),
		geo: options.deps.geo ?? null,
		received: Date.now(),
	};
}

/** `response`, saying how long the batch took to hand off, where the deployment measures it. */
function handedOff(response: Response, ms: number | undefined, options: EdgeOptions): Response {
	if (!options.serverTiming || ms === undefined) return response;
	response.headers.append("server-timing", `handoff;dur=${ms.toFixed(1)}`);
	return response;
}

function timed(
	response: Response,
	result: IngestResult | undefined,
	options: EdgeOptions,
): Response {
	const timings = result?.timings;
	if (!options.serverTiming || !timings) return response;
	response.headers.append(
		"server-timing",
		`dedupe;dur=${timings.dedupe.toFixed(1)}, sink;dur=${timings.sink.toFixed(1)}, ingest;dur=${timings.total.toFixed(1)}`,
	);
	return response;
}

/**
 * PostHog's Capture V1: validate the request and each event, send the events
 * that pass through the same pipeline as v0, and answer for every event by its
 * uuid. An event the sink did not take is `retry`, so the SDK sends back just
 * those — v0's whole-batch retry, which writes the rest twice, is not needed.
 */
async function handleV1Capture(
	request: Request,
	options: EdgeOptions,
	aiOnly: boolean,
): Promise<Response> {
	try {
		const context = readV1Context(request.headers);
		const batch = await readV1Batch(request, context, aiOnly ? V1_AI_LIMITS : V1_LIMITS);
		const events = aiOnly ? onlyAiEvents(batch.events) : batch.events;
		const kept = events.flatMap((event) => (event.wire ? [event.wire] : []));
		const limited = await overRate(
			request,
			options,
			context.token,
			events.length,
			kept,
			batch.bytes,
		);
		if (limited) {
			throw new V1Error(
				"rate_limited",
				429,
				"rate limited",
				"Rate limit exceeded: too many requests for this project, or from this address.",
				limited.retryAfter,
			);
		}

		let outcomes = new Map<string, EventOutcome>();
		let ingested: IngestResult | undefined;
		let handoffMs: number | undefined;
		const handoff = handoffOf(request, options);
		// An event whose visitor is left out is answered `ok`, as ingest's drop of it was.
		if (kept.length > 0 && handoff) {
			const admitted = await admittedForHandoff(context.token, options);
			if (admitted === "over_limit") {
				throw new V1Error(
					"billing_limit_exceeded",
					402,
					"billing limit exceeded",
					"Billing quota exceeded. Events are being dropped.",
				);
			}
			if (admitted instanceof IngestError) throw admitted;
			const sampled = screenedAtCapture(
				admitted,
				request,
				{ events: kept, bytes: batch.bytes },
				options,
			);
			if (sampled.length > 0) {
				const started = performance.now();
				await handoff(
					capturedOf(request, options, {
						token: context.token,
						events: sampled,
						sent_at: context.sentAt,
						bytes: batch.bytes,
						force_personless: batch.personless,
					}),
					admitted,
				);
				handoffMs = performance.now() - started;
			}
		} else if (kept.length > 0) {
			const sampled = screenedAtCapture(
				await tenantOf(context.token, options),
				request,
				{ events: kept, bytes: batch.bytes },
				options,
			);
			const result =
				sampled.length > 0
					? await ingest(
							{
								token: context.token,
								events: sampled,
								sent_at: context.sentAt,
								bytes: batch.bytes,
								force_personless: batch.personless,
							},
							depsFor(request, options),
						)
					: undefined;
			if (result)
				await chargeStamped(request, options, context.token, result, {
					events,
					bytes: batch.bytes,
				});
			if (result?.over_limit) {
				throw new V1Error(
					"billing_limit_exceeded",
					402,
					"billing limit exceeded",
					"Billing quota exceeded. Events are being dropped.",
				);
			}
			if (result) outcomes = result.outcomes;
			ingested = result;
		}

		return handedOff(
			timed(
				v1Response(
					request,
					events.map((event) => ({
						uuid: event.uuid,
						outcome: event.wire
							? afterIngest(event.outcome, outcomes.get(event.uuid))
							: event.outcome,
					})),
				),
				ingested,
				options,
			),
			handoffMs,
			options,
		);
	} catch (error) {
		return v1ErrorResponse(request, asV1Error(error));
	}
}

/** What the pipeline did to an event that passed validation, as v1 says it. */
function afterIngest(validated: V1Outcome, outcome: EventOutcome | undefined): V1Outcome {
	if (outcome === "unsent") return { result: "retry", details: "not_persisted" };
	// Too big to ever store: as PostHog answers an event its broker refuses.
	if (outcome === "too_big") return { result: "drop", details: "event_too_big" };
	// Past what one request's events carry of their persons: asked for again, by
	// itself, as Capture V1 can ask, and stored by the request that brings it.
	if (outcome === "too_many") return { result: "retry", details: "not_persisted" };
	// An identity event that asked for no person is dropped in ingestion, as
	// PostHog's is (`normalize-process-person-flag-step.ts`), after its capture
	// has answered `ok`: server SDKs send exactly that for `identify()` without
	// an id (sdk-specs `server-identify-id-fallback`), and posthog-go 2 and
	// posthog-rs 1 would report a `drop` as a failure.
	return validated;
}

function asV1Error(error: unknown): V1Error {
	if (error instanceof V1Error) return error;
	if (error instanceof IngestError) {
		// An unknown or disabled project: v1 has one answer for both.
		return new V1Error(
			"invalid_api_token",
			401,
			`API token is not valid: ${error.message}`,
			"The provided API token is not valid.",
		);
	}
	console.error("v1 capture failed", error);
	return new V1Error("service_unavailable", 503, "service unavailable", "Service Unavailable");
}

/**
 * Status codes carry meaning to the SDKs, and the wrong one loses data:
 * 4xx makes posthog-js drop events permanently, 5xx makes it retry, and 413
 * makes posthog-node halve its batch rather than give up on it — though not
 * posthog-python, which drops it (see `DecodeLimits`).
 */
function toResponse(request: Request, error: unknown): Response {
	if (error instanceof WireDecodeError) {
		return errorResponse(request, error.status, error.message);
	}
	if (error instanceof IngestError) {
		return errorResponse(request, error.status, error.message);
	}
	// Anything unrecognised is treated as transient. Being wrong in this
	// direction costs a retry; being wrong the other way costs the customer's data.
	return errorResponse(request, 503, "Temporarily unavailable");
}

/** These are fetched by the browser SDK, so they need CORS like any other route. */
/** The request's `X-Request-Id` if it is a UUID, as PostHog's service keeps it; else a new one. */
function requestIdOf(request: Request): string {
	const given = request.headers.get("x-request-id");
	return given && /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(given)
		? given
		: crypto.randomUUID();
}

/** PostHog's JSON error, as its `/flags` service answers a 401. */
function flagsAuthError(request: Request, code: string, detail: string): Response {
	return new Response(JSON.stringify({ type: "authentication_error", code, detail, attr: null }), {
		status: 401,
		headers: { "content-type": "application/json", ...corsHeaders(request) },
	});
}

/** What remote config says of a project's flags, surveys and exceptions, from the definitions' copy. */
interface Published {
	hasFeatureFlags: boolean;
	/** posthog-js's switch: the running surveys, or false for none, or for a project not opted in. */
	surveys: Record<string, unknown>[] | false;
	/** The project's `autocapture_exceptions_opt_in`. */
	autocaptureExceptions: boolean;
	/** The project's `autocapture_opt_out`: click autocapture off. */
	autocaptureOptOut: boolean;
	/** The suppression rules posthog-js applies, PostHog's client-safe ones. */
	suppressionRules: Record<string, unknown>[];
	/** The project's replay settings, which its `sessionRecording` block is built from. */
	replay: ReplayTeamSettings;
	/**
	 * Each running experiment's flag and its variants' keys, by flag: the arms
	 * remote config asks the recorder to record past the sample rate until
	 * each has its day's recordings (API.md §5.8).
	 */
	experimentArms: Record<string, string[]>;
	/** The project's `capture_performance_opt_in`. */
	capturePerformance: boolean;
	/** The project's `consent_required` and `consent_required_unknown_country` (API.md §5.46). */
	consentRequired: ConsentRequired;
	consentRequiredUnknownCountry: boolean;
	/** The project's `consent_privacy_signal`. */
	consentPrivacySignal: PrivacySignalRule;
	/**
	 * The ad platforms its running conversions destinations send to, by name
	 * (`adPartnersOf`): where any is, the consent banner asks about advertising.
	 */
	adPartners: string[];
	/**
	 * The project's `consent_visit_countries`, as set, null for the default;
	 * and the countries it reads strictly, as what acts
	 * (`actingStrictCountries`): none unless it counts by country.
	 */
	consentVisitCountries: string[] | null;
	consentStrictCountries: string[] | null;
	/** How the project counts before an answer (`cookielessPolicyOf`): remote config's `consent.count`. */
	counting: CookielessPolicy;
	/** Whether a running experiment keeps cookieless visits (`visits`, API.md §5.46). */
	keepsVisits: boolean;
}

const NOTHING_PUBLISHED: Published = {
	hasFeatureFlags: false,
	surveys: false,
	autocaptureExceptions: false,
	autocaptureOptOut: false,
	suppressionRules: [],
	replay: {},
	experimentArms: {},
	capturePerformance: false,
	// Consent's defaults: the default countries, and an unknown country asked.
	consentRequired: null,
	consentRequiredUnknownCountry: true,
	consentPrivacySignal: "count",
	adPartners: [],
	consentVisitCountries: null,
	consentStrictCountries: null,
	counting: {
		required: null,
		unknownCountry: true,
		strictCountries: STRICT_COUNTRIES,
		strictCounting: DEFAULT_STRICT_COUNTING,
		privacySignal: "count",
	},
	keepsVisits: false,
};

/**
 * A project's cookieless policy from its flags' definitions (API.md §5.46):
 * where its visitors are asked, its strict countries and how they are
 * counted, its privacy signal's rule, and where it counts by the hash and
 * by the count cookie, each its default where unset. What ingest and
 * `/flags` count a visitor not yet asked by (`countingFor`).
 */
export function cookielessPolicyOf(
	definitions: Pick<
		Definitions,
		| "consentRequired"
		| "consentRequiredUnknownCountry"
		| "consentBeforeAnswer"
		| "consentStrictCountries"
		| "consentStrictCounting"
		| "consentPrivacySignal"
		| "consentHashCountries"
		| "consentCookieCountries"
	>,
): CookielessPolicy {
	return {
		// As PostHog's cookieless mode counts everyone, unless the project counts by country.
		beforeAnswer: definitions.consentBeforeAnswer === "by_country" ? "by_country" : "hash",
		required: definitions.consentRequired ?? null,
		unknownCountry: definitions.consentRequiredUnknownCountry !== false,
		strictCountries: definitions.consentStrictCountries ?? STRICT_COUNTRIES,
		strictCounting: definitions.consentStrictCounting ?? DEFAULT_STRICT_COUNTING,
		privacySignal: definitions.consentPrivacySignal === "refuse" ? "refuse" : "count",
		...(definitions.consentHashCountries
			? { hashCountries: definitions.consentHashCountries }
			: {}),
		...(definitions.consentCookieCountries
			? { cookieCountries: definitions.consentCookieCountries }
			: {}),
	};
}

async function publishedOf(
	port: FlagsPort | undefined,
	rules?: () => Promise<Record<string, unknown>[]>,
): Promise<Published> {
	// None where they cannot be read: posthog-js then suppresses nothing itself.
	const suppressionRules = rules ? await rules().catch(() => []) : [];
	// No flags object, so no settings: every project's are the defaults, exception
	// autocapture on among them (API.md §5.16).
	if (!port) return { ...NOTHING_PUBLISHED, autocaptureExceptions: true, suppressionRules };
	// Settings that cannot be read are thrown, never answered as the defaults: those
	// would say what the project stored is off, its consent rule and its recordings'
	// masking among it, and remote config's answer is cached, for everyone.
	const definitions = await port.definitions(Date.now());
	return {
		suppressionRules,
		hasFeatureFlags: definitions.flags.some((flag) => flag.active),
		// PostHog's `build_config`: opted in and some running, or false.
		surveys:
			definitions.surveysOptIn && definitions.surveys.length > 0 ? definitions.surveys : false,
		autocaptureExceptions: definitions.autocaptureExceptions === true,
		autocaptureOptOut: definitions.autocaptureOptOut === true,
		// As the API checked them (API.md §5.16).
		replay: (definitions.sessionReplay ?? {}) as ReplayTeamSettings,
		experimentArms: experimentArmsOf(definitions.flags),
		capturePerformance: definitions.capturePerformance === true,
		consentRequired: definitions.consentRequired ?? null,
		consentRequiredUnknownCountry: definitions.consentRequiredUnknownCountry !== false,
		consentPrivacySignal: definitions.consentPrivacySignal === "refuse" ? "refuse" : "count",
		adPartners: adPartnersOf(definitions.destinations ?? []),
		consentVisitCountries: definitions.consentVisitCountries ?? null,
		consentStrictCountries: actingStrictCountries(
			definitions.consentBeforeAnswer,
			definitions.consentStrictCountries,
		),
		counting: cookielessPolicyOf(definitions),
		keepsVisits: Object.values(definitions.cookielessExperiments ?? {}).some(
			(treatment) => treatment.mode === "visits",
		),
	};
}

/**
 * `/api/surveys`, as PostHog's `hypercache-server` answers it: the project's
 * running surveys for posthog-js, by project token from the query, or from a
 * POST's form; the token checked first; and for a token no project has, or a
 * read that fails, none, which an SDK reads as none to show.
 */
async function handleSurveys(request: Request, options: EdgeOptions): Promise<Response> {
	if (request.method === "HEAD") {
		return new Response(null, {
			status: 200,
			headers: { "content-type": "application/json", ...corsHeaders(request) },
		});
	}
	const url = new URL(request.url);
	let token = url.searchParams.get("token") || url.searchParams.get("api_key") || "";
	if (!token && request.method === "POST") {
		const type = request.headers.get("content-type") ?? "";
		if (type.includes("application/x-www-form-urlencoded")) {
			const form = new URLSearchParams(await request.text());
			token = form.get("token") || form.get("api_key") || "";
		}
	}
	const problem = configTokenProblem(token);
	if (problem) return errorResponse(request, problem.status, problem.message);
	const tenant = await options.deps.tenants.byToken(token);
	const port = tenant ? options.flags?.(tenant.project_id) : undefined;
	if (!port) return emptyJson(request, { surveys: [] });
	try {
		return emptyJson(request, { surveys: (await port.definitions(Date.now())).surveys });
	} catch {
		return emptyJson(request, { surveys: [] });
	}
}

const SURVEYS_PATHS = new Set(["/api/surveys", "/api/surveys/", "/surveys", "/surveys/"]);

/** PostHog's 401s for its early access and web experiment endpoints: its error body, with the token's problem. */
function tokenAuthError(request: Request, code: string, detail: string): Response {
	return new Response(JSON.stringify({ type: "authentication_error", code, detail, attr: null }), {
		status: 401,
		headers: { "content-type": "application/json", ...corsHeaders(request) },
	});
}

/**
 * `/api/early_access_features`, as PostHog's `early_access_features` view
 * answers posthog-js: by project token, from a GET's query or another
 * method's form; the stages asked, `beta` unless said; each feature as its
 * `MinimalEarlyAccessFeatureSerializer` gives it.
 */
async function handleFeatures(request: Request, options: EdgeOptions): Promise<Response> {
	const url = new URL(request.url);
	const token = await projectTokenOf(request, url);
	if (!token) {
		return tokenAuthError(
			request,
			"missing_api_key",
			"Project token not provided. You can find your project token in PostHog project settings.",
		);
	}
	const tenant = await options.deps.tenants.byToken(token);
	if (!tenant) {
		return tokenAuthError(
			request,
			"invalid_api_key",
			"Project token invalid. You can find your project token in PostHog project settings.",
		);
	}
	const stages = url.searchParams.getAll("stage");
	const asked = new Set(stages.length > 0 ? stages : ["beta"]);
	const port = options.flags?.(tenant.project_id);
	let features: Record<string, unknown>[] = [];
	try {
		features = port ? ((await port.definitions(Date.now())).earlyAccessFeatures ?? []) : [];
	} catch {
		// posthog-js shows nothing for none, and nothing at all for an answer it cannot read.
	}
	return emptyJson(request, {
		earlyAccessFeatures: features.filter((feature) => asked.has(String(feature.stage))),
	});
}

/** The project token PostHog's `get_token` reads: a GET's query's, or another method's form's. */
async function projectTokenOf(request: Request, url: URL): Promise<string> {
	if (request.method === "GET" || request.method === "HEAD") {
		return url.searchParams.get("token") || url.searchParams.get("api_key") || "";
	}
	if ((request.headers.get("content-type") ?? "").includes("application/x-www-form-urlencoded")) {
		const form = await request.formData().catch(() => null);
		const token = form?.get("api_key") || form?.get("token");
		return typeof token === "string" ? token : "";
	}
	return "";
}

/**
 * `/api/web_experiments`, as PostHog's `web_experiments` view answers
 * posthog-js: by project token, the project's drafts and running web
 * experiments, newest first, each as its `WebExperimentsAPISerializer` gives
 * it. Its 401s say "your PostHog project settings", as PostHog's do.
 */
async function handleWebExperiments(request: Request, options: EdgeOptions): Promise<Response> {
	const token = await projectTokenOf(request, new URL(request.url));
	if (!token) {
		return tokenAuthError(
			request,
			"missing_api_key",
			"Project token not provided. You can find your project token in your PostHog project settings.",
		);
	}
	const tenant = await options.deps.tenants.byToken(token);
	if (!tenant) {
		return tokenAuthError(
			request,
			"invalid_api_key",
			"Project token invalid. You can find your project token in your PostHog project settings.",
		);
	}
	const port = options.flags?.(tenant.project_id);
	let experiments: Record<string, unknown>[] = [];
	try {
		experiments = port ? ((await port.definitions(Date.now())).webExperiments ?? []) : [];
	} catch {
		// posthog-js applies nothing for none, and nothing for an answer it cannot read.
	}
	return emptyJson(request, { experiments });
}

/**
 * `/flags` (FLAGS.md §3). A POST is evaluated. A GET is answered with no
 * flags and no token needed, as PostHog's service answers one.
 * - **v3 is the response**, the Rules v2 record (`records.ts`): for `v=3`
 *   or later, and for a request that names no version.
 * - **`v=2` is a legacy projection**, kept only because every PostHog SDK
 *   still asks for it. It goes when they ask for v3 (FLAGS.md §3).
 * - Nothing older is served.
 * - **A bot is shown every experiment's control** (`bot_control`), where a
 *   browser library's request says for certain that it is one (`askingBot`):
 *   no split, no exposure counted. Releases decide for it as for anyone.
 * - **The request's own properties**, `$request.*`, for rules to read: of a
 *   browser library's request, its headers' and its place's; of any, the
 *   page its body names and those it sends itself (`@plovent/flags`'
 *   `request.ts`).
 */
async function handleFlags(request: Request, options: EdgeOptions): Promise<Response> {
	const now = Date.now();
	const requestId = requestIdOf(request);
	const url = new URL(request.url);
	// An empty version is no version, as PostHog reads it (`empty_string_as_none`).
	const version = url.searchParams.get("v") || url.searchParams.get("version") || null;
	// Remote config comes with the flags only when asked.
	const wantsConfig = queryFlag(url, "config");
	if (request.method === "GET" || request.method === "HEAD") {
		return flagsResponse(request, { requestId, now });
	}
	if (request.method !== "POST") return errorResponse(request, 405, "Method not allowed");
	const asked = version === null ? 3 : Number.parseInt(version, 10);
	if (!(asked >= 2)) {
		return errorResponse(request, 400, "Only the v=3 response, and the legacy v=2, are served");
	}
	let ask: ReturnType<typeof readFlagsRequest>;
	try {
		ask = {
			...readFlagsRequest(await decodeJson(request, FLAGS_LIMITS)),
			surveysOnly: queryFlag(url, "only_evaluate_survey_feature_flags"),
		};
	} catch (error) {
		if (error instanceof WireDecodeError)
			return errorResponse(request, error.status, error.message);
		if (error instanceof FlagsRequestError) return errorResponse(request, 400, error.message);
		throw error;
	}
	if (!ask.token) {
		return flagsAuthError(request, "not_authenticated", "send the project token as `token`");
	}
	const tenant = await options.deps.tenants.byToken(ask.token);
	if (!tenant) {
		return flagsAuthError(request, "authentication_failed", "that is not a project token here");
	}
	const limited = options.limits ? await options.limits.admit(tenant, request, 0) : null;
	if (limited) return flagsRateLimited(request, limited.retryAfter);
	const port = options.flags?.(tenant.project_id);
	const country = consentCountry(request, url);
	if (wantsConfig && country === undefined) return badCountry(request);
	if (!port) {
		return flagsResponse(request, {
			requestId,
			now,
			...(wantsConfig
				? { config: configFor(tenant, options, NOTHING_PUBLISHED, country ?? null) }
				: {}),
		});
	}
	// A cookieless visitor's sentinel, replaced by the id ingest gives them today (API.md
	// §5.46), so that each is bucketed on their own. Never answered to the client.
	const cookieless = await withCookielessId(
		ask,
		request,
		url,
		tenant.project_id,
		options,
		port,
		now,
	);
	if ("status" in cookieless) return errorResponse(request, cookieless.status, cookieless.message);
	// In a country that reads the rule strictly, every running experiment holds them in its
	// control, and where no visitor is made of them, every one that does not keep visits, as the
	// site's Worker holds their first page, so the two never differ.
	const resolved = cookieless.cookieless
		? withLinks(
				await withVisit(withHeld(cookieless, await strictlyHeld(port, cookieless, now)), port, now),
			)
		: cookieless;
	// A visitor carried over from a cookieless visit when they said yes, bucketed as it was.
	const carried = await withCarriedVisit(
		resolved,
		request,
		url,
		tenant.project_id,
		options,
		port,
		now,
	);
	// A bot, by what its own request says for certain, is shown every experiment's control
	// (API.md §5.46). Read only of a browser library's request: a server's SDK's user agent and
	// headers are its own, never its visitor's.
	const bots = options.bots ?? { visitor: true };
	const browser = bots.visitor && askedFromBrowser(request.headers, carried.ask.runtime);
	const bot = browser && askingBot(botRequestFor(request, bots, options)) !== null;
	// The request's own properties, `$request.*` (FLAGS.md §3): of a browser library's request,
	// what its headers and Cloudflare's location of it say, the visitor's own; of a server's SDK,
	// none, as its headers and address are its own: only what it sends counts.
	const read = browser
		? requestPropertiesOf({
				headers: request.headers,
				place: carried.ask.geoipDisable ? null : placeOfGeoip(port.geoip),
				bot,
			})
		: undefined;
	const evaluation = await answerFlags(
		{ ...carried.ask, ...(bot ? { bot: true } : {}), ...(read ? { request: read } : {}) },
		runtimeOf(carried.ask.runtime, request.headers),
		port,
		now,
	);
	return flagsResponse(request, {
		requestId,
		now,
		flags: asked >= 3 ? v3Records(evaluation.flags) : v2Details(evaluation.flags),
		errors: evaluation.errors,
		...(carried.token ? { cookielessCarry: carried.token } : {}),
		...(evaluation.visit ? { visit: evaluation.visit } : {}),
		...(evaluation.links ? { links: evaluation.links } : {}),
		...(wantsConfig
			? {
					config: configFor(
						tenant,
						options,
						await publishedOf(port, rulesOf(options, tenant.project_id)),
						country ?? null,
					),
				}
			: {}),
	});
}

/**
 * Where the visitor's request was placed, as the deployment's `$geoip_*`
 * properties say it (`geoipProperties` of the visitor's own place, a proxied
 * visitor's included): their country and first subdivision.
 */
function placeOfGeoip(geoip: Readonly<Record<string, string>>): RequestPlace {
	return { country: geoip.$geoip_country_code, regionCode: geoip.$geoip_subdivision_1_code };
}

/**
 * PostHog's `handle_distinct_id` (rust/feature-flags/src/handler/cookieless.rs
 * at e9f815a9ce): the request as asked, unless it asks for posthog-js's
 * cookieless sentinel, whose daily hash it then asks for instead
 * (`cookielessDistinctId`); or why it cannot be answered, as PostHog answers
 * it. Nothing is computed for a request that turns flags off, as PostHog's
 * returns before it.
 */
async function withCookielessId(
	ask: FlagsAsk,
	request: Request,
	url: URL,
	project: string,
	options: EdgeOptions,
	port: FlagsPort,
	now: number,
): Promise<FlagsAsk | { status: 400 | 500; message: string }> {
	const cookieless = options.cookieless;
	if (ask.disableFlags || ask.distinctId !== COOKIELESS_SENTINEL) return ask;
	// Cookieless however it is answered: an experiment holding them out gives them its control.
	if (!cookieless) return { ...ask, cookieless: true };
	let mode: CookielessMode;
	let counted: { counting: CountingMode; truncate: boolean };
	try {
		mode = await cookieless.mode(project);
		counted = await countingOfVisitor(port, now);
	} catch {
		return { status: 500, message: "An internal error occurred while processing your request." };
	}
	const client = clientOf(request, options);
	const answer = await cookielessDistinctId(
		{
			distinctId: ask.distinctId,
			project,
			mode,
			timezone: cookieless.timezone(project),
			ip: client.ip,
			network: client.network ?? null,
			origin: request.headers.get("origin"),
			userAgent: client.userAgent,
			eventTimeZone: ask.timezone,
			hashExtra: ask.cookielessHashExtra,
			sentAt: ask.sentAt ?? parseSentAtQueryParam(url.searchParams.get("_")),
			now,
			counting: counted.counting,
			countId: ask.countId,
			truncate: counted.truncate,
		},
		cookieless.store,
	);
	return "distinctId" in answer
		? { ...ask, distinctId: answer.distinctId, cookieless: true }
		: answer;
}

/**
 * How a cookieless visitor asking for flags is counted before they answer,
 * as ingest counts their events (`countingFor`): by where the deployment
 * placed them (`$geoip_country_code`) and the project's policy. Page by
 * page, `/flags` evaluates them as the sentinel, as no visitor is made of
 * them; by the count cookie, by the id their client sends (`count_id`); by
 * the hash, the address cut where they must be asked.
 */
async function countingOfVisitor(
	port: FlagsPort,
	now: number,
): Promise<{ counting: CountingMode; truncate: boolean }> {
	const policy = cookielessPolicyOf(await port.definitions(now));
	const country = port.geoip.$geoip_country_code ?? null;
	return {
		counting: countingFor(country, policy),
		truncate: cookielessTreatment(country, policy).truncate,
	};
}

/**
 * The running experiments a cookieless visitor is held in the control of
 * whatever their treatment: every one, where the deployment placed them
 * (`$geoip_country_code`, a proxied visitor's own place included, as capture
 * places their events) in a country whose regulators read the rule strictly
 * (the project's `consent_strict_countries`, Germany unless set), where
 * nothing of the visit is linked to measure a split by; and where no visitor
 * is made of them before they answer (`countingFor`: counted page by page,
 * or by a count cookie their request does not name), every one but those
 * that keep visits, which draw them at random, as `/flags` then evaluates
 * them as the sentinel, by which no one can be split. None elsewhere. A
 * router carrying its routes in links (§5.62) is never among them: it draws
 * at random wherever the visitor's client carries them, and keeps nothing.
 * As `@plovent/worker`'s `strictlyHeld` holds their first page (API.md §5.46).
 */
async function strictlyHeld(port: FlagsPort, ask: FlagsAsk, now: number): Promise<number[]> {
	const country = port.geoip.$geoip_country_code ?? null;
	try {
		const definitions = await port.definitions(now);
		const treatments = definitions.cookielessExperiments ?? {};
		const strict = actingStrictCountries(
			definitions.consentBeforeAnswer,
			definitions.consentStrictCountries,
		);
		if (country !== null && strict.includes(country)) {
			return Object.entries(treatments)
				.filter(([, treatment]) => treatment.mode !== "links")
				.map(([id]) => Number(id));
		}
		const counting = countingFor(country, cookielessPolicyOf(definitions));
		const unlinked =
			counting === "pages" ||
			counting === "none" ||
			(counting === "cookie" && ask.countId === undefined);
		if (!unlinked) return [];
		return Object.entries(treatments)
			.filter(([, treatment]) => treatment.mode !== "visits" && treatment.mode !== "links")
			.map(([id]) => Number(id));
	} catch {
		// Without the definitions there is nothing held; the flags' own read fails as it would.
		return [];
	}
}

/**
 * A cookieless visitor's routes, carried in the site's own links (API.md
 * §5.62, a router's `cookieless: "links"`): where their client carries them
 * (the body's `links`, sent only by a client capturing cookieless before an
 * answer), a router carrying its routes so shows them the route their page
 * address carries and draws one it carries none of, in any country: nothing
 * is kept on the device, only the page address says it. Elsewhere such a
 * router holds them in its control.
 */
function withLinks(ask: FlagsAsk): FlagsAsk {
	return ask.linksKept === undefined ? ask : { ...ask, links: { kept: ask.linksKept, draw: true } };
}

/**
 * A cookieless visitor's visit, kept (API.md §5.46, `visits`): where their
 * client keeps one (the body's `visit`, sent only by a client that may) and
 * the deployment placed them in a country where the project keeps visits
 * (`consent_visit_countries`, never one it reads strictly), the experiments
 * that keep visits show them what it kept and draw the rest. Elsewhere those
 * experiments hold them in their control, and nothing is answered to keep.
 */
async function withVisit(ask: FlagsAsk, port: FlagsPort, now: number): Promise<FlagsAsk> {
	if (ask.visitKept === undefined) return ask;
	try {
		const definitions = await port.definitions(now);
		const keeps = keepsVisit(
			port.geoip.$geoip_country_code ?? null,
			definitions.consentVisitCountries,
			actingStrictCountries(definitions.consentBeforeAnswer, definitions.consentStrictCountries),
		);
		return keeps ? { ...ask, visit: { kept: ask.visitKept, draw: true } } : ask;
	} catch {
		// Without the definitions nothing is kept; the flags' own read fails as it would.
		return ask;
	}
}

/** `ask` held in the control of the experiments `held` names too. */
function withHeld(ask: FlagsAsk, held: readonly number[]): FlagsAsk {
	return held.length === 0 ? ask : { ...ask, held: [...new Set([...(ask.held ?? []), ...held])] };
}

/**
 * Plovent's carry (API.md §5.46): a visitor who said yes keeps the buckets
 * of the cookieless visit they said it on, so that nothing moves.
 * - **A request carrying `cookieless_carry`**, a visit sealed before, is
 *   bucketed by that visit's daily hash, and held in the control of the
 *   experiments that held it out, while they run.
 * - **The first request after the yes** says so, `cookieless_carry: true`:
 *   the visit's daily hash is worked out from the request as the sentinel's
 *   is, the running experiments holding cookieless visitors out noted, and
 *   the two sealed for the client to send back. Not `$anon_distinct_id`,
 *   PostHog's experience continuity: posthog-js sends the sentinel there
 *   after an identify while cookieless, which PostHog ignores, and so does
 *   this; posthog-js's visitors keep PostHog's behaviour.
 *
 * Where no visitor was made of the visit before the yes (`countingFor`:
 * counted page by page, or by a count cookie the request does not name),
 * the person is sealed with their own id in place of the visit's hash, and
 * held where the visit was held, so nothing they were shown moves.
 *
 * Anything that cannot be carried — no carry key, a project whose mode is
 * 0, a request without the address, host or user agent the hash needs, a
 * token this deployment did not seal — is evaluated as asked, never refused.
 * A sealed visit never names the hash to the client.
 */
async function withCarriedVisit(
	ask: FlagsAsk,
	request: Request,
	url: URL,
	project: string,
	options: EdgeOptions,
	port: FlagsPort,
	now: number,
): Promise<{ ask: FlagsAsk; token?: string }> {
	const store = options.cookieless?.store;
	if (!store?.carryKey || ask.cookielessCarry === undefined || ask.disableFlags || ask.cookieless) {
		return { ask };
	}
	let key: Uint8Array;
	try {
		key = await carryKeyFor(await store.carryKey(), project);
	} catch (error) {
		console.error("cookieless carry key unread", error instanceof Error ? error.message : "error");
		return { ask };
	}
	if (typeof ask.cookielessCarry === "string") {
		const visit = await openCarry(key, project, ask.cookielessCarry);
		return visit
			? {
					ask: {
						...ask,
						hashKey: visit.hash,
						held: visit.held,
						// What the visit kept, and the routes it carried in links, by the ids each keeps.
						...(visit.kept
							? {
									visit: { kept: visit.kept, draw: false },
									links: { kept: visit.kept, draw: false },
								}
							: {}),
					},
				}
			: { ask };
	}
	const day = await withCookielessId(
		{ ...ask, distinctId: COOKIELESS_SENTINEL },
		request,
		url,
		project,
		options,
		port,
		now,
	);
	if ("status" in day) return { ask };
	const mode = await options.cookieless?.mode(project).catch(() => 0 as const);
	if (!mode) return { ask };
	// Where no visitor was made of the visit (counted page by page, or by a count cookie the
	// request does not name), nothing of it hashes them: the person is bucketed by their own id,
	// held where the visit was, so that nothing they were shown moves at the yes.
	const hash = day.distinctId === COOKIELESS_SENTINEL ? ask.distinctId : day.distinctId;
	if (hash === "" || hash === COOKIELESS_SENTINEL) return { ask };
	let held: number[] = [];
	let kept: Record<string, string> = {};
	try {
		const definitions = await port.definitions(now);
		const treatments = definitions.cookielessExperiments ?? {};
		// A visit kept where its client kept one and the project keeps visits there (`withVisit`).
		const keeps =
			ask.visitKept !== undefined &&
			keepsVisit(
				port.geoip.$geoip_country_code ?? null,
				definitions.consentVisitCountries,
				actingStrictCountries(definitions.consentBeforeAnswer, definitions.consentStrictCountries),
			);
		held = Object.entries(treatments)
			.filter(
				([, treatment]) =>
					treatment.mode === "control" ||
					(treatment.mode === "visits" && !keeps) ||
					(treatment.mode === "links" && ask.linksKept === undefined),
			)
			.map(([id]) => Number(id));
		// What the visit kept of the experiments that keep visits, shown them from now on.
		if (keeps && ask.visitKept) {
			kept = Object.fromEntries(
				Object.entries(ask.visitKept).filter(([id]) => treatments[id]?.mode === "visits"),
			);
		}
		// And the routes its links carried, shown them from now on, as the visit's are (§5.62).
		if (ask.linksKept) {
			kept = {
				...kept,
				...Object.fromEntries(
					Object.entries(ask.linksKept).filter(([id]) => treatments[id]?.mode === "links"),
				),
			};
		}
	} catch {
		// Without the definitions there is nothing held; the flags' own read fails as it would.
	}
	// Held in every one in a country that reads the rule strictly, as the visit was.
	held = [...new Set([...held, ...(await strictlyHeld(port, ask, now))])];
	const visit = Object.keys(kept).length > 0 ? kept : undefined;
	const token = await sealCarry(key, project, {
		hash,
		held,
		...(visit ? { kept: visit } : {}),
	});
	return {
		ask: {
			...ask,
			hashKey: hash,
			held,
			...(visit
				? { visit: { kept: visit, draw: false }, links: { kept: visit, draw: false } }
				: {}),
		},
		token,
	};
}

/**
 * `/array/<token>/config` and `config.js`, as PostHog's `hypercache-server`
 * answers them: the token checked before anything is looked up, and 404 for
 * one no project has. A lookup that fails throws, and is answered 5xx: never
 * a 404 or a default, which would turn a stored setting off for new visitors.
 * The project's settings that cannot be read are answered 503, `no-store`:
 * the answer they would have made is cached five minutes, for everyone.
 */
async function handleRemoteConfig(
	request: Request,
	options: EdgeOptions,
	raw: string,
	script: boolean,
): Promise<Response> {
	if (request.method !== "GET" && request.method !== "HEAD") {
		return errorResponse(request, 405, "Method not allowed");
	}
	let token: string;
	try {
		token = decodeURIComponent(raw);
	} catch {
		return errorResponse(request, 400, "Invalid token format");
	}
	const problem = configTokenProblem(token);
	if (problem) return errorResponse(request, problem.status, problem.message);
	const country = consentCountry(request, new URL(request.url));
	if (country === undefined) return badCountry(request);
	const tenant = await options.deps.tenants.byToken(token);
	if (!tenant) return errorResponse(request, 404, "Not found");
	let published: Published;
	try {
		published = await publishedOf(
			options.flags?.(tenant.project_id),
			rulesOf(options, tenant.project_id),
		);
	} catch (error) {
		console.error("remote config unread", error instanceof Error ? error.message : "error");
		const unread = errorResponse(request, 503, "Temporarily unavailable");
		unread.headers.set("cache-control", "no-store");
		return unread;
	}
	const config = configFor(tenant, options, published, country);
	return script
		? remoteConfigScriptResponse(request, token, config)
		: remoteConfigResponse(request, config);
}

/**
 * The country remote config's `consent` is answered for (API.md §5.46): the
 * one the request names, `?country=`, as a site's own server asks for its
 * visitor, whose own subrequest's `cf.country` is the server's; else the
 * visitor's. Undefined for a name that is no country code.
 */
function consentCountry(request: Request, url: URL): string | null | undefined {
	const named = url.searchParams.get("country");
	return named === null ? visitorCountry(request) : namedCountry(named);
}

function badCountry(request: Request): Response {
	return errorResponse(
		request,
		400,
		"`country` is an ISO 3166-1 alpha-2 code, two letters; empty, XX or T1 for unknown",
	);
}

/**
 * Each active flag's running experiment rules' variants, by flag: a person's,
 * not a group's, whose sessions are no one's; a paused one's none.
 */
export function experimentArmsOf(flags: readonly StoredFlag[]): Record<string, string[]> {
	const arms: Record<string, string[]> = {};
	for (const flag of flags) {
		if (!flag.active || flag.deleted || flag.filters.aggregation_group_type_index !== undefined) {
			continue;
		}
		for (const rule of flag.filters.rules) {
			if (rule.rule_type !== "experiment" || rule.paused) continue;
			const keys = rule.variants.map((variant) => variant.key);
			arms[flag.key] = [...new Set([...(arms[flag.key] ?? []), ...keys])];
		}
	}
	return arms;
}

/**
 * The arms whose sessions the recorder records past the sample rate (API.md
 * §5.8): every running experiment's, less those with today's
 * `RECORDINGS_PER_ARM` already; none past the project's budget, where it
 * keeps only some visitors, so the floor never adds what the budget holds back.
 */
function shortArms(
	tenant: { sample?: number; recording_arms_full?: readonly string[] },
	published: Pick<Published, "experimentArms">,
): Record<string, string[]> | null {
	if ((tenant.sample ?? 1) > 1) return null;
	const full = new Set(tenant.recording_arms_full ?? []);
	const short: Record<string, string[]> = {};
	for (const [flag, variants] of Object.entries(published.experimentArms)) {
		const left = variants.filter((variant) => !full.has(`${flag}${ARM_SEPARATOR}${variant}`));
		if (left.length > 0) short[flag] = left;
	}
	return Object.keys(short).length > 0 ? short : null;
}

/**
 * What remote config says of a project: its flags and surveys, whether it
 * records and how, its heatmaps and dead clicks, whether it autocaptures,
 * and whether a visitor from `country` is asked for consent (API.md §5.46):
 * the visitor's country, and nothing else of them, so that an answer is the
 * same for everyone in a country. And whether the project sends conversions
 * to ad platforms, and which, for the consent banner's question about
 * advertising: the same for everyone; and whether, in the visitor's
 * country, that question is an opt-out, asked ticked (Switzerland).
 */
function configFor(
	tenant: {
		session_recording?: { console_logs: boolean } | null;
		sample?: number;
		recording_arms_full?: readonly string[];
		heatmaps_opt_in?: boolean;
		capture_dead_clicks?: boolean;
		quota?: TenantQuota | null;
	},
	options: EdgeOptions,
	published: Published,
	country: string | null,
): RemoteConfigOptions {
	// Over its day's quota (API.md §3.10), recordings are refused at `/s/`, and
	// said to be, as PostHog's config says a project over its recordings quota.
	const overQuota = tenant.quota?.over_limit === true;
	const recording = options.recordings && !overQuota ? tenant.session_recording : null;
	return {
		...(overQuota ? { quotaLimited: ["recordings"] } : {}),
		hasFeatureFlags: published.hasFeatureFlags,
		surveys: published.surveys,
		sessionRecording: recording
			? withArmFloor(
					sessionRecordingConfig(recording.console_logs, published.replay),
					tenant,
					published,
				)
			: false,
		capturePerformance: capturePerformanceConfig(published.capturePerformance),
		// Only where the points can be kept: the heatmaps table bound.
		heatmaps: tenant.heatmaps_opt_in === true && options.deps.heatmaps ? HEATMAPS_CONFIG : false,
		captureDeadClicks: tenant.capture_dead_clicks === true,
		// PostHog's `bool(team.autocapture_opt_out)`: true only where the project opted out.
		autocapture_opt_out: published.autocaptureOptOut,
		autocaptureExceptions: published.autocaptureExceptions,
		errorTracking: {
			autocaptureExceptions: published.autocaptureExceptions,
			suppressionRules: published.suppressionRules,
		},
		consent: {
			...consentFor(country, published.consentRequired, published.consentRequiredUnknownCountry),
			rule: consentRuleOf(
				published.consentRequired,
				published.consentRequiredUnknownCountry,
				published.consentPrivacySignal,
				published.consentVisitCountries,
				published.counting.hashCountries,
				published.counting.cookieCountries,
				published.counting.beforeAnswer,
			),
			// How this visitor is counted before they answer (§5.46): by the hash, as PostHog's
			// cookieless mode counts them; or, where the project counts by country, by the count
			// cookie, which their client then keeps, by the hash, page by page, or not at all.
			count: countingFor(country, published.counting),
			// Which of the two it is, so that their browser reads the device as PostHog's does
			// only where the project counts so, and names nothing of it where it counts by country.
			before_answer: published.counting.beforeAnswer ?? DEFAULT_BEFORE_ANSWER,
			// Whether a running experiment keeps this visitor's visit before they answer (§5.46,
			// `visits`), which the banner's question says.
			visit:
				published.keepsVisits &&
				keepsVisit(country, published.consentVisitCountries, published.consentStrictCountries),
			advertising: published.adPartners.length > 0,
			advertising_partners: published.adPartners,
			// Where advertising is an opt-out (Switzerland, `AD_OPT_OUT_COUNTRIES`): the banner asks it
			// ticked, the visitor free to untick it, and the conversions destinations send unless they do.
			advertising_opt_out:
				published.adPartners.length > 0 &&
				country !== null &&
				AD_OPT_OUT_COUNTRIES.includes(country),
		},
	};
}

/**
 * A `sessionRecording` block with Plovent's `experimentArms`, which
 * posthog-js does not read: `{perDay, short}`, the arms still short of their
 * day's recordings, by flag. Absent where none is.
 */
function withArmFloor<T extends object>(
	block: T,
	tenant: { sample?: number; recording_arms_full?: readonly string[] },
	published: Pick<Published, "experimentArms">,
): T & { experimentArms?: { perDay: number; short: Record<string, string[]> } } {
	const short = shortArms(tenant, published);
	return short ? { ...block, experimentArms: { perDay: RECORDINGS_PER_ARM, short } } : block;
}

/** A project's client suppression rules, where the deployment tracks errors. */
const rulesOf = (options: EdgeOptions, project: string) =>
	options.exceptionRules
		? () => (options.exceptionRules as NonNullable<EdgeOptions["exceptionRules"]>)(project)
		: undefined;

/**
 * A yes-or-no query parameter as PostHog's flags service reads one
 * (`deserialize_optional_bool`): there means yes, unless it says `false`,
 * `0`, `no` or `off`.
 */
function queryFlag(url: URL, name: string): boolean {
	const value = url.searchParams.get(name);
	return value !== null && !["false", "0", "no", "off"].includes(value.toLowerCase());
}

function emptyJson(request: Request, body: unknown): Response {
	return new Response(JSON.stringify(body), {
		status: 200,
		headers: { "content-type": "application/json", ...corsHeaders(request) },
	});
}

/**
 * PostHog's OTLP trace endpoint, `/i/v0/ai/otel`: each AI span in an export
 * becomes an `$ai_*` event and goes through the same pipeline. An OTLP exporter
 * retries only 429, 502, 503 and 504, so a request that can never succeed is a
 * 4xx and a sink failure a 503.
 */
async function handleOtlp(request: Request, options: EdgeOptions): Promise<Response> {
	if (request.method !== "POST") return errorResponse(request, 405, "Method not allowed");
	try {
		const otlp = await readOtlpExport(request);
		if (otlp.events.length === 0) return otlpOk(request);
		// 429 with Retry-After, which an OTLP exporter retries after it says.
		const limited = await overRate(request, options, otlp.token, otlp.events.length);
		if (limited) return rateLimited(request, limited.retryAfter);

		const events = sampledAtCapture(await tenantOf(otlp.token, options), otlp, options);
		if (events.length === 0) return otlpOk(request);
		const result = await ingest(
			{
				token: otlp.token,
				events,
				sent_at: null,
				bytes: otlp.bytes,
				force_personless: otlp.personless,
			},
			depsFor(request, options),
		);

		// Over quota, PostHog refuses the whole export with a 400, which the
		// exporter does not retry.
		if (result.over_limit) return otlpRejected(request, "quota exceeded");

		// The exporter sends the whole export again. Spans that did land come
		// back under the same event ids, and event_id deduplicates them. So too
		// where its spans carried more of their persons than one request's may
		// (`too_many`): the rest are stored the next time, a request's worth.
		if (result.unsent + result.too_many > 0)
			return errorResponse(request, 503, "Temporarily unavailable");

		// A span too big to store is shed and the export still succeeds, as
		// PostHog sheds one past its size ceiling: refusing would make the
		// exporter retry, stalling every span behind one that can never fit.
		return otlpOk(request);
	} catch (error) {
		return toResponse(request, error);
	}
}
