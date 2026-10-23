/**
 * How fresh a view may be kept, as PostHog's data modeling propagates it
 * (`products/data_modeling/backend/logic/freshness.py` at `938cae8f0d`, MIT):
 * pure functions over a project's lineage graph, its node ids, its edges,
 * the targets people declared and how often each source delivers.
 *
 * - **A declared target** is what someone set on a view: data no older than
 *   that. **An effective cadence** is a view's own target or the finest of
 *   what reads it, whichever is finer; none means unscheduled, riding along
 *   with whatever reads it.
 * - **A source floor** is how often a node's data can change: a source's own
 *   interval, and for anything derived the finest of its parents', since its
 *   rows change whenever any input's do. `STREAMING`, zero, is a source that
 *   is always fresh. **A consumer ceiling** is the finest target declared
 *   anywhere downstream: nothing may be staler than what reads it needs.
 * - **A target** must be one of the buckets and sit in
 *   [floor, ceiling]; a refusal names the source or view that blocks it,
 *   which is the thing someone has to change.
 *
 * Cadences are seconds, smaller being fresher. Edges are
 * `[upstream, downstream]`: data flows from the first to the second.
 * PostHog's `normalize_seed_target` is left out: it rounds the cadences of
 * PostHog's first scheduler, which Plovent never had.
 */

import { pythonStringList, pythonTimedelta } from "./python.ts";

const MINUTE = 60;
const HOUR = 60 * MINUTE;
const DAY = 24 * HOUR;

/** A source that is always fresh, as the events table is: it sets no floor. */
export const STREAMING = 0;

/**
 * The cadences a tier can run at, finest first. Fifteen minutes is the
 * finest: a rebuild costs more than fresher data is worth. A source may sync
 * faster, so a floor rounds up into these rather than escaping them.
 */
export const SCHEDULABLE_BUCKETS: readonly number[] = Object.freeze([
	15 * MINUTE,
	30 * MINUTE,
	HOUR,
	6 * HOUR,
	12 * HOUR,
	DAY,
	7 * DAY,
	30 * DAY,
]);

/** `[upstream, downstream]`. */
export type Edge = readonly [upstream: string, downstream: string];

/** A declared target outside the node's legal [floor, ceiling]. */
export class UnsatisfiableFrequencyError extends Error {
	override name = "UnsatisfiableFrequencyError";
}

/** A declared target that is not one of the buckets. */
export class UnsupportedFrequencyTargetError extends Error {
	override name = "UnsupportedFrequencyTargetError";
}

/** Whether `cadence` refreshes more often than `other`. */
export function isFinerThan(cadence: number, other: number): boolean {
	return cadence < other;
}

/** Whether `cadence` refreshes less often than `other`. */
export function isCoarserThan(cadence: number, other: number): boolean {
	return cadence > other;
}

/** A cadence as the buckets are named: `15min`, `6hour`, `1day`, `7day`. */
export function formatCadence(seconds: number): string {
	const whole = Math.trunc(seconds);
	if (whole >= DAY && whole % DAY === 0) return `${whole / DAY}day`;
	if (whole >= HOUR && whole % HOUR === 0) return `${whole / HOUR}hour`;
	if (whole >= MINUTE && whole % MINUTE === 0) return `${whole / MINUTE}min`;
	return pythonTimedelta(seconds);
}

/** A cadence in plain English, for messages: `15 minutes`, `6 hours`, `1 day`. */
export function humanizeCadence(seconds: number): string {
	const whole = Math.trunc(seconds);
	for (const [unitSeconds, unit] of [
		[DAY, "day"],
		[HOUR, "hour"],
		[MINUTE, "minute"],
	] as const) {
		if (whole >= unitSeconds && whole % unitSeconds === 0) {
			const count = whole / unitSeconds;
			return count === 1 ? `${count} ${unit}` : `${count} ${unit}s`;
		}
	}
	return formatCadence(seconds);
}

