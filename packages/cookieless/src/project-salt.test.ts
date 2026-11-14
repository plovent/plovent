/**
 * Each project's salt (`project-salt.ts`): HKDF-SHA-256 over the day's salt,
 * held to vectors worked out apart from WebCrypto (Python's `hmac`, RFC
 * 5869 by hand); every hash keyed with it from scheme 4 on, and with the
 * day's salt itself before, so a day salted before keeps hashing as it did;
 * and one visitor on a day of scheme 4 one id at ingest, at `/flags` and at
 * the site's edge.
 */

import { COOKIELESS_SENTINEL, type WireEvent } from "@plovent/wire-posthog";
import { describe, expect, it } from "vitest";
import { edgeCookielessId, projectSaltsFor, readEdgeCookieless } from "./edge.ts";
import { cookielessDistinctId } from "./flags.ts";
import { doHash, hashToDistinctId } from "./hash.ts";
import { CURRENT_SCHEME, inputsForHash, POSTHOG_SCHEME, saltKindOf } from "./identity.ts";
import { MemoryCookielessStore } from "./memory.ts";
import { projectSaltFor, saltForHash } from "./project-salt.ts";
import { applyCookieless, type CookielessMode } from "./step.ts";

const hex = (bytes: Uint8Array) =>
	[...bytes].map((byte) => byte.toString(16).padStart(2, "0")).join("");
const COUNTING = Uint8Array.from({ length: 16 }, (_, i) => i);
const SEVENS = new Uint8Array(16).fill(7);

describe("a project's salt", () => {
	it("is HKDF-SHA-256 over the day's salt, labelled, for the project: 16 bytes", async () => {
		// Python: PRK = HMAC-SHA256(b"plovent-cookieless-project-salt-v1", day);
		// salt = HMAC-SHA256(PRK, project + b"\x01")[:16].
		expect(hex(await projectSaltFor(COUNTING, "1"))).toBe("a98bee67cbc85811de26ad51deaf32a5");
		expect(hex(await projectSaltFor(COUNTING, "site"))).toBe("e3017eff2bcb0838f9fa6accfaa01611");
		expect(hex(await projectSaltFor(COUNTING, "phc_x"))).toBe("f18ddac3a773f4e94b1d7a01873fd529");
		expect(hex(await projectSaltFor(SEVENS, "site"))).toBe("5166f0ce37d993879fc1b9090b60554e");
		await expect(projectSaltFor(new Uint8Array(8), "site")).rejects.toThrow("16 bytes");
	});

	it("keys the hash from scheme 4 on, and the day's salt keys it before", async () => {
		expect(saltKindOf(POSTHOG_SCHEME)).toBe("day");
		for (const scheme of [1, 2, 3]) {
			expect(saltKindOf(scheme)).toBe("day");
			expect(await saltForHash({ salt: COUNTING, scheme }, "site")).toBe(COUNTING);
		}
		expect(CURRENT_SCHEME).toBeGreaterThanOrEqual(4);
		expect(saltKindOf(4)).toBe("project");
		expect(saltKindOf(CURRENT_SCHEME)).toBe("project");
		expect(hex(await saltForHash({ salt: COUNTING, scheme: 4 }, "site"))).toBe(
			"e3017eff2bcb0838f9fa6accfaa01611",
		);
	});

	it("is taken as given where it is the project's already, and refused where another's", async () => {
		const given = { salt: SEVENS, scheme: 4, project: "site" };
		expect(await saltForHash(given, "site")).toBe(SEVENS);
		await expect(saltForHash(given, "other")).rejects.toThrow("another project");
	});
});

const DAY = "2026-11-14";
const NOW = Date.parse(`${DAY}T09:00:00Z`);
const UA =
	"Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/141.0.0.0 Safari/537.36";
const IP = "203.0.113.7";

/** What ingest stores as this visitor's distinct id today. */
async function ingested(
	store: MemoryCookielessStore,
	project: string,
	mode: CookielessMode,
): Promise<string> {
	const event: WireEvent = {
		event: "$pageview",
		distinct_id: COOKIELESS_SENTINEL,
		timestamp: new Date(NOW).toISOString(),
		uuid: crypto.randomUUID(),
		properties: { $cookieless_mode: true, $host: "www.example.com", $raw_user_agent: UA },
	};
	const [outcome] = await applyCookieless(
		[event],
		{ project, mode, timezone: "UTC", ip: IP, userAgent: null, sentAt: null, now: NOW },
		store,
	);
	if (outcome?.kind !== "kept") throw new Error(`not kept: ${JSON.stringify(outcome)}`);
	return outcome.event.distinct_id as string;
}

