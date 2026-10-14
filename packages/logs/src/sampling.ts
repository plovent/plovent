/**
 * Drop and sampling rules at intake (API.md §5.23), as PostHog's ingest
 * worker runs them (`nodejs/src/logs/sampling/compile-rules.ts`,
 * `evaluate.ts` and `logs-sampling.service.ts` at `019dfc5109`, MIT, (c)
 * PostHog Inc.; `LICENSES/posthog`). A project's enabled rules, in their
 * order, each where its service and path scope it:
 *
 * - **`always_keep`**, on any rule, keeps the record and stops: a status at
 *   or over `status_gte`, a latency over `latency_ms_gt`, or an attribute
 *   predicate (`exists`, `eq`, `ne`).
 * - **`path_drop`** drops it where a pattern matches its path (or
 *   `match_attribute_key`'s value), or its `filters` hold; else the next rule.
 * - **`severity_sampling`** decides every record it scopes: keep, drop, or
 *   keep at `rate` by the first four bytes of its trace id's SHA-256, so a
 *   trace's records go together. A record with no trace id samples by its
 *   uuid, where PostHog's sixteen zero bytes keep or drop them all at once.
 * - **`rate_limit`** takes what no other rule decides: the first that holds
 *   is a record's, and its records go to the project's limiter together,
 *   kept while their cost fits the tokens it had.
 *
 * Whichever is first, a deterministic rule outranks a rate limit, which so
 * never charges for a record dropped anyway. An evaluation that throws keeps
 * the record.
 */

import { Buffer } from "node:buffer";
import { createHash } from "node:crypto";
import { type LogRow, NO_TRACE_ID } from "@plovent/schema";
import { compileFilters, type FilterGroup, matchFilterGroup } from "./filters.ts";
import { type Pattern, pattern } from "./regex.ts";

export const SAMPLING_DECISION_KEEP = "keep" as const;
export const SAMPLING_DECISION_DROP = "drop" as const;
export const SAMPLING_DECISION_SAMPLE_KEPT = "sample_kept" as const;
export const SAMPLING_DECISION_SAMPLE_DROPPED = "sample_dropped" as const;

export type SamplingDecision =
	| typeof SAMPLING_DECISION_KEEP
	| typeof SAMPLING_DECISION_DROP
	| typeof SAMPLING_DECISION_SAMPLE_KEPT
	| typeof SAMPLING_DECISION_SAMPLE_DROPPED;

export type SeverityAction = { type: "keep" } | { type: "drop" } | { type: "sample"; rate: number };

/** What a record is read for: the matcher's fields, and its uuid and severity number. */
export type SampledRecord = Pick<
	LogRow,
	| "uuid"
	| "trace_id"
	| "body"
	| "severity_text"
	| "severity_number"
	| "service_name"
	| "span_id"
	| "event_name"
	| "instrumentation_scope"
	| "attributes"
	| "resource_attributes"
> &
	Partial<Pick<LogRow, "bytes_uncompressed">>;

/** A drop or sampling rule as kept, enabled, in its order. */
export interface SamplingRuleRow {
	id: string;
	rule_type: string;
	scope_service: string | null;
	scope_path_pattern: string | null;
	config: Record<string, unknown>;
	/** Each change adds one; the compiled rules are kept by it. */
	version?: number;
}

export interface CompiledSamplingRule {
	id: string;
	ruleType: "severity_sampling" | "path_drop" | "rate_limit";
	scopeService: string | null;
	pathRegex: Pattern | null;
	pathDropPatterns: Pattern[] | null;
	/** Where set, path_drop's patterns match this attribute only; else the record's path. */
	pathDropMatchAttributeKey: string | null;
	/** The rule's `filters`: a path_drop drops where they or its patterns hold; a rate limit applies where they do. */
	filterGroup: FilterGroup | null;
	severityActions: [SeverityAction, SeverityAction, SeverityAction, SeverityAction];
	alwaysKeep: {
		statusGte: number | null;
		latencyMsGt: number | null;
		attributePredicates: { key: string; op: string; value?: string }[];
	} | null;
	/** A rate limit's bucket: a token a record, or a byte of its share of the request. */
	rateLimit: { refillPerSecond: number; poolMax: number; costUnit: "records" | "bytes" } | null;
}

export interface CompiledRuleSet {
	rules: CompiledSamplingRule[];
	/** Whether any rule asks the limiter. */
	hasRateLimitRules: boolean;
}

