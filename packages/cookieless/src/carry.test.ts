// A cookieless visit carried over at a yes (API.md §5.46): sealed so that the
// client never reads it nor makes its own, opened only by the key and the
// project that sealed it, and the key itself made once, never swept.

import { runDurableObjectAlarm, runInDurableObject } from "cloudflare:test";
import { env } from "cloudflare:workers";
import { describe, expect, it } from "vitest";
import { carryKeyFor, decodeCarryKey, encodeCarryKey, openCarry, sealCarry } from "./carry.ts";
import { MemoryCookielessStore } from "./memory.ts";
import { CARRY_OBJECT, forgetKeptSalts, objectCookielessStore } from "./object.ts";

const key = () => crypto.getRandomValues(new Uint8Array(32));

describe("a carried visit", () => {
	it("opens to what was sealed: the daily hash and the experiments holding it", async () => {
		const k = key();
		const token = await sealCarry(k, "default", { hash: "abc123", held: [7, 9] });
		expect(token.startsWith("c2.")).toBe(true);
		expect(token).not.toContain("abc123");
		expect(await openCarry(k, "default", token)).toEqual({ hash: "abc123", held: [7, 9] });
	});

	it("carries what a visit kept of its experiments, and nothing where it kept none", async () => {
		const k = key();
		const kept = { "12": "test", "15": "~h" };
		const token = await sealCarry(k, "default", { hash: "abc123", held: [], kept });
		expect(token).not.toContain("test");
		expect(await openCarry(k, "default", token)).toEqual({ hash: "abc123", held: [], kept });
		const none = await sealCarry(k, "default", { hash: "abc123", held: [], kept: {} });
		expect(await openCarry(k, "default", none)).toEqual({ hash: "abc123", held: [] });
	});

	it("is sealed afresh each time, so two tokens of one visit differ", async () => {
		const k = key();
		const visit = { hash: "abc123", held: [] };
		expect(await sealCarry(k, "default", visit)).not.toBe(await sealCarry(k, "default", visit));
	});

	it("opens for no other project, no other key, and nothing changed", async () => {
		const k = key();
		const token = await sealCarry(k, "default", { hash: "abc123", held: [] });
		expect(await openCarry(k, "app", token)).toBeNull();
		expect(await openCarry(key(), "default", token)).toBeNull();
		// The character flipped is the one replaced: one already an "A" became itself, 1 run in 64.
		const flipped = `${token.slice(0, -2)}${token.at(-2) === "A" ? "B" : "A"}${token.slice(-1)}`;
		expect(await openCarry(k, "default", flipped)).toBeNull();
		for (const junk of ["", "c2.", "c2.!!!", "c1.abc", "v1.abc", "not a token"]) {
			expect(await openCarry(k, "default", junk)).toBeNull();
		}
	});

	it("is sealed under each project's own key, derived from the deployment's", async () => {
		const deployment = key();
		const site = await carryKeyFor(deployment, "default");
		expect(site.length).toBe(32);
		expect(await carryKeyFor(deployment, "default")).toEqual(site);
		const other = await carryKeyFor(deployment, "app");
		expect(other).not.toEqual(site);
		expect(site).not.toEqual(deployment);
		const token = await sealCarry(site, "default", { hash: "abc123", held: [3] });
		// What a site's server is given opens its own project's visits, and nothing under another's key.
		expect(
			await openCarry(decodeCarryKey(encodeCarryKey(site)) as Uint8Array, "default", token),
		).toEqual({
			hash: "abc123",
			held: [3],
		});
		expect(await openCarry(other, "default", token)).toBeNull();
		expect(await openCarry(deployment, "default", token)).toBeNull();
		for (const junk of [undefined, 3, "", "short", `${encodeCarryKey(site)}A`, "!".repeat(43)]) {
			expect(decodeCarryKey(junk)).toBeNull();
		}
	});

	it("has a memory store's key, the same each time", async () => {
		const store = new MemoryCookielessStore();
		expect((await store.carryKey()).length).toBe(32);
		expect(await store.carryKey()).toEqual(await store.carryKey());
	});
});

describe("the carry key's object", () => {
	it("makes 32 random bytes once, the same to every caller and isolate", async () => {
		forgetKeptSalts();
		const store = objectCookielessStore(env.COOKIELESS);
		const first = await store.carryKey?.();
		expect(first?.length).toBe(32);
		forgetKeptSalts();
		expect(await objectCookielessStore(env.COOKIELESS).carryKey?.()).toEqual(first);
		const direct = await env.COOKIELESS.getByName(CARRY_OBJECT).carryKey();
		expect(new Uint8Array(direct)).toEqual(first);
	});

	it("sets no alarm, so the salts' sweep never deletes it", async () => {
		const stub = env.COOKIELESS.getByName(CARRY_OBJECT);
		const before = new Uint8Array(await stub.carryKey());
		expect(await runInDurableObject(stub, (_object, state) => state.storage.getAlarm())).toBeNull();
		expect(await runDurableObjectAlarm(stub)).toBe(false);
		expect(new Uint8Array(await stub.carryKey())).toEqual(before);
	});
});