/** What `/flags` evaluates this visitor's browser with today. */
async function flagsId(store: MemoryCookielessStore, project: string, mode: CookielessMode) {
	const answer = await cookielessDistinctId(
		{
			distinctId: COOKIELESS_SENTINEL,
			project,
			mode,
			timezone: "UTC",
			ip: IP,
			origin: "https://www.example.com",
			userAgent: UA,
			sentAt: null,
			now: NOW,
		},
		store,
	);
	if (!("distinctId" in answer)) throw new Error(answer.message);
	return answer.distinctId;
}

/** What the site's Worker works out from its project's feed, as it reads it. */
async function edgeId(
	store: MemoryCookielessStore,
	fedFor: string,
	project: string,
	mode: 1 | 2,
): Promise<string | null> {
	const salts = await projectSaltsFor(store, fedFor, NOW);
	const given = readEdgeCookieless(JSON.parse(JSON.stringify({ mode, salts, strict: [] })));
	if (!given) throw new Error("unread");
	return edgeCookielessId(given, {
		project,
		timezone: "UTC",
		ip: IP,
		network: null,
		origin: "https://www.example.com",
		userAgent: UA,
		now: NOW,
	});
}

/** The id this visitor gets under a salt, hashed by hand. */
const byHand = (salt: Uint8Array, project: string, scheme: number) => {
	const { ip, userAgent } = inputsForHash(scheme, IP, UA, null);
	return hashToDistinctId(doHash(salt, project, ip, "example.com", userAgent, 0, ""));
};

describe("one visitor on a day keyed by the project's salt", () => {
	it("is one id at ingest, at /flags and at the site's edge, in either mode", async () => {
		for (const mode of [1, 2] as const) {
			const store = new MemoryCookielessStore();
			store.salts.set(DAY, { salt: SEVENS, scheme: 4 });
			const id = await ingested(store, "site", mode);
			expect(id).toBe(byHand(await projectSaltFor(SEVENS, "site"), "site", 4));
			expect(id).not.toBe(byHand(SEVENS, "site", 4));
			expect(await flagsId(store, "site", mode)).toBe(id);
			expect(await edgeId(store, "site", "site", mode)).toBe(id);
		}
	});

	it("is another project's visitor under no salt a project was given", async () => {
		const store = new MemoryCookielessStore();
		store.salts.set(DAY, { salt: SEVENS, scheme: 4 });
		// The same visitor of another project: a salt fed to "site" works out none of theirs.
		const theirs = await flagsId(store, "other", 2);
		expect(await edgeId(store, "site", "other", 2)).not.toBe(theirs);
		expect(await edgeId(store, "other", "other", 2)).toBe(theirs);
	});

	it("on a day salted before, hashes as it did, by the day's salt, and the edge is given none", async () => {
		const store = new MemoryCookielessStore();
		store.salts.set(DAY, { salt: SEVENS, scheme: 3 });
		const id = await ingested(store, "site", 2);
		expect(id).toBe(byHand(SEVENS, "site", 3));
		expect(await flagsId(store, "site", 2)).toBe(id);
		expect(await projectSaltsFor(store, "site", NOW)).not.toHaveProperty(DAY);
		expect(await edgeId(store, "site", "site", 2)).toBeNull();
	});

	it("at an edge fed by a deployment from before, a day's own salt of scheme 3 still hashes as /flags does", async () => {
		const store = new MemoryCookielessStore();
		store.salts.set(DAY, { salt: SEVENS, scheme: 3 });
		const raw = btoa(String.fromCharCode(...SEVENS))
			.replace(/\+/gu, "-")
			.replace(/\//gu, "_")
			.replace(/=+$/u, "");
		const given = readEdgeCookieless({
			mode: 2,
			salts: { [DAY]: { salt: raw, scheme: 3 } },
			strict: [],
		});
		const input = {
			project: "site",
			timezone: "UTC",
			ip: IP,
			network: null,
			origin: "https://www.example.com",
			userAgent: UA,
			now: NOW,
		};
		expect(await edgeCookielessId(given as NonNullable<typeof given>, input)).toBe(
			await flagsId(store, "site", 2),
		);
	});
});
