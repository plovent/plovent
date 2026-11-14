/**
 * Every cookieless hash scheme reads as it was recorded reading
 * (`scheme-guard.ts`): a salt is kept with its scheme, and a scheme that
 * read differently would split every visitor of a day whose salt was made
 * under it. Fails with what changed and what to do instead.
 */

import { describe, expect, it } from "vitest";
import fixture from "./fixtures/scheme-readings.json" with { type: "json" };
import { CURRENT_SCHEME, KNOWN_SCHEMES, POSTHOG_SCHEME } from "./identity.ts";
import {
	check,
	corpusCases,
	GUARD_ADVICE,
	readingOf,
	record,
	recordedReadings,
	type SchemeFixture,
} from "./scheme-guard.ts";

const RECORDED = fixture as unknown as SchemeFixture;

describe("each scheme's reading", () => {
	it("is what was recorded for it, the current scheme's among them", async () => {
		const found = await check(RECORDED);
		expect(found, `${found.join("\n")}\n\n${GUARD_ADVICE}`).toEqual([]);
	});

	it("is recorded for every scheme this code reads, PostHog's and the current one", () => {
		expect(KNOWN_SCHEMES).toContain(POSTHOG_SCHEME);
		expect(KNOWN_SCHEMES).toContain(CURRENT_SCHEME);
		for (const scheme of KNOWN_SCHEMES) {
			expect(RECORDED.schemes[String(scheme)], `scheme ${scheme}`).toBeDefined();
		}
	});

	it("is recorded for every case of the corpus", () => {
		const recorded = Object.values(RECORDED.cases).map((guardCase) => JSON.stringify(guardCase));
		for (const [name, guardCase] of Object.entries(corpusCases())) {
			expect(recorded, `${name}: run \`pnpm hash-schemes --record\``).toContain(
				JSON.stringify(guardCase),
			);
		}
	});

	it("under PostHog's, is every case exactly as the request carries it", () => {
		const readings = recordedReadings(RECORDED, String(POSTHOG_SCHEME));
		for (const [name, guardCase] of Object.entries(RECORDED.cases)) {
			expect(readings[name], name).toBe(
				"userAgent" in guardCase ? guardCase.userAgent : guardCase.ip,
			);
		}
	});
});

describe("the guard", () => {
	const scheme = String(CURRENT_SCHEME);
	const [name, guardCase] = Object.entries(RECORDED.cases)[0] as [
		string,
		SchemeFixture["cases"][string],
	];
	const CURRENT = RECORDED.schemes[scheme] as SchemeFixture["schemes"][string];

	it("fails on a reading that changed, and says to make a new scheme", async () => {
		const readings = { ...recordedReadings(RECORDED, scheme), [name]: "something else" };
		const changed: SchemeFixture = {
			...RECORDED,
			schemes: { ...RECORDED.schemes, [scheme]: { ...CURRENT, readings } },
		};
		const found = await check(changed);
		expect(found.join("\n")).toContain(`scheme ${scheme} reads "${name}"`);
		expect(GUARD_ADVICE).toContain("new scheme number");
		expect(GUARD_ADVICE).toContain("Keep the old reading");
	});

	it("fails on other relay ASNs", async () => {
		const changed: SchemeFixture = {
			...RECORDED,
			schemes: {
				...RECORDED.schemes,
				[scheme]: {
					...CURRENT,
					readings: recordedReadings(RECORDED, scheme),
					relayAsns: { count: 1, sha256: "0" },
				},
			},
		};
		expect((await check(changed)).join("\n")).toContain("reads by other relay ASNs");
	});

	it("fails where what keys a scheme's hash changed, the day's salt or the project's", async () => {
		const { salt: _salt, ...dayKeyed } = CURRENT;
		expect(CURRENT.salt).toBe("project");
		const changed: SchemeFixture = {
			...RECORDED,
			schemes: { ...RECORDED.schemes, [scheme]: dayKeyed },
		};
		expect((await check(changed)).join("\n")).toContain(
			`scheme ${scheme} keys its hash with the project's salt, recorded the day's`,
		);
		const before = RECORDED.schemes["3"] as SchemeFixture["schemes"][string];
		const projectKeyed: SchemeFixture = {
			...RECORDED,
			schemes: { ...RECORDED.schemes, "3": { ...before, salt: "project" } },
		};
		expect((await check(projectKeyed)).join("\n")).toContain(
			"scheme 3 keys its hash with the day's salt, recorded the project's",
		);
		expect((await record(projectKeyed)).refused.join("\n")).toContain("scheme 3 keys its hash");
	});

	it("fails when the current scheme is not recorded", async () => {
		const { [scheme]: _current, ...others } = RECORDED.schemes;
		const missing = { ...RECORDED, schemes: others };
		expect((await check(missing)).join("\n")).toContain(
			`the current scheme, ${scheme}, has no readings recorded`,
		);
	});

	it("refuses to record over a reading that changed, and writes it nowhere", async () => {
		const readings = { ...recordedReadings(RECORDED, scheme), [name]: "something else" };
		const changed: SchemeFixture = {
			...RECORDED,
			schemes: { ...RECORDED.schemes, [scheme]: { ...CURRENT, readings } },
		};
		const { refused } = await record(changed);
		expect(refused.join("\n")).toContain(`scheme ${scheme} reads "${name}"`);
	});

	it("records a scheme not yet recorded, and leaves the recorded ones as they were", async () => {
		const { [scheme]: _current, ...others } = RECORDED.schemes;
		const { fixture: recorded, refused, added } = await record({ ...RECORDED, schemes: others });
		expect(refused).toEqual([]);
		expect(added).toContain(`scheme ${scheme}`);
		expect(recordedReadings(recorded, scheme)[name]).toBe(readingOf(CURRENT_SCHEME, guardCase));
		for (const kept of Object.keys(others)) {
			expect(recordedReadings(recorded, kept)).toEqual(recordedReadings(RECORDED, kept));
		}
	});

	it("records nothing new against a fixture that is up to date", async () => {
		const { refused, added } = await record(RECORDED);
		expect(refused).toEqual([]);
		expect(added).toEqual([]);
	});

	it("will not retire a scheme still read", async () => {
		const { refused } = await record(RECORDED, { retire: [CURRENT_SCHEME] });
		expect(refused).toEqual([`scheme ${scheme} is the current one`]);
	});
});