interface Adjacency {
	/** upstream → downstream ids */
	children: Map<string, string[]>;
	/** downstream → upstream ids */
	parents: Map<string, string[]>;
}

function adjacency(edges: readonly Edge[]): Adjacency {
	const children = new Map<string, string[]>();
	const parents = new Map<string, string[]>();
	for (const [upstream, downstream] of edges) {
		append(children, upstream, downstream);
		append(parents, downstream, upstream);
	}
	return { children, parents };
}

function append(map: Map<string, string[]>, key: string, value: string): void {
	const list = map.get(key);
	if (list) list.push(value);
	else map.set(key, [value]);
}

/**
 * Each view's effective cadence: its own declared target or the finest
 * effective cadence among the views that read it, null when neither demands
 * any. `nodes` are the schedulable views; sources are not expected among
 * them. Iterative, so a long chain cannot overflow; a cycle throws.
 */
export function computeEffectiveCadences(input: {
	nodes: ReadonlySet<string>;
	edges: readonly Edge[];
	declaredTargets: ReadonlyMap<string, number>;
}): Map<string, number | null> {
	const { nodes, edges, declaredTargets } = input;
	const adj = adjacency(edges);
	const outDegree = new Map<string, number>();
	for (const node of nodes) {
		outDegree.set(node, (adj.children.get(node) ?? []).filter((child) => nodes.has(child)).length);
	}
	const queue = [...nodes].filter((node) => outDegree.get(node) === 0);
	const resolved = new Map<string, number | null>();
	for (let head = 0; head < queue.length; head++) {
		const node = queue[head] as string;
		const candidates: number[] = [];
		const declared = declaredTargets.get(node);
		if (declared !== undefined) candidates.push(declared);
		for (const child of adj.children.get(node) ?? []) {
			const childEffective = nodes.has(child) ? resolved.get(child) : undefined;
			if (childEffective != null) candidates.push(childEffective);
		}
		// The finest demand wins.
		resolved.set(node, candidates.length ? minimum(candidates) : null);
		for (const parent of adj.parents.get(node) ?? []) {
			if (!nodes.has(parent)) continue;
			const remaining = (outDegree.get(parent) ?? 0) - 1;
			outDegree.set(parent, remaining);
			if (remaining === 0) queue.push(parent);
		}
	}
	if (resolved.size !== nodes.size) {
		const unresolved = [...nodes].filter((node) => !resolved.has(node)).sort();
		throw new Error(`cycle detected in DAG; unresolved nodes: ${pythonStringList(unresolved)}`);
	}
	return resolved;
}

function minimum(values: readonly number[]): number {
	let least = Infinity;
	for (const value of values) if (value < least) least = value;
	return least;
}

/**
 * A bound and the node it comes from, carried across the whole walk, so a
 * floor four views down still names the slow source rather than the view
 * next to it. `blocker` is null when nothing set it.
 */
export interface Bound {
	readonly value: number;
	readonly blocker: string | null;
}

/** By cadence, ties broken by blocker id, so a graph always gives the same blame. */
function boundPrecedes(a: Bound, b: Bound): boolean {
	if (a.value !== b.value) return a.value < b.value;
	return (a.blocker ?? "") < (b.blocker ?? "");
}

/** The finest bound, the first of equals. */
function finest(bounds: readonly Bound[]): Bound | null {
	let best: Bound | null = null;
	for (const bound of bounds) if (best === null || boundPrecedes(bound, best)) best = bound;
	return best;
}

/** The coarsest bound, the first of equals. */
function coarsest(bounds: readonly Bound[]): Bound | null {
	let best: Bound | null = null;
	for (const bound of bounds) if (best === null || boundPrecedes(best, bound)) best = bound;
	return best;
}

