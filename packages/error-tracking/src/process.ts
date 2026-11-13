/**
 * An `$exception` event made what PostHog stores (cymbal's pipeline at
 * PostHog `6e7cc9f`: parse, resolve, group, link, finalize): its frames
 * resolved, its fingerprint chosen, its issue found or made, and the
 * properties cymbal derives written onto it. A suppression rule, or an
 * issue suppressed, drops the event, as PostHog drops it unbilled.
 *
 * Not ported: rate limiting and its bypass rules, off by default in
 * PostHog; spike alerts and notifications, which are area 7's; assignment
 * rules, which wait for users. What an exception can make the Worker fetch
 * is held instead: source maps only from the project's own hosts, within
 * its hourly budget (`fetcher.ts`, API.md §5.22).
 */

import {
	type FrameContexts,
	groupingProperties,
	inferSeverity,
	metadataOf,
	newIssueMessage,
	newIssueText,
	parseException,
	processedProperties,
	resolvedProperties,
	resolveExceptions,
	type Severity,
	uuidV7,
	withFingerprint,
} from "./exceptions.ts";
import {
	automaticFingerprint,
	customFingerprint,
	type Fingerprint,
	manualFingerprint,
} from "./fingerprint.ts";
import {
	type FrameCache,
	frameSymbolRef,
	pendingFrame,
	rawFrameHash,
	type SourceMapResolver,
} from "./frames.ts";
import {
	backfillAppProperties,
	mobileHashFromProps,
	type ReleaseAsk,
	releaseIdOf,
	releaseInfo,
	selectRelease,
} from "./release.ts";
import {
	firstPartyOf,
	type LifecycleInternalEvent,
	lifecycleInternalEvent,
	type LifecycleNotice,
	type Occurrence,
	occurrenceOf,
} from "./lifecycle.ts";
import { isRest, wordsOf } from "./overlimit.ts";
import { firstMatch, type StoredRule, suppressingRule } from "./rules.ts";
import type { Json } from "./serde.ts";

/** An exception event as ingest has it, before it is normalized. */
export interface ExceptionInput {
	uuid: string;
	/** The event's time, epoch ms: a new fingerprint's first sighting. */
	timestamp: number;
	properties: Json;
	/** Who sent it, for its issue's latest occurrence. */
	distinct_id?: string;
}

/** What a fingerprint needs of its issue: found, or made with this. */
export interface LinkItem {
	fingerprint: string;
	/** The id a new issue takes, made here so a severity rule can read it. */
	newIssueId: string;
	name: string;
	description: string;
	/**
	 * Its message's words (`wordsOf` in overlimit.ts), where the description
	 * is not the whole of the message: read from all of it where the item is
	 * made, for the kind it is of past the hour's new issues.
	 */
	words?: string;
	severity?: Severity;
	firstSeen: number;
	/**
	 * The event's id, the one dedupe keeps: a shard counts an event it linked
	 * in the last two hours once, however often a retry links it again.
	 */
	eventId?: string;
	/** The release it came from (`$app_version`), where said: for its incident. */
	release?: string;
	/** Where the exception came from: its session, sender, Ray ID and trace id, where it says. */
	occurrence?: Occurrence;
}

/** An exception's release, as its incident keeps it: `$app_version`, where said and short. */
function releaseOfItem(properties: Record<string, unknown>): { release?: string } {
	const version = properties.$app_version;
	return typeof version === "string" && version !== "" && version.length <= 200
		? { release: version }
		: {};
}

/**
 * The issue a fingerprint is in, and whether it drops the event; whether the
 * link made the issue or reopened it, and what it set off, where it did.
 */
export interface LinkOutcome {
	issueId: string;
	suppressed: boolean;
	created?: true;
	reopened?: true;
	notices?: LifecycleNotice[];
	/**
	 * A retry's: the events its first link's notices were made into, held by
	 * its shard because the sink did not take it then (`outbox.ts`), to be
	 * sent once it is stored.
	 */
	held?: LifecycleInternalEvent[];
}

