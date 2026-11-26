/**
 * Generates the cookieless hash's relay networks,
 * `packages/cookieless/src/relay-asns.json`: the ASNs whose addresses are
 * hashed as their block (`addressForHash`), each with who holds it, what
 * kind of relay it is and which sources name it.
 *
 *   pnpm relay-asns                   # fetch, compare, report; exit 1 when the list changed
 *   pnpm relay-asns --write           # write it, and add a hash scheme for it
 *   pnpm relay-asns --samples 8       # prefixes asked of RIPEstat per Apple block (4)
 *
 * Sources, every one fetched each run:
 * - **Apple's iCloud Private Relay egress list**
 *   (mask-api.icloud.com/egress-ip-ranges.csv, about 12 MB, some 285,000
 *   prefixes): grouped into blocks, an IPv4 /16 or an IPv6 /32, and a few
 *   prefixes of each, evenly spaced, asked of RIPEstat's network-info
 *   (stat.ripe.net) for the ASN announcing them, one request at a time, a
 *   quarter of a second apart. Apple publishes no licence for the list;
 *   only the ASNs found are kept, never its addresses.
 * - **X4BNet lists_vpn**'s curated ASNs, `input/datacenter/ASN.txt` and
 *   `input/vpn/ASN.txt` (MIT, stated in its README).
 * - **brianhama/bad-asn-list** (MIT): cloud, hosting and colocation ASNs.
 * - Holders and the filter: **ipverse as-metadata** (CC0), each ASN's
 *   registry name and category, and **APNIC's estimates of users per AS**
 *   (stats.labs.apnic.net/aspop, "re-use with attribution permitted").
 *   A network either names a home's or a phone's is dropped: one ipverse
 *   calls an ISP, or one APNIC estimates holds 1% or more of a country's
 *   users. A relay network's block is hashed as one, so a carrier listed
 *   would merge its subscribers; one left out is hashed exact, as it was.
 * - `relay-overrides.ts`, kept by hand: networks always listed, and
 *   carriers never listed, over everything above.
 *
 * A changed list is a new hash scheme: `--write` writes the list and adds
 * a scheme for it (`pnpm hash-schemes --add-scheme`), which new salts are
 * made under from the deploy that ships it, so that no day is read by two
 * lists. Only the networks and their kinds are compared: a holder's name
 * changing alone rewrites nothing. It writes nothing where a source failed,
 * Apple's blocks named no ASN, or the list would lose a quarter of its
 * networks or more (`--allow-shrink` to write it anyway).
 *
 * Run weekly by .github/workflows/relay-asns.yml, which opens a pull
 * request on a change; reviewing it is the human check.
 */

import { readFileSync, writeFileSync } from "node:fs";
import { setDefaultAutoSelectFamilyAttemptTimeout } from "node:net";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import {
	RELAY_ALWAYS,
	RELAY_NEVER,
	type RelayKind,
} from "../packages/cookieless/src/relay-overrides.ts";
import { addScheme } from "./hash-schemes.ts";

const ROOT = fileURLToPath(new URL("..", import.meta.url));
export const LIST = join(ROOT, "packages/cookieless/src/relay-asns.json");

const USER_AGENT = "plovent-relay-asns (github.com/plovent/plovent)";

export const SOURCES = {
	apple: {
		url: "https://mask-api.icloud.com/egress-ip-ranges.csv",
		licence: "none stated; only the ASNs announcing its prefixes are kept",
	},
	ripestat: {
		url: "https://stat.ripe.net/data/network-info/data.json",
		licence: "RIPEstat Service Terms and Conditions",
	},
	"x4bnet-datacenter": {
		url: "https://raw.githubusercontent.com/X4BNet/lists_vpn/main/input/datacenter/ASN.txt",
		licence: "MIT (README)",
	},
	"x4bnet-vpn": {
		url: "https://raw.githubusercontent.com/X4BNet/lists_vpn/main/input/vpn/ASN.txt",
		licence: "MIT (README)",
	},
	"bad-asn-list": {
		url: "https://raw.githubusercontent.com/brianhama/bad-asn-list/master/bad-asn-list.csv",
		licence: "MIT",
	},
	ipverse: {
		url: "https://raw.githubusercontent.com/ipverse/as-metadata/master/as.json",
		licence: "CC0-1.0",
	},
	apnic: {
		url: "https://stats.labs.apnic.net/cgi-bin/aspop?f=j",
		licence: "(C) APNIC Pty/Ltd, re-use with attribution permitted",
	},
	plovent: {
		url: "packages/cookieless/src/relay-overrides.ts",
		licence: "kept by hand",
	},
} as const;

export type SourceId = keyof typeof SOURCES;

/** One network of the list. */
export interface RelayEntry {
	asn: number;
	holder: string;
	kind: RelayKind;
	sources: SourceId[];
}

