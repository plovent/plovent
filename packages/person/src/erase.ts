/**
 * Erasing a person from the objects that hold them.
 *
 * A person's state is spread over several `PersonDO`s (see `core.ts`): the
 * object of the distinct id they were born on holds their properties and
 * every distinct id that is theirs; each of those ids' own object holds a
 * `home` saying whose it is; and a person merged into them left a tombstone in
 * the object of the id *they* were born on — an id that moved to the survivor
 * in the merge, so it is on the survivor's list too. So erasing a person is:
 * follow the distinct id to the person it belongs to now, read their ids, and
 * wipe the object of each.
 *
 * The tables — `events`, `person_event_daily`, `person_overrides`,
 * `persons` — are erased by `scripts/erase.py`, which needs a JVM to rewrite
 * the files a person sits in. So the answer here names every person id the
 * tables may know this person by, for that script: the survivor, and the id
 * each of their distinct ids would have had alone, which is what an event sent
 * before a merge — or without a person — carries. Until the script runs, the
 * route hides those ids from every query with an equality delete in each
 * table, where the deployment has given it the means (`hide.ts`).
 *
 * ## Not instantaneous everywhere
 *
 * The person layer caches a distinct id's person for five minutes, in each
 * colo. This forgets the ids in its own colo; elsewhere a cached copy can be
 * read until it expires, so an event from the erased person within five
 * minutes, in another colo, can still carry the old person. An event after
 * that is a new person, as PostHog treats a deleted person's ids.
 *
 * ## The queue
 *
 * With `ERASURE_QUEUE` bound, each erasure is recorded as owed to the tables
 * (`queue.ts`) before anything of the person is touched, and the batch
 * drains it: `POST .../erase/claim` hands it everything outstanding, or a
 * run's own projects', `POST .../erase/ids` their person ids a page at a
 * time, and `POST .../erase/done` records what it did; a batch that failed
 * gives its claim back on `POST .../erase/release`, for the next run to take
 * at once. Every list goes to and from the queue in pages (`ERASURE_PAGE`),
 * whatever a person had.
 *
 * ## What a location kept
 *
 * An answer in a location's cache, a count or a list of people, was computed
 * before the erasure and would be read after it: its question has not
 * changed. So every kept answer's key carries the project's erasure epoch
 * (`epoch.ts`), and the epoch moves here: as the queue records the request,
 * before anything is touched; again once the route's hiding is committed,
 * so an answer computed while the tables still showed the person is left
 * behind too, and this location's copy of the epoch is replaced there and
 * then; and after the second hiding, and the batch (`ErasureDO.complete`).
 * Without a queue the epoch is the location's own mark, replaced the same.
 *
 * ## Capture behind a queue
 *
 * Where capture answers once a batch is queued, a batch can reach ingest
 * after its person's erasure, and would make them again. With `erasedFor`,
 * the route marks each of their distinct ids erased in the queue's object,
 * as hashes, before it wipes anything; ingest drops their events captured
 * before (`erased.ts`), and the queue wipes their objects again a few
 * minutes on, for a batch ingested before its isolate read the marks.
 *
 * ## After a restore
 *
 * A restore of the tables brings back what an erasure took out of them. A
 * request done leaves tombstones in the queue, hashes of the ids it erased
 * by and nothing that names anyone (`queue.ts`), for as long as a restore
 * could (`tombstoneFor`); `POST .../erase/tombstones` hands them over a page
 * at a time, with their salt, and `scripts/erase.py --reapply` deletes
 * again every row one of them matches. The person's cells are not found by
 * them: a restored pool of cells is erased again by distinct id
 * (docs/recovery.md §1, §3).
 *
 * ## However many ids
 *
 * One request may make 10,000 subrequests (`subrequests.ts`), and a wipe is
 * one, a cache entry forgotten another. So the route reads the person,
 * records them, then wipes their own object and up to `WIPE_INLINE` in all,
 * and forgets up to `FORGET_INLINE` cache entries; the queue's alarm wipes
 * the rest, a page an invocation, and the cache's other entries expire
 * within its five minutes, as another colo's do. Recordings and hiding share
 * one `Allowance`, and go to Basin SQL a statement of at most
 * `STATEMENT_BYTES` at a time (`hide.ts`). Without a queue nothing would
 * wipe the rest, so a person of more objects than the route wipes is
 * refused there, before anything is touched.
 *
 * ## Who may
 *
 * Erasing, its status — how much is outstanding and how old the oldest is,
 * since GDPR allows a month, naming nobody — and starting the batch are the
 * API's, for a token with `person:write` (API.md §7.4–7.5): `requestErasure`
 * and `erasureStatus`, each request kept as its project's, and the status
 * and a run a token starts reaching only its own projects'. The batch
 * reports back under `ERASURE_TOKEN`, a secret of its own, on the paths
 * `handleErasure` keeps.
 */

import { personIdFor } from "@plovent/ingest";
import { arrivalHours, authorized } from "@plovent/query";
import { personKeyFor } from "@plovent/schema";
import type { Description } from "./core.ts";
import type { PersonDO } from "./do.ts";
import { personCell } from "./pool.ts";
import {
	type ErasedRecordings,
	type Hidden,
	HIDING_SUBREQUESTS,
	statementRuns,
	type Visitor,
} from "./hide.ts";
import {
	ERASURE_PAGE,
	ERASURE_QUEUE_NAME,
	type ErasureCursor,
	type ErasureDO,
	type ErasurePage,
	type ErasureSummary,
	IN_FLIGHT_MS,
	inPool,
	WIPE_CONCURRENCY,
} from "./queue.ts";
import { epochForgotten, epochMoved } from "./epoch.ts";
import { erasedKey, REWIPE_AFTER_MS } from "./erased.ts";
import { forgetCached, PERSON_CACHE_TTL_SECONDS } from "./resolver.ts";
import { Allowance } from "./subrequests.ts";

