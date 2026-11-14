import { createHash } from "node:crypto";
import { describe, expect, it } from "vitest";
import {
	compatibilityOf,
	readCatalogue,
	SLOT_VALUE_BYTES,
	type SlotEntry,
	schemaHash,
	slotValueOf,
	slotValueProblems,
	specHash,
} from "./slots.ts";

const SCHEMA = {
	type: "object",
	properties: { headline: { type: "string", maxLength: 10 }, cta: { enum: ["Go", "Buy"] } },
	required: ["headline"],
};

const entry: SlotEntry = {
	key: "hero",
	version: 2,
	schema: SCHEMA,
	schema_hash: schemaHash(SCHEMA),
	locked: ["price"],
	migrate: false,
	file: null,
	line: null,
	routes: [],
};

describe("a slot's hashes", () => {
	it("are SHA-256 of canonical JSON, keys sorted at any depth and undefined left out", () => {
		const text =
			'{"properties":{"cta":{"enum":["Go","Buy"]},"headline":{"maxLength":10,"type":"string"}},"required":["headline"],"type":"object"}';
		expect(schemaHash(SCHEMA)).toBe(createHash("sha256").update(text).digest("hex"));
		expect(schemaHash({ b: 1, a: { d: undefined, c: [2, { z: 1, y: 2 }] } })).toBe(
			createHash("sha256").update('{"a":{"c":[2,{"y":2,"z":1}]},"b":1}').digest("hex"),
		);
		expect(specHash({ slot: "hero" })).toBe(
			createHash("sha256").update('{"slot":"hero"}').digest("hex"),
		);
	});
});

describe("a variant's value", () => {
	const value = (props: unknown) => slotValueOf(entry, { props });

	it("is checked against the slot as deployed, saying what is wrong and never what it holds", () => {
		expect(slotValueProblems(value({ headline: "Hello" }), "hero", entry, "v", false)).toEqual([]);
		const long = slotValueProblems(
			value({ headline: "secret-and-too-long" }),
			"hero",
			entry,
			"v",
			false,
		);
		expect(long.map((one) => one.attr)).toEqual(["v.props.headline"]);
		expect(JSON.stringify(long)).not.toContain("secret");
		expect(
			slotValueProblems(value({ headline: "Hi", price: 1 }), "hero", entry, "v", false)[0],
		).toMatchObject({
			attr: "v.props.price",
		});
		const stale = { ...value({ headline: "Hi" }), v: 1, schema: "0".repeat(64) };
		expect(slotValueProblems(stale, "hero", entry, "v", false).map((one) => one.attr)).toEqual([
			"v.v",
			"v.schema",
		]);
		expect(
			slotValueProblems({ ...value({ headline: "Hi" }), extra: 1 }, "hero", entry, "v", false)[0]
				?.attr,
		).toBe("v.extra");
		expect(
			slotValueProblems(value({ headline: "Hi" }), "hero", undefined, "v", false)[0]?.attr,
		).toBe("v.slot");
		expect(slotValueProblems({ slot: "hero" }, "hero", entry, "v", true)).toEqual([]);
		expect(slotValueProblems({ slot: "hero", props: {} }, "hero", entry, "v", true)).toHaveLength(
			1,
		);
		expect(slotValueProblems({ slot: "footer" }, "hero", entry, "v", true)[0]?.attr).toBe("v.slot");
	});

	it("is at most 8 KB as canonical JSON", () => {
		const loose = {
			...entry,
			schema: { type: "object" },
			schema_hash: schemaHash({ type: "object" }),
		};
		const at = (n: number) => slotValueOf(loose, { props: { body: "x".repeat(n) } });
		const overhead = new TextEncoder().encode(JSON.stringify(at(0))).length;
		expect(slotValueProblems(at(SLOT_VALUE_BYTES - overhead), "hero", loose, "v", false)).toEqual(
			[],
		);
		expect(
			slotValueProblems(at(SLOT_VALUE_BYTES - overhead + 1), "hero", loose, "v", false)[0],
		).toMatchObject({
			code: "limit_exceeded",
		});
	});

	it("renders with a catalogue's slot only for its version and schema, or one it migrates from", () => {
		const written = { ...value({ headline: "Hi" }) } as Record<string, unknown> & { v: number };
		expect(compatibilityOf(written as never, entry)).toEqual({ ok: true, migrated: false });
		expect(compatibilityOf(written as never, undefined)).toEqual({
			ok: false,
			reason: "slot_removed",
		});
		const changed = { ...entry, schema_hash: "1".repeat(64) };
		expect(compatibilityOf(written as never, changed)).toEqual({
			ok: false,
			reason: "schema_changed",
		});
		const next = { ...changed, version: 3 };
		expect(compatibilityOf(written as never, next)).toEqual({
			ok: false,
			reason: "version_changed",
		});
		expect(compatibilityOf(written as never, { ...next, migrate: true })).toEqual({
			ok: true,
			migrated: true,
		});
		expect(compatibilityOf({ ...written, v: 4 } as never, { ...next, migrate: true })).toEqual({
			ok: false,
			reason: "version_changed",
		});
		expect(compatibilityOf("bold", entry)).toEqual({ ok: false, reason: "not_a_slot_value" });
	});
});

describe("a catalogue", () => {
	it("is read with its slots sorted and its hashes its own", () => {
		const read = readCatalogue({
			format: 1,
			slots: [
				{
					key: "z",
					version: 1,
					schema: SCHEMA,
					schema_hash: schemaHash(SCHEMA),
					routes: ["/b", "/a"],
				},
				{ key: "a", version: 1, schema: {}, schema_hash: schemaHash({}) },
			],
		});
		expect(
			"catalogue" in read && read.catalogue.slots.map((slot) => [slot.key, slot.routes]),
		).toEqual([
			["a", []],
			["z", ["/a", "/b"]],
		]);
		expect(
			readCatalogue({
				format: 1,
				slots: [{ key: "a", version: 0, schema: {}, schema_hash: schemaHash({}) }],
			}),
		).toMatchObject({
			problems: [{ attr: "slots[0].version" }],
		});
	});
});