const defaultSeverityActions = (): [
	SeverityAction,
	SeverityAction,
	SeverityAction,
	SeverityAction,
] => [{ type: "keep" }, { type: "keep" }, { type: "keep" }, { type: "keep" }];

function parseSeverityActions(
	raw: unknown,
): [SeverityAction, SeverityAction, SeverityAction, SeverityAction] {
	const out = defaultSeverityActions();
	if (!raw || typeof raw !== "object") return out;
	const actions = (raw as { actions?: Record<string, unknown> }).actions;
	if (!actions || typeof actions !== "object") return out;
	const levels = ["DEBUG", "INFO", "WARN", "ERROR"] as const;
	for (let i = 0; i < levels.length; i++) {
		const a = actions[levels[i] as string] as Record<string, unknown> | undefined;
		if (!a || typeof a.type !== "string") continue;
		if (a.type === "drop") out[i] = { type: "drop" };
		else if (a.type === "sample" && typeof a.rate === "number") {
			out[i] = { type: "sample", rate: Math.max(0, Math.min(1, a.rate)) };
		} else out[i] = { type: "keep" };
	}
	return out;
}

export const MAX_LOGS_PER_SECOND = 1_000_000;
export const MAX_BURST_LOGS = 10_000_000;
export const MAX_KB_PER_SECOND = 1_000_000;
export const MAX_BURST_KB = 10_000_000;
/** A kilobyte is 1,000 bytes, as PostHog's form, chart and validator all count one. */
const BYTES_PER_KB = 1000;

function parseRateLimitFromConfig(
	config: Record<string, unknown>,
): { refillPerSecond: number; poolMax: number; costUnit: "records" | "bytes" } | null {
	// Bytes win where both are set, which the API refuses anyway.
	const kbps = config.kb_per_second;
	if (typeof kbps === "number" && Number.isFinite(kbps) && kbps >= 1 && kbps <= MAX_KB_PER_SECOND) {
		const refillKb = Math.floor(kbps);
		const burstRaw = config.burst_kb;
		const burstKb =
			typeof burstRaw === "number" && Number.isFinite(burstRaw) && burstRaw >= refillKb
				? Math.min(Math.floor(burstRaw), MAX_BURST_KB)
				: Math.min(refillKb * 3, MAX_BURST_KB);
		return {
			refillPerSecond: refillKb * BYTES_PER_KB,
			poolMax: burstKb * BYTES_PER_KB,
			costUnit: "bytes",
		};
	}
	const lps = config.logs_per_second;
	if (typeof lps !== "number" || !Number.isFinite(lps) || lps < 1 || lps > MAX_LOGS_PER_SECOND) {
		return null;
	}
	const refill = Math.floor(lps);
	const burstRaw = config.burst_logs;
	const poolMax =
		typeof burstRaw === "number" && Number.isFinite(burstRaw) && burstRaw >= refill
			? Math.min(Math.floor(burstRaw), MAX_BURST_LOGS)
			: Math.min(refill * 3, MAX_BURST_LOGS);
	return { refillPerSecond: refill, poolMax, costUnit: "records" };
}

function parseAlwaysKeep(config: Record<string, unknown>): CompiledSamplingRule["alwaysKeep"] {
	const ak = config.always_keep as Record<string, unknown> | undefined;
	if (!ak || typeof ak !== "object") return null;
	const statusGte = typeof ak.status_gte === "number" ? ak.status_gte : null;
	const latencyMsGt = typeof ak.latency_ms_gt === "number" ? ak.latency_ms_gt : null;
	const preds = Array.isArray(ak.attribute_predicates)
		? (ak.attribute_predicates as Record<string, unknown>[])
		: [];
	const attributePredicates = preds
		.filter((p) => p && typeof p.key === "string" && typeof p.op === "string")
		.map((p) => ({
			key: p.key as string,
			op: p.op as string,
			...(typeof p.value === "string" ? { value: p.value } : {}),
		}));
	if (statusGte === null && latencyMsGt === null && attributePredicates.length === 0) return null;
	return { statusGte, latencyMsGt, attributePredicates };
}

