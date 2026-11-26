/**
 * The two things a build asks of a Plovent deployment: the release it is, and
 * the symbol sets of its chunks. Both at Plovent's own paths
 * (`/v0/error_tracking/…`, API.md §5.22), as posthog-cli makes the same calls
 * at PostHog's (`cli/src/api/releases.rs` and `symbol_sets.rs` in PostHog's
 * repository, MIT). The token goes in a header and nowhere else, and no error
 * here carries it.
 */

import type { ReleaseInfo } from "./release.ts";

export interface Deployment {
	/** The deployment's origin, without a trailing slash. */
	host: string;
	/** A token with `error_tracking:write`. */
	token: string;
	/** For a deployment serving several projects, which one (`X-Plovent-Project`). */
	project?: string;
	fetch?: typeof fetch;
	/** How long a call waits for its answer (`CALL_TIMEOUT_MS` unless said). */
	timeoutMs?: number;
}

export class DeploymentError extends Error {
	override readonly name = "DeploymentError";
	readonly status: number | undefined;
	readonly code: string | undefined;
	constructor(message: string, status?: number, code?: string) {
		super(message);
		this.status = status;
		this.code = code;
	}
}

/**
 * How long a call waits for the deployment's answer: each is a small JSON
 * request a Worker answers in well under a second, so a quarter of a minute
 * without one is a deployment that cannot be reached from here, not a slow one.
 */
export const CALL_TIMEOUT_MS = 15_000;
/** How long a symbol set's upload may take: its bytes, over whatever line the build has. */
const PUT_TIMEOUT_MS = 60_000;
const ATTEMPTS = 3;
/** How long a deployment that gave no answer is left unasked, so a build's other calls do not each wait for it. */
const SILENT_MS = 60_000;

/** The deployments that gave no answer, by host: when, and what happened. */
const silent = new Map<string, { at: number; reason: string }>();

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

/**
 * A request to the deployment, tried again after a network error or a 5xx.
 * One that gets no answer within the timeout is not tried again: a second
 * wait as long would tell the build nothing new. And a deployment that gave
 * no answer at all, to any attempt, is not asked again for a minute: a build
 * makes several calls, each of which would otherwise wait in its turn.
 */
export async function call(
	deployment: Deployment,
	method: string,
	path: string,
	body?: unknown,
): Promise<{ status: number; json: Record<string, unknown> }> {
	const doFetch = deployment.fetch ?? fetch;
	const url = `${deployment.host}${path}`;
	const quiet = silent.get(deployment.host);
	if (quiet && Date.now() - quiet.at < SILENT_MS) {
		throw new DeploymentError(
			`${method} ${path} failed: ${deployment.host} gave no answer a moment ago (${quiet.reason}), and is not asked again for a minute`,
		);
	}
	const timeout = deployment.timeoutMs ?? CALL_TIMEOUT_MS;
	let reason = "";
	for (let attempt = 1; attempt <= ATTEMPTS; attempt++) {
		try {
			const response = await doFetch(url, {
				method,
				headers: {
					authorization: `Bearer ${deployment.token}`,
					...(deployment.project ? { "x-plovent-project": deployment.project } : {}),
					...(body === undefined ? {} : { "content-type": "application/json" }),
				},
				...(body === undefined ? {} : { body: JSON.stringify(body) }),
				signal: AbortSignal.timeout(timeout),
			});
			const text = await response.text();
			let json: Record<string, unknown> = {};
			try {
				json = text ? (JSON.parse(text) as Record<string, unknown>) : {};
			} catch {
				json = {};
			}
			silent.delete(deployment.host);
			if (response.status >= 500 && attempt < ATTEMPTS) {
				await sleep(500 * 2 ** (attempt - 1));
				continue;
			}
			return { status: response.status, json };
		} catch (error) {
			if (error instanceof Error && error.name === "TimeoutError") {
				reason = `no answer from ${deployment.host} within ${
					timeout % 1000 === 0 ? `${timeout / 1000} s` : `${timeout} ms`
				}`;
				break;
			}
			reason = error instanceof Error ? error.message : String(error);
			if (attempt < ATTEMPTS) await sleep(500 * 2 ** (attempt - 1));
		}
	}
	// No answer to the last attempt: the build's next calls would wait as long.
	silent.set(deployment.host, { at: Date.now(), reason });
	throw new DeploymentError(`${method} ${path} failed: ${reason}`);
}

