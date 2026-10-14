import { describe, expect, it } from "vitest";
import {
	isDistinctIdIllegal,
	isDistinctIdUnmergeable,
	PERSON_ID_NAMESPACE,
	personIdFor,
	uuidv5,
} from "./identity.ts";

// Expected values come from implementations independent of this code: Python's
// standard library `uuid.uuid5`, and PostHog's own snapshots.
describe("uuidv5", () => {
	it("matches the RFC's reference implementation on the standard vector", async () => {
		const NAMESPACE_DNS = "6ba7b810-9dad-11d1-80b4-00c04fd430c8";
		expect(await uuidv5(NAMESPACE_DNS, "python.org")).toBe("886313e1-3b8a-5372-9b90-0c9aee199e5d");
	});

	it("hashes the name as UTF-8, as the reference does", async () => {
		expect(await uuidv5(PERSON_ID_NAMESPACE, "acme:ütf-8 ✓")).toBe(
			"b7db9815-44fd-5014-8a5b-31f1d7502ec5",
		);
	});

	it("sets version 5 and the RFC variant", async () => {
		const id = await uuidv5(PERSON_ID_NAMESPACE, "anything");
		expect(id).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-5[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/);
	});

	it("rejects a namespace that is not a UUID", async () => {
		await expect(uuidv5("not-a-uuid", "x")).rejects.toThrow("Not a UUID");
	});
});

describe("personIdFor", () => {
	// PostHog's own snapshots, from nodejs/src/ingestion/common/persons/
	// person-uuid.test.ts ('generates deterministic UUIDs'). A project whose id is
	// a PostHog team id gets exactly PostHog's person ids.
	it("derives PostHog's person ids", async () => {
		expect(await personIdFor("1", "test")).toBe("246f7a43-5507-564f-b687-793ee3c2dd79");
		expect(await personIdFor("2", "test")).toBe("00ce873a-549c-548e-bbec-cc804a385dd8");
		expect(await personIdFor("1", "test2")).toBe("45c17302-ee44-5596-916a-0eba21f4b638");
	});

	it("differs per project for the same visitor", async () => {
		expect(await personIdFor("acme", "user_42")).not.toBe(await personIdFor("globex", "user_42"));
	});

	// Without this, project "a:b" with visitor "c" and project "a" with visitor
	// "b:c" would both hash "a:b:c" and share a person across tenants.
	it("refuses a project id that would make the name ambiguous", () => {
		expect(() => personIdFor("a:b", "c")).toThrow("contain no ':'");
		expect(() => personIdFor("", "c")).toThrow("non-empty");
	});

	it("allows the separator inside a distinct id, which PostHog does too", async () => {
		expect(await personIdFor("acme", "b:c")).toMatch(/^[0-9a-f-]{36}$/);
	});
});

// Ported from PostHog's person-state tests ('illegal aliasing'), which use this
// list, plus the ids those tests use directly.
describe("isDistinctIdIllegal", () => {
	const illegalIds = [
		"",
		"   ",
		"null",
		"undefined",
		'"undefined"',
		"[object Object]",
		'"[object Object]"',
	];

	it.each(illegalIds)("refuses %j", (id) => {
		expect(isDistinctIdIllegal(id)).toBe(true);
	});

	it("refuses placeholders whatever their case, when PostHog does", () => {
		expect(isDistinctIdIllegal("uNdEfInEd")).toBe(true);
		expect(isDistinctIdIllegal("Anonymous")).toBe(true);
		expect(isDistinctIdIllegal("'guest'")).toBe(true);
		expect(isDistinctIdIllegal("false")).toBe(true);
	});

	it("only refuses some placeholders as cased", () => {
		expect(isDistinctIdIllegal("NaN")).toBe(true);
		expect(isDistinctIdIllegal("nan")).toBe(false);
		expect(isDistinctIdIllegal("None")).toBe(true);
		expect(isDistinctIdIllegal("NONE")).toBe(false);
	});

	it("allows real ids", () => {
		for (const id of ["user_42", "ada@acme.dev", "0199a1b2-3c4d-7e5f-8a9b-0c1d2e3f4a5b", "00"]) {
			expect(isDistinctIdIllegal(id)).toBe(false);
		}
	});
});

describe("isDistinctIdUnmergeable", () => {
	it("adds what PostHog's storage cannot hold", () => {
		expect(isDistinctIdUnmergeable("null")).toBe(true);
		expect(isDistinctIdUnmergeable("a\u0000b")).toBe(true);
		expect(isDistinctIdUnmergeable("x".repeat(401))).toBe(true);
		expect(isDistinctIdUnmergeable("x".repeat(400))).toBe(false);
		// Code points, not UTF-16 units: 400 astral characters are 800 units.
		expect(isDistinctIdUnmergeable("😀".repeat(400))).toBe(false);
	});
});