/** The enabled rules, in their order, ready to run. */
export function compileRuleSet(rows: readonly SamplingRuleRow[]): CompiledRuleSet {
	const rules: CompiledSamplingRule[] = [];
	let hasRateLimitRules = false;
	for (const row of rows) {
		let pathRegex: Pattern | null = null;
		if (row.scope_path_pattern) {
			// One RE2 cannot compile scopes as PostHog's sentinel does: the empty path alone.
			pathRegex = pattern(row.scope_path_pattern) ?? pattern("^$");
		}
		const config = row.config ?? {};
		let pathDropPatterns: Pattern[] | null = null;
		let pathDropMatchAttributeKey: string | null = null;
		let filterGroup: FilterGroup | null = null;
		if (row.rule_type === "path_drop") {
			// A list, not anything iterable: a string's characters would each match nearly every path.
			const patterns = Array.isArray(config.patterns) ? (config.patterns as unknown[]) : [];
			pathDropPatterns = [];
			for (const p of patterns) {
				if (typeof p !== "string") continue;
				const compiled = pattern(p);
				if (compiled) pathDropPatterns.push(compiled);
			}
			const mak = config.match_attribute_key;
			if (typeof mak === "string") {
				const t = mak.trim();
				pathDropMatchAttributeKey = t === "" ? null : t;
			}
			filterGroup = config.filters === undefined ? null : compileFilters(config.filters);
		}
		const rt = row.rule_type;
		const ruleType: CompiledSamplingRule["ruleType"] =
			rt === "path_drop" || rt === "rate_limit" || rt === "severity_sampling" ? rt : "path_drop";
		let rateLimit: CompiledSamplingRule["rateLimit"] = null;
		if (ruleType === "rate_limit") {
			rateLimit = parseRateLimitFromConfig(config);
			if (rateLimit) hasRateLimitRules = true;
			filterGroup = config.filters === undefined ? null : compileFilters(config.filters);
		}
		rules.push({
			id: row.id,
			ruleType,
			scopeService: row.scope_service,
			pathRegex,
			pathDropPatterns,
			pathDropMatchAttributeKey,
			filterGroup,
			severityActions: parseSeverityActions(config),
			alwaysKeep: parseAlwaysKeep(config),
			rateLimit,
		});
	}
	return { rules, hasRateLimitRules };
}

const SEV_ORD_DEBUG = 0;
const SEV_ORD_INFO = 1;
const SEV_ORD_WARN = 2;
const SEV_ORD_ERROR = 3;

/** DEBUG (trace and debug), INFO, WARN or ERROR (error and fatal), as 0 to 3. */
export function severityOrdinalFromRecord(
	record: Pick<SampledRecord, "severity_text" | "severity_number">,
): number {
	const t = (record.severity_text || "").toLowerCase();
	if (t === "trace" || t === "debug") return SEV_ORD_DEBUG;
	if (t === "info") return SEV_ORD_INFO;
	if (t === "warn" || t === "warning") return SEV_ORD_WARN;
	if (t === "error" || t === "fatal") return SEV_ORD_ERROR;
	const n = record.severity_number;
	if (n === null || n === undefined) return SEV_ORD_INFO;
	if (n >= 17) return SEV_ORD_ERROR;
	if (n >= 13) return SEV_ORD_WARN;
	if (n >= 9) return SEV_ORD_INFO;
	return SEV_ORD_DEBUG;
}

function bytesOfHex(hex: string): Uint8Array {
	const bytes = new Uint8Array(Math.floor(hex.length / 2));
	for (let i = 0; i < bytes.length; i++)
		bytes[i] = Number.parseInt(hex.slice(i * 2, i * 2 + 2), 16);
	return bytes;
}

/**
 * A number in [0, 1], the same for the same trace: the first four bytes of
 * the trace id's SHA-256. A record with no trace id hashes its uuid.
 */
export function hash01(record: Pick<SampledRecord, "trace_id" | "uuid">): number {
	const id =
		record.trace_id && record.trace_id !== NO_TRACE_ID
			? record.trace_id
			: (record.uuid ?? "").replaceAll("-", "");
	if (id === "") return Math.random();
	const h = createHash("sha256").update(bytesOfHex(id)).digest();
	return new DataView(h.buffer, h.byteOffset, h.byteLength).getUint32(0) / 0xffffffff;
}

function getAttribute(record: SampledRecord, key: string): string | undefined {
	const a = record.attributes;
	if (!a || !Object.hasOwn(a, key)) return undefined;
	return a[key];
}