/**
 * Objects the route wipes itself, the person's own first: a subrequest
 * each, a tenth of its 10,000; the queue's alarm wipes the rest.
 */
export const WIPE_INLINE = 1_000;

/**
 * Cache entries the route forgets in its colo: a Cache API call each, of
 * the 1,000 a request may make. The rest expire within the cache's five
 * minutes, as every other colo's do.
 */
export const FORGET_INLINE = 500;

const CLAIM_PATHS: ReadonlySet<string> = new Set(["/_plovent/erase/claim"]);
const IDS_PATHS: ReadonlySet<string> = new Set(["/_plovent/erase/ids"]);
const DONE_PATHS: ReadonlySet<string> = new Set(["/_plovent/erase/done"]);
const RELEASE_PATHS: ReadonlySet<string> = new Set(["/_plovent/erase/release"]);
const TOMBSTONE_PATHS: ReadonlySet<string> = new Set(["/_plovent/erase/tombstones"]);

export interface ErasureEnv {
	PERSON?: DurableObjectNamespace<PersonDO>;
	PROJECT_ID?: string;
	/** Enables the route. Its own secret; see above. */
	ERASURE_TOKEN?: string;
	/** Where erasures wait for the tables' batch. Optional; see above. */
	ERASURE_QUEUE?: DurableObjectNamespace<ErasureDO>;
}

export interface ErasureOptions {
	/** The person layer's colo cache, so this colo forgets at once. */
	cache?: Cache;
	now?: () => number;
	/**
	 * Hides the erased person from every query now, rather than at the batch:
	 * `hideFromTables` with the deployment's R2 SQL, catalog and bucket,
	 * within the invocation's `Allowance`. With `visitor`, the project and the
	 * person's distinct ids, their heatmap points too, which hold no person id.
	 * With `arrivedBy`, what the erasure reaches (`queue.ts`), as the second
	 * hiding gives it: what arrived later is the same visitor's, back as a new
	 * person, and is left as it is.
	 */
	hide?: (
		personIds: string[],
		allowance?: Allowance,
		visitor?: Visitor,
		arrivedBy?: number,
	) => Promise<Record<string, Hidden>>;
	/**
	 * The hours the person's events arrived in, found while the events table
	 * still holds them. The count table has no people to erase by, so these
	 * are what it counts again, once the events are gone (`recount`).
	 */
	arrivals?: (personKeys: string[]) => Promise<number[]>;
	/** Has the count table count these hours again. */
	recount?: (hours: number[]) => Promise<void>;
	/**
	 * Asks for the second hiding to run `afterMs` from now (`rehideTick`), so
	 * what was still in Pipelines when this request hid them is hidden once it
	 * lands, minutes after it, rather than at the hourly cron's next pass: an
	 * hour at worst before, ten minutes and a little now. Best effort: the cron
	 * still runs every hour, and a request is hidden a second time once
	 * however it is reached (`dueForRehide`).
	 */
	scheduleRehide?: (afterMs: number) => Promise<void>;
	/**
	 * Erases every recording these person ids made: the blocks deleted, then
	 * the rows hidden (`eraseRecordings`), within the invocation's `Allowance`;
	 * with `arrivedBy`, those that arrived by what the erasure reaches alone.
	 */
	recordings?: (
		personIds: string[],
		allowance?: Allowance,
		arrivedBy?: number,
	) => Promise<ErasedRecordings>;
	/**
	 * Forgets the person in the project's error tracking, by every distinct id
	 * of theirs, the anonymous ids its Worker spans name them by among them:
	 * the Worker's occurrences kept for joins, and whose each issue's latest
	 * occurrence was (`IssueStore.eraseVisitors`). What it removed, counted.
	 */
	issues?: (projectId: string, distinctIds: string[]) => Promise<Record<string, number>>;
	/**
	 * Takes the person's events out of the batches the ingest queue gave up on
	 * and keeps to send again, by every distinct id of theirs, so none comes
	 * back as a new person (`apps/edge-self/src/dead-letters.ts`). What it
	 * changed, counted.
	 */
	deadLetters?: (projectId: string, distinctIds: string[]) => Promise<Record<string, number>>;
	/**
	 * Takes the person out of the project's static cohorts' lists of members,
	 * by every person id of theirs (`FlagStore.forgetMembers`): the lists are
	 * the flags object's, which no wipe of the person's own reaches. How many
	 * memberships it removed.
	 */
	cohorts?: (projectId: string, personIds: string[]) => Promise<number>;
	/**
	 * Forgets the emails the person set for conversions' email match (API.md
	 * §5.61), by every distinct id of theirs: the match is keyed by email,
	 * which no wipe of the person's own reaches. How many it removed.
	 */
	matches?: (projectId: string, distinctIds: string[]) => Promise<number>;
	/**
	 * Deletes what the person wrote in the site's forms (API.md §5.65), by
	 * every distinct id of theirs: the submissions are the forms object's,
	 * which no wipe of the person's own reaches. How many it deleted.
	 */
	forms?: (projectId: string, distinctIds: string[]) => Promise<number>;
	/**
	 * How long a batch captured before now could still reach ingest, where
	 * capture is behind a queue: each of the person's distinct ids is marked
	 * erased that long, for ingest to drop those batches' events of theirs
	 * (`ErasedGate`), and their objects wiped again after `REWIPE_AFTER_MS`.
	 * Needs `ERASURE_QUEUE`, which keeps the marks.
	 */
	erasedFor?: number;
	/**
	 * How long, in milliseconds, a done erasure's tombstones are kept: as long
	 * as a restore could bring its rows back, which the deployment's backup
	 * decides (`tombstoneDays`). The queue's own, the tables' snapshot history
	 * and a day, unless set.
	 */
	tombstoneFor?: number;
	/** Objects the route wipes itself: `WIPE_INLINE` unless set, as tests set fewer. */
	wipe?: number;
}