/** `relay-asns.json`. */
export interface RelayList {
	about: string;
	generated: string;
	sources: Record<string, { url: string; licence: string }>;
	networks: RelayEntry[];
}

/** A country's share of users at or above which a network is a home's or a phone's. */
const CARRIER_SHARE = 1;

/**
 * Words in a holder's name that say it serves people where they live,
 * study or work: the curated lists hold some carriers, universities and
 * banks, which their bot-blocking purpose has no reason to leave out and
 * this one has. A hosting company named so is left out too, which costs
 * only that its VPN visitors are hashed exact, as before.
 */
const ACCESS_NAME =
	/\b(?:broadband|cable|mobile|wireless|fib(?:er|re)|universit(?:y|ies|ad|é|e)|college|school|bank|tele[ck]om\w*|telecommunications?|communications?|isp|dsl|satellite)\b/i;

/** RIPEstat asks for no more than 8 requests at once; these go one at a time, this far apart. */
const RIPESTAT_GAP_MS = 250;

/**
 * A source's text. A 429, a 5xx and a connection that fails are tried again,
 * four times in all: a far host's connection has timed out from a hosted
 * runner (stats.labs.apnic.net, 2026-11-16 and 11-23) and stopped the run.
 */
async function fetchText(url: string): Promise<string> {
	for (let attempt = 1; ; attempt++) {
		let response: Response;
		try {
			response = await fetch(url, { headers: { "user-agent": USER_AGENT } });
		} catch (error) {
			if (attempt >= 4) throw new Error(`${url} could not be reached`, { cause: error });
			await sleep(2000 * attempt);
			continue;
		}
		if (response.ok) return response.text();
		if (attempt >= 4 || (response.status !== 429 && response.status < 500)) {
			throw new Error(`${url} answered ${response.status}`);
		}
		await sleep(2000 * attempt);
	}
}

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

/** ASNs a curated list names, `AS123 # comment` a line; exclusions (`-AS123`) and comments skipped. */
export function asnsOfList(text: string): Map<number, string> {
	const asns = new Map<number, string>();
	for (const line of text.split("\n")) {
		const match = /^\s*AS(\d+)\s*(?:#\s*(.*))?$/i.exec(line);
		if (match) asns.set(Number(match[1]), (match[2] ?? "").trim());
	}
	return asns;
}

/** ASNs of brianhama's CSV, `ASN,Entity` with a header. */
export function asnsOfCsv(text: string): Map<number, string> {
	const asns = new Map<number, string>();
	for (const line of text.split("\n").slice(1)) {
		const match = /^(\d+),"?([^"]*)"?\s*$/.exec(line.trim());
		if (match) asns.set(Number(match[1]), (match[2] ?? "").trim());
	}
	return asns;
}

/**
 * Apple's prefixes, grouped into blocks (an IPv4 /16, an IPv6 /32), and
 * up to `samples` of each, evenly spaced, as the address each begins with.
 */
export function sampleBlocks(csv: string, samples: number): Map<string, string[]> {
	const blocks = new Map<string, string[]>();
	for (const line of csv.split("\n")) {
		const prefix = line.split(",")[0]?.trim();
		if (!prefix || !prefix.includes("/")) continue;
		const address = prefix.split("/")[0] as string;
		const block = address.includes(":")
			? address.split(":").slice(0, 2).join(":")
			: address.split(".").slice(0, 2).join(".");
		const list = blocks.get(block) ?? [];
		list.push(address);
		blocks.set(block, list);
	}
	const sampled = new Map<string, string[]>();
	for (const [block, addresses] of blocks) {
		const count = Math.min(samples, addresses.length);
		const step = addresses.length / count;
		sampled.set(
			block,
			Array.from({ length: count }, (_, i) => addresses[Math.floor(i * step)] as string),
		);
	}
	return sampled;
}

/** The ASNs announcing Apple's egress prefixes, by how many samples each announced. */
async function appleAsns(
	samples: number,
): Promise<{ asns: Map<number, number>; blocks: number; asked: number }> {
	const csv = await fetchText(SOURCES.apple.url);
	const blocks = sampleBlocks(csv, samples);
	const asns = new Map<number, number>();
	let asked = 0;
	for (const [block, addresses] of blocks) {
		for (const address of addresses) {
			const url = `${SOURCES.ripestat.url}?resource=${encodeURIComponent(address)}&sourceapp=plovent-relay-asns`;
			const body = JSON.parse(await fetchText(url)) as { data?: { asns?: string[] } };
			asked++;
			for (const asn of body.data?.asns ?? []) {
				asns.set(Number(asn), (asns.get(Number(asn)) ?? 0) + 1);
			}
			await sleep(RIPESTAT_GAP_MS);
		}
		console.log(`Apple block ${block}: ${addresses.length} sampled`);
	}
	return { asns, blocks: blocks.size, asked };
}