/** Every node upstream of `nodeId`, however far: the cone whose delivery it inherits. */
export function ancestorsOf(nodeId: string, edges: readonly Edge[]): Set<string> {
	const { parents } = adjacency(edges);
	const seen = new Set<string>();
	const queue = [...(parents.get(nodeId) ?? [])];
	for (let head = 0; head < queue.length; head++) {
		const current = queue[head] as string;
		if (seen.has(current)) continue;
		seen.add(current);
		queue.push(...(parents.get(current) ?? []));
	}
	return seen;
}

/**
 * Every node's source floor and the source that set it, in one forward
 * pass. A source's floor is its own interval; a derived node's the finest
 * of its parents', so a view joining events with a weekly import changes
 * continuously, and only lineage that is slow throughout keeps a coarse
 * floor. `STREAMING` for a derived node with no parents; a node in a cycle
 * is left out.
 */
export function allSourceFloorBounds(
	edges: readonly Edge[],
	sourceIntervals: ReadonlyMap<string, number>,
): Map<string, Bound> {
	const adj = adjacency(edges);
	const allIds = new Set(sourceIntervals.keys());
	for (const [upstream, downstream] of edges) allIds.add(upstream).add(downstream);
	const inDegree = new Map<string, number>();
	for (const node of allIds) inDegree.set(node, (adj.parents.get(node) ?? []).length);
	const queue = [...allIds].filter((node) => inDegree.get(node) === 0);
	const floor = new Map<string, Bound>();
	for (let head = 0; head < queue.length; head++) {
		const node = queue[head] as string;
		const interval = sourceIntervals.get(node);
		if (interval !== undefined) {
			floor.set(node, { value: interval, blocker: node });
		} else {
			const inherited = (adj.parents.get(node) ?? []).flatMap((parent) => {
				const bound = floor.get(parent);
				return bound ? [bound] : [];
			});
			floor.set(node, finest(inherited) ?? { value: STREAMING, blocker: null });
		}
		for (const child of adj.children.get(node) ?? []) {
			const remaining = (inDegree.get(child) ?? 0) - 1;
			inDegree.set(child, remaining);
			if (remaining === 0) queue.push(child);
		}
	}
	return floor;
}

/**
 * Every node's consumer ceiling and the view that declared it, in one
 * reverse pass: the finest target declared on anything downstream, null
 * when nothing downstream declares one. A node in a cycle is left out.
 */
export function allConsumerCeilingBounds(
	edges: readonly Edge[],
	declaredTargets: ReadonlyMap<string, number>,
): Map<string, Bound | null> {
	const adj = adjacency(edges);
	const allIds = new Set(declaredTargets.keys());
	for (const [upstream, downstream] of edges) allIds.add(upstream).add(downstream);
	const outDegree = new Map<string, number>();
	for (const node of allIds) outDegree.set(node, (adj.children.get(node) ?? []).length);
	const queue = [...allIds].filter((node) => outDegree.get(node) === 0);
	const ceiling = new Map<string, Bound | null>();
	for (let head = 0; head < queue.length; head++) {
		const node = queue[head] as string;
		const candidates: Bound[] = [];
		const children = adj.children.get(node) ?? [];
		for (const child of children) {
			const declared = declaredTargets.get(child);
			if (declared !== undefined) candidates.push({ value: declared, blocker: child });
		}
		for (const child of children) {
			const bound = ceiling.get(child);
			if (bound != null) candidates.push(bound);
		}
		ceiling.set(node, finest(candidates));
		for (const parent of adj.parents.get(node) ?? []) {
			const remaining = (outDegree.get(parent) ?? 0) - 1;
			outDegree.set(parent, remaining);
			if (remaining === 0) queue.push(parent);
		}
	}
	return ceiling;
}

/** Every node's source floor, the value without the blame. */
export function allSourceFloors(
	edges: readonly Edge[],
	sourceIntervals: ReadonlyMap<string, number>,
): Map<string, number> {
	const floors = new Map<string, number>();
	for (const [node, bound] of allSourceFloorBounds(edges, sourceIntervals)) {
		floors.set(node, bound.value);
	}
	return floors;
}

