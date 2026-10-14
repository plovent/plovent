/**
 * What intake reads of a project's logs rules and settings (API.md §5.23): a
 * small document of its own, the enabled rules in their order and the two
 * settings intake applies, kept in the project's flags object beside them.
 * Asking the object on every logs request would put a round trip to
 * wherever it lives before each one, so a copy is kept for 30 seconds,
 * counted from when it was read, as the flags' definitions are
 * (`@plovent/flags`' `definitions.ts`) and as PostHog's workers keep their
 * rules (`sampling-rules-cache.ts`, `retention-rules-cache.ts`):
 * - in the isolate, which works on any host;
 * - in the location's cache, shared by the isolates there.
 *
 * A change made through the API drops both copies where it was made; other
 * locations see it within the 30 seconds. A read that fails is answered with
 * the copy this isolate last read, however old, as PostHog's worker serves
 * its last rules; with none, it throws.
 *
 * Each copy's rules are compiled once, where they run: patterns cannot be
 * sent, and an isolate keeps its copy's compiled form as long as the copy.
 */

import { compileRuleSet, type CompiledRuleSet, type SamplingRuleRow } from "./sampling.ts";
import {
	compileRetentionRuleSet,
	type CompiledRetentionRuleSet,
	type RetentionRuleRow,
} from "./retention.ts";

export interface LogsDocument {
	/** The project's `logs_retention_days`; null for the deployment's. */
	retention_days: number | null;
	/** The project's `logs_pii_scrub`. */
	pii_scrub: boolean;
	/** The enabled drop and sampling rules, in their order. */
	sampling: SamplingRuleRow[];
	/** The enabled retention rules, in their order. */
	retention: RetentionRuleRow[];
	/** When it was read from the object, epoch ms. */
	read_at: number;
}

/** Where the document is read: the project's flags object. */
export interface LogsDocumentSource {
	logsDocument(): Promise<Omit<LogsDocument, "read_at">>;
}

export const LOGS_DOCUMENT_TTL_MS = 30_000;

const kept = new Map<string, LogsDocument>();

const cacheKey = (project: string) =>
	new Request(`https://logs-rules.plovent.invalid/${encodeURIComponent(project)}`);

function wellFormed(document: unknown): document is LogsDocument {
	const d = document as LogsDocument | undefined;
	return (
		typeof d === "object" &&
		d !== null &&
		typeof d.read_at === "number" &&
		typeof d.pii_scrub === "boolean" &&
		Array.isArray(d.sampling) &&
		Array.isArray(d.retention)
	);
}

/** The project's document: a copy under 30 seconds old, else one read now. */
export async function logsDocumentOf(
	source: LogsDocumentSource,
	project: string,
	now: number,
	cache?: Cache,
): Promise<LogsDocument> {
	const fresh = (d: LogsDocument | undefined): d is LogsDocument =>
		d !== undefined && now - d.read_at < LOGS_DOCUMENT_TTL_MS;
	const inIsolate = kept.get(project);
	if (fresh(inIsolate)) return inIsolate;
	if (cache) {
		const hit = await cache.match(cacheKey(project)).catch(() => undefined);
		const cached: unknown = hit ? await hit.json().catch(() => undefined) : undefined;
		if (wellFormed(cached) && fresh(cached)) {
			kept.set(project, cached);
			return cached;
		}
	}
	let read: Omit<LogsDocument, "read_at">;
	try {
		read = await source.logsDocument();
	} catch (error) {
		if (inIsolate) return inIsolate;
		throw error;
	}
	const document: LogsDocument = { ...read, read_at: now };
	kept.set(project, document);
	if (cache) {
		const seconds = Math.ceil(LOGS_DOCUMENT_TTL_MS / 1000);
		await cache
			.put(
				cacheKey(project),
				new Response(JSON.stringify(document), {
					headers: { "content-type": "application/json", "cache-control": `max-age=${seconds}` },
				}),
			)
			.catch(() => undefined);
	}
	return document;
}

/** Drops this isolate's and this location's copies, after a change here. */
export async function forgetLogsDocument(project: string, cache?: Cache): Promise<void> {
	kept.delete(project);
	await cache?.delete(cacheKey(project)).catch(() => false);
}

/** A document's rules, compiled where they run. */
export interface CompiledLogsDocument {
	sampling: CompiledRuleSet;
	retention: CompiledRetentionRuleSet;
}

const compiledOf = new WeakMap<LogsDocument, CompiledLogsDocument>();

/** The document's rules compiled, once a copy. */
export function compileLogsDocument(document: LogsDocument): CompiledLogsDocument {
	let compiled = compiledOf.get(document);
	if (!compiled) {
		compiled = {
			sampling: compileRuleSet(document.sampling),
			retention: compileRetentionRuleSet(document.retention),
		};
		compiledOf.set(document, compiled);
	}
	return compiled;
}