/**
 * How long after an erasure it is hidden again, for the events that were in
 * Pipelines when it ran: once they have landed (`IN_FLIGHT_MS`).
 */
export const REHIDE_AFTER_MS = IN_FLIGHT_MS;
/** How much past `REHIDE_AFTER_MS` a scheduled second hiding runs: the request is due by then. */
export const REHIDE_SLACK_MS = 60_000;

/** How long a batch's report spends on its last looks for recordings, in all: well inside what the batch waits. */
const LAST_LOOKS_MS = 4 * 60_000;

/** What was erased, and what `scripts/erase.py` should erase next. */
export interface Erasure {
	/** The person the distinct id belonged to, or null for one never given a person. */
	person_id: string | null;
	distinct_ids: string[];
	/** Objects that held something, and were wiped. */
	objects_erased: number;
	/** Objects left for the queue's alarm to wipe. */
	objects_left: number;
	/** Every id the tables may know this person's events by. */
	person_ids: string[];
	person_keys: string[];
}

/** Whom a distinct id names: the person, their ids, and the objects that hold them. */
export interface FoundPerson {
	/** The person the distinct id belongs to, or null for one never given a person. */
	person_id: string | null;
	distinct_ids: string[];
	/** Every object those ids name, and the person's own: every id the tables may know them by. */
	person_ids: string[];
	person_keys: string[];
}

/** A merge chain longer than this is not a merge chain. */
const MAX_HOPS = 16;

/**
 * The person a distinct id belongs to, and every object that holds them,
 * read and nothing touched.
 */
export async function findPerson(
	namespace: DurableObjectNamespace<PersonDO>,
	projectId: string,
	distinctId: string,
): Promise<FoundPerson> {
	const homeId = await personIdFor(projectId, distinctId);
	const personId = await resolvePerson(namespace, projectId, homeId, distinctId);

	// Whose ids: everything the person holds, and the one asked about, which a
	// personless visitor has without anything holding it.
	let held: Description | null = null;
	if (personId) held = await personCell(namespace, projectId, personId).describe();
	const distinctIds = [...new Set([distinctId, ...(held?.person?.distinct_ids ?? [])])].sort();

	// Every object those ids are named by, and the person's own.
	const objectIds = new Set<string>(personId ? [personId] : []);
	for (const id of distinctIds) objectIds.add(await personIdFor(projectId, id));
	const personIds = [...objectIds].sort();
	return {
		person_id: personId,
		distinct_ids: distinctIds,
		person_ids: personIds,
		person_keys: personIds.map(personKeyFor),
	};
}

/**
 * Wipes these objects, `WIPE_CONCURRENCY` at a time. Says which were, and
 * how many of them held something; one whose call failed is left as it was.
 */
async function wipeObjects(
	namespace: DurableObjectNamespace<PersonDO>,
	projectId: string,
	ids: readonly string[],
): Promise<{ wiped: string[]; erased: number }> {
	let erased = 0;
	const done = await inPool(ids, WIPE_CONCURRENCY, async (id) => {
		const was = await personCell(namespace, projectId, id).erase();
		if (was.home || was.person || was.pending_overrides.length > 0) erased++;
	});
	return { wiped: ids.filter((_, at) => done[at]), erased };
}

/**
 * Erases the person a distinct id belongs to from every object that holds
 * them, at once, and says which ids the tables know them by: for a person of
 * few ids. The route records first, and wipes no more than `WIPE_INLINE`.
 */
export async function erasePerson(
	namespace: DurableObjectNamespace<PersonDO>,
	projectId: string,
	distinctId: string,
	options: ErasureOptions = {},
): Promise<Erasure> {
	const person = await findPerson(namespace, projectId, distinctId);
	const { wiped, erased } = await wipeObjects(namespace, projectId, person.person_ids);
	if (wiped.length < person.person_ids.length)
		throw new Error(`${person.person_ids.length - wiped.length} of the person's objects not wiped`);
	await forgetCached(options.cache, projectId, person.distinct_ids);
	return { ...person, objects_erased: erased, objects_left: 0 };
}

/** The person a distinct id belongs to now, following merges; null if none. */
export async function resolvePerson(
	namespace: DurableObjectNamespace<PersonDO>,
	projectId: string,
	homeId: string,
	distinctId: string,
): Promise<string | null> {
	const found = await personCell(namespace, projectId, homeId).lookup(distinctId);
	if (found.kind === "none") return null;
	let personId = found.kind === "person" ? homeId : found.person_id;
	for (let hop = 0; hop < MAX_HOPS; hop++) {
		const read = await personCell(namespace, projectId, personId).read();
		if (read.kind !== "merged") return personId;
		personId = read.merged_into;
	}
	throw new Error(`merge chain from ${distinctId} is longer than ${MAX_HOPS}`);
}

function json(body: unknown, status = 200): Response {
	return new Response(JSON.stringify(body, null, 2), {
		status,
		headers: { "content-type": "application/json" },
	});
}

/**
 * What an erasure request does, and answers: the objects wiped, the tables
 * hidden and the erasure queued where the deployment has the means, and what
 * is left for the batch. `POST /v0/persons/erase` (API.md §7.4).
 */