function refused(
	method: string,
	path: string,
	answer: { status: number; json: Record<string, unknown> },
) {
	const code = typeof answer.json.code === "string" ? answer.json.code : undefined;
	const detail = typeof answer.json.detail === "string" ? `: ${answer.json.detail}` : "";
	const hint =
		answer.status === 401
			? " (is the token right, and still valid?)"
			: answer.status === 403
				? " (does the token hold error_tracking:write, for this project?)"
				: "";
	return new DeploymentError(
		`${method} ${path} answered ${answer.status}${code ? ` ${code}` : ""}${detail}${hint}`,
		answer.status,
		code,
	);
}

const RELEASES = "/v0/error_tracking/releases";

/**
 * The release's id: found by its `hash_id`, or made. Made concurrently by
 * another build, it is found again, as posthog-cli does on
 * `release_hash_in_use`.
 */
export async function resolveRelease(
	deployment: Deployment,
	release: ReleaseInfo,
): Promise<string> {
	const find = async () => {
		const path = `${RELEASES}/hash/${release.hashId}`;
		const answer = await call(deployment, "GET", path);
		if (answer.status === 404) return undefined;
		if (answer.status !== 200 || typeof answer.json.id !== "string") {
			throw refused("GET", `${RELEASES}/hash/…`, answer);
		}
		return answer.json.id;
	};
	const found = await find();
	if (found) return found;
	const made = await call(deployment, "POST", RELEASES, {
		hash_id: release.hashId,
		version: release.version,
		project: release.name,
		...(release.git ? { metadata: { git: release.git } } : {}),
	});
	if (made.status === 201 && typeof made.json.id === "string") return made.json.id;
	if (made.json.code === "release_hash_in_use") {
		const again = await find();
		if (again) return again;
	}
	throw refused("POST", RELEASES, made);
}

/** One chunk's symbol set: its id, its bytes, and the hash that says whether it changed. */
export interface SymbolSet {
	chunkId: string;
	data: Uint8Array;
	contentHash: string;
}

export interface UploadSummary {
	uploaded: number;
	/** Already held, with the same content. */
	present: number;
}

const SETS = "/v0/error_tracking/symbol_sets";
/** `bulk_check_upload`'s cap. */
const CHECK_BATCH = 1000;
/** Upload URLs last five minutes, so a start asks for no more than are put soon. */
const START_BATCH = 50;
const CONCURRENCY = 6;

const entry = (set: SymbolSet) => ({
	chunk_id: set.chunkId,
	content_hash: set.contentHash,
	content_length: set.data.length,
});

/**
 * Uploads the sets the deployment does not already hold: checked, started,
 * put and finished, as posthog-cli uploads them. Unbound to a release: each
 * exception names its own (`$release_id`), so a chunk that does not change
 * between releases is one set, kept once. A set whose content changed under
 * the same chunk id is replaced (`force`), as the CLI does in this mode.
 *
 * A chunk id names a chunk's code, so chunks with the same code, such as one
 * small script on two pages, share one, and the deployment refuses a batch
 * that names an id twice. Such a set is sent once: its maps differ at most
 * in what they call the source, and resolve the same frames.
 */