/** The path a record is about: its first of `url.path`, `http.path`, `http.route` and `path`. */
function pathForMatching(record: SampledRecord): string {
	for (const k of ["url.path", "http.path", "http.route", "path"]) {
		const v = getAttribute(record, k);
		if (v) return v;
	}
	return "";
}

function alwaysKeepMatches(rule: CompiledSamplingRule, record: SampledRecord): boolean {
	const ak = rule.alwaysKeep;
	if (!ak) return false;
	if (ak.statusGte !== null) {
		const codeStr =
			getAttribute(record, "http.status_code") || getAttribute(record, "http.response.status_code");
		const code = codeStr ? Number.parseInt(codeStr, 10) : Number.NaN;
		if (!Number.isNaN(code) && code >= ak.statusGte) return true;
	}
	if (ak.latencyMsGt !== null) {
		const latStr =
			getAttribute(record, "http.server.duration_ms") || getAttribute(record, "duration_ms");
		const lat = latStr ? Number.parseFloat(latStr) : Number.NaN;
		if (!Number.isNaN(lat) && lat > ak.latencyMsGt) return true;
	}
	for (const p of ak.attributePredicates) {
		const v = getAttribute(record, p.key);
		if (p.op === "exists" && v !== undefined) return true;
		if (p.op === "eq" && p.value !== undefined && v === p.value) return true;
		if (p.op === "ne" && p.value !== undefined && v !== undefined && v !== p.value) return true;
	}
	return false;
}

/** A path_drop holds where its patterns match the path, or its filters hold of the record. */
function pathDropMatches(rule: CompiledSamplingRule, record: SampledRecord): boolean {
	if (rule.pathDropPatterns && rule.pathDropPatterns.length > 0) {
		const p = rule.pathDropMatchAttributeKey
			? (getAttribute(record, rule.pathDropMatchAttributeKey) ?? "")
			: pathForMatching(record);
		for (const rx of rule.pathDropPatterns) if (rx.test(p)) return true;
	}
	return rule.filterGroup !== null && matchFilterGroup(rule.filterGroup, record);
}

function matchesScope(rule: CompiledSamplingRule, record: SampledRecord): boolean {
	if (rule.scopeService !== null && rule.scopeService !== "") {
		if ((record.service_name || "") !== rule.scopeService) return false;
	}
	if (rule.pathRegex && !rule.pathRegex.test(pathForMatching(record))) return false;
	return true;
}

export interface EvaluateResult {
	decision: SamplingDecision;
	/** The rule that decided, if one did. */
	ruleId: string | null;
}

export type SamplingClassifyResult =
	| { kind: "resolved"; decision: SamplingDecision; ruleId: string | null }
	| { kind: "rate_limit"; ruleId: string };

/**
 * A record's rule, walked in order: a deterministic rule always wins over a
 * rate limit, whatever their order; the first rate limit that applies is
 * the record's only where none does.
 */
export function classifySamplingRecord(
	teamRuleSet: CompiledRuleSet | null,
	record: SampledRecord,
): SamplingClassifyResult {
	if (!teamRuleSet || teamRuleSet.rules.length === 0) {
		return { kind: "resolved", decision: SAMPLING_DECISION_KEEP, ruleId: null };
	}
	const ord = severityOrdinalFromRecord(record);
	let pendingRateLimitRuleId: string | null = null;
	for (const rule of teamRuleSet.rules) {
		if (!matchesScope(rule, record)) continue;
		if (alwaysKeepMatches(rule, record)) {
			return { kind: "resolved", decision: SAMPLING_DECISION_KEEP, ruleId: rule.id };
		}
		if (rule.ruleType === "path_drop") {
			if (pathDropMatches(rule, record)) {
				return { kind: "resolved", decision: SAMPLING_DECISION_DROP, ruleId: rule.id };
			}
			continue;
		}
		if (rule.ruleType === "severity_sampling") {
			const action = rule.severityActions[ord] as SeverityAction;
			if (action.type === "keep") {
				return { kind: "resolved", decision: SAMPLING_DECISION_KEEP, ruleId: rule.id };
			}
			if (action.type === "drop") {
				return { kind: "resolved", decision: SAMPLING_DECISION_DROP, ruleId: rule.id };
			}
			const decision =
				hash01(record) < action.rate
					? SAMPLING_DECISION_SAMPLE_KEPT
					: SAMPLING_DECISION_SAMPLE_DROPPED;
			return { kind: "resolved", decision, ruleId: rule.id };
		}
		// A rate limit, where its filters hold, is the record's unless a later rule decides it.
		if (!rule.rateLimit) continue;
		if (rule.filterGroup && !matchFilterGroup(rule.filterGroup, record)) continue;
		pendingRateLimitRuleId ??= rule.id;
	}
	if (pendingRateLimitRuleId !== null)
		return { kind: "rate_limit", ruleId: pendingRateLimitRuleId };
	return { kind: "resolved", decision: SAMPLING_DECISION_KEEP, ruleId: null };
}