export async function requestErasure(
	env: ErasureEnv,
	distinctId: string,
	options: ErasureOptions = {},
): Promise<Record<string, unknown>> {
	const { PERSON, PROJECT_ID, ERASURE_QUEUE } = env;
	if (!PERSON || !PROJECT_ID) throw new Error("erasure needs the PERSON objects and PROJECT_ID");
	const now = options.now?.() ?? Date.now();
	const queue = ERASURE_QUEUE?.get(ERASURE_QUEUE.idFromName(ERASURE_QUEUE_NAME));
	const person = await findPerson(PERSON, PROJECT_ID, distinctId);
	const inline = Math.max(1, options.wipe ?? WIPE_INLINE);
	if (!queue && person.person_ids.length > inline) {
		return {
			refused:
				`this person's ${person.person_ids.length} objects are more than one request wipes ` +
				`(${inline}): the queue wipes the rest, a page at a time, so erasing them needs ERASURE_QUEUE bound`,
		};
	}
	// Before hiding: once hidden, the events table no longer shows where they were.
	const hours = await arrivalsSafely(options, person.person_keys);
	// Recorded before anything of theirs is touched: from here the queue sees it through.
	const marking = queue !== undefined && (options.erasedFor ?? 0) > 0;
	const rewipeAt = marking ? now + REWIPE_AFTER_MS : null;
	const queued = queue
		? await enqueue(queue, person.person_ids, now, hours, PROJECT_ID, rewipeAt, person.distinct_ids)
		: null;
	// Before the wipes: a batch from before, ingested after them, would make them again.
	if (queue && marking) {
		await markErased(queue, PROJECT_ID, person.distinct_ids, now, now + (options.erasedFor ?? 0));
	}
	// Their own object first, then as many as one request wipes; the queue's alarm wipes the rest.
	const own = person.person_id;
	const order = own ? [own, ...person.person_ids.filter((id) => id !== own)] : person.person_ids;
	const { wiped, erased } = await wipeObjects(PERSON, PROJECT_ID, order.slice(0, inline));
	if (!queue && wiped.length < person.person_ids.length)
		throw new Error(`${person.person_ids.length - wiped.length} of the person's objects not wiped`);
	const left = queue && queued ? await markWiped(queue, queued, wiped) : 0;
	await forgetCached(options.cache, PROJECT_ID, person.distinct_ids, FORGET_INLINE);
	const erasure: Erasure = { ...person, objects_erased: erased, objects_left: left };
	// What error tracking keeps of them: the links between their ids and sessions and the
	// Worker's errors at Cloudflare, which keeps those ids where nothing can delete them.
	const issues = await issuesSafely(options, PROJECT_ID, erasure.distinct_ids);
	const deadLetters = await deadLettersSafely(options, PROJECT_ID, erasure.distinct_ids);
	const cohorts = await cohortsSafely(options, PROJECT_ID, erasure.person_ids);
	const matches = await matchesSafely(options, PROJECT_ID, erasure.distinct_ids);
	const forms = await formsSafely(options, PROJECT_ID, erasure.distinct_ids);
	// Recordings and the tables share what this request spends on hiding them.
	const allowance = new Allowance(HIDING_SUBREQUESTS);
	const recordings = await recordingsSafely(options, erasure.person_ids, allowance);
	const hidden = options.hide
		? await hideSafely(options.hide, erasure.person_ids, allowance, {
				projectId: PROJECT_ID,
				distinctIds: erasure.distinct_ids,
			})
		: null;
	// The hiding is committed: the project's epoch moves past it, so no location reads again
	// an answer it computed while the tables still showed them, nor this one what it kept before.
	await epochMovedSafely(queue, PROJECT_ID, options);
	// What was in flight, hidden once it has landed: the second hiding, asked for now.
	if (queued && options.scheduleRehide) {
		await options.scheduleRehide(REHIDE_AFTER_MS + REHIDE_SLACK_MS).catch((error: unknown) => {
			console.error(
				"second hiding not scheduled; the hourly pass hides it",
				error instanceof Error ? error.name : "error",
			);
		});
	}
	// Hidden, the events table has lost them already; without a queue, nothing
	// will say when the tables do. Either way, counted again now.
	if (hidden || !queue) await recountSafely(options, hours);
	// Irreversible, so worth a line in the log whatever else happens — without
	// the ids themselves, which are what was just erased.
	console.log(
		`person erased ${JSON.stringify({ objects: erasure.objects_erased, left, ids: erasure.distinct_ids.length, queued, recordings, issues, dead_letters: deadLetters, cohort_members: cohorts, email_matches: matches, form_submissions: forms, hidden })}`,
	);
	const command =
		"uv run scripts/erase.py --account <id> --bucket <bucket> --token-file <catalog token> " +
		erasure.person_ids.map((id) => `--person-id ${id}`).join(" ");
	return {
		...erasure,
		...(recordings === null ? {} : { recordings }),
		...(issues === null ? {} : { issues }),
		...(deadLetters === null ? {} : { dead_letters: deadLetters }),
		...(cohorts === null ? {} : { cohort_members: cohorts }),
		...(matches === null ? {} : { email_matches: matches }),
		...(forms === null ? {} : { form_submissions: forms }),
		...(hidden ? { hidden } : {}),
		...(queued
			? {
					request_id: queued,
					next:
						`queued: the next batch removes them from the tables' files (${command} does it now)` +
						(hidden ? "; until then, the tables hidden above answer no query with them" : ""),
				}
			: {
					next: `not queued, as nothing here holds a queue: erase them from the tables with ${command}`,
				}),
		note: `another location may read this person from its cache for up to ${PERSON_CACHE_TTL_SECONDS / 60} minutes`,
	};
}

/**
 * What is owed to the tables, in counts, naming nobody: `GET /v0/erasures`,
 * every project's, or these projects' alone (API.md §7.5). Null without a
 * queue.
 */