/** Every node's consumer ceiling, the value without the blame. */
export function allConsumerCeilings(
	edges: readonly Edge[],
	declaredTargets: ReadonlyMap<string, number>,
): Map<string, number | null> {
	const ceilings = new Map<string, number | null>();
	for (const [node, bound] of allConsumerCeilingBounds(edges, declaredTargets)) {
		ceilings.set(node, bound === null ? null : bound.value);
	}
	return ceilings;
}

/**
 * The finest bucket no finer than `floor`: a source delivering every 45
 * minutes makes anything finer than an hour recompute the same rows. A
 * floor coarser than every bucket takes the coarsest, since running more
 * often than a source delivers only wastes a run.
 */
export function nearestSchedulableBucketAtLeast(floor: number): number {
	const coarserOrEqual = SCHEDULABLE_BUCKETS.filter((bucket) => bucket >= floor);
	return coarserOrEqual.length ? minimum(coarserOrEqual) : Math.max(...SCHEDULABLE_BUCKETS);
}

/** A view whose cadence was coarsened to what its sources can deliver. */
export interface ClampedCadence {
	nodeId: string;
	/** What propagation asked for. */
	demanded: number;
	/** How often its sources deliver. */
	sourceFloor: number;
	/** The bucket it runs at instead. */
	clampedTo: number;
}

/**
 * Every view scheduled finer than its sources deliver, coarsened to the
 * nearest bucket at or above its floor; the cadences and what changed.
 * Each is clamped on its own, so a slow ancestor can end up coarser than a
 * consumer with faster inputs too, which is meant: the consumer changes as
 * often as its fast inputs do. A streaming or best-effort source floors
 * nothing, so never clamps.
 */
export function clampToSourceFloor(
	effective: ReadonlyMap<string, number | null>,
	graph: { edges: readonly Edge[]; sourceIntervals: ReadonlyMap<string, number> },
): { clamped: Map<string, number | null>; changes: ClampedCadence[] } {
	const floors = allSourceFloors(graph.edges, graph.sourceIntervals);
	const clamped = new Map<string, number | null>();
	const changes: ClampedCadence[] = [];
	for (const [nodeId, cadence] of effective) {
		if (cadence === null) {
			clamped.set(nodeId, null);
			continue;
		}
		const sourceFloor = floors.get(nodeId) ?? STREAMING;
		if (isFinerThan(cadence, sourceFloor)) {
			const target = nearestSchedulableBucketAtLeast(sourceFloor);
			clamped.set(nodeId, target);
			changes.push({ nodeId, demanded: cadence, sourceFloor, clampedTo: target });
		} else {
			clamped.set(nodeId, cadence);
		}
	}
	return { clamped, changes };
}

/** Which side withholds a cadence. */
export type BlockedBy = "source" | "consumer";

/** One cadence someone could pick, and why it is withheld when it is. */
export interface TargetOption {
	readonly value: number;
	readonly allowed: boolean;
	readonly blockedBy: BlockedBy | null;
	/** The source or consumer that withholds it. */
	readonly blocker: string | null;
}

/**
 * Every bucket for one node, finest first, each allowed or blocked with its
 * cause. `floor` and `ceiling` are given only when they withhold something:
 * a 5-minute source withholds nothing, and naming it would explain a limit
 * nobody can see.
 */
export interface TargetBounds {
	readonly options: readonly TargetOption[];
	readonly floor: Bound | null;
	readonly ceiling: Bound | null;
}

/** The cadences the bounds allow, finest first. */
export function allowedTargets(bounds: TargetBounds): number[] {
	return bounds.options.filter((option) => option.allowed).map((option) => option.value);
}

/** False when nothing is legal: bounds that cross, or a source slower than every bucket. */
export function isSatisfiable(bounds: TargetBounds): boolean {
	return allowedTargets(bounds).length > 0;
}

