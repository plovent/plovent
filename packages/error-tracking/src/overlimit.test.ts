/**
 * What an exception past its project's hour of new issues is linked to
 * (`overlimit.ts`): its kind's issue, told by its type and its message's
 * words, and past that the rest's.
 */

import { describe, expect, it } from "vitest";
import { nodeSql } from "../../destinations/src/sql.fixture.ts";
import { NO_SOURCE_MAPS } from "./frames.ts";
import { LIFECYCLE_SCHEMA, SqlLifecycleTables } from "./lifecycle.ts";
import {
	isKind,
	isRest,
	kindItem,
	OVER_KIND_SEEN,
	OVER_SEEN,
	pastLimit,
	REST_DESCRIPTION,
	REST_FINGERPRINT,
	REST_NAME,
	restItem,
	wasOver,
	wordsOf,
} from "./overlimit.ts";
import { type ExceptionInput, type LinkItem, processExceptions } from "./process.ts";
import {
	ISSUE_SCHEMA,
	linkInShard,
	memoryIssueStore,
	type ShardOutcome,
	SqlTables,
} from "./store.ts";

const NOW = Date.parse("2026-11-13T12:00:00Z");

const item = (description: string, name = "Error"): LinkItem => ({
	fingerprint: `own-${description}`,
	newIssueId: "01982720-5e00-7000-8000-000000000001",
	name,
	description,
	severity: "high",
	firstSeen: 1,
	eventId: "event-1",
	occurrence: { distinct_id: "visitor" },
});

describe("a message's words", () => {
	it("keeps the words and masks every other token, runs of them once", () => {
		expect(wordsOf("Order ab3xK9 failed")).toBe("Order * failed");
		expect(wordsOf("Order zQ81mT failed")).toBe("Order * failed");
		expect(wordsOf("User jane@example.com not found")).toBe("User * not found");
		expect(wordsOf("Request to https://api.example.com/v1/users/5f3a failed: timeout")).toBe(
			"Request to * failed: timeout",
		);
		// What `v2` masks is masked first: quoted text, hex ids, numbers.
		expect(wordsOf("Cannot read properties of undefined (reading 'name')")).toBe(
			"Cannot read properties of undefined *",
		);
		expect(wordsOf("Retried 3 times in 1.5 s, gave up")).toBe("Retried * times in * s, gave up");
		// An id of letters alone is told by its capitals; an acronym is a word.
		expect(wordsOf("Tenant kJhGfDsA over quota")).toBe("Tenant * over quota");
		expect(wordsOf("HTTP timeout, it's a well-known one")).toBe(
			"HTTP timeout, it's a well-known one",
		);
		expect(wordsOf("")).toBe("");
		expect(wordsOf("   \n ")).toBe("");
		// A hundred and twenty characters at most.
		expect(wordsOf("word ".repeat(100))).toBe("word ".repeat(24).trim());
	});

	it("reads a word in any script: the marks that combine with letters are part of it", () => {
		// Thai and Hindi write vowels and tones as marks; an accent may be written apart from its letter.
		expect(wordsOf("ไม่พบผู้ใช้")).toBe("ไม่พบผู้ใช้");
		expect(wordsOf("उपयोगकर्ता नहीं मिला")).toBe("उपयोगकर्ता नहीं मिला");
		expect(wordsOf("cafe\u0301 ferme\u0301")).toBe("cafe\u0301 ferme\u0301");
		expect(wordsOf("ユーザーが見つかりません")).toBe("ユーザーが見つかりません");
		expect(wordsOf("المستخدم غير موجود")).toBe("المستخدم غير موجود");
		expect(wordsOf("Ошибка сети")).toBe("Ошибка сети");
		// And what is no word in any of them is still masked.
		expect(wordsOf("ไม่พบผู้ใช้ ab3xK9")).toBe("ไม่พบผู้ใช้ *");
		expect(wordsOf("Oops 😀 failed")).toBe("Oops * failed");
	});

	it("are a long message's whole: where its description is cut makes no two kinds of one", async () => {
		// One new issue an hour: one of a fingerprint's own at once, and one kind.
		const store = memoryIssueStore({ issuesPerHour: 1, createdPerHour: 0 });
		const made: LinkItem[] = [];
		// A URL of varying length early in a message, with no hex or number in it for `v2` to mask
		// into one fingerprint: 233 to 363 characters in all, and a description is its first 255.
		const tail =
			" could not be loaded because the server answered with something that was not what the client had asked it for, and the retry that followed did no better than the first try had done";
		const message = (n: number) =>
			`Resource https://cdn.example.com/assets/${"zq".repeat(n)}.js${tail}`;
		const thrown = (n: number): ExceptionInput => ({
			uuid: crypto.randomUUID(),
			timestamp: NOW,
			properties: { $exception_list: [{ type: "Error", value: message(n) }] },
		});
		const lengths = [5, 10, 20, 40, 60, 70];
		const outcomes = await processExceptions(lengths.map(thrown), {
			rules: [],
			resolver: NO_SOURCE_MAPS,
			link: (items) => {
				made.push(...items);
				return store.link(items, NOW);
			},
			now: NOW,
		});
		const issues = outcomes.map((one) => (one.kind === "processed" ? one.issueId : one.kind));
		// Six fingerprints: the first has its issue, the second makes its kind's, and the other
		// four are of that kind, though the last two's descriptions end before its words do.
		expect(new Set(made.map((one) => one.fingerprint)).size).toBe(6);
		expect(new Set(issues).size).toBe(2);
		expect(new Set(issues.slice(1)).size).toBe(1);
		const kind = await store.getIssue(issues[1] as string);
		expect(kind?.description).toBe(wordsOf(message(5)));
		expect(kind?.description.startsWith("Resource * could not be loaded because the server")).toBe(
			true,
		);
		expect(Array.from(kind?.description ?? "").length).toBeLessThanOrEqual(120);
		expect(wordsOf(made[5]?.description ?? "")).not.toBe(kind?.description);
		// The words are carried where the description is not the whole message, and only there.
		expect(made.map((one) => one.words)).toEqual([
			undefined,
			undefined,
			kind?.description,
			kind?.description,
			kind?.description,
			kind?.description,
		]);
		// Masked before they are cut: a token of any length is one mask, wherever it stands.
		expect(wordsOf(`${"word ".repeat(60)}ab3xK9 here`)).toBe("word ".repeat(24).trim());
	});
});