/** A record's decision without the limiter: a rate limit keeps it. */
export function evaluateLogRecord(
	teamRuleSet: CompiledRuleSet | null,
	record: SampledRecord,
): EvaluateResult {
	const classified = classifySamplingRecord(teamRuleSet, record);
	return classified.kind === "resolved"
		? { decision: classified.decision, ruleId: classified.ruleId }
		: { decision: SAMPLING_DECISION_KEEP, ruleId: null };
}

/**
 * What a filter stage dropped: counts and bytes, by the rule that dropped
 * them; the content bytes of every record and of those dropped. PostHog's
 * `DropStats`.
 */
export interface DropStats {
	recordsDropped: number;
	recordsDroppedByRuleId: Map<string, number>;
	bytesDropped: number;
	bytesDroppedByRuleId: Map<string, number>;
	contentBytesDropped: number;
	/** Of every record read; set only by a stage that measures it. */
	contentBytesTotal: number;
	/** The stage that dropped records, the last such for a request emptied. */
	droppedBy?: "sampling" | "transformations";
}

export const EMPTY_DROP_STATS = (): DropStats => ({
	recordsDropped: 0,
	recordsDroppedByRuleId: new Map(),
	bytesDropped: 0,
	bytesDroppedByRuleId: new Map(),
	contentBytesDropped: 0,
	contentBytesTotal: 0,
});

export interface FilterResult<R> {
	kept: R[];
	stats: DropStats;
}

/** One rule's charge on its bucket: a record's or a byte's tokens. */
export interface RateLimitRequest {
	id: string;
	cost: number;
	bucketSize: number;
	refillRate: number;
}

/**
 * A project's rate-limit buckets (`limiter.ts`): each request's tokens
 * before it was charged, in order; it throws where it cannot be reached.
 */
export interface RateLimiter {
	take(requests: readonly RateLimitRequest[]): Promise<number[]>;
}

const recordBytes = (r: SampledRecord): number => r.bytes_uncompressed ?? 0;

/**
 * What a record's sender sent of it: its body, event name, and attributes'
 * keys and values, in UTF-8. What a byte rate limit weighs a record by.
 */
export function contentBytes(r: SampledRecord): number {
	let total = Buffer.byteLength(r.body ?? "") + Buffer.byteLength(r.event_name ?? "");
	for (const key of Object.keys(r.attributes ?? {})) {
		total += Buffer.byteLength(key) + Buffer.byteLength(r.attributes[key] ?? "");
	}
	return total;
}

function safeClassify(ruleSet: CompiledRuleSet, record: SampledRecord): SamplingClassifyResult {
	try {
		return classifySamplingRecord(ruleSet, record);
	} catch (error) {
		console.warn("logs sampling: a rule threw; the record is kept", error);
		return { kind: "resolved", decision: SAMPLING_DECISION_KEEP, ruleId: null };
	}
}

/**
 * The records the rules keep, and what they dropped. A request's
 * rate-limited records go to the limiter in one call, each rule's charged
 * together; each is kept while the cost so far fits the tokens its bucket
 * had: one a record, or in bytes its share of the request's decompressed
 * body (`bodyBytes`) by its content, as PostHog's consumer weighs it.
 * Without the limiter, a rule's records are kept up to its burst, as
 * PostHog's are when its Redis cannot be reached.
 */