export async function erasureStatus(
	env: Pick<ErasureEnv, "ERASURE_QUEUE">,
	now: number = Date.now(),
	projects: readonly string[] | null = null,
): Promise<ErasureSummary | null> {
	const { ERASURE_QUEUE } = env;
	if (!ERASURE_QUEUE) return null;
	return ERASURE_QUEUE.get(ERASURE_QUEUE.idFromName(ERASURE_QUEUE_NAME)).summary(now, projects);
}

/**
 * The daily job's report-back paths, under `ERASURE_TOKEN`: `claim` hands it
 * everything outstanding, each request with how many person ids it holds, or
 * only the projects' its body names, `{"projects": [...]}`; `ids` those ids,
 * a page at a time; `done` records what it did; `release` gives back the
 * claim of a batch that failed; `tombstones` a page of what done erasures
 * left, hashes and their salt, for `scripts/erase.py --reapply` after a
 * restore. Erasing, its status and starting the job are `/v0`'s (API.md
 * §7.4–7.5). Null for any other path.
 */
export async function handleErasure(
	request: Request,
	env: ErasureEnv,
	options: ErasureOptions = {},
): Promise<Response | null> {
	const path = new URL(request.url).pathname;
	const claiming = CLAIM_PATHS.has(path);
	const paging = IDS_PATHS.has(path);
	const finishing = DONE_PATHS.has(path);
	const releasing = RELEASE_PATHS.has(path);
	const entombed = TOMBSTONE_PATHS.has(path);
	if (!claiming && !paging && !finishing && !releasing && !entombed) return null;
	const { ERASURE_TOKEN, ERASURE_QUEUE } = env;
	if (!ERASURE_TOKEN || !ERASURE_QUEUE) return new Response("Not found", { status: 404 });
	if (!authorized(request, ERASURE_TOKEN)) return json({ error: "unauthorized" }, 401);
	if (request.method !== "POST") return json({ error: "method not allowed" }, 405);
	const now = options.now?.() ?? Date.now();
	const queue = ERASURE_QUEUE.get(ERASURE_QUEUE.idFromName(ERASURE_QUEUE_NAME));
	if (claiming) return claimFor(request, queue, now);
	if (paging) return batchPage(request, queue);
	if (releasing) return release(request, queue);
	if (entombed) return tombstonePage(request, queue, now);
	return finish(request, queue, now, options);
}

/** A body as JSON, an empty one as `{}`; undefined where it is not JSON. */
async function bodyOf(request: Request): Promise<unknown> {
	const text = await request.text();
	if (text.trim() === "") return {};
	try {
		return JSON.parse(text) as unknown;
	} catch {
		return undefined;
	}
}

/**
 * A claim: everything outstanding, or only the projects `{"projects"}`
 * names, as a run a token started for its own projects asks (API.md §7.5).
 */
async function claimFor(
	request: Request,
	queue: DurableObjectStub<ErasureDO>,
	now: number,
): Promise<Response> {
	const body = await bodyOf(request);
	if (body === undefined) return json({ error: "body is not JSON" }, 400);
	const { projects } = (body ?? {}) as { projects?: unknown };
	if (
		projects !== undefined &&
		projects !== null &&
		!(Array.isArray(projects) && projects.every((id) => typeof id === "string" && id !== ""))
	) {
		return json(
			{ error: "`projects` must be a list of project ids, or left out for every one" },
			400,
		);
	}
	return json(await queue.claim(now, (projects as string[] | null | undefined) ?? null));
}

/**
 * A page of the tombstones done erasures left, not lapsed: `{"after"}`, the
 * `next` of the page before or null for the first. Answers the salt they
 * were made with, each hash with when its erasure was done, and `next`,
 * null once they are all handed over. Nothing in it names anyone.
 */
async function tombstonePage(
	request: Request,
	queue: DurableObjectStub<ErasureDO>,
	now: number,
): Promise<Response> {
	const body = await bodyOf(request);
	if (body === undefined) return json({ error: "body is not JSON" }, 400);
	const { after } = (body ?? {}) as { after?: unknown };
	const cursor = after as { until?: unknown; hash?: unknown } | null | undefined;
	if (
		cursor !== undefined &&
		cursor !== null &&
		!(typeof cursor.until === "number" && typeof cursor.hash === "string")
	) {
		return json({ error: "`after` must be the `next` of the page before, or null" }, 400);
	}
	const page = await queue.tombstones(
		cursor ? { until: cursor.until as number, hash: cursor.hash as string } : null,
		now,
	);
	return json({ salt: page.salt, tombstones: page.tombstones, next: page.next });
}

/** The claim of a batch that failed, given back: `{"batch"}`, as the claim named it. */
async function release(request: Request, queue: DurableObjectStub<ErasureDO>): Promise<Response> {
	const body = await bodyOf(request);
	const batch = (body as { batch?: unknown } | undefined)?.batch;
	if (typeof batch !== "string" || batch === "") {
		return json({ error: "`batch` must be the batch the claim named" }, 400);
	}
	return json({ released: await queue.release(batch) });
}

/**
 * Queues an erasure, as its project's, its lists sent a page at a time: no
 * message to the queue grows with them, however many ids or hours a person
 * had.
 */
async function enqueue(
	queue: DurableObjectStub<ErasureDO>,
	personIds: string[],
	now: number,
	hours: number[],
	project: string,
	rewipeAt: number | null = null,
	distinctIds: readonly string[] = [],
): Promise<string> {
	const id = await queue.enqueue(
		personIds.slice(0, ERASURE_PAGE),
		now,
		hours.slice(0, ERASURE_PAGE),
		project,
		rewipeAt,
	);
	for (let at = ERASURE_PAGE; at < personIds.length; at += ERASURE_PAGE)
		await queue.addPersonIds(id, personIds.slice(at, at + ERASURE_PAGE));
	await addHours(queue, id, hours.slice(ERASURE_PAGE));
	// Their distinct ids, for the second hiding of heatmaps' points, which hold no person id.
	for (let at = 0; at < distinctIds.length; at += ERASURE_PAGE)
		await queue.addDistinctIds(id, distinctIds.slice(at, at + ERASURE_PAGE));
	return id;
}

