/**
 * Error tracking as ingest asks it: a batch's exceptions processed for a
 * project against its rules and its issues. The rules are read once a
 * project per 30 seconds and isolate, as PostHog's cymbal keeps them five
 * minutes a worker; a rule changed shows in that time.
 */

import type { FetchContext, FetchGuard } from "./fetcher.ts";
import { NO_SOURCE_MAPS, type SourceMapResolver } from "./frames.ts";
import type { LifecycleInternalEvent } from "./lifecycle.ts";
import { type ExceptionInput, type Processed, processExceptions } from "./process.ts";
import { frameCache, SymbolCaches, type SymbolBucket, symbolResolver } from "./resolver.ts";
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
	};
	/** A resolver of one's own, in place of `symbols`: tests'. None unless given. */
	resolver?: (project: string) => SourceMapResolver;
	now?: () => number;
}

/**
 * What a batch's request says of where it came from: the page, by its
 * `Origin`, whose site's scripts' maps may be fetched; null for a server's.
 */
export interface BatchContext {
	origin: string | null;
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
	const now = options.now ?? (() => Date.now());
	// The isolate's parsed sets, failures and frames, across batches.
	const caches = new SymbolCaches();
	async function rulesOf(project: string, at: number): Promise<StoredRule[]> {
		const cached = kept.get(project);
		if (cached && at - cached.read_at < RULES_TTL_MS) return cached.rules;
		const rules = await options.issues(project).rules();
		kept.set(project, { rules, read_at: at });
		return rules;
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
			const resolver = symbols
				? symbolResolver({
						store,
						...(symbols.bucket?.(project) ? { bucket: symbols.bucket(project) } : {}),
						...(symbols.fetch
							? { fetch: guard ? { ...symbols.fetch, guard } : symbols.fetch }
							: {}),
						caches,
						now,
					})
				: undefined;
			const processed: Processed[] = await processExceptions(events, {
				rules: await rulesOf(project, at),
				resolver: resolver ?? options.resolver?.(project) ?? NO_SOURCE_MAPS,
				link: (items) => store.link(items, at),
				now: at,
				...(resolver
					? { frames: frameCache(store, caches, now), symbolSetIdOf: resolver.symbolSetIdOf }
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
