/**
 * Who made what (API.md §5.51). Everything the project keeps names its maker
 * by id (`created_by`): a token's, `oauth:<person>` for a person signed in,
 * `admin`. The library object keeps a directory of those ids and the label
 * each last wrote with; the API notes a caller there on its writes, and
 * `GET /v0/principals` reads it back, so a page can say who rather than which
 * credential.
 *
 * Noting is off the request's path and cheap: a location notes a principal
 * once an hour, or when its label changed, and never waits on it. The first
 * lookup that finds an id the directory lacks seeds it, once, from the
 * activity record's principals, so what was made before the directory was
 * reads as its maker too, where that maker ever changed something recorded.
 */

import type { FlagStore } from "@plovent/flags";
import {
	type LibraryClient,
	PRINCIPAL_MAX_CHARS,
	PRINCIPALS_PER_LOOKUP,
	type PrincipalsFound,
} from "@plovent/library";
import { ADMIN, type Caller } from "./auth.ts";
import { invalid } from "./errors.ts";
import { readParams } from "./params.ts";

/** How long a location goes before it notes a principal it noted again. */
export const NOTE_AGAIN_MS = 60 * 60_000;
/** The most principals a location remembers noting before it starts over. */
const NOTED_MOST = 10_000;

/** What this location noted, by project and id: the label, and when. */
const noted = new Map<string, { label: string; at: number }>();

/** What this location noted, forgotten: for a test that starts afresh. */
export function forgetNoted(): void {
	noted.clear();
}

/**
 * A caller noted as having written to the project, where it has not been
 * here within the hour under this label. Never waits, never fails the
 * request: a note that failed is tried again on the next write.
 */
export function notePrincipal(
	library: LibraryClient,
	project: string,
	caller: Pick<Caller, "id" | "label">,
	now: number,
	waitUntil?: (promise: Promise<unknown>) => void,
): void {
	const key = `${project}\n${caller.id}`;
	const last = noted.get(key);
	if (last && last.label === caller.label && now - last.at < NOTE_AGAIN_MS) return;
	if (noted.size >= NOTED_MOST) noted.clear();
	noted.set(key, { label: caller.label, at: now });
	const failed = (error: unknown) => {
		noted.delete(key);
		console.error("principal not noted", error instanceof Error ? error.message : "error");
	};
	// Asked on the next turn, so not even a library that throws at once fails the request.
	const done = Promise.resolve()
		.then(() => library.notePrincipal(caller.id, caller.label, now))
		.catch(failed);
	if (waitUntil) waitUntil(done);
}

/** A principal as the route answers it: its label, or its id where none is known. */
export interface PrincipalJson {
	id: string;
	label: string;
	/** Whether the label is one it wrote with, rather than its id. */
	known: boolean;
}

/** The ids asked for: `ids`, comma-separated or repeated, each once, in order. */
function idsOf(url: URL): string[] {
	const params = readParams(url, ["ids"]);
	const ids = [
		...new Set(
			params
				.getAll("ids")
				.flatMap((value) => value.split(","))
				.map((id) => id.trim())
				.filter((id) => id !== ""),
		),
	];
	if (ids.length === 0)
		throw invalid("missing_field", "send the ids as `ids`, comma-separated", "ids");
	if (ids.length > PRINCIPALS_PER_LOOKUP)
		throw invalid(
			"invalid_value",
			`ask for at most ${PRINCIPALS_PER_LOOKUP} ids at once; this asked for ${ids.length}`,
			"ids",
		);
	const long = ids.find((id) => id.length > PRINCIPAL_MAX_CHARS);
	if (long !== undefined)
		throw invalid(
			"invalid_value",
			`an id is at most ${PRINCIPAL_MAX_CHARS} characters; one sent is ${long.length}`,
			"ids",
		);
	return ids;
}

/**
 * `GET /v0/principals?ids=…`: each id asked for with its label, in the order
 * asked; an id nobody wrote here with is answered as itself, `known: false`.
 * Only ids and labels: nothing else of a credential.
 */
export async function listPrincipals(
	library: LibraryClient | undefined,
	flags: FlagStore | undefined,
	url: URL,
	now: number,
): Promise<{ principals: PrincipalJson[] }> {
	const ids = idsOf(url);
	let found: PrincipalsFound = library
		? await library.principals(ids)
		: { principals: [], seeded: true };
	if (library && flags && !found.seeded && found.principals.length < ids.length) {
		found = await library.seedPrincipals(await flags.activity({ op: "principals" }), now, ids);
	}
	const labels = new Map(found.principals.map((one) => [one.id, one.label]));
	// `ADMIN_TOKEN` is the same everywhere, noted or not.
	if (!labels.has(ADMIN.id)) labels.set(ADMIN.id, ADMIN.label);
	return {
		principals: ids.map((id) => {
			const label = labels.get(id);
			return label === undefined ? { id, label: id, known: false } : { id, label, known: true };
		}),
	};
}