/** The option for a cadence, null for one that is not a bucket. */
export function optionFor(bounds: TargetBounds, target: number): TargetOption | null {
	return bounds.options.find((option) => option.value === target) ?? null;
}

/**
 * The one answer to what a node may be set to and why not the rest: the
 * validator, the API and a picker all read it, so a refusal and a disabled
 * option can never disagree.
 */
export function computeTargetBounds(input: {
	nodeId: string;
	edges: readonly Edge[];
	declaredTargets: ReadonlyMap<string, number>;
	sourceIntervals: ReadonlyMap<string, number>;
}): TargetBounds {
	const floor = allSourceFloorBounds(input.edges, input.sourceIntervals).get(input.nodeId) ?? {
		value: STREAMING,
		blocker: null,
	};
	const ceiling = allConsumerCeilingBounds(input.edges, input.declaredTargets).get(input.nodeId);
	return boundsFrom(floor, ceiling ?? null);
}

/** Every bucket marked against one pair of bounds, each bound given only if it blocks. */
function boundsFrom(floor: Bound, ceiling: Bound | null): TargetBounds {
	const options: TargetOption[] = SCHEDULABLE_BUCKETS.map((value) => {
		if (isFinerThan(value, floor.value)) {
			return { value, allowed: false, blockedBy: "source", blocker: floor.blocker };
		}
		if (ceiling !== null && isCoarserThan(value, ceiling.value)) {
			return { value, allowed: false, blockedBy: "consumer", blocker: ceiling.blocker };
		}
		return { value, allowed: true, blockedBy: null, blocker: null };
	});
	const blocked = new Set(
		options.filter((option) => !option.allowed).map((option) => option.blockedBy),
	);
	return {
		options,
		floor: blocked.has("source") ? floor : null,
		ceiling: blocked.has("consumer") ? ceiling : null,
	};
}

/**
 * Bounds of one node folded across several graphs, the tightest side
 * winning: the coarsest floor and the finest ceiling. A bound that blocks
 * nothing is absent, and absent widens nothing. PostHog folds a saved query
 * duplicated into several DAGs; a Plovent project has one graph, so this
 * folds one.
 */
export function intersectTargetBounds(bounds: Iterable<TargetBounds>): TargetBounds {
	const perGraph = [...bounds];
	const floors = perGraph.flatMap((bound) => (bound.floor ? [bound.floor] : []));
	const ceilings = perGraph.flatMap((bound) => (bound.ceiling ? [bound.ceiling] : []));
	return boundsFrom(coarsest(floors) ?? { value: STREAMING, blocker: null }, finest(ceilings));
}

/** A blocking node by name when the caller gave one, else a generic phrase. */
function describe(
	nodeId: string | null,
	names: ReadonlyMap<string, string> | undefined,
	fallback: string,
): string {
	const name = names?.get(nodeId ?? "");
	return name || fallback;
}

const SOURCE_FALLBACK = "an upstream source";
const CONSUMER_FALLBACK = "a view or endpoint built on this one";

/** Why a node has no legal cadence at all: bounds that cross, or a source slower than 30 days. */
function nothingSatisfiableMessage(
	bounds: TargetBounds,
	names: ReadonlyMap<string, string> | undefined,
): string {
	const { floor, ceiling } = bounds;
	const source = floor ? describe(floor.blocker, names, SOURCE_FALLBACK) : "";
	const consumer = ceiling ? describe(ceiling.blocker, names, CONSUMER_FALLBACK) : "";
	if (floor !== null && ceiling !== null) {
		return (
			`No cadence works here: ${source} only syncs every ${humanizeCadence(floor.value)},` +
			` but ${consumer} refreshes every ${humanizeCadence(ceiling.value)}.` +
			` Slow down ${consumer} or speed up ${source}.`
		);
	}
	if (floor !== null) {
		return (
			`No cadence works here: ${source} only syncs every ${humanizeCadence(floor.value)},` +
			` less often than anything this can refresh at. Speed up ${source} first.`
		);
	}
	if (ceiling !== null) {
		return (
			`No cadence works here: ${consumer} refreshes every ${humanizeCadence(ceiling.value)},` +
			` more often than anything this can refresh at. Slow down ${consumer} first.`
		);
	}
	return "No cadence works here.";
}

