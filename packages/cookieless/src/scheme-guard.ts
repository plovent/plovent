/**
 * The guard on how each scheme reads a visitor (`HashScheme`): a day's
 * salt is kept with the scheme it was made under, and every hash of that
 * day reads the address and user agent by it, so a scheme's reading may
 * never change once a salt can have been made under it. A change to the
 * reading is a new scheme, the old one kept until its last salt is gone.
 *
 * `fixtures/scheme-readings.json` holds the cases (the corpus's user agents,
 * addresses and networks, `identity.corpus.ts`) and, for every scheme, what
 * it read each as when it was recorded, with the relay ASNs it reads by,
 * counted and digested. `scheme-guard.test.ts` reads every case again and
 * fails on any difference; `scripts/hash-schemes.ts --record` records a
 * scheme not yet recorded and new cases, and refuses to change a reading
 * already recorded. What a scheme's hash is keyed with, the day's salt or
 * the project's (`saltKindOf`), is recorded and held the same way. Plain TypeScript, so that the test in workerd and the
 * script in Node share it.
 */

import { ADDRESSES, DISTINCT, NETWORKS, OS_APART, OS_UPDATES, UPDATES } from "./identity.corpus.ts";
import {
	CURRENT_SALT_KIND,
	CURRENT_SCHEME,
	CURRENT_USER_AGENT_READING,
	currentRelayAsns,
	type HashScheme,
	inputsForHash,
	KNOWN_SCHEMES,
	relayAsnsOf,
	type SaltKind,
	saltKindOf,
	userAgentReadingOf,
	type VisitorNetwork,
} from "./identity.ts";

/** A case: a user agent read with a fixed address, or an address and network read with a fixed user agent. */
export type GuardCase =
	| { userAgent: string }
	| { ip: string; network: VisitorNetwork | null; networkName: string };

/** A scheme's readings, by case, or the note that they are another scheme's, every one. */
export type Readings = Record<string, string> | { sameAs: string };

/** What a scheme was recorded reading. */
export interface SchemeRecord {
	/** The relay ASNs it reads by: how many, and SHA-256 of them ascending, comma-separated. */
	relayAsns: { count: number; sha256: string };
	/** What its hash is keyed with, where it is the project's salt; absent, the day's (`saltKindOf`). */
	salt?: SaltKind;
	readings: Readings;
}

/** `fixtures/scheme-readings.json`. */
export interface SchemeFixture {
	about: string;
	cases: Record<string, GuardCase>;
	schemes: Record<string, SchemeRecord>;
}

/** What a failure says to do. */
export const GUARD_ADVICE =
	"A salt is kept with the scheme it was made under and every hash of its day reads by that scheme, " +
	"so a scheme's reading may never change. Keep the old reading as it was (a new user agent reading " +
	"is a new entry in identity.ts's USER_AGENT_READINGS; a new relay list is relay-asns.json's), and " +
	"make the new one a new scheme number, the current one, with `pnpm hash-schemes --add-scheme`, " +
	"which records it. " +
	"Keep the old scheme until 108 hours after its successor is deployed, when its last salt is deleted.";

/** The address user agents are read with, and the user agent addresses are read with. */
const FIXED_IP = "198.51.100.1";
const FIXED_USER_AGENT = "Mozilla/5.0 (Windows NT 10.0; Win64; x64)";

/** The corpus's cases, each user agent once, by a name of its corpus and entry. */
export function corpusCases(): Record<string, GuardCase> {
	const cases: Record<string, GuardCase> = {};
	const seen = new Set<string>();
	const addUserAgent = (name: string, userAgent: string) => {
		if (seen.has(userAgent)) return;
		seen.add(userAgent);
		cases[name] = { userAgent };
	};
	for (const [corpus, entries] of [
		["UPDATES", UPDATES],
		["OS_UPDATES", OS_UPDATES],
		["OS_APART", OS_APART],
	] as const) {
		for (const [name, [one, other]] of Object.entries(entries)) {
			addUserAgent(`ua ${corpus}: ${name}, 1`, one);
			addUserAgent(`ua ${corpus}: ${name}, 2`, other);
		}
	}
	for (const [name, userAgent] of Object.entries(DISTINCT))
		addUserAgent(`ua DISTINCT: ${name}`, userAgent);
	for (const [networkName, network] of Object.entries(NETWORKS)) {
		for (const [addressName, ip] of Object.entries(ADDRESSES)) {
			cases[`ip ${addressName}, ${networkName}`] = { ip, network, networkName };
		}
	}
	return cases;
}

/** Whether two cases are one: the same user agent, or the same address on the same network. */
function sameCase(a: GuardCase, b: GuardCase): boolean {
	if ("userAgent" in a || "userAgent" in b) {
		return "userAgent" in a && "userAgent" in b && a.userAgent === b.userAgent;
	}
	return (
		a.ip === b.ip &&
		a.network?.asn === b.network?.asn &&
		a.network?.asOrganization === b.network?.asOrganization
	);
}