export interface ProcessContext {
	rules: readonly StoredRule[];
	resolver: SourceMapResolver;
	/** Finds or makes each fingerprint's issue, reopening a resolved one: the issue store. */
	link(items: readonly LinkItem[]): Promise<LinkOutcome[]>;
	now: number;
	/** Where the frames' context lines go, for the frames the API serves. */
	contexts?: FrameContexts;
	/** Frames resolved before, read for the whole batch at once, and what this batch resolves kept. */
	frames?: FrameCache;
	/** The set a ref names, for the frames kept: the resolver's. */
	symbolSetIdOf?: (ref: string) => string | undefined;
}

export type Processed =
	| {
			kind: "processed";
			properties: Json;
			issueId: string;
			fingerprint: string;
			/** The internal events its link set off: an issue made, reopened or spiking. */
			lifecycle?: LifecycleInternalEvent[];
	  }
	/** Properties that did not read: kept as sent, with why in `$cymbal_errors`. */
	| { kind: "failed"; properties: Json; error: string }
	| { kind: "dropped"; reason: "suppressed_by_rule" | "suppressed"; ruleId?: string };

interface Linkable {
	index: number;
	item: LinkItem;
	build: (issueId: string) => Json;
	/**
	 * Whether its first exception's stack was sent raw, and so resolved here:
	 * only then may its top frame say it is the site's own code. One sent
	 * already resolved says of itself whatever its sender wrote.
	 */
	resolvedHere: boolean;
}

/**
 * Exception events processed in order, their issues linked in one call:
 * each event's outcome, by its place in the input.
 */
