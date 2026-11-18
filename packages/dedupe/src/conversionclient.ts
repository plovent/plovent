/**
 * What the deployment asks of a project's conversions objects (`ConversionsDO`,
 * `conversions.ts`; API.md §5.61): conversions claimed and settled by key,
 * emails matched, kept and forgotten, and the project's settings; and the
 * email match's key, and the indexer ingest tells of every stored event that
 * sets an email.
 */

import type { EmailMatchIndexer } from "@plovent/ingest";
import type { Event } from "@plovent/schema";
import { CONVERSION_SHARDS, type ConversionsDO, type ConversionVerdict } from "./conversions.ts";

/** A conversions claim: each key's verdict, and how to tell its objects what became of the new ones. */
export interface ConversionClaim {
	verdicts: ConversionVerdict[];
	/** Taken: those ingest took, kept a week; the rest of the new ones let go. Never throws. */
	settle(taken: ReadonlySet<number>): Promise<void>;
}

/** A project's conversions objects, as the API and ingest ask them. */
export interface ConversionObjects {
	claim(project: string, keys: readonly string[]): Promise<ConversionClaim>;
	match(project: string, keys: readonly string[]): Promise<(string | null)[]>;
	/** Each email key kept against the person who set it, and the distinct id they set it from. */
	remember(
		project: string,
		entries: readonly { key: string; distinct_id: string; person_id: string }[],
	): Promise<void>;
	/** Every email key these distinct ids set, forgotten in each of the project's objects. How many. */
	forget(project: string, distinctIds: readonly string[]): Promise<number>;
	readSettings(project: string): Promise<string | null>;
	writeSettings(project: string, body: string, expected: string | null): Promise<boolean>;
}

/** The object a key lives in: its kind, its project, and its hash's first bytes over the shards. */
export function conversionObjectName(
	kind: "c" | "m",
	project: string,
	key: string,
	shards = CONVERSION_SHARDS,
): string {
	const head = Number.parseInt(key.slice(0, 8), 16);
	return `${kind}:${project}:${(Number.isFinite(head) ? head : 0) % shards}`;
}

/** Each key's index, grouped by the object it lives in. */
function byObject(
	kind: "c" | "m",
	project: string,
	keys: readonly string[],
	shards: number,
): Map<string, number[]> {
	const grouped = new Map<string, number[]>();
	for (const [index, key] of keys.entries()) {
		const name = conversionObjectName(kind, project, key, shards);
		const list = grouped.get(name) ?? [];
		list.push(index);
		grouped.set(name, list);
	}
	return grouped;
}

export function objectConversions(
	namespace: DurableObjectNamespace<ConversionsDO>,
	shards = CONVERSION_SHARDS,
): ConversionObjects {
	const settingsOf = (project: string) => namespace.getByName(`s:${project}`);
	return {
		async claim(project, keys) {
			const groups = [...byObject("c", project, keys, shards)];
			const verdicts: ConversionVerdict[] = keys.map(() => "busy");
			const answered = await Promise.allSettled(
				groups.map(([name, indexes]) =>
					namespace.getByName(name).claim(indexes.map((at) => keys[at] as string)),
				),
			);
			const claimed: { name: string; indexes: number[] }[] = [];
			const failures: unknown[] = [];
			for (const [g, answer] of answered.entries()) {
				const [name, indexes] = groups[g] as [string, number[]];
				if (answer.status === "rejected") {
					failures.push(answer.reason);
					continue;
				}
				const mine: number[] = [];
				for (const [k, verdict] of answer.value.entries()) {
					const at = indexes[k] as number;
					verdicts[at] = verdict;
					if (verdict === "new") mine.push(at);
				}
				claimed.push({ name, indexes: mine });
			}
			const settle = async (taken: ReadonlySet<number>): Promise<void> => {
				const settled = await Promise.allSettled(
					claimed
						.filter((one) => one.indexes.length > 0)
						.map((one) => {
							const keep = one.indexes
								.filter((at) => taken.has(at))
								.map((at) => keys[at] as string);
							const free = one.indexes
								.filter((at) => !taken.has(at))
								.map((at) => keys[at] as string);
							return namespace.getByName(one.name).settle(keep, free);
						}),
				);
				for (const one of settled) {
					if (one.status === "rejected") console.error("conversion claims not settled", one.reason);
				}
			};
			if (failures.length > 0) {
				// Nothing is taken unless every object answered: what the others claimed is let go.
				await settle(new Set());
				throw new AggregateError(failures, "the conversions objects did not answer");
			}
			return { verdicts, settle };
		},
		async match(project, keys) {
			const found: (string | null)[] = keys.map(() => null);
			await Promise.all(
				[...byObject("m", project, keys, shards)].map(async ([name, indexes]) => {
					const answers = await namespace
						.getByName(name)
						.match(indexes.map((at) => keys[at] as string));
					for (const [k, id] of answers.entries()) found[indexes[k] as number] = id;
				}),
			);
			return found;
		},
		async remember(project, entries) {
			const keys = entries.map((one) => one.key);
			await Promise.all(
				[...byObject("m", project, keys, shards)].map(([name, indexes]) =>
					namespace
						.getByName(name)
						.remember(indexes.map((at) => entries[at] as (typeof entries)[0])),
				),
			);
		},
		async forget(project, distinctIds) {
			if (distinctIds.length === 0) return 0;
			// A person's rows are keyed by their emails, which the erasure no longer knows: every object asked.
			const counts = await Promise.all(
				Array.from({ length: shards }, (_, shard) =>
					namespace.getByName(`m:${project}:${shard}`).forget(distinctIds),
				),
			);
			return counts.reduce((sum, n) => sum + n, 0);
		},
		readSettings: (project) => settingsOf(project).readSettings(),
		writeSettings: (project, body, expected) => settingsOf(project).writeSettings(body, expected),
	};
}

