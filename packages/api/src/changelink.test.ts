/**
 * A change's link (§5.45): a pull request's or commit's URL, a commit as its
 * writer names it, or one not pushed anywhere yet; a URL that is none, or
 * not the web's, refused.
 */

import { describe, expect, it } from "vitest";
import { changeLink } from "./changelink.ts";

describe("a change's link", () => {
	it("keeps a pull request's or a commit's URL as it is", () => {
		expect(changeLink("https://github.com/o/r/pull/7")).toBe("https://github.com/o/r/pull/7");
		expect(changeLink("http://git.example.com/c/6a10d41")).toBe("http://git.example.com/c/6a10d41");
	});

	it("keeps a commit named as its writer names it: its SHA or a ref", () => {
		expect(changeLink("6a10d41")).toBe("6a10d41");
		expect(changeLink(" plovent-analytics@6a10d41 ")).toBe("plovent-analytics@6a10d41");
	});

	it("keeps a commit not pushed anywhere yet as a `git:` reference", () => {
		expect(changeLink({ commit: "6a10d41" })).toBe("git:6a10d41");
		expect(changeLink({ commit: "6a10d41", branch: "plovent-analytics", repo: "stash" })).toBe(
			"git:6a10d41?branch=plovent-analytics&repo=stash",
		);
		expect(changeLink({ commit: "6a10d41", branch: "feat/a b" })).toBe(
			"git:6a10d41?branch=feat%2Fa+b",
		);
	});

	it("refuses a URL that is none, or not the web's, and a reference without its commit", () => {
		expect(changeLink("https://not a url")).toMatchObject({
			problem: expect.stringContaining("not a URL"),
		});
		expect(changeLink("ftp://example.com/x")).toMatchObject({
			problem: expect.stringContaining("http(s)"),
		});
		expect(changeLink("")).toMatchObject({ problem: expect.stringContaining("empty") });
		expect(changeLink({ branch: "main" })).toMatchObject({
			problem: expect.stringContaining("`links.change.commit`"),
		});
		expect(changeLink({ commit: "abc", sha: "def" })).toMatchObject({
			problem: expect.stringContaining("not `sha`"),
		});
		expect(changeLink(7)).toMatchObject({ problem: expect.stringContaining("a URL, a commit") });
		expect(changeLink("x".repeat(2049))).toMatchObject({
			problem: expect.stringContaining("over"),
		});
	});
});