export async function uploadSymbolSets(
	deployment: Deployment,
	all: readonly SymbolSet[],
): Promise<UploadSummary> {
	const byChunk = new Map<string, SymbolSet>();
	for (const set of all) if (!byChunk.has(set.chunkId)) byChunk.set(set.chunkId, set);
	const sets = [...byChunk.values()];
	const needed = new Set<string>();
	for (let at = 0; at < sets.length; at += CHECK_BATCH) {
		const batch = sets.slice(at, at + CHECK_BATCH);
		const answer = await call(deployment, "POST", `${SETS}/bulk_check_upload`, {
			symbol_sets: batch.map(entry),
			force: true,
		});
		const ids = answer.json.chunk_ids_to_upload;
		if (answer.status !== 200 || !Array.isArray(ids)) {
			throw refused("POST", `${SETS}/bulk_check_upload`, answer);
		}
		for (const id of ids) if (typeof id === "string") needed.add(id);
	}
	const toUpload = sets.filter((set) => needed.has(set.chunkId));
	let uploaded = 0;
	for (let at = 0; at < toUpload.length; at += START_BATCH) {
		const batch = toUpload.slice(at, at + START_BATCH);
		const started = await call(deployment, "POST", `${SETS}/bulk_start_upload`, {
			symbol_sets: batch.map(entry),
			force: true,
		});
		const idMap = started.json.id_map as Record<string, Record<string, unknown>> | undefined;
		if (started.status !== 201 || typeof idMap !== "object" || idMap === null) {
			throw refused("POST", `${SETS}/bulk_start_upload`, started);
		}
		const byChunk = new Map(batch.map((set) => [set.chunkId, set]));
		const targets = Object.entries(idMap).map(([chunkId, target]) => {
			const set = byChunk.get(chunkId);
			const setId = target.symbol_set_id;
			const putUrl =
				typeof target.presigned_put_url === "string"
					? target.presigned_put_url
					: (target.presigned_url as { url?: unknown } | undefined)?.url;
			if (!set || typeof setId !== "string" || typeof putUrl !== "string") {
				throw new DeploymentError(`bulk_start_upload answered an unexpected entry for ${chunkId}`);
			}
			return { set, setId, putUrl };
		});
		const hashes: Record<string, string> = {};
		for (let next = 0; next < targets.length; next += CONCURRENCY) {
			await Promise.all(
				targets.slice(next, next + CONCURRENCY).map(async ({ set, setId, putUrl }) => {
					await put(deployment, putUrl, set.data);
					hashes[setId] = set.contentHash;
				}),
			);
		}
		if (Object.keys(hashes).length === 0) continue;
		const finished = await call(deployment, "POST", `${SETS}/bulk_finish_upload`, {
			content_hashes: hashes,
		});
		if (finished.status !== 201) throw refused("POST", `${SETS}/bulk_finish_upload`, finished);
		uploaded += Object.keys(hashes).length;
	}
	return { uploaded, present: sets.length - uploaded };
}

/** A chunk's bytes to the URL its start gave, whose secret is in its query. */
async function put(deployment: Deployment, url: string, data: Uint8Array): Promise<void> {
	const doFetch = deployment.fetch ?? fetch;
	let lastError: unknown;
	for (let attempt = 1; attempt <= ATTEMPTS; attempt++) {
		try {
			const response = await doFetch(url, {
				method: "PUT",
				headers: { "content-length": String(data.length) },
				body: data,
				signal: AbortSignal.timeout(PUT_TIMEOUT_MS),
			});
			await response.arrayBuffer();
			if (response.ok) return;
			lastError = new DeploymentError(`an upload answered ${response.status}`, response.status);
			if (response.status < 500) break;
		} catch (error) {
			lastError = error;
		}
		if (attempt < ATTEMPTS) await sleep(500 * 2 ** (attempt - 1));
	}
	const reason = lastError instanceof Error ? lastError.message : String(lastError);
	// The URL carries the upload's secret, so it is not repeated here.
	throw new DeploymentError(`a symbol set's upload failed: ${reason}`);
}

const SLOTS = "/v0/slots";

/** The deployment's answer to a catalogue: kept, with what it migrated and what was forced. */
export interface CatalogueAccepted {
	slots: number;
	migrated: unknown[];
	forced: unknown[];
}

/**
 * The deployment refused the catalogue in words (409, live variants it
 * would leave behind; 400, one it cannot read): a build fails with them.
 */
export class CatalogueRefused extends Error {
	override readonly name = "CatalogueRefused";
	readonly status: number;
	readonly code: string | undefined;
	readonly extra: unknown;
	constructor(message: string, status: number, code?: string, extra?: unknown) {
		super(message);
		this.status = status;
		this.code = code;
		this.extra = extra;
	}
}

/**
 * The build's slot catalogue to the deployment (`POST /v0/slots/catalogue`,
 * `release:write`, a build's and never an agent's), which compares it with the project's live slot
 * experiments before keeping it. `force` keeps it however they compare.
 */
