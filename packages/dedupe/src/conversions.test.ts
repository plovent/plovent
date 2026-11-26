// ConversionsDO and its client (API.md §5.61), in workerd: a conversion taken
// is a copy a week across requests and objects, one claimed and not yet
// answered is `busy` at once, never waited on, so two batches claiming the
// same keys in opposite orders store each once; what was let go, or never
// answered, can be claimed again; a week on the alarm forgets it and the
// object leaves nothing; email matches kept, matched, lapsed and forgotten
// by distinct id over every object; settings kept only against what was
// read; and the email key and indexer.

import { runDurableObjectAlarm, runInDurableObject } from "cloudflare:test";
import { env } from "cloudflare:workers";
import type { Event } from "@plovent/schema";
import { describe, expect, it } from "vitest";
import {
	conversionObjectName,
	emailIndexer,
	emailMatchKeyer,
	emailSetBy,
	emailSha256,
	objectConversions,
} from "./conversionclient.ts";
import { CONVERSION_KEEP_MS, CONVERSION_SHARDS, MATCH_KEEP_MS, PENDING_MS } from "./conversions.ts";

let n = 0;
const fresh = () => env.CONVERSIONS.getByName(`conversions-test-${n++}`);
const project = () => `p${n++}`;
// The real clock's now, to the second: the object's alarm is set by the times it is
// given, and workerd runs one that has come due, so a fixed date ran every test's
// alarm for real once that date's week had passed (2026-11-25), wiping what it kept.
const NOW = Math.floor(Date.now() / 1000) * 1000;

/** Keys whose objects differ: their first hex picks the shard. */
const keyIn = (shard: number, tail: string) =>
	`${shard.toString(16).padStart(8, "0")}${tail.padEnd(56, "0")}`;

describe("ConversionsDO", () => {
	it("takes a conversion once, and calls it a copy in a later request", async () => {
		const object = fresh();
		expect(await object.claim(["a", "b", "a"], NOW)).toEqual(["new", "new", "copy"]);
		await object.settle(["a", "b"], [], NOW);
		expect(await object.claim(["a", "c"], NOW + 1_000)).toEqual(["copy", "new"]);
	});

	it("answers a claim another request holds `busy` at once, and new once that one let it go", async () => {
		const object = fresh();
		expect(await object.claim(["a"], NOW)).toEqual(["new"]);
		expect(await object.claim(["a"], NOW)).toEqual(["busy"]);
		await object.settle([], ["a"], NOW);
		expect(await object.claim(["a"], NOW)).toEqual(["new"]);
	});

	it("lets a claim never answered go after its time", async () => {
		const object = fresh();
		await object.claim(["a"], NOW);
		expect(await object.claim(["a"], NOW + PENDING_MS - 1)).toEqual(["busy"]);
		expect(await object.claim(["a"], NOW + PENDING_MS)).toEqual(["new"]);
	});

	it("remembers a week, written down: past it, new again, and the alarm leaves nothing", async () => {
		const object = fresh();
		await object.claim(["a"], NOW);
		await object.settle(["a"], [], NOW);
		expect(await object.claim(["a"], NOW + CONVERSION_KEEP_MS - 1)).toEqual(["copy"]);
		expect(await object.claim(["a"], NOW + CONVERSION_KEEP_MS)).toEqual(["new"]);
		await object.settle([], ["a"], NOW + CONVERSION_KEEP_MS);
		// What the alarm deletes is what has lapsed by the clock: here, set it to now.
		await runInDurableObject(object, async (_instance, state) => {
			state.storage.sql.exec("UPDATE taken SET until = ?", Date.now() - 1);
		});
		expect(await runDurableObjectAlarm(object)).toBe(true);
		await runInDurableObject(object, async (_instance, state) => {
			expect(
				state.storage.sql.exec("SELECT name FROM sqlite_master WHERE type = 'table'").toArray(),
			).toEqual([]);
		});
		// The same object asked again, its tables gone with everything else: made again, as new.
		expect(await object.claim(["b"], NOW)).toEqual(["new"]);
		await object.settle(["b"], [], NOW);
		expect(await object.claim(["b"], NOW + 1_000)).toEqual(["copy"]);
		await object.remember([{ key: "k", distinct_id: "ada", person_id: "p-ada" }], NOW);
		expect(await object.match(["k"], NOW)).toEqual(["ada"]);
	});

	it("survives eviction: what was taken is read from SQLite", async () => {
		const object = fresh();
		await object.claim(["a"], NOW);
		await object.settle(["a"], [], NOW);
		await runInDurableObject(object, async (instance) => {
			// A new instance over the same storage, as after eviction.
			(instance as unknown as { pending: Map<string, number>; ready: boolean }).pending.clear();
			(instance as unknown as { ready: boolean }).ready = false;
		});
		expect(await object.claim(["a"], NOW + 5_000)).toEqual(["copy"]);
	});

	it("keeps an email's match, refreshes it, lapses it, and forgets it by distinct id", async () => {
		const object = fresh();
		await object.remember(
			[
				{ key: "k1", distinct_id: "ada", person_id: "p-ada" },
				{ key: "k2", distinct_id: "bob", person_id: "p-bob" },
			],
			NOW,
		);
		expect(await object.match(["k1", "k2", "k3"], NOW)).toEqual(["ada", "bob", null]);
		// The same person again, from another of their distinct ids: theirs, by the latest.
		await object.remember([{ key: "k1", distinct_id: "ada-2", person_id: "p-ada" }], NOW);
		expect(await object.match(["k1"], NOW + MATCH_KEEP_MS - 1)).toEqual(["ada-2"]);
		expect(await object.match(["k1"], NOW + MATCH_KEEP_MS)).toEqual([null]);
		expect(await object.forget(["bob"])).toBe(1);
		expect(await object.match(["k2"], NOW)).toEqual([null]);
	});

	it("matches an email two people set to neither: one's page can set anyone's email on itself", async () => {
		const object = fresh();
		await object.remember([{ key: "victim", distinct_id: "ada", person_id: "p-ada" }], NOW);
		expect(await object.match(["victim"], NOW)).toEqual(["ada"]);
		// A page's identify, sent with the public token, setting Ada's email on a person of its own.
		await object.remember([{ key: "victim", distinct_id: "mallory", person_id: "p-mal" }], NOW);
		expect(await object.match(["victim"], NOW)).toEqual([null]);
		// Theirs forgotten, as an erasure forgets it, Ada's again.
		expect(await object.forget(["mallory"])).toBe(1);
		expect(await object.match(["victim"], NOW)).toEqual(["ada"]);
	});

	it("moves an index kept one distinct id an email into the person-keyed one, once", async () => {
		const object = fresh();
		await runInDurableObject(object, async (_instance, state) => {
			state.storage.sql.exec(
				"CREATE TABLE emails (key TEXT PRIMARY KEY, distinct_id TEXT NOT NULL, until INTEGER NOT NULL)",
			);
			state.storage.sql.exec(
				"INSERT INTO emails (key, distinct_id, until) VALUES ('old', 'ada', ?)",
				NOW + MATCH_KEEP_MS,
			);
		});
		expect(await object.match(["old"], NOW)).toEqual(["ada"]);
		await runInDurableObject(object, async (_instance, state) => {
			expect(
				state.storage.sql
					.exec("SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'emails'")
					.toArray(),
			).toEqual([]);
		});
	});

	it("keeps settings only against what was read", async () => {
		const object = fresh();
		expect(await object.readSettings()).toBeNull();
		expect(await object.writeSettings('{"a":1}', null)).toBe(true);
		expect(await object.writeSettings('{"a":2}', null)).toBe(false);
		expect(await object.writeSettings('{"a":2}', '{"a":1}')).toBe(true);
		expect(await object.readSettings()).toBe('{"a":2}');
	});

	it("holds a hundred keys a call to Cloudflare's bound parameters", async () => {
		const object = fresh();
		const keys = Array.from({ length: 100 }, (_, i) => `key-${i}`);
		expect(new Set(await object.claim(keys, NOW))).toEqual(new Set(["new"]));
		await object.settle(keys, [], NOW);
		expect(new Set(await object.claim(keys, NOW))).toEqual(new Set(["copy"]));
		await object.remember(
			keys.map((key) => ({ key, distinct_id: "d", person_id: "p" })),
			NOW,
		);
		expect(await object.forget(["d"])).toBe(100);
	});
});