export async function sampleRecords<R extends SampledRecord>(
	records: R[],
	ruleSet: CompiledRuleSet,
	limiter: RateLimiter | null,
	bodyBytes = 0,
): Promise<FilterResult<R>> {
	const kept: R[] = [];
	const stats = EMPTY_DROP_STATS();
	stats.contentBytesTotal = records.reduce((sum, r) => sum + contentBytes(r), 0);
	const drop = (record: R, ruleId: string | null) => {
		const rb = recordBytes(record);
		stats.recordsDropped++;
		stats.bytesDropped += rb;
		stats.contentBytesDropped += contentBytes(record);
		if (ruleId !== null) {
			stats.recordsDroppedByRuleId.set(ruleId, (stats.recordsDroppedByRuleId.get(ruleId) ?? 0) + 1);
			stats.bytesDroppedByRuleId.set(ruleId, (stats.bytesDroppedByRuleId.get(ruleId) ?? 0) + rb);
		}
	};
	const classifications = records.map((r) => safeClassify(ruleSet, r));
	const pendingByRule = new Map<string, number[]>();
	for (const [i, c] of classifications.entries()) {
		if (c.kind !== "rate_limit") continue;
		const list = pendingByRule.get(c.ruleId) ?? [];
		list.push(i);
		pendingByRule.set(c.ruleId, list);
	}
	const rateKeep =
		pendingByRule.size === 0
			? new Map<number, boolean>()
			: await applyRateLimits(
					ruleSet,
					pendingByRule,
					records,
					limiter,
					bodyBytes,
					stats.contentBytesTotal,
				);
	for (const [i, record] of records.entries()) {
		const c = classifications[i] as SamplingClassifyResult;
		if (c.kind === "rate_limit") {
			if (rateKeep.get(i) === false) drop(record, c.ruleId);
			else kept.push(record);
			continue;
		}
		if (c.decision === SAMPLING_DECISION_DROP || c.decision === SAMPLING_DECISION_SAMPLE_DROPPED) {
			drop(record, c.ruleId);
			continue;
		}
		kept.push(record);
	}
	if (stats.recordsDropped > 0) stats.droppedBy = "sampling";
	return { kept, stats };
}

/**
 * Each rate-limited record's verdict: kept while the cost so far fits the
 * tokens its rule's bucket had. A record's cost is a token, or its share of
 * the request's bytes by its content; without the body's size, its own
 * `bytes_uncompressed`.
 */
async function applyRateLimits(
	ruleSet: CompiledRuleSet,
	pendingByRule: ReadonlyMap<string, number[]>,
	records: readonly SampledRecord[],
	limiter: RateLimiter | null,
	bodyBytes: number,
	contentBytesTotal: number,
): Promise<Map<number, boolean>> {
	const keepByIndex = new Map<number, boolean>();
	const proRataScale = bodyBytes > 0 && contentBytesTotal > 0 ? bodyBytes / contentBytesTotal : 0;
	const byteCost = (idx: number): number => {
		const record = records[idx] as SampledRecord;
		return proRataScale > 0 ? contentBytes(record) * proRataScale : recordBytes(record);
	};
	const ruleById = new Map(ruleSet.rules.map((r) => [r.id, r]));
	const entries: { indices: number[]; costs: number[]; req: RateLimitRequest }[] = [];
	for (const [ruleId, indices] of pendingByRule) {
		const rl = ruleById.get(ruleId)?.rateLimit;
		if (!rl || indices.length === 0) continue;
		const costs = rl.costUnit === "bytes" ? indices.map(byteCost) : indices.map(() => 1);
		entries.push({
			indices,
			costs,
			req: {
				id: ruleId,
				cost: costs.reduce((a, b) => a + b, 0),
				bucketSize: rl.poolMax,
				refillRate: rl.refillPerSecond,
			},
		});
	}
	if (entries.length === 0) {
		for (const [, indices] of pendingByRule) for (const idx of indices) keepByIndex.set(idx, true);
		return keepByIndex;
	}
	let results: number[] | null = null;
	if (limiter) {
		try {
			results = await limiter.take(entries.map((e) => e.req));
		} catch (error) {
			console.warn(
				"logs sampling: the limiter could not be reached; records kept to each burst",
				error,
			);
		}
	}
	for (const [i, { indices, costs, req }] of entries.entries()) {
		// Unreachable, a bucket is as full as its burst, as PostHog's limiter answers with Redis down.
		const tokensBefore = results?.[i] ?? req.bucketSize;
		const budget = Math.max(0, Math.floor(tokensBefore));
		let spent = 0;
		for (const [j, idx] of indices.entries()) {
			const next = spent + (costs[j] as number);
			const admit = next <= budget;
			keepByIndex.set(idx, admit);
			if (admit) spent = next;
		}
	}
	return keepByIndex;
}
