/**
 * A cookieless visitor's first page at the site's edge: from its project's
 * salts of the days its Worker is given, the id worked out is `/flags`' own
 * for the same visitor and day, and so ingest's; only the days it is
 * somewhere now are given, each the project's salt and never the day's; and
 * what is no salt is read as none.
 */

import { COOKIELESS_SENTINEL } from "@plovent/wire-posthog";
import { describe, expect, it } from "vitest";
import { edgeCookielessId, projectSaltsFor, readEdgeCookieless } from "./edge.ts";
import { cookielessDistinctId } from "./flags.ts";
import { POSTHOG_SCHEME } from "./identity.ts";
import { projectSaltFor } from "./project-salt.ts";
import { MemoryCookielessStore } from "./memory.ts";

const NOW = Date.parse("2026-11-14T09:00:00Z");

const fromBase64url = (text: string) =>
	Uint8Array.from(atob(text.replace(/-/gu, "+").replace(/_/gu, "/")), (char) => char.charCodeAt(0));
const UA =
	"Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/141.0.0.0 Safari/537.36";

/** What a site's Worker is given, read back as it reads it. */
const given = async (store: MemoryCookielessStore, mode: 1 | 2 = 2, now = NOW) =>
	readEdgeCookieless(
		JSON.parse(
			JSON.stringify({
				mode,
				salts: await projectSaltsFor(store, "site", now),
				strict: ["DE"],
			}),
		),
	);

describe("a cookieless visitor's id at the site's edge", () => {
	it("is /flags' id for the same visitor and day, in either mode; none for a day salted before", async () => {
		const store = new MemoryCookielessStore();
		let compared = 0;
		for (const mode of [1, 2] as const) {
			for (const [ip, timezone] of [
				["203.0.113.7", "Europe/Paris"],
				["2001:db8::1", "Pacific/Kiritimati"],
				["198.51.100.23", "Pacific/Pago_Pago"],
				["192.0.2.9", undefined],
			] as const) {
				const edge = (await given(store, mode)) as NonNullable<Awaited<ReturnType<typeof given>>>;
				const network = { asn: 13335, asOrganization: "Cloudflare" };
				const id = await edgeCookielessId(edge, {
					project: "site",
					timezone: "UTC",
					ip,
					network,
					origin: "https://www.example.com",
					userAgent: UA,
					visitorTimezone: timezone,
					now: NOW,
				});
				const flags = await cookielessDistinctId(
					{
						distinctId: COOKIELESS_SENTINEL,
						project: "site",
						mode,
						timezone: "UTC",
						ip,
						network,
						origin: "https://shop.example.com",
						userAgent: UA,
						eventTimeZone: timezone,
						sentAt: null,
						now: NOW,
					},
					store,
				);
				expect(id).toMatch(/^cookieless_/u);
				expect(flags).toEqual({ distinctId: id });
				compared++;
			}
		}
		// A day salted before, its salt every project's: nothing of it is given, and the edge
		// decides nothing, as `/flags` alone can hash it.
		const old = new MemoryCookielessStore();
		old.salts.set("2026-11-14", { salt: new Uint8Array(16).fill(7), scheme: POSTHOG_SCHEME });
		const edge = await given(old);
		expect(edge?.salts).not.toHaveProperty("2026-11-14");
		const input = {
			project: "site",
			timezone: "UTC",
			ip: "203.0.113.7",
			network: null,
			origin: "https://www.example.com",
			userAgent: UA,
			now: NOW,
		};
		expect(await edgeCookielessId(edge as NonNullable<typeof edge>, input)).toBeNull();
		expect(
			await cookielessDistinctId(
				{ ...input, distinctId: COOKIELESS_SENTINEL, mode: 2, sentAt: null },
				old,
			),
		).toMatchObject({ distinctId: expect.stringMatching(/^cookieless_/u) });
		expect(compared).toBe(8);
	});

	it("is given only the days it is somewhere now, never one past", async () => {
		const store = new MemoryCookielessStore();
		// 09:00 UTC: 21:00 on the 13th at UTC−12, 23:00 on the 14th at UTC+14.
		expect(Object.keys(await projectSaltsFor(store, "site", NOW)).sort()).toEqual([
			"2026-11-13",
			"2026-11-14",
		]);
		// 23:00 UTC: the 14th at UTC−12, the 15th at UTC+14.
		const late = Date.parse("2026-11-14T23:00:00Z");
		expect(Object.keys(await projectSaltsFor(store, "site", late)).sort()).toEqual([
			"2026-11-14",
			"2026-11-15",
		]);
		// 11:30 UTC: the 13th at UTC−12 and the 15th at UTC+14, three days; never the 12th, whose
		// salt ingest still uses for late events.
		expect(
			Object.keys(await projectSaltsFor(store, "site", Date.parse("2026-11-14T11:30:00Z"))).sort(),
		).toEqual(["2026-11-13", "2026-11-14", "2026-11-15"]);
		expect(store.salts.has("2026-11-12")).toBe(false);
		// Each 16 bytes, the project's salt of its day, never the day's own.
		const edge = await given(store);
		const days = Object.entries(edge?.salts ?? {});
		expect(days.length).toBeGreaterThan(0);
		for (const [each, { salt }] of days) {
			const day = store.salts.get(each)?.salt as Uint8Array;
			expect(salt).toHaveLength(22);
			expect(fromBase64url(salt)).not.toEqual(day);
			expect(fromBase64url(salt)).toEqual(await projectSaltFor(day, "site"));
		}
	});

	it("is none where its day has no salt here, or the request lacks what is hashed", async () => {
		const store = new MemoryCookielessStore();
		const edge = (await given(store)) as NonNullable<Awaited<ReturnType<typeof given>>>;
		const input = {
			project: "site",
			timezone: "UTC",
			ip: "203.0.113.7",
			network: null,
			origin: "https://www.example.com",
			userAgent: UA,
			now: NOW,
		};
		expect(await edgeCookielessId(edge, input)).toMatch(/^cookieless_/u);
		expect(await edgeCookielessId({ ...edge, salts: {} }, input)).toBeNull();
		expect(await edgeCookielessId(edge, { ...input, ip: null })).toBeNull();
		expect(await edgeCookielessId(edge, { ...input, userAgent: null })).toBeNull();
	});

	it("reads only what it was given, whole", () => {
		const salt = "AAAAAAAAAAAAAAAAAAAAAA";
		expect(readEdgeCookieless({ mode: 0, salts: {}, strict: [] })).toBeNull();
		expect(readEdgeCookieless({ mode: 2, salts: {} })).toBeNull();
		expect(readEdgeCookieless(null)).toBeNull();
		expect(
			readEdgeCookieless({
				mode: 1,
				salts: {
					"2026-11-14": { salt, scheme: 3 },
					"not a day": { salt, scheme: 3 },
					"2026-11-15": { salt: "short", scheme: 3 },
				},
				strict: ["DE", 4],
			}),
		).toEqual({ mode: 1, salts: { "2026-11-14": { salt, scheme: 3 } }, strict: ["DE"] });
	});
});