/** A person's distinct ids marked erased, a page at a time, as hashes (`erasedKey`). */
async function markErased(
	queue: DurableObjectStub<ErasureDO>,
	project: string,
	distinctIds: readonly string[],
	now: number,
	until: number,
): Promise<void> {
	const keys = await Promise.all(distinctIds.map((id) => erasedKey(project, id)));
	for (let at = 0; at < keys.length; at += ERASURE_PAGE)
		await queue.markErased(keys.slice(at, at + ERASURE_PAGE), now, until);
}

/**
 * These of a request's objects are wiped, said a page at a time. Returns
 * how many of its objects are left for the queue's alarm.
 */
async function markWiped(
	queue: DurableObjectStub<ErasureDO>,
	id: string,
	wiped: readonly string[],
): Promise<number> {
	let left = await queue.wiped(id, wiped.slice(0, ERASURE_PAGE));
	for (let at = ERASURE_PAGE; at < wiped.length; at += ERASURE_PAGE)
		left = await queue.wiped(id, wiped.slice(at, at + ERASURE_PAGE));
	return left;
}

/** More hours for a request, a page at a time. */
async function addHours(
	queue: DurableObjectStub<ErasureDO>,
	id: string,
	hours: readonly number[],
): Promise<void> {
	for (let at = 0; at < hours.length; at += ERASURE_PAGE)
		await queue.addHours(id, hours.slice(at, at + ERASURE_PAGE));
}

/** Each page of a list the queue hands over, from the first until it says there is no more. */
async function* pages<T extends string | number>(
	read: (after: ErasureCursor | null) => Promise<ErasurePage<T>>,
): AsyncGenerator<T[]> {
	let after: ErasureCursor | null = null;
	do {
		const page: ErasurePage<T> = await read(after);
		if (page.values.length > 0) yield page.values;
		after = page.next;
	} while (after);
}

/** Every page of a list the queue hands over, joined: one request's ids, held for a call that takes them all. */
async function all<T extends string | number>(
	read: (after: ErasureCursor | null) => Promise<ErasurePage<T>>,
): Promise<T[]> {
	const values: T[] = [];
	for await (const page of pages(read)) values.push(...page);
	return values;
}

/** Where the batch's last page ended, as `next` said it: a request id, and a person id in it. */
function isCursor(value: unknown): value is ErasureCursor {
	if (typeof value !== "object" || value === null) return false;
	const { request, value: last } = value as Record<string, unknown>;
	return typeof request === "string" && typeof last === "string";
}

/**
 * A page of the person ids the batch claimed: `{"batch", "after"}`, `after`
 * the `next` of the page before or null for the first. Answers the ids,
 * whose request each is (`requests`, in their order: the batch erases each
 * request's by what that request reaches, the claim's `arrived_by`), and
 * `next`, null once they are all handed over.
 */
async function batchPage(request: Request, queue: DurableObjectStub<ErasureDO>): Promise<Response> {
	let body: unknown;
	try {
		body = await request.json();
	} catch {
		return json({ error: "body is not JSON" }, 400);
	}
	const { batch, after } = (body ?? {}) as { batch?: unknown; after?: unknown };
	if (typeof batch !== "string" || batch === "") {
		return json({ error: "`batch` must be the batch the claim named" }, 400);
	}
	if (after !== undefined && after !== null && !isCursor(after)) {
		return json({ error: "`after` must be the `next` of the page before, or null" }, 400);
	}
	const page = await queue.batchIds(batch, after ?? null);
	return json({ person_ids: page.values, requests: page.requests, next: page.next });
}

/** Finding the hours never fails an erasure either; without them, nothing is counted again. */
async function arrivalsSafely(options: ErasureOptions, personKeys: string[]): Promise<number[]> {
	if (!options.arrivals || personKeys.length === 0) return [];
	try {
		// Asked as `arrivalHours` asks, a statement of at most `STATEMENT_BYTES` a run of keys.
		const hours = new Set<number>();
		for (const run of statementRuns(personKeys, (keys) => arrivalHours(keys).sql)) {
			for (const hour of await options.arrivals(run)) hours.add(hour);
		}
		return [...hours].sort((a, b) => a - b);
	} catch (error) {
		console.error("erased person's hours not found", error instanceof Error ? error.name : "error");
		return [];
	}
}

/** Has the count table count these hours again, a page of them a call. */
async function recountSafely(options: ErasureOptions, hours: number[]): Promise<void> {
	if (!options.recount || hours.length === 0) return;
	try {
		for (let at = 0; at < hours.length; at += ERASURE_PAGE)
			await options.recount(hours.slice(at, at + ERASURE_PAGE));
	} catch (error) {
		console.error("hours not counted again", error instanceof Error ? error.name : "error");
	}
}

/**
 * Erasing recordings never fails an erasure either: their rows stay until
 * their blocks are gone, so the second hiding finds what this missed. Null
 * where the deployment keeps none.
 */
async function recordingsSafely(
	options: Pick<ErasureOptions, "recordings">,
	personIds: string[],
	allowance: Allowance,
	arrivedBy?: number,
): Promise<ErasedRecordings | { error: string } | null> {
	if (!options.recordings || personIds.length === 0) return null;
	try {
		return await options.recordings(personIds, allowance, arrivedBy);
	} catch (error) {
		console.error(
			"erased person's recordings not deleted",
			error instanceof Error ? error.name : "error",
		);
		return { error: "recordings not deleted yet; the second hiding tries again" };
	}
}