describe("objectConversions", () => {
	it("spreads a project's keys over its objects, each always the same one", () => {
		expect(conversionObjectName("c", "shop", keyIn(3, "a"))).toBe("c:shop:3");
		expect(conversionObjectName("c", "shop", keyIn(CONVERSION_SHARDS + 2, "a"))).toBe("c:shop:2");
		expect(conversionObjectName("m", "shop", keyIn(3, "a"))).toBe("m:shop:3");
	});

	it("dedupes across batches and objects, per project", async () => {
		const objects = objectConversions(env.CONVERSIONS);
		const p = project();
		const keys = [keyIn(1, "x"), keyIn(2, "y")];
		const first = await objects.claim(p, keys);
		expect(first.verdicts).toEqual(["new", "new"]);
		await first.settle(new Set([0]));
		const second = await objects.claim(p, keys);
		expect(second.verdicts).toEqual(["copy", "new"]);
		await second.settle(new Set([1]));
		expect((await objects.claim(p, keys)).verdicts).toEqual(["copy", "copy"]);
		// Another project's are its own.
		expect((await objects.claim(project(), keys)).verdicts).toEqual(["new", "new"]);
	});

	it("stores each once when two requests claim the same keys in opposite orders at once", async () => {
		const objects = objectConversions(env.CONVERSIONS);
		const p = project();
		const a = keyIn(1, "a");
		const b = keyIn(2, "b");
		const [one, two] = await Promise.all([objects.claim(p, [a, b]), objects.claim(p, [b, a])]);
		// Neither waits on the other: each key new in exactly one, busy in the other.
		expect(new Set([one.verdicts[0], two.verdicts[1]])).toEqual(new Set(["busy", "new"]));
		expect(new Set([one.verdicts[1], two.verdicts[0]])).toEqual(new Set(["busy", "new"]));
		const taken = (claim: typeof one) =>
			new Set(claim.verdicts.flatMap((verdict, at) => (verdict === "new" ? [at] : [])));
		await Promise.all([one.settle(taken(one)), two.settle(taken(two))]);
		// Sent again, both copies.
		expect((await objects.claim(p, [a, b])).verdicts).toEqual(["copy", "copy"]);
	});

	it("matches and forgets emails over every object", async () => {
		const objects = objectConversions(env.CONVERSIONS);
		const p = project();
		const keys = Array.from({ length: 20 }, (_, i) => keyIn(i, `e${i}`));
		await objects.remember(
			p,
			keys.map((key, i) => ({
				key,
				distinct_id: i % 2 ? "odd" : "even",
				person_id: i % 2 ? "p-odd" : "p-even",
			})),
		);
		expect(await objects.match(p, keys)).toEqual(keys.map((_, i) => (i % 2 ? "odd" : "even")));
		expect(await objects.forget(p, ["odd"])).toBe(10);
		expect((await objects.match(p, keys)).filter(Boolean)).toHaveLength(10);
	});
});