describe("an item past the limit", () => {
	it("takes its kind's fingerprint, the same for one type and one set of words", () => {
		const one = kindItem(item("Order ab3xK9 failed"));
		const other = kindItem(item("Order zQ81mT failed"));
		expect(one.fingerprint).toBe(other.fingerprint);
		expect(isKind(one.fingerprint)).toBe(true);
		expect(isRest(one.fingerprint)).toBe(false);
		// Named as the exception was, and described by its words; no one exception's severity.
		expect(one).toMatchObject({ name: "Error", description: "Order * failed", eventId: "event-1" });
		expect("severity" in one).toBe(false);
		expect(one.occurrence).toEqual({ distinct_id: "visitor" });
		// Another type, or other words, is another kind.
		expect(kindItem(item("Order ab3xK9 failed", "TypeError")).fingerprint).not.toBe(
			one.fingerprint,
		);
		expect(kindItem(item("Payment qw8Zx declined")).fingerprint).not.toBe(one.fingerprint);
		// A name that carries a number is one kind, named with it masked; a type is as it is.
		const named = [kindItem(item("", "Order 123 failed")), kindItem(item("", "Order 124 failed"))];
		expect(named[0]?.fingerprint).toBe(named[1]?.fingerprint);
		expect(named[0]?.name).toBe("Order # failed");
		expect(kindItem(item("boom", "TypeError")).name).toBe("TypeError");
	});

	it("takes the rest's, one a project, past its kind's", () => {
		const kind = pastLimit(item("Order ab3xK9 failed"));
		expect(isKind(kind.fingerprint)).toBe(true);
		const rest = pastLimit(kind);
		expect(rest).toEqual(restItem(item("Order ab3xK9 failed")));
		expect(rest).toMatchObject({
			fingerprint: REST_FINGERPRINT,
			name: REST_NAME,
			description: REST_DESCRIPTION,
		});
		expect(isRest(rest.fingerprint)).toBe(true);
		// An issue's text is 255 characters at most, as a new issue's is cut.
		expect(REST_NAME.length).toBeLessThanOrEqual(255);
		expect(REST_DESCRIPTION.length).toBeLessThanOrEqual(255);
	});

	it("has a fingerprint no exception arrives with: longer than a client's kept as sent, and no hash", () => {
		for (const fingerprint of [REST_FINGERPRINT, kindItem(item("boom")).fingerprint]) {
			expect(new TextEncoder().encode(fingerprint).length).toBeGreaterThan(64);
			expect(fingerprint).not.toMatch(/^[0-9a-f]{128}$/);
			expect(fingerprint.startsWith("custom-rule:")).toBe(false);
		}
	});
});