export async function uploadSlotCatalogue(
	deployment: Deployment,
	catalogue: object,
	force: boolean,
): Promise<CatalogueAccepted> {
	const path = `${SLOTS}/catalogue`;
	const answer = await call(deployment, "POST", path, {
		...catalogue,
		...(force ? { force } : {}),
	});
	if (answer.status === 200 || answer.status === 201) {
		const kept = answer.json.catalogue as { slots?: unknown } | undefined;
		return {
			// A count, as the deployment's summary gives it; a list, counted.
			slots:
				typeof kept?.slots === "number"
					? kept.slots
					: Array.isArray(kept?.slots)
						? kept.slots.length
						: 0,
			migrated: Array.isArray(answer.json.migrated) ? answer.json.migrated : [],
			forced: Array.isArray(answer.json.forced) ? answer.json.forced : [],
		};
	}
	if (answer.status === 409 || answer.status === 400) {
		const code = typeof answer.json.code === "string" ? answer.json.code : undefined;
		const detail =
			typeof answer.json.detail === "string"
				? answer.json.detail
				: `POST ${path} answered ${answer.status}${code ? ` ${code}` : ""}`;
		throw new CatalogueRefused(detail, answer.status, code, answer.json.extra);
	}
	const code = typeof answer.json.code === "string" ? answer.json.code : undefined;
	const hint =
		answer.status === 401
			? " (is the token right, and still valid?)"
			: answer.status === 403
				? " (does the token hold release:write, the `build` template's, for this project?)"
				: "";
	throw new DeploymentError(
		`POST ${path} answered ${answer.status}${code ? ` ${code}` : ""}${hint}`,
		answer.status,
		code,
	);
}

/** How many slots the deployment's catalogue holds now; undefined where it cannot be asked. */
export async function deployedSlotCount(deployment: Deployment): Promise<number | undefined> {
	try {
		const answer = await call(deployment, "GET", SLOTS);
		if (answer.status !== 200 || !Array.isArray(answer.json.slots)) return undefined;
		return answer.json.slots.length;
	} catch {
		return undefined;
	}
}

/** A live slot variant, as a build renders a prerendered page's fragment for it. */
export interface LiveSlotVariant {
	readonly slot: string;
	readonly flag: string;
	readonly variant: string;
	readonly value: unknown;
}

/** A slot experiment's control's variant key: always `control`, the baseline (API.md §5.52). */
const SLOT_CONTROL = "control";

/**
 * The project's live slot variants, by slot (`GET /v0/slots`, then
 * `GET /v0/slots/{key}` for each slot with any, `experiment:read`, which the
 * `build` template holds): every variant of a slot experiment
 * not ended (a draft's, a running and a paused one's) that renders with the
 * slot as deployed, and its experiment's control, `{ slot }`, once a flag.
 * What a build renders a prerendered page's slots with, ahead of any
 * visitor; and how many slots the deployment's catalogue holds. Throws
 * where the deployment cannot be asked.
 */
export async function liveSlotVariants(
	deployment: Deployment,
): Promise<{ variants: Record<string, LiveSlotVariant[]>; deployed: number }> {
	const listed = await call(deployment, "GET", SLOTS);
	if (listed.status !== 200) throw refused("GET", SLOTS, listed);
	const slots = Array.isArray(listed.json.slots) ? (listed.json.slots as unknown[]) : [];
	const live: Record<string, LiveSlotVariant[]> = {};
	for (const entry of slots) {
		const { key, live_variants: count } = (entry ?? {}) as {
			key?: unknown;
			live_variants?: unknown;
		};
		if (typeof key !== "string" || !(typeof count === "number" && count > 0)) continue;
		const path = `${SLOTS}/${encodeURIComponent(key)}`;
		const answer = await call(deployment, "GET", path);
		if (answer.status !== 200) throw refused("GET", path, answer);
		const variants = Array.isArray(answer.json.variants) ? (answer.json.variants as unknown[]) : [];
		const found: LiveSlotVariant[] = [];
		const flags = new Set<string>();
		for (const one of variants) {
			const { flag, variant, value, renders } = (one ?? {}) as Record<string, unknown>;
			if (typeof flag !== "string" || typeof variant !== "string" || renders === false) continue;
			found.push({ slot: key, flag, variant, value });
			flags.add(flag);
		}
		for (const flag of flags) {
			found.push({ slot: key, flag, variant: SLOT_CONTROL, value: { slot: key } });
		}
		if (found.length > 0) live[key] = found;
	}
	return { variants: live, deployed: slots.length };
}
