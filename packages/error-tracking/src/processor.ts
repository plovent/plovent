/**
 * Error tracking as ingest asks it: a batch's exceptions processed for a
 * project against its rules and its issues. The rules are read once a
 * project per 30 seconds and isolate, as PostHog's cymbal keeps them five
 * minutes a worker; a rule changed shows in that time.
 */

import type { FetchContext, FetchGuard } from "./fetcher.ts";
import { NO_SOURCE_MAPS, type SourceMapResolver } from "./frames.ts";
import type { LifecycleInternalEvent } from "./lifecycle.ts";
import { LinkGathering } from "./links.ts";
import { type ExceptionInput, type Processed, processExceptions } from "./process.ts";
import {
	frameCache,
	SYMBOLICATION_BUDGET_MS,
	SymbolCaches,
	type SymbolBucket,
	symbolResolver,
} from "./resolver.ts";
import { clientSuppressionRules, type StoredRule } from "./rules.ts";
import type { IssueStore } from "./store.ts";

export const RULES_TTL_MS = 30_000;

export interface ExceptionProcessorOptions {
	/** Each project's issue store. */
	issues: (project: string) => IssueStore;
	/**
	 * Source maps as cymbal finds them: uploads read from, and fetched sets
	 * saved to, `bucket`; scripts' maps fetched as `fetch` says, each held by
	 * `guard` to the project's hosts and its hourly budget (API.md §5.22),
	 * where given. Frames resolved are kept in the issue store.
	 */
	symbols?: {
		bucket?: (project: string) => SymbolBucket | undefined;
		fetch?: FetchContext;
		guard?: (project: string, context: BatchContext) => Promise<FetchGuard | undefined>;
		/** What a batch's sets may take where its context can let them finish after; 2 s unless given. */
		budgetMs?: number;
	};
	/** A resolver of one's own, in place of `symbols`: tests'. None unless given. */
	resolver?: (project: string) => SourceMapResolver;
	now?: () => number;
}

/**
 * What a batch's request says of where it came from: the page, by its
 * `Origin`, which narrows where the project's maps may be fetched from to a
 * page on its own hosts and never widens it (`hosts.ts`); null for a server's.
 */
export interface BatchContext {
	origin: string | null;
	/**
	 * The invocation's batch (a queue consumer's), where it has one: the
	 * links of every request given the same object go to the issue store
	 * together (`links.ts`).
	 */
	batch?: object;
	/**
	 * The invocation's `waitUntil`, where it has one: a source map still
	 * loading past the batch's budget finishes in it, and the batch goes on.
	 */
	waitUntil?: (work: Promise<unknown>) => void;
}

/**
 * What ingest keeps of each exception: the properties to store, or none;
 * and the internal events its issue's link set off, for destinations.
 */
export type IngestOutcome =
	| {
			kind: "processed" | "failed";
			properties: Record<string, unknown>;
			lifecycle?: LifecycleInternalEvent[];
	  }
	| { kind: "dropped" };

export function exceptionProcessor(options: ExceptionProcessorOptions) {
	const kept = new Map<string, { rules: StoredRule[]; read_at: number }>();
	// Each batch's gathered links, gone with the batch.
	const gatherings = new WeakMap<object, LinkGathering>();
	const gatheringOf = (batch: object) => {
		let gathering = gatherings.get(batch);
		if (!gathering) {
			gathering = new LinkGathering();
			gatherings.set(batch, gathering);
		}
		return gathering;
	};
	const now = options.now ?? (() => Date.now());
	// The isolate's parsed sets, failures and frames, across batches: each project reads its own.
	const caches = new SymbolCaches();
	// A batch's reads of a project's rules, one in flight: its messages start together.
	const reading = new WeakMap<object, Map<string, Promise<StoredRule[]>>>();
	async function rulesOf(project: string, at: number, batch?: object): Promise<StoredRule[]> {
		const cached = kept.get(project);
		if (cached && at - cached.read_at < RULES_TTL_MS) return cached.rules;
		// Shared only within one batch: never a promise one request settles for another.
		const shared = batch ? (reading.get(batch) ?? new Map<string, Promise<StoredRule[]>>()) : null;
		if (batch && shared && !reading.has(batch)) reading.set(batch, shared);
		const inFlight = shared?.get(project);
		if (inFlight) return inFlight;
		const read = options.issues(project).rules();
		shared?.set(project, read);
		try {
			const rules = await read;
			kept.set(project, { rules, read_at: at });
			return rules;
		} finally {
			shared?.delete(project);
		}
	}
	return {
		/** The suppression rules posthog-js applies itself, for remote config. */
		async clientRules(project: string): Promise<Record<string, unknown>[]> {
			return clientSuppressionRules(await rulesOf(project, now()));
		},
		async process(
			project: string,
			events: readonly ExceptionInput[],
			context: BatchContext = { origin: null },
		): Promise<IngestOutcome[]> {
			const at = now();
			const store = options.issues(project);
			const symbols = options.symbols;
			const guard = symbols?.guard ? await symbols.guard(project, context) : undefined;
			// The project's own: what an isolate keeps for one never answers another's event.
			const own = caches.of(project);
			const resolver = symbols
				? symbolResolver({
						store,
						...(symbols.bucket?.(project) ? { bucket: symbols.bucket(project) } : {}),
						...(symbols.fetch
							? { fetch: guard ? { ...symbols.fetch, guard } : symbols.fetch }
							: {}),
						caches: own,
						origin: context.origin,
						now,
						...(context.waitUntil
							? {
									budget: {
										ms: symbols.budgetMs ?? SYMBOLICATION_BUDGET_MS,
										later: context.waitUntil,
									},
								}
							: {}),
					})
				: undefined;
			const processed: Processed[] = await processExceptions(events, {
				rules: await rulesOf(project, at, context.batch),
				resolver: resolver ?? options.resolver?.(project) ?? NO_SOURCE_MAPS,
				link: context.batch
					? (items) => gatheringOf(context.batch as object).link(project, store, items, at)
					: (items) => store.link(items, at),
				now: at,
				...(resolver
					? { frames: frameCache(store, own, now), symbolSetIdOf: resolver.symbolSetIdOf }
					: {}),
			});
			return processed.map((one) =>
				one.kind === "dropped"
					? { kind: "dropped" }
					: {
							kind: one.kind,
							properties: one.properties,
							...(one.kind === "processed" && one.lifecycle ? { lifecycle: one.lifecycle } : {}),
						},
			);
		},
	};
}