interface AsMetadata {
	asn: number;
	metadata?: { handle?: string; description?: string; category?: string | null };
}

/** The largest share of a country's users APNIC estimates each ASN holds, and where. */
export function carrierShares(json: string): Map<number, { share: number; country: string }> {
	const body = JSON.parse(json) as {
		Data?: { AS: number; CC: string; "Percent of CC Pop": number }[];
	};
	const shares = new Map<number, { share: number; country: string }>();
	for (const row of body.Data ?? []) {
		const kept = shares.get(row.AS);
		if (!kept || row["Percent of CC Pop"] > kept.share) {
			shares.set(row.AS, { share: row["Percent of CC Pop"], country: row.CC });
		}
	}
	return shares;
}

/** What the sources give, with what was dropped and why. */
export interface Generated {
	networks: RelayEntry[];
	dropped: { asn: number; holder: string; why: string; sources: SourceId[] }[];
}

/**
 * The list from what the sources gave: the hand-kept networks, then every
 * candidate not dropped as a home's or a phone's, by ASN.
 */
export function generate(input: {
	apple: ReadonlyMap<number, number>;
	datacenter: ReadonlyMap<number, string>;
	vpn: ReadonlyMap<number, string>;
	badAsn: ReadonlyMap<number, string>;
	metadata: ReadonlyMap<number, AsMetadata>;
	shares: ReadonlyMap<number, { share: number; country: string }>;
}): Generated {
	const candidates = new Map<number, { kind: RelayKind; sources: SourceId[]; named: string }>();
	const add = (asn: number, kind: RelayKind, source: SourceId, named = "") => {
		const kept = candidates.get(asn);
		if (kept) {
			if (!kept.sources.includes(source)) kept.sources.push(source);
			return;
		}
		candidates.set(asn, { kind, sources: [source], named });
	};
	for (const asn of input.apple.keys()) add(asn, "private-relay", "apple");
	for (const [asn, named] of input.vpn) add(asn, "vpn", "x4bnet-vpn", named);
	for (const [asn, named] of input.datacenter) add(asn, "hosting", "x4bnet-datacenter", named);
	for (const [asn, named] of input.badAsn) add(asn, "hosting", "bad-asn-list", named);

	const holderOf = (asn: number, named: string) => {
		const metadata = input.metadata.get(asn)?.metadata;
		return metadata?.description?.trim() || metadata?.handle?.trim() || named || `AS${asn}`;
	};
	const networks: RelayEntry[] = [];
	const dropped: Generated["dropped"] = [];
	for (const [asn, override] of RELAY_ALWAYS) {
		const found = candidates.get(asn);
		networks.push({
			asn,
			holder: override.holder,
			kind: override.kind,
			sources: ["plovent", ...(found?.sources ?? [])],
		});
	}
	for (const [asn, candidate] of candidates) {
		if (RELAY_ALWAYS.has(asn)) continue;
		const holder = holderOf(asn, candidate.named);
		const never = RELAY_NEVER.get(asn);
		const category = input.metadata.get(asn)?.metadata?.category;
		const share = input.shares.get(asn);
		const access = ACCESS_NAME.exec(holder)?.[0];
		const why = never
			? `kept out by hand: ${never}`
			: category === "isp" || category === "education_research"
				? `${category === "isp" ? "an ISP" : "a school's or a university's"} by ipverse's category`
				: share && share.share >= CARRIER_SHARE
					? `${share.share}% of ${share.country}'s users by APNIC's estimate`
					: access
						? `named for access, a carrier, a school or a bank ("${access}")`
						: null;
		if (why) {
			dropped.push({ asn, holder, why, sources: candidate.sources });
			continue;
		}
		networks.push({ asn, holder, kind: candidate.kind, sources: candidate.sources });
	}
	networks.sort((a, b) => a.asn - b.asn);
	for (const network of networks) network.sources.sort();
	dropped.sort((a, b) => a.asn - b.asn);
	return { networks, dropped };
}

/** The list as written: one network a line, so that a change is a line of the diff. */
export function serialise(list: RelayList): string {
	const head = JSON.stringify(
		{ about: list.about, generated: list.generated, sources: list.sources },
		null,
		2,
	).replace(/\n}$/, "");
	const lines = list.networks.map((network) => `    ${JSON.stringify(network)}`);
	return `${head},\n  "networks": [\n${lines.join(",\n")}\n  ]\n}\n`;
}

/** The list as committed; null before the first. */
export function readList(): RelayList | null {
	try {
		return JSON.parse(readFileSync(LIST, "utf8")) as RelayList;
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code === "ENOENT") return null;
		throw error;
	}
}