/** What a scheme reads a case as: the user agent, or the address, as hashed. */
export function readingOf(scheme: HashScheme, guardCase: GuardCase): string {
	if ("userAgent" in guardCase) {
		return inputsForHash(scheme, FIXED_IP, guardCase.userAgent, null).userAgent;
	}
	return inputsForHash(scheme, guardCase.ip, FIXED_USER_AGENT, guardCase.network).ip;
}

/** What a scheme reads every case as. */
export function readingsOf(
	scheme: HashScheme,
	cases: Record<string, GuardCase>,
): Record<string, string> {
	return Object.fromEntries(
		Object.entries(cases).map(([name, guardCase]) => [name, readingOf(scheme, guardCase)]),
	);
}

/** A scheme's relay ASNs, counted and digested. */
export async function relayDigest(scheme: HashScheme): Promise<SchemeRecord["relayAsns"]> {
	const asns = relayAsnsOf(scheme);
	const bytes = new TextEncoder().encode(asns.join(","));
	const digest = new Uint8Array(await crypto.subtle.digest("SHA-256", bytes));
	return {
		count: asns.length,
		sha256: [...digest].map((byte) => byte.toString(16).padStart(2, "0")).join(""),
	};
}

/** A recorded scheme's readings, each, following `sameAs`. */
export function recordedReadings(fixture: SchemeFixture, scheme: string): Record<string, string> {
	const seen = new Set<string>();
	let readings = fixture.schemes[scheme]?.readings;
	while (readings && "sameAs" in readings && typeof readings.sameAs === "string") {
		if (seen.has(readings.sameAs)) throw new Error(`scheme ${scheme}'s sameAs goes round`);
		seen.add(readings.sameAs);
		readings = fixture.schemes[readings.sameAs]?.readings;
	}
	if (!readings) throw new Error(`scheme ${scheme} has no readings recorded`);
	return readings as Record<string, string>;
}

/** Where a scheme reads differently from what was recorded for it, said case by case. */
export async function differences(fixture: SchemeFixture, scheme: HashScheme): Promise<string[]> {
	const recorded = fixture.schemes[String(scheme)];
	if (!recorded) return [`scheme ${scheme} has no readings recorded`];
	const found: string[] = [];
	const digest = await relayDigest(scheme);
	if (digest.count !== recorded.relayAsns.count || digest.sha256 !== recorded.relayAsns.sha256) {
		found.push(
			`scheme ${scheme} reads by other relay ASNs: ${digest.count} (${digest.sha256.slice(0, 12)}), ` +
				`recorded ${recorded.relayAsns.count} (${recorded.relayAsns.sha256.slice(0, 12)})`,
		);
	}
	const salt = saltKindOf(scheme);
	if (salt !== (recorded.salt ?? "day")) {
		found.push(
			`scheme ${scheme} keys its hash with the ${salt}'s salt, recorded the ${recorded.salt ?? "day"}'s`,
		);
	}
	const readings = recordedReadings(fixture, String(scheme));
	for (const [name, guardCase] of Object.entries(fixture.cases)) {
		const was = readings[name];
		if (was === undefined) {
			found.push(`scheme ${scheme} has no reading recorded for "${name}"`);
			continue;
		}
		const now = readingOf(scheme, guardCase);
		if (now !== was)
			found.push(
				`scheme ${scheme} reads "${name}" as ${JSON.stringify(now)}, recorded ${JSON.stringify(was)}`,
			);
	}
	return found;
}

/**
 * Everything wrong with the fixture against this code: a scheme the code
 * reads that is not recorded, the current one first among them; a scheme
 * recorded that the code no longer reads; and every reading changed.
 */
