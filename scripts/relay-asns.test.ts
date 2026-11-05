/**
 * The relay list's generator (`relay-asns.ts`), offline: how it reads each
 * source, samples Apple's blocks, leaves out homes' and phones' networks,
 * keeps the hand-kept ones, and writes the list.
 */

import { describe, expect, it } from "vitest";
import { RELAY_ALWAYS } from "../packages/cookieless/src/relay-overrides.ts";
import {
	asnsOfCsv,
	asnsOfList,
	carrierShares,
	generate,
	type RelayList,
	sampleBlocks,
	serialise,
	SOURCES,
} from "./relay-asns.ts";

describe("the generator's sources", () => {
	it("reads X4BNet's ASN lists, comments and all, and skips their exclusions", () => {
		const asns = asnsOfList(
			"AS45090 # Tencent cloud computing\nAS3223 # VOXILITY, RO\n-AS12345 # excluded\n# a comment\n\nAS9009\n",
		);
		expect([...asns]).toEqual([
			[45090, "Tencent cloud computing"],
			[3223, "VOXILITY, RO"],
			[9009, ""],
		]);
	});

	it("reads bad-asn-list's CSV past its header", () => {
		const asns = asnsOfCsv(
			'ASN,Entity\n1442,"Surehosting Internet Solutions, Inc."\n3223,"Voxility, Ro"\n',
		);
		expect([...asns]).toEqual([
			[1442, "Surehosting Internet Solutions, Inc."],
			[3223, "Voxility, Ro"],
		]);
	});

	it("groups Apple's prefixes into IPv4 /16 and IPv6 /32 blocks and samples each evenly", () => {
		const csv = [
			"172.224.226.0/27,GB,GB-EN,London,",
			"172.224.226.32/31,GB,GB-SC,Aberdeen,",
			"172.224.227.0/27,GB,GB-EN,London,",
			"172.224.228.0/27,GB,GB-EN,London,",
			"104.28.0.0/26,US,US-CA,Los Angeles,",
			"2a02:26f7:b380::/48,DE,DE-BE,Berlin,",
			"2a02:26f7:b381::/48,DE,DE-BE,Berlin,",
			"",
		].join("\n");
		const blocks = sampleBlocks(csv, 2);
		expect([...blocks]).toEqual([
			["172.224", ["172.224.226.0", "172.224.227.0"]],
			["104.28", ["104.28.0.0"]],
			["2a02:26f7", ["2a02:26f7:b380::", "2a02:26f7:b381::"]],
		]);
	});

	it("reads APNIC's estimates as each network's largest share of a country", () => {
		const shares = carrierShares(
			JSON.stringify({
				Data: [
					{ AS: 13335, CC: "IR", "Percent of CC Pop": 17.32 },
					{ AS: 13335, CC: "CN", "Percent of CC Pop": 0.54 },
					{ AS: 24940, CC: "DE", "Percent of CC Pop": 0.55 },
				],
			}),
		);
		expect(shares.get(13335)).toEqual({ share: 17.32, country: "IR" });
		expect(shares.get(24940)).toEqual({ share: 0.55, country: "DE" });
	});
});

describe("the generated list", () => {
	const metadata = (asn: number, description: string, category: string | null) =>
		[asn, { asn, metadata: { description, category } }] as const;
	const generated = generate({
		apple: new Map([
			[36183, 13],
			[64600, 2],
		]),
		datacenter: new Map([
			[64601, "Example Hosting"],
			[64602, "An ISP someone listed"],
			[64603, "A carrier"],
			[64604, ""],
			[29465, "MTN Nigeria"],
		]),
		vpn: new Map([[64605, "Example VPN"]]),
		badAsn: new Map([
			[64601, "Example Hosting Inc"],
			[64606, "Example University"],
		]),
		metadata: new Map([
			metadata(64600, "Example Relay Egress", "hosting"),
			metadata(64601, "Example Hosting GmbH", "hosting"),
			metadata(64602, "Example Net", "isp"),
			metadata(64603, "Example Mobile Networks", "hosting"),
			metadata(64605, "Example VPN Ltd", "hosting"),
			metadata(64606, "Example State University", "hosting"),
		]),
		shares: new Map([
			[64603, { share: 0.4, country: "NG" }],
			[64601, { share: 0.3, country: "DE" }],
			[64600, { share: 2.5, country: "US" }],
		]),
	});
	const byAsn = new Map(generated.networks.map((network) => [network.asn, network]));
	const dropped = new Map(generated.dropped.map((drop) => [drop.asn, drop.why]));

	it("keeps every hand-kept network as kept, with the sources that name it too", () => {
		for (const [asn, override] of RELAY_ALWAYS) {
			expect(byAsn.get(asn)).toMatchObject(override);
		}
		expect(byAsn.get(36183)?.sources).toEqual(["apple", "plovent"]);
	});

	it("holds hosting and VPN networks by their registry names and the lists that name them", () => {
		expect(byAsn.get(64601)).toEqual({
			asn: 64601,
			holder: "Example Hosting GmbH",
			kind: "hosting",
			sources: ["bad-asn-list", "x4bnet-datacenter"],
		});
		expect(byAsn.get(64605)?.kind).toBe("vpn");
		// No registry name: the list's, else the ASN.
		expect(byAsn.get(64604)?.holder).toBe("AS64604");
	});

	it("leaves out a home's or a phone's network, whichever source names it, and says why", () => {
		expect(dropped.get(64602)).toBe("an ISP by ipverse's category");
		expect(dropped.get(64603)).toContain("named for access");
		expect(dropped.get(64606)).toContain("named for access");
		expect(dropped.get(29465)).toContain("kept out by hand");
		// Apple's egress too: an ASN holding a country's users is no relay's alone.
		expect(dropped.get(64600)).toBe("2.5% of US's users by APNIC's estimate");
		for (const asn of [64600, 64602, 64603, 64606, 29465]) expect(byAsn.has(asn)).toBe(false);
	});

	it("is ascending by ASN, and written a network a line, read back as it was", () => {
		const asns = generated.networks.map((network) => network.asn);
		expect(asns).toEqual([...asns].sort((a, b) => a - b));
		const list: RelayList = {
			about: "about",
			generated: "2026-11-05",
			sources: { ...SOURCES },
			networks: generated.networks,
		};
		const written = serialise(list);
		expect(JSON.parse(written)).toEqual(list);
		expect(written).toContain(
			'\n    {"asn":64601,"holder":"Example Hosting GmbH","kind":"hosting","sources":["bad-asn-list","x4bnet-datacenter"]},\n',
		);
	});
});
