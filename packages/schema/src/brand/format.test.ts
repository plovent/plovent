/** `checkBrand`, `brandHash` and `prepareBrand`: the pack's format, strictly read, and its version. */

import { createHash } from "node:crypto";
import { describe, expect, it } from "vitest";
import { ACME_PACK } from "./brand.fixture.ts";
import {
	allowedHostOf,
	BRAND_BYTES,
	brandHash,
	canonicalJson,
	checkBrand,
	prepareBrand,
} from "./format.ts";

const clone = <T>(value: T): T => structuredClone(value);
const problemsOf = (value: unknown) =>
	checkBrand(value).problems.map((p) => `${p.path}: ${p.message}`);

describe("checkBrand", () => {
	it("takes the skill's pack whole, and warns only of what it lacks", () => {
		const checked = checkBrand(ACME_PACK);
		expect(checked.problems).toEqual([]);
		expect(checked.pack).toBe(ACME_PACK);
		expect(checked.warnings.map((w) => `${w.path}: ${w.message}`)).toEqual([
			"/voice/samples/cta: 3 samples: 5 to 10 real ones show a voice best",
		]);
		expect(checked.tokens.get("color.accent")?.value).toEqual(
			checked.tokens.get("color.brand")?.value,
		);
	});

	it("warns of a pack with no voice, no assets and no colours, and still takes it", () => {
		const checked = checkBrand({ format: 1, name: "Bare", tokens: {} });
		expect(checked.problems).toEqual([]);
		expect(checked.warnings.map((w) => w.path)).toEqual(["/tokens", "/voice", "/assets"]);
	});

	it("refuses a name it does not know, at every level, so a typo is caught", () => {
		const pack = clone(ACME_PACK) as unknown as Record<string, Record<string, unknown>>;
		pack.colours = {};
		(pack.voice as Record<string, unknown>).banend = ["x"];
		(pack.links as Record<string, unknown>).deny = [];
		expect(problemsOf(pack)).toEqual([
			"/colours: `colours` is not part of a brand pack",
			"/voice/banend: `banend` is not part of /voice",
			"/links/deny: `deny` is not part of /links",
		]);
	});

	it("refuses a wrong format, a bad slot key, a duplicate, a host that is none, and a path above the repository", () => {
		const pack = clone(ACME_PACK);
		Object.assign(pack, { format: 2 });
		pack.components = ["hero", "hero", "bad key"];
		pack.links = { allow: ["acme.com", "ftp://x.com", "not a host"] };
		pack.assets = {
			logo: { kind: "logo", src: "../secrets/logo.svg" },
			mark: { kind: "icon", src: "http://cdn.acme.com/mark.svg" },
			root: { kind: "image", src: "/etc/passwd" },
		};
		expect(problemsOf(pack)).toEqual([
			"/format: is 1, the only format there is",
			"/components/1: `hero` is listed twice",
			"/components/2: `bad key` is not a slot key",
			"/links/allow/1: `ftp://x.com` is not a host, `*.` and a domain, or an http(s) origin",
			"/links/allow/2: `not a host` is not a host, `*.` and a domain, or an http(s) origin",
			"/assets/logo/src: is a path relative to the repository's root, never above it",
			"/assets/mark/src: is a path in the repository or an `https:` URL",
			"/assets/root/src: is a path relative to the repository's root, never above it",
		]);
	});

	it("refuses a token DTCG refuses, at its pointer in the pack", () => {
		const pack = clone(ACME_PACK);
		(pack.tokens.color as Record<string, unknown>).bad = { $value: "#ff0000" };
		expect(problemsOf(pack)).toEqual([
			"/tokens/color/bad/$value: `color.bad`: a color is an object: `colorSpace`, `components`, and `alpha` and `hex` where wanted",
		]);
	});

	it("refuses limits passed: a sample too long, too many, a grade out of range, a pack too big", () => {
		const pack = clone(ACME_PACK);
		pack.voice = {
			...pack.voice,
			reading_level: { max_grade: 0 },
			samples: { cta: Array.from({ length: 21 }, () => "Go") },
		};
		expect(problemsOf(pack)).toEqual([
			"/voice/samples/cta: holds 20 at most, not 21",
			"/voice/reading_level/max_grade: is a US school grade from 1 to 20",
		]);
		const huge = { ...clone(ACME_PACK), $extensions: { pad: "x".repeat(BRAND_BYTES) } };
		expect(problemsOf(huge)[0]).toMatch(/past 262144/u);
		expect(problemsOf("nope")).toEqual([": a brand pack is a JSON object"]);
	});
});

describe("brandHash", () => {
	it("is SHA-256 of the canonical JSON: keys sorted, whatever order the file has them in", async () => {
		const hash = await brandHash(ACME_PACK);
		expect(hash).toBe(createHash("sha256").update(canonicalJson(ACME_PACK)).digest("hex"));
		const reordered = Object.fromEntries(Object.entries(clone(ACME_PACK)).reverse());
		expect(await brandHash(reordered)).toBe(hash);
		expect(canonicalJson({ b: 1, a: [{ d: undefined, c: 2 }] })).toBe('{"a":[{"c":2}],"b":1}');
	});

	it("changes with any of its content", async () => {
		const changed = clone(ACME_PACK);
		changed.voice?.banned?.push("game-changing");
		expect(await brandHash(changed)).not.toBe(await brandHash(ACME_PACK));
	});
});

describe("prepareBrand and the allow-list", () => {
	it("reads hosts from hosts, wildcards and origins, and token enums without the deprecated", () => {
		const prepared = prepareBrand(ACME_PACK);
		expect(prepared?.hosts).toEqual(["acme.com", "*.acme.dev", "partner.example"]);
		expect(prepared?.enums.color).toEqual(["color.accent", "color.brand", "color.ink"]);
		expect(prepared?.enums.dimension).toEqual(["radius.lg", "spacing.$root"]);
		expect(prepareBrand({ format: 1 })).toBeNull();
		expect(allowedHostOf("HTTPS://Shop.Acme.com:443/path")).toBe("shop.acme.com");
		expect(allowedHostOf("javascript:alert(1)")).toBeNull();
	});
});