const encoder = new TextEncoder();

function hex(bytes: ArrayBuffer): string {
	return [...new Uint8Array(bytes)].map((byte) => byte.toString(16).padStart(2, "0")).join("");
}

/** An email as ad platforms normalise it before hashing: trimmed and lower-cased. */
export function normalizedEmail(email: string): string {
	return email.trim().toLowerCase();
}

/** Plausibly an email address: one `@`, something either side, no spaces. */
export function looksLikeEmail(email: string): boolean {
	return /^[^\s@]+@[^\s@]+$/.test(email) && email.length <= 320;
}

/** The lower-case hex SHA-256 of a normalised email: what a conversion's `email_sha256` is. */
export async function emailSha256(email: string): Promise<string> {
	return hex(await crypto.subtle.digest("SHA-256", encoder.encode(normalizedEmail(email))));
}

/**
 * The email match's key for a project: an HMAC-SHA256 of the email's SHA-256
 * under a key derived (HKDF-SHA256) from the deployment's `ENCRYPTION_KEY` and
 * the project's id, so the index holds nothing a list of hashed emails joins,
 * and one project's keys are not another's. Hex.
 */
export function emailMatchKeyer(
	rootKeyBase64: string,
): (project: string, sha256: string) => Promise<string> {
	const root = (async () => {
		const raw = Uint8Array.from(atob(rootKeyBase64.trim()), (char) => char.charCodeAt(0));
		return crypto.subtle.importKey("raw", raw, "HKDF", false, ["deriveKey"]);
	})();
	const keys = new Map<string, Promise<CryptoKey>>();
	const keyOf = (project: string) => {
		let key = keys.get(project);
		if (!key) {
			key = root.then((base) =>
				crypto.subtle.deriveKey(
					{
						name: "HKDF",
						hash: "SHA-256",
						salt: encoder.encode("plovent conversions email match"),
						info: encoder.encode(`v1\0${project}`),
					},
					base,
					{ name: "HMAC", hash: "SHA-256", length: 256 },
					false,
					["sign"],
				),
			);
			keys.set(project, key);
		}
		return key;
	};
	return async (project, sha256) =>
		hex(
			await crypto.subtle.sign("HMAC", await keyOf(project), encoder.encode(sha256.toLowerCase())),
		);
}

/** The email an event sets on its person, where it sets one: `$set`'s, else `$set_once`'s. */
export function emailSetBy(properties: Record<string, unknown>): string | null {
	for (const field of ["$set", "$set_once"] as const) {
		const set = properties[field];
		if (typeof set !== "object" || set === null || Array.isArray(set)) continue;
		const email = (set as Record<string, unknown>).email;
		if (typeof email === "string" && looksLikeEmail(email.trim())) return email;
	}
	return null;
}

/** Whether a project has email matching on; a project whose settings cannot be read, off. */
export type MatchingOn = (project: string) => Promise<boolean>;

/**
 * Ingest's `matches` (API.md §5.61): each stored event with a person that sets
 * an email (`$set.email` or `$set_once.email`, as an `identify` with an email
 * sends it; and an `$identify` whose person already has one, so a person whose
 * email was set before matching was on is matched once they sign in again),
 * kept against its person and distinct id where the project has matching on;
 * an email two people set matches neither (`ConversionsDO.match`). Off the
 * response path; a failure is logged, never the batch's.
 */
export function emailIndexer(options: {
	objects: Pick<ConversionObjects, "remember">;
	key: (project: string, sha256: string) => Promise<string>;
	on: MatchingOn;
	waitUntil: (promise: Promise<unknown>) => void;
}): EmailMatchIndexer {
	return {
		see(projectId: string, events: readonly Event[]): void {
			const found: { email: string; distinct_id: string; person_id: string }[] = [];
			for (const event of events) {
				// A personless event sets no person's email.
				if (event.person_mode !== "full" || event.distinct_id === "") continue;
				let email: string | null = null;
				// Cheap first: nearly every event names no email.
				if (event.properties.includes('"email"')) {
					try {
						email = emailSetBy(JSON.parse(event.properties) as Record<string, unknown>);
					} catch {
						email = null;
					}
				}
				if (
					email === null &&
					event.event === "$identify" &&
					event.person_properties.includes('"email"')
				) {
					try {
						const person = JSON.parse(event.person_properties) as Record<string, unknown>;
						email =
							typeof person.email === "string" && looksLikeEmail(person.email.trim())
								? person.email
								: null;
					} catch {
						email = null;
					}
				}
				if (email !== null)
					found.push({
						email,
						distinct_id: event.distinct_id,
						person_id: event.person_id || event.distinct_id,
					});
			}
			if (found.length === 0) return;
			options.waitUntil(
				(async () => {
					if (!(await options.on(projectId))) return;
					// A person's last distinct id of the batch to say an email, as it would set theirs.
					const latest = new Map<string, { key: string; distinct_id: string; person_id: string }>();
					for (const one of found) {
						const key = await options.key(projectId, await emailSha256(one.email));
						latest.set(`${key}\0${one.person_id}`, {
							key,
							distinct_id: one.distinct_id,
							person_id: one.person_id,
						});
					}
					await options.objects.remember(projectId, [...latest.values()]);
				})().catch((error: unknown) =>
					console.error("email matches not kept", error instanceof Error ? error.message : "error"),
				),
			);
		},
	};
}