describe("what a shard remembers of an event past the limit, in SQLite", () => {
	function shard() {
		const sql = nodeSql();
		sql.db.exec(ISSUE_SCHEMA);
		sql.db.exec(LIFECYCLE_SCHEMA);
		return {
			issues: new SqlTables(sql as unknown as SqlStorage),
			lifecycle: new SqlLifecycleTables(sql as unknown as SqlStorage),
		};
	}

	it("says which of its fingerprints was refused, and gives way to the issue it is then linked to", () => {
		const { issues } = shard();
		issues.seeEvents([{ eventId: "e", issueId: OVER_SEEN }], NOW, 0);
		const seen = () => issues.seenEvent("e", 0);
		// Its own fingerprint was refused here: its kind's was not asked for.
		expect(wasOver(seen(), "own")).toBe(true);
		expect(wasOver(seen(), kindItem(item("boom")).fingerprint)).toBe(false);
		// Then its kind's too; the rest's never is.
		issues.seeEvents([{ eventId: "e", issueId: OVER_KIND_SEEN }], NOW, 0);
		expect(seen()).toBe(OVER_KIND_SEEN);
		expect(wasOver(seen(), "own")).toBe(true);
		expect(wasOver(seen(), kindItem(item("boom")).fingerprint)).toBe(true);
		expect(wasOver(seen(), REST_FINGERPRINT)).toBe(false);
		// Linked here after all, to the rest's issue: that is what a retry is answered with.
		issues.seeEvents([{ eventId: "e", issueId: "issue-1" }], NOW, 0);
		expect(seen()).toBe("issue-1");
		// And an event's first link stands, as before: nothing replaces an issue.
		issues.seeEvents([{ eventId: "e", issueId: OVER_SEEN }], NOW, 0);
		issues.seeEvents([{ eventId: "e", issueId: "issue-2" }], NOW, 0);
		expect(seen()).toBe("issue-1");
		expect(wasOver(null, "own")).toBe(false);
	});

	it("holds a shard to its share, the bucket kept in its own tables between calls", () => {
		const { issues, lifecycle } = shard();
		const place = { slot: 0, shards: 1 };
		const made = (one: ShardOutcome) =>
			"over" in one ? "over" : "moved" in one ? "moved" : (one.created ?? false);
		const thrown = (n: number): LinkItem => ({
			...item(`Order ab${n}xK failed`),
			newIssueId: `0198272a-5e00-7000-8000-${String(n).padStart(12, "0")}`,
			eventId: `event-${n}`,
		});
		// Four an hour: three of fingerprints' own, and the fourth answered as past them.
		const first = linkInShard(issues, lifecycle, [1, 2, 3, 4].map(thrown), NOW, place, null, 4);
		expect(first.outcomes.map(made)).toEqual([true, true, true, "over"]);
		expect(issues.seenEvent("event-4", 0)).toBe(OVER_SEEN);
		// Asked again, the same; its kind is made of the kinds' one, and a second kind refused.
		const again = linkInShard(
			issues,
			lifecycle,
			[thrown(4), kindItem(thrown(4)), kindItem({ ...thrown(5), name: "TypeError" })],
			NOW + 1,
			place,
			null,
			4,
		);
		expect(again.outcomes.map(made)).toEqual(["over", true, "over"]);
		expect(issues.seenEvent("event-5", 0)).toBe(OVER_KIND_SEEN);
		// The rest's is made whatever is left, and held to nothing where no share is given.
		const rest = linkInShard(issues, lifecycle, [restItem(thrown(5))], NOW + 2, place, null, 4);
		expect(rest.outcomes).toMatchObject([{ created: true, suppressed: false }]);
		const unheld = linkInShard(issues, lifecycle, [6, 7, 8].map(thrown), NOW + 3, place, null);
		expect(unheld.outcomes.map((one) => "created" in one && one.created)).toEqual([
			true,
			true,
			true,
		]);
		expect(issues.issues()).toHaveLength(8);
	});
});