/**
 * Throws when `target` is not a bucket or falls outside the node's bounds.
 * `names` maps node ids to display names: given, a refusal names the source
 * or view that blocks the target; a node left out is described generically.
 */
export function validateDeclaredTarget(input: {
	nodeId: string;
	target: number;
	edges: readonly Edge[];
	declaredTargets: ReadonlyMap<string, number>;
	sourceIntervals: ReadonlyMap<string, number>;
	names?: ReadonlyMap<string, string>;
}): void {
	const { target, names } = input;
	if (!SCHEDULABLE_BUCKETS.includes(target)) {
		const supported = SCHEDULABLE_BUCKETS.map(formatCadence).join(", ");
		throw new UnsupportedFrequencyTargetError(
			`Can't refresh every ${humanizeCadence(target)}. Pick one of: ${supported}.`,
		);
	}

	const bounds = computeTargetBounds(input);
	const option = optionFor(bounds, target);
	if (option === null || option.allowed) return;

	// Nothing legal to fall back to, so no message here may end in "pick X instead".
	if (!isSatisfiable(bounds)) {
		throw new UnsatisfiableFrequencyError(nothingSatisfiableMessage(bounds, names));
	}

	// Suggest what the same call would accept, naming the bound rather than a
	// direction: "or slower" promises room that may not exist.
	const allowed = allowedTargets(bounds);
	if (option.blockedBy === "source" && bounds.floor !== null) {
		const source = describe(option.blocker, names, SOURCE_FALLBACK);
		throw new UnsatisfiableFrequencyError(
			`Can't refresh every ${humanizeCadence(target)}: ${source} only syncs every` +
				` ${humanizeCadence(bounds.floor.value)}.` +
				` Pick ${humanizeCadence(minimum(allowed))} instead.`,
		);
	}
	if (option.blockedBy === "consumer" && bounds.ceiling !== null) {
		const consumer = describe(option.blocker, names, CONSUMER_FALLBACK);
		throw new UnsatisfiableFrequencyError(
			`Can't refresh every ${humanizeCadence(target)}: ${consumer} refreshes every` +
				` ${humanizeCadence(bounds.ceiling.value)}. Pick ${humanizeCadence(Math.max(...allowed))} instead.`,
		);
	}
}

/** A declared target that now sits outside its node's bounds. */
export interface InvalidTarget {
	nodeId: string;
	declared: number;
	sourceFloor: number;
	consumerCeiling: number | null;
}

/**
 * Every declared target checked again against its bounds. Targets drift: a
 * finer target downstream lowers the ceilings above it, and edits move
 * floors. Runs stay fresh enough, since the finest demand wins; what breaks
 * is that a view no longer runs at the cadence it declares, so this runs on
 * every change and what it finds is logged.
 */
export function findInvalidTargets(input: {
	edges: readonly Edge[];
	declaredTargets: ReadonlyMap<string, number>;
	sourceIntervals: ReadonlyMap<string, number>;
}): InvalidTarget[] {
	const floors = allSourceFloors(input.edges, input.sourceIntervals);
	const ceilings = allConsumerCeilings(input.edges, input.declaredTargets);
	const invalid: InvalidTarget[] = [];
	for (const [nodeId, declared] of input.declaredTargets) {
		const sourceFloor = floors.get(nodeId) ?? STREAMING;
		const consumerCeiling = ceilings.get(nodeId) ?? null;
		if (
			isFinerThan(declared, sourceFloor) ||
			(consumerCeiling !== null && isCoarserThan(declared, consumerCeiling))
		) {
			invalid.push({ nodeId, declared, sourceFloor, consumerCeiling });
		}
	}
	return invalid;
}
