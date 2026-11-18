/**
 * Each platform's normaliser against the examples its own formatting page
 * gives (read 2026-11-18), hashes included where the page prints them, and
 * the rules where they differ: never one shared hash.
 */

import { describe, expect, it } from "vitest";
import { google, meta, microsoft, openai, sha256Hex } from "./normalize.ts";

const hash = async (value: string | null) => (value === null ? null : sha256Hex(value));

describe("Meta's customer information parameters", () => {
	it("hashes Meta's own examples to Meta's own hashes", async () => {
		expect(meta.email(" John_Smith@gmail.com ")).toBe("john_smith@gmail.com");
		expect(await hash(meta.email("John_Smith@gmail.com"))).toBe(
			"62a14e44f765419d10fea99367361a727c12365e2520f32218d505ed9aa0f62f",
		);
		expect(meta.phone("(650)555-1212", "1")).toBe("16505551212");
		expect(await hash(meta.phone("(650)555-1212", "1"))).toBe(
			"e323ec626319ca94ee8bff2e4c87cf613be6ea19919ed1364124e16807ab3176",
		);
		expect(await hash(meta.name("Mary"))).toBe(
			"6915771be1c5aa0c886870b6951b03d7eafc121fea0e80a5ea83beb7c449f4ec",
		);
		expect(await hash(meta.name("정"))).toBe(
			"8fa8cd9c440be61d0151429310034083132b35975c4bea67fdd74158eb51db14",
		);
		expect(await hash(meta.name("Valéry"))).toBe(
			"08e1996b5dd49e62a4b4c010d44e4345592a863bb9f8e3976219bac29417149c",
		);
		expect(await hash(meta.country("US"))).toBe(
			"79adb2a2fce5c6ba215fe5f27f532d4e7edbac4b6a5e09e1ef3a08084a904621",
		);
	});

	it("writes cities, states, zips and countries as Meta's examples do", () => {
		expect(meta.city("New York")).toBe("newyork");
		expect(meta.state("AZ")).toBe("az");
		expect(meta.zip("94035-1234", "us")).toBe("94035");
		expect(meta.zip("M1 1AE", "gb")).toBe("m11ae");
		expect(meta.country("United States")).toBeNull();
	});

	it("keeps a phone's own country, and drops one whose country is not known", () => {
		expect(meta.phone("+44 20 7946 0958")).toBe("442079460958");
		expect(meta.phone("0044 20 7946 0958")).toBe("442079460958");
		expect(meta.phone("020 7946 0958", "44")).toBe("442079460958");
		expect(meta.phone("(650)555-1212")).toBeNull();
		expect(meta.phone("+1 23")).toBeNull();
	});
});

describe("Google's Data Manager formatting", () => {
	it("removes dots and `+…` only at gmail.com and googlemail.com", () => {
		expect(google.email("cloudy.sanfrancisco+shopping@gmail.com")).toBe(
			"cloudysanfrancisco@gmail.com",
		);
		expect(google.email(" Cloudy.SF+x@GoogleMail.com")).toBe("cloudysf@googlemail.com");
		expect(google.email("user.name+NYC@Example.com")).toBe("user.name+nyc@example.com");
	});

	it("writes phones in E.164 with the `+`", () => {
		expect(google.phone("(800)555-0100", "1")).toBe("+18005550100");
		expect(google.phone(" +1 800 555 0100 ")).toBe("+18005550100");
	});

	it("drops a name's title and suffix, and keeps the region and postal code unhashed", () => {
		expect(google.name(" Mrs. Jane ")).toBe("jane");
		expect(google.name("Smith Jr.")).toBe("smith");
		expect(google.region(" us ")).toBe("US");
		expect(google.postal(" 94045 ")).toBe("94045");
	});
});

describe("OpenAI's Conversions API normalisation", () => {
	it("writes OpenAI's examples as OpenAI does", () => {
		expect(openai.phone("+1 (415) 555-2671")).toBe("14155552671");
		expect(openai.name("Mary Jane")).toBe("maryjane");
		expect(openai.name("O'Connor")).toBe("oconnor");
		expect(openai.name("José")).toBe("josé");
		expect(openai.email(" First.Last+x@Gmail.com ")).toBe("first.last+x@gmail.com");
	});
});

describe("Microsoft's UET Conversions API normalisation", () => {
	it("hashes Microsoft's example email and phone to Microsoft's hashes", async () => {
		expect(await hash(microsoft.email("john@contoso.com"))).toBe(
			"ec81f3ac7b2b19675bab9d54cf416f9f18cff87c97da5cca82c0f0891bc40602",
		);
		expect(await hash(microsoft.phone("+14255551234"))).toBe(
			"c59475d96e9f01d7d18d06cfad84dd02333207f02c0c2c5663ef2782cda0390e",
		);
	});

	it("removes dots and the alias at every domain, then lower-cases", () => {
		expect(microsoft.email(" J.o.h.n+ads@Contoso.com ")).toBe("john@contoso.com");
		expect(microsoft.clickId("DD4AFCCC-B1C9-4A4C-AD95-44DD7E5006AB")).toBe(
			"dd4afcccb1c94a4cad9544dd7e5006ab",
		);
		expect(microsoft.clickId("not-a-click")).toBeNull();
	});
});

describe("never one shared hash", () => {
	it("hashes an address by each platform's rule: Gmail's dots are Google's and Microsoft's to drop, another domain's Microsoft's alone", async () => {
		const gmail = "Ada.Lovelace+news@gmail.com";
		expect(await hash(meta.email(gmail))).not.toBe(await hash(google.email(gmail)));
		expect(google.email(gmail)).toBe(microsoft.email(gmail));
		expect(meta.email(gmail)).toBe(openai.email(gmail));
		const other = "Ada.Lovelace+news@example.com";
		expect(meta.email(other)).toBe(google.email(other));
		expect(await hash(google.email(other))).not.toBe(await hash(microsoft.email(other)));
	});

	it("writes the same phone with and without its `+`", () => {
		expect(meta.phone("+1 650 555 1212")).toBe("16505551212");
		expect(google.phone("+1 650 555 1212")).toBe("+16505551212");
		expect(microsoft.phone("+1 650 555 1212")).toBe("+16505551212");
	});
});