/**
 * Forgetting them in error tracking never fails an erasure. It is tried
 * twice, as nothing tries again later: the queue keeps person ids, and these
 * are their distinct ids, which their wiped objects no longer name. Where
 * both fail, the answer says so; the occurrences it keeps for joins expire
 * within 30 days, and an issue's next occurrence replaces whose its latest
 * was. Null where the deployment has no error tracking.
 */
async function issuesSafely(
	options: Pick<ErasureOptions, "issues">,
	projectId: string,
	distinctIds: string[],
): Promise<Record<string, number> | { error: string } | null> {
	if (!options.issues || distinctIds.length === 0) return null;
	for (let attempt = 1; ; attempt++) {
		try {
			return await options.issues(projectId, distinctIds);
		} catch (error) {
			console.error(
				"erased person not forgotten in error tracking",
				error instanceof Error ? error.name : "error",
			);
			if (attempt >= 2) {
				return {
					error:
						"not forgotten in error tracking: the Worker's occurrences kept for joins expire within 30 days",
				};
			}
		}
	}
}

/**
 * The kept dead batches cleared of the person, tried twice; never failing the
 * erasure, its failure said in the answer: what is left expires with them.
 */
async function deadLettersSafely(
	options: Pick<ErasureOptions, "deadLetters">,
	projectId: string,
	distinctIds: string[],
): Promise<Record<string, number> | { error: string } | null> {
	if (!options.deadLetters || distinctIds.length === 0) return null;
	for (let attempt = 1; ; attempt++) {
		try {
			return await options.deadLetters(projectId, distinctIds);
		} catch (error) {
			console.error(
				"erased person not taken out of dead batches",
				error instanceof Error ? error.name : "error",
			);
			if (attempt >= 2) {
				return {
					error:
						"not taken out of the batches the ingest queue gave up on, which are deleted after DEAD_LETTER_DAYS (28 unless set): erase this person again",
				};
			}
		}
	}
}

/**
 * Dropping them from static cohorts never fails an erasure, and is tried
 * twice, as nothing tries again later. Null where the deployment keeps none.
 */
async function matchesSafely(
	options: Pick<ErasureOptions, "matches">,
	projectId: string,
	distinctIds: string[],
): Promise<number | { error: string } | null> {
	if (!options.matches || distinctIds.length === 0) return null;
	for (let attempt = 1; ; attempt++) {
		try {
			return await options.matches(projectId, distinctIds);
		} catch (error) {
			console.error(
				"erased person's email matches not forgotten",
				error instanceof Error ? error.name : "error",
			);
			if (attempt >= 2) return { error: "their email matches for conversions not forgotten" };
		}
	}
}

/**
 * Deleting their form submissions never fails an erasure, and is tried
 * twice, as nothing tries again later. Null where the deployment keeps none.
 */
async function formsSafely(
	options: Pick<ErasureOptions, "forms">,
	projectId: string,
	distinctIds: string[],
): Promise<number | { error: string } | null> {
	if (!options.forms || distinctIds.length === 0) return null;
	for (let attempt = 1; ; attempt++) {
		try {
			return await options.forms(projectId, distinctIds);
		} catch (error) {
			console.error(
				"erased person's form submissions not deleted",
				error instanceof Error ? error.name : "error",
			);
			if (attempt >= 2) return { error: "their form submissions not deleted" };
		}
	}
}

async function cohortsSafely(
	options: Pick<ErasureOptions, "cohorts">,
	projectId: string,
	personIds: string[],
): Promise<number | { error: string } | null> {
	if (!options.cohorts || personIds.length === 0) return null;
	for (let attempt = 1; ; attempt++) {
		try {
			return await options.cohorts(projectId, personIds);
		} catch (error) {
			console.error(
				"erased person not taken out of static cohorts",
				error instanceof Error ? error.name : "error",
			);
			if (attempt >= 2) {
				return { error: "not taken out of static cohorts' lists of members" };
			}
		}
	}
}

/**
 * A project's erasure epoch moved, a hiding of one of its erasures committed,
 * and this location's copy of it replaced (`epoch.ts`): with the object's
 * new one, or where no queue keeps one, a new mark of the location's own.
 * Never fails an erasure: where the object cannot be asked, the copy here is
 * dropped, and the next question reads the move its recording made. A
 * request that names no project moves every project's, and each location
 * reads that within its copy's minute.
 */
async function epochMovedSafely(
	queue: DurableObjectStub<ErasureDO> | undefined,
	project: string | null,
	options: Pick<ErasureOptions, "cache" | "now">,
): Promise<void> {
	try {
		const epoch = queue ? await queue.moveEpoch(project, options.now?.() ?? Date.now()) : null;
		if (project !== null) await epochMoved(options.cache, project, epoch);
	} catch (error) {
		console.error("erasure epoch not moved", error instanceof Error ? error.name : "error");
		if (project !== null) await epochForgotten(options.cache, project);
	}
}

/** Hiding never fails an erasure: the objects are already wiped, and the batch still runs. */
async function hideSafely(
	hide: NonNullable<ErasureOptions["hide"]>,
	personIds: string[],
	allowance: Allowance,
	visitor?: Visitor,
	arrivedBy?: number,
): Promise<Record<string, Hidden>> {
	try {
		return await hide(personIds, allowance, visitor, arrivedBy);
	} catch (error) {
		console.error("erasure not hidden", error instanceof Error ? error.name : "error");
		return { tables: { error: "not hidden; the batch still erases them" } };
	}
}