const ABOUT =
	"The cookieless hash's relay networks, whose addresses are hashed as their block. Generated by " +
	"scripts/relay-asns.ts from the sources below, over relay-overrides.ts; do not edit by hand. " +
	"A change to the networks is a new hash scheme (schemes.json).";

async function main(): Promise<void> {
	// Node gives each address of a host 250 ms to connect before trying the
	// next, and fails when all run out: too short for a host an ocean away.
	setDefaultAutoSelectFamilyAttemptTimeout(5_000);
	const args = process.argv.slice(2);
	const write = args.includes("--write");
	const samplesAt = args.indexOf("--samples");
	const samples = samplesAt >= 0 ? Number(args[samplesAt + 1]) : 4;
	if (!Number.isInteger(samples) || samples < 1) {
		console.error("--samples takes a whole number of prefixes a block");
		process.exit(2);
	}

	const [apple, datacenter, vpn, badAsn, metadataJson, apnic] = await Promise.all([
		appleAsns(samples),
		fetchText(SOURCES["x4bnet-datacenter"].url).then(asnsOfList),
		fetchText(SOURCES["x4bnet-vpn"].url).then(asnsOfList),
		fetchText(SOURCES["bad-asn-list"].url).then(asnsOfCsv),
		fetchText(SOURCES.ipverse.url),
		fetchText(SOURCES.apnic.url),
	]);
	const metadata = new Map(
		(JSON.parse(metadataJson) as AsMetadata[]).map((entry) => [entry.asn, entry]),
	);
	const shares = carrierShares(apnic);
	if (apple.asns.size === 0) {
		console.error("Apple's blocks named no ASN: nothing written.");
		process.exit(2);
	}
	if (datacenter.size === 0 || badAsn.size === 0 || metadata.size === 0 || shares.size === 0) {
		console.error("A source came back empty: nothing written.");
		process.exit(2);
	}
	console.log(
		`Apple: ${apple.blocks} blocks, ${apple.asked} prefixes asked, announced by ` +
			[...apple.asns].map(([asn, count]) => `AS${asn} (${count})`).join(", "),
	);
	const { networks, dropped } = generate({
		apple: apple.asns,
		datacenter,
		vpn,
		badAsn,
		metadata,
		shares,
	});
	for (const drop of dropped) {
		console.log(`left out AS${drop.asn} ${drop.holder} (${drop.sources.join(", ")}): ${drop.why}`);
	}
	for (const [asn] of apple.asns) {
		if (dropped.some((drop) => drop.asn === asn)) {
			console.warn(
				`Apple's egress is announced by AS${asn}, left out as a home's or a phone's network: ` +
					"add it to RELAY_ALWAYS if it carries Private Relay alone",
			);
		}
	}

	const kept = readList();
	const before = new Map((kept?.networks ?? []).map((network) => [network.asn, network]));
	const after = new Map(networks.map((network) => [network.asn, network]));
	const added = networks.filter((network) => !before.has(network.asn));
	const removed = [...before.values()].filter((network) => !after.has(network.asn));
	const rekinded = networks.filter((network) => {
		const was = before.get(network.asn);
		return was && was.kind !== network.kind;
	});
	for (const network of added) {
		console.log(
			`+ AS${network.asn} ${network.holder}, ${network.kind} (${network.sources.join(", ")})`,
		);
	}
	for (const network of removed) console.log(`- AS${network.asn} ${network.holder}`);
	for (const network of rekinded) {
		console.log(
			`~ AS${network.asn} ${network.holder}: ${before.get(network.asn)?.kind} → ${network.kind}`,
		);
	}
	console.log(`${networks.length} networks; ${dropped.length} left out.`);

	if (added.length === 0 && removed.length === 0 && rekinded.length === 0) {
		console.log("Unchanged.");
		return;
	}
	if (!write) process.exit(1);
	if (kept && removed.length * 4 >= kept.networks.length && !args.includes("--allow-shrink")) {
		console.error(
			`The list would lose ${removed.length} of ${kept.networks.length} networks: nothing written.`,
		);
		process.exit(2);
	}
	const list: RelayList = {
		about: ABOUT,
		generated: new Date().toISOString().slice(0, 10),
		sources: Object.fromEntries(Object.entries(SOURCES).map(([id, source]) => [id, { ...source }])),
		networks,
	};
	writeFileSync(LIST, serialise(list));
	console.log(`Wrote ${LIST}.`);
	if (added.length > 0 || removed.length > 0) {
		const scheme = await addScheme(networks.map((network) => network.asn));
		console.log(
			scheme === null ? "The newest scheme reads by this list already." : `Added scheme ${scheme}.`,
		);
	}
}

if (process.argv[1] === fileURLToPath(import.meta.url)) await main();