export async function check(fixture: SchemeFixture): Promise<string[]> {
	const found: string[] = [];
	if (userAgentReadingOf(CURRENT_SCHEME) !== CURRENT_USER_AGENT_READING) {
		found.push(
			`the current scheme, ${CURRENT_SCHEME}, reads the user agent by reading ` +
				`${userAgentReadingOf(CURRENT_SCHEME)}, not the newest, ${CURRENT_USER_AGENT_READING}: ` +
				"add a scheme for it with `pnpm hash-schemes --add-scheme`",
		);
	}
	if (relayAsnsOf(CURRENT_SCHEME).join(",") !== currentRelayAsns().join(",")) {
		found.push(
			`the current scheme, ${CURRENT_SCHEME}, reads by other relay ASNs than the current list ` +
				"(relay-asns.json): add a scheme for the list with `pnpm hash-schemes --add-scheme`",
		);
	}
	if (saltKindOf(CURRENT_SCHEME) !== CURRENT_SALT_KIND) {
		found.push(
			`the current scheme, ${CURRENT_SCHEME}, keys its hash with the ${saltKindOf(CURRENT_SCHEME)}'s ` +
				`salt, not the ${CURRENT_SALT_KIND}'s: add a scheme for it with \`pnpm hash-schemes --add-scheme\``,
		);
	}
	if (!fixture.schemes[String(CURRENT_SCHEME)]) {
		found.push(`the current scheme, ${CURRENT_SCHEME}, has no readings recorded`);
	}
	for (const scheme of Object.keys(fixture.schemes)) {
		if (!KNOWN_SCHEMES.includes(Number(scheme))) {
			found.push(
				`scheme ${scheme} is recorded and no longer read: keep it until its last salt is deleted, ` +
					"then retire it with `pnpm hash-schemes --retire " +
					scheme +
					"`",
			);
		}
	}
	for (const scheme of KNOWN_SCHEMES) {
		if (scheme !== CURRENT_SCHEME || fixture.schemes[String(scheme)]) {
			found.push(...(await differences(fixture, scheme)));
		}
	}
	return found;
}

/**
 * The fixture with every scheme the code reads and every corpus case
 * recorded, and what it refused: a reading that would change. Readings
 * already recorded are never rewritten; a scheme whose readings are all
 * another's is recorded as `sameAs` the first such.
 */
export async function record(
	fixture: SchemeFixture,
	options: { retire?: readonly number[] } = {},
): Promise<{ fixture: SchemeFixture; refused: string[]; added: string[] }> {
	const added: string[] = [];
	const refused: string[] = [];
	const cases = { ...fixture.cases };
	for (const [name, guardCase] of Object.entries(corpusCases())) {
		if (Object.values(cases).some((kept) => sameCase(kept, guardCase))) continue;
		if (cases[name]) {
			refused.push(`case "${name}" is recorded with other inputs: rename the new one`);
			continue;
		}
		cases[name] = guardCase;
		added.push(`case "${name}"`);
	}
	const schemes: Record<
		string,
		{ relayAsns: SchemeRecord["relayAsns"]; salt?: SaltKind; readings: Record<string, string> }
	> = {};
	for (const scheme of Object.keys(fixture.schemes)) {
		if (options.retire?.includes(Number(scheme))) {
			if (Number(scheme) === CURRENT_SCHEME) refused.push(`scheme ${scheme} is the current one`);
			else if (KNOWN_SCHEMES.includes(Number(scheme)))
				refused.push(`scheme ${scheme} is still read`);
			else {
				added.push(`scheme ${scheme} retired`);
				continue;
			}
		}
		const kept = fixture.schemes[scheme] as SchemeRecord;
		const readings = { ...recordedReadings(fixture, scheme) };
		if (KNOWN_SCHEMES.includes(Number(scheme))) {
			const problems = (await differences(fixture, Number(scheme))).filter(
				(problem) => !problem.includes("has no reading recorded for"),
			);
			refused.push(...problems);
			for (const [name, guardCase] of Object.entries(cases)) {
				if (readings[name] === undefined) readings[name] = readingOf(Number(scheme), guardCase);
			}
		}
		schemes[scheme] = {
			relayAsns: kept.relayAsns,
			...(kept.salt ? { salt: kept.salt } : {}),
			readings,
		};
	}
	for (const scheme of KNOWN_SCHEMES) {
		if (schemes[String(scheme)]) continue;
		schemes[String(scheme)] = {
			relayAsns: await relayDigest(scheme),
			...(saltKindOf(scheme) === "day" ? {} : { salt: saltKindOf(scheme) }),
			readings: readingsOf(scheme, cases),
		};
		added.push(`scheme ${scheme}`);
	}
	const compressed: Record<string, SchemeRecord> = {};
	const order = Object.keys(schemes).sort((a, b) => Number(a) - Number(b));
	for (const scheme of order) {
		const { relayAsns, salt, readings } = schemes[scheme] as (typeof schemes)[string];
		const same = order.find(
			(earlier) =>
				Number(earlier) < Number(scheme) &&
				!("sameAs" in (compressed[earlier]?.readings ?? {})) &&
				sameReadings((schemes[earlier] as (typeof schemes)[string]).readings, readings),
		);
		compressed[scheme] = {
			relayAsns,
			...(salt ? { salt } : {}),
			readings: same ? { sameAs: same } : readings,
		};
	}
	return { fixture: { about: fixture.about, cases, schemes: compressed }, refused, added };
}

function sameReadings(a: Record<string, string>, b: Record<string, string>): boolean {
	const keys = Object.keys(a);
	return keys.length === Object.keys(b).length && keys.every((key) => a[key] === b[key]);
}
