/**
 * The salt a project's cookieless hash is keyed with (API.md §5.46): from
 * scheme 4 on, not the day's salt, which is the deployment's and every
 * project's, but the project's own, derived from it, so that a site's
 * server, on any account, can be given its own project's salts to work out
 * a visitor's id as `/flags` does, and never a salt that hashes another
 * project's visitors. Plovent's own: PostHog keys every team's hash with
 * one global daily salt and puts the team in the hash's input.
 *
 * The project's salt is HKDF-SHA-256 (RFC 5869) over the day's salt, with
 * a fixed label as HKDF's salt and the project's id as its info, 16 bytes,
 * the size `doHash`'s SipHash key is: HKDF is the standard way of deriving
 * keys for separate uses from one key, a PRF of the day's salt, so the
 * project's salt tells nothing of the day's or of another project's; and
 * it is how the carry key is derived for a project (`carry.ts`), with a
 * label of its own. It is a salt of the same day, deleted with it: once the
 * day's is gone, no project's can be made again.
 *
 * Every hash goes through `saltForHash`: capture's (`step.ts`), `/flags`'
 * (`flags.ts`), and so the site's edge's (`edge.ts`), which is given the
 * project's salt already made.
 */

import { saltKindOf } from "./identity.ts";
import type { DaySalt } from "./step.ts";

/** HKDF's salt: what keeps these keys apart from any other derived from a day's salt. */
const LABEL = new TextEncoder().encode("plovent-cookieless-project-salt-v1");

/** What `doHash` is keyed with: SipHash's 128-bit key. */
const SALT_BYTES = 16;

/** The project's salt for a day: HKDF-SHA-256 over the day's salt, for the project, 16 bytes. */
export async function projectSaltFor(daySalt: Uint8Array, project: string): Promise<Uint8Array> {
	if (daySalt.length !== SALT_BYTES) throw new Error("a day's salt is 16 bytes");
	const base = await crypto.subtle.importKey("raw", daySalt, "HKDF", false, ["deriveBits"]);
	const bits = await crypto.subtle.deriveBits(
		{ name: "HKDF", hash: "SHA-256", salt: LABEL, info: new TextEncoder().encode(project) },
		base,
		SALT_BYTES * 8,
	);
	return new Uint8Array(bits);
}

/**
 * Each project's salt, kept beside its day's salt for as long as the day's
 * is: a store keeps one `DaySalt` a day an isolate (`object.ts`), so this
 * makes each project's once, and lets it go with the day's.
 */
const made = new WeakMap<Uint8Array, Map<string, Promise<Uint8Array>>>();

/**
 * What a project's hash on a day is keyed with: under a scheme keyed by the
 * day (up to 3), the day's salt itself, as it always was; under one keyed by
 * the project (4 on), the project's salt, derived here, or as given where
 * the salt is one already (`DaySalt.project`, a site's edge's). A salt given
 * as another project's is refused, never used.
 */
export async function saltForHash(day: DaySalt, project: string): Promise<Uint8Array> {
	if (saltKindOf(day.scheme) === "day") return day.salt;
	if (day.project !== undefined) {
		if (day.project !== project) throw new Error("a salt given for another project");
		return day.salt;
	}
	const projects = made.get(day.salt) ?? new Map<string, Promise<Uint8Array>>();
	made.set(day.salt, projects);
	let salt = projects.get(project);
	if (!salt) {
		salt = projectSaltFor(day.salt, project);
		projects.set(project, salt);
		salt.catch(() => projects.delete(project));
	}
	return salt;
}