export async function processExceptions(
	inputs: readonly ExceptionInput[],
	ctx: ProcessContext,
): Promise<Processed[]> {
	const out: Processed[] = Array.from({ length: inputs.length });
	const linkable: Linkable[] = [];
	const parsedAll = inputs.map((input) => parseException(input.uuid, input.properties, ctx.now));
	const rawsOf = (parsed: ReturnType<typeof parseException>) =>
		"error" in parsed
			? []
			: parsed.exceptions.flatMap((exception) =>
					exception.stacktrace?.type === "raw" ? exception.stacktrace.frames : [],
				);
	// What each event's release is looked up by, before its frames resolve: cymbal's are bound to uploads.
	const asks: Array<ReleaseAsk | undefined> = await Promise.all(
		parsedAll.map(async (parsed) => {
			if ("error" in parsed || !ctx.frames) return undefined;
			const releaseId = releaseIdOf(parsed.props);
			const mobileHash = await mobileHashFromProps(parsed.props);
			return {
				...(releaseId === undefined ? {} : { releaseId }),
				...(mobileHash === undefined ? {} : { mobileHash }),
				refs: [
					...new Set(
						rawsOf(parsed).flatMap((raw) => frameSymbolRef(raw, parsed.debugImages) ?? []),
					),
				],
			};
		}),
	);
	if (ctx.frames) {
		const hashes = await Promise.all(
			parsedAll.flatMap((parsed) =>
				"error" in parsed ? [] : rawsOf(parsed).map((raw) => rawFrameHash(raw, parsed.debugImages)),
			),
		);
		await ctx.frames.prefetch(hashes, {
			ids: asks.flatMap((ask) => ask?.releaseId ?? []),
			hashes: asks.flatMap((ask) => ask?.mobileHash ?? []),
			refs: asks.flatMap((ask) => ask?.refs ?? []),
		});
	}
	await Promise.all(
		inputs.map(async (input, index) => {
			const sent = parsedAll[index] as ReturnType<typeof parseException>;
			if ("error" in sent) {
				const errors = Array.isArray(input.properties.$cymbal_errors)
					? input.properties.$cymbal_errors
					: [];
				out[index] = {
					kind: "failed",
					properties: { ...input.properties, $cymbal_errors: [...errors, sent.error] },
					error: sent.error,
				};
				return;
			}
			const ask = asks[index];
			const found = ctx.frames?.releases();
			const release = ask && found ? selectRelease(ask, found) : undefined;
			const parsed = release
				? { ...sent, props: backfillAppProperties(sent.props, release) }
				: sent;
			const releaseJson = release ? releaseInfo(release) : undefined;
			const exceptions = await resolveExceptions(
				parsed.exceptions,
				ctx.resolver,
				ctx.contexts,
				ctx.frames,
				parsed.debugImages,
			);
			const metadata = metadataOf(exceptions);
			const resolved = resolvedProperties(parsed, exceptions, metadata, releaseJson);
			// A map still loading past the batch's budget: stored minified, and saying so.
			const base = exceptions.some(
				(exception) =>
					exception.stacktrace?.type === "resolved" &&
					exception.stacktrace.frames.some((frame) => pendingFrame(frame)),
			)
				? { ...resolved, $exception_symbolication: "pending" }
				: resolved;

			let fingerprint: Fingerprint;
			if (parsed.clientFingerprint !== undefined) {
				fingerprint = await manualFingerprint(parsed.clientFingerprint);
			} else {
				const rule = firstMatch(ctx.rules, "grouping", groupingProperties(parsed, base));
				if (rule) {
					fingerprint = customFingerprint(rule.id);
				} else {
					const automatic = await automaticFingerprint(exceptions);
					fingerprint = { ...automatic, version: "v2" };
				}
			}

			const suppressed = suppressingRule(
				ctx.rules,
				withFingerprint(base, fingerprint, null),
				input.uuid,
			);
			if (suppressed) {
				out[index] = { kind: "dropped", reason: "suppressed_by_rule", ruleId: suppressed.id };
				return;
			}

			const newIssueId = uuidV7(ctx.now);
			const { name, description } = newIssueText(parsed);
			const message = newIssueMessage(parsed);
			const ruled = parsed.issueSeverity
				? undefined
				: firstMatch(
						ctx.rules,
						"severity",
						processedProperties(parsed, exceptions, metadata, fingerprint, newIssueId, releaseJson),
					)?.severity;
			const severity =
				parsed.issueSeverity ??
				ruled ??
				inferSeverity(parsed.props.$exception_level, exceptions[0]?.mechanism?.handled);
			linkable.push({
				index,
				item: {
					fingerprint: fingerprint.value,
					newIssueId,
					name,
					description,
					...(message === description ? {} : { words: wordsOf(message) }),
					...(severity ? { severity } : {}),
					firstSeen: input.timestamp,
					eventId: input.uuid,
					...releaseOfItem(input.properties),
				},
				build: (issueId) => withFingerprint(base, fingerprint, issueId),
				resolvedHere: sent.exceptions[0]?.stacktrace?.type === "raw",
			});
			const occurrence = occurrenceOf(input.properties, input.distinct_id);
			if (Object.keys(occurrence).length > 0) {
				(linkable[linkable.length - 1] as Linkable).item.occurrence = occurrence;
			}
		}),
	);

	await ctx.frames?.flush(ctx.symbolSetIdOf);
	if (linkable.length > 0) {
		// The input's order, so a fingerprint's first event in it makes its issue.
		linkable.sort((a, b) => a.index - b.index);
		const outcomes = await ctx.link(linkable.map((one) => one.item));
		for (const [k, one] of linkable.entries()) {
			const outcome = outcomes[k];
			if (!outcome) throw new Error("the issue store answered fewer items than it was asked");
			if (outcome.suppressed) {
				out[one.index] = { kind: "dropped", reason: "suppressed" };
				continue;
			}
			const properties = one.build(outcome.issueId);
			const occurredAt = (inputs[one.index] as ExceptionInput).timestamp;
			// Whether it is the site's own code is asked only of an exception that set something
			// off: no lookup is made for the rest. And only of a stack resolved here, whose frames
			// are this batch's own work: never of one sent resolved, by its frames' own word. Nor
			// of what the rest's issue says (overlimit.ts): it is no one error for an agent to mend.
			const notices = outcome.notices ?? [];
			const firstParty =
				notices.length > 0 &&
				one.resolvedHere &&
				!notices.some((notice) => isRest(notice.fingerprint))
					? await firstPartyOf(properties, uploadedOf(ctx.resolver))
					: false;
			const lifecycle = [
				...(outcome.held ?? []),
				...notices.map((notice) =>
					lifecycleInternalEvent(notice, { properties, occurredAt, firstParty }),
				),
			];
			out[one.index] = {
				kind: "processed",
				properties,
				issueId: outcome.issueId,
				fingerprint: one.item.fingerprint,
				...(lifecycle.length > 0 ? { lifecycle } : {}),
			};
		}
	}
	return out;
}

/** The resolver's way to ask whether a chunk id names a symbol set uploaded to the project. */
const uploadedOf = (resolver: SourceMapResolver) =>
	resolver.uploaded
		? (chunkId: string) => resolver.uploaded?.(chunkId) ?? Promise.resolve(false)
		: undefined;