describe("the email match's key", () => {
	const root = btoa(String.fromCharCode(...new Uint8Array(32).map((_, i) => i)));

	it("hashes the email as ad platforms do: trimmed, lower-cased, SHA-256", async () => {
		const expected = [
			...new Uint8Array(
				await crypto.subtle.digest("SHA-256", new TextEncoder().encode("ada@example.com")),
			),
		]
			.map((byte) => byte.toString(16).padStart(2, "0"))
			.join("");
		expect(await emailSha256("  Ada@Example.COM ")).toBe(expected);
	});

	it("is keyed per project, and never the plain hash", async () => {
		const key = emailMatchKeyer(root);
		const hash = await emailSha256("ada@example.com");
		const one = await key("shop", hash);
		expect(one).toMatch(/^[0-9a-f]{64}$/);
		expect(one).not.toBe(hash);
		expect(await key("shop", hash.toUpperCase())).toBe(one);
		expect(await key("blog", hash)).not.toBe(one);
		expect(await emailMatchKeyer(btoa("x".repeat(32)))("shop", hash)).not.toBe(one);
	});

	it("reads the email an event sets: `$set`'s, else `$set_once`'s, never one that is no email", () => {
		expect(emailSetBy({ $set: { email: "a@b.co" } })).toBe("a@b.co");
		expect(emailSetBy({ $set_once: { email: "a@b.co" } })).toBe("a@b.co");
		expect(emailSetBy({ $set: { email: "not an email" } })).toBeNull();
		expect(emailSetBy({ email: "a@b.co" })).toBeNull();
	});
});

describe("emailIndexer", () => {
	const event = (fields: Partial<Event>): Event =>
		({
			event: "$identify",
			distinct_id: "ada",
			person_id: `person-${String(fields.distinct_id ?? "ada")}`,
			person_mode: "full",
			properties: "{}",
			person_properties: "{}",
			...fields,
		}) as Event;

	it("keeps an identified person's email where the project has matching on, and nothing where off", async () => {
		const kept: {
			project: string;
			entries: readonly { key: string; distinct_id: string; person_id: string }[];
		}[] = [];
		const work: Promise<unknown>[] = [];
		const indexer = (on: boolean) =>
			emailIndexer({
				objects: { remember: async (p, entries) => void kept.push({ project: p, entries }) },
				key: async (p, hash) => `${p}:${hash}`,
				on: async () => on,
				waitUntil: (promise) => void work.push(promise),
			});
		const events = [
			event({ properties: JSON.stringify({ $set: { email: "Ada@Example.com" } }) }),
			// Another person setting the same email in the same batch: kept as theirs too, so it matches neither.
			event({
				distinct_id: "mallory",
				properties: JSON.stringify({ $set: { email: "ada@example.com" } }),
			}),
			// Personless: sets no person's email.
			event({
				distinct_id: "anon",
				person_mode: "propertyless",
				properties: JSON.stringify({ $set: { email: "x@y.z" } }),
			}),
			// An identify of a person who had an email before matching was on.
			event({
				distinct_id: "bob",
				person_properties: JSON.stringify({ email: "bob@example.com" }),
			}),
			// Any other event names none.
			event({
				event: "$pageview",
				distinct_id: "carl",
				person_properties: JSON.stringify({ email: "c@d.e" }),
			}),
		];
		indexer(false).see("shop", events);
		await Promise.all(work);
		expect(kept).toEqual([]);
		indexer(true).see("shop", events);
		await Promise.all(work);
		expect(kept).toEqual([
			{
				project: "shop",
				entries: [
					{
						key: `shop:${await emailSha256("ada@example.com")}`,
						distinct_id: "ada",
						person_id: "person-ada",
					},
					{
						key: `shop:${await emailSha256("ada@example.com")}`,
						distinct_id: "mallory",
						person_id: "person-mallory",
					},
					{
						key: `shop:${await emailSha256("bob@example.com")}`,
						distinct_id: "bob",
						person_id: "person-bob",
					},
				],
			},
		]);
	});
});