/**
 * The second hiding: every queued erasure old enough for the events that
 * were in flight when it ran to have landed, and not done by the batch yet,
 * hidden once more, `REHIDES_PER_TICK` at most, the rest at the next. Each
 * request's ids are read a page at a time, then hidden at once, as the
 * route hid them; all share the pass's `Allowance`.
 * Returns how many it hid. Only what the request reaches (`arrivedBy`): by
 * now the same visitor may be back, a new person under the same id, and
 * what they have sent since is neither hidden nor deleted. Each one's
 * project's erasure epoch moves once it is hidden, as after the route's
 * hiding: an answer kept between the two may hold what landed since. Run by
 * the message each request asks for (`scheduleRehide`), eleven minutes on,
 * and by the hourly cron as a backstop.
 */
export async function rehideTick(
	env: Pick<ErasureEnv, "ERASURE_QUEUE">,
	hide: NonNullable<ErasureOptions["hide"]>,
	now: number = Date.now(),
	options: Pick<ErasureOptions, "arrivals" | "recount" | "recordings" | "cache"> = {},
): Promise<number> {
	const { ERASURE_QUEUE } = env;
	if (!ERASURE_QUEUE) return 0;
	const queue = ERASURE_QUEUE.get(ERASURE_QUEUE.idFromName(ERASURE_QUEUE_NAME));
	const due = await queue.dueForRehide(now, REHIDE_AFTER_MS);
	const reach = await queue.arrivedByOf(due);
	const allowance = new Allowance(HIDING_SUBREQUESTS);
	for (const request of due) {
		const personIds = await all((after) => queue.idsOf([request], after));
		const by = reach[request];
		if (personIds.length === 0 || by === undefined) continue;
		// The events hidden the first time are gone from view, so this finds
		// only those that landed since: their hours join the request's.
		const hours = await arrivalsSafely(options, personIds.map(personKeyFor));
		// Recordings whose rows landed since, or that the first pass missed.
		const recordings = await recordingsSafely(options, personIds, allowance, by);
		// Whose it is, for their heatmap points that landed since: a request made
		// before the queue kept either has none, and its points wait for the batch.
		const projectId = await queue.projectOf(request);
		const distinctIds = await all((after) => queue.distinctIdsOf([request], after));
		const hidden = await hideSafely(
			hide,
			personIds,
			allowance,
			projectId !== null && distinctIds.length > 0 ? { projectId, distinctIds } : undefined,
			by,
		);
		await epochMovedSafely(queue, projectId, {
			...(options.cache ? { cache: options.cache } : {}),
			now: () => now,
		});
		if (hours.length > 0) {
			await addHours(queue, request, hours);
			await recountSafely(options, hours);
		}
		console.log(`erasure hidden again ${JSON.stringify({ request, recordings, hidden })}`);
	}
	return due.length;
}

/** A batch reporting what it did. The report is kept; the person ids are not. */
async function finish(
	request: Request,
	queue: DurableObjectStub<ErasureDO>,
	now: number,
	options: ErasureOptions,
): Promise<Response> {
	let body: unknown;
	try {
		body = await request.json();
	} catch {
		return json({ error: "body is not JSON" }, 400);
	}
	const { ids, report } = (body ?? {}) as { ids?: unknown; report?: unknown };
	if (!Array.isArray(ids) || !ids.every((id) => typeof id === "string")) {
		return json({ error: "`ids` must be the request ids the batch claimed" }, 400);
	}
	// A report describes what was done, in counts. Anything that names a
	// person in it would outlive the erasure it records.
	const text = JSON.stringify(report ?? {});
	if (/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/i.test(text)) {
		return json({ error: "a report must not name anyone: counts only" }, 400);
	}
	const requests = [...new Set(ids as string[])];
	// A last look for their recordings, before the requests forget who they
	// were: blocks that landed after the second hiding. A page of ids at once,
	// sharing one allowance, for the requests asked for in the same in-flight
	// window: a look a request was two statements of each, minutes for a batch
	// of hundreds and past what the batch waits for its answer, so that none of
	// its erasures was ever recorded done. Each look reaches no later than its
	// window's start, which every request in it was asked for before and none
	// reaches short of (`arrivedBy`): what the same visitor recorded since,
	// back as a new person, is left. And no longer than `LAST_LOOKS_MS` in
	// all: requests asked for over days are as many looks, and the rest of a
	// batch's are done without one rather than not done.
	if (options.recordings) {
		const allowance = new Allowance(HIDING_SUBREQUESTS);
		const reach = await queue.arrivedByOf(requests);
		const looks = new Map<number, string[]>();
		for (const request of requests) {
			const by = reach[request];
			if (by === undefined) continue;
			const window = Math.floor(by / IN_FLIGHT_MS) * IN_FLIGHT_MS;
			looks.set(window, [...(looks.get(window) ?? []), request]);
		}
		const until = Date.now() + LAST_LOOKS_MS;
		let unlooked = 0;
		for (const [by, asked] of [...looks].sort((a, b) => a[0] - b[0])) {
			if (Date.now() >= until) {
				unlooked += asked.length;
				continue;
			}
			for await (const personIds of pages((after) => queue.idsOf(asked, after))) {
				const recordings = await recordingsSafely(options, personIds, allowance, by);
				if (recordings) console.log(`erased recordings checked ${JSON.stringify({ recordings })}`);
			}
		}
		if (unlooked > 0) console.warn(`erased recordings not checked for ${unlooked} erasures`);
	}
	// Their hours, before the requests forget them: the batch has just taken
	// their events out of the files, and the count table counts them again.
	if (options.recount) {
		for await (const hours of pages((after) => queue.hoursOf(requests, after))) {
			await recountSafely(options, hours);
		}
	}
	// Done, each leaves its tombstones: hashes of what it erased by, for a restore to be undone by.
	return json({ completed: await queue.complete(requests, text, now, options.tombstoneFor) });
}
