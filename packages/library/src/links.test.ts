/**
 * Campaign links in the library object (API.md §5.71), over `node:sqlite`:
 * a key is one link's, a change keeps what it does not say and answers the
 * link as it was, an archived link is still found by its key, and the list
 * pages newest first with `%` and `_` in a search read as themselves.
 */

import { describe, expect, it } from "vitest";
import { nodeSql } from "../../destinations/src/sql.fixture.ts";
import type { NewLink, StoredLink } from "./links.ts";
import { MAX_LINKS } from "./links.ts";
import { Library } from "./object.ts";
import { isRefused, type Outcome } from "./refusals.ts";

const NOW = Date.parse("2026-12-01T12:00:00Z");

function setup() {
	const sql = nodeSql();
	return { sql, links: new Library(sql, { now: NOW }).links };
}

const fields = (key: string, at = NOW, more: Partial<NewLink> = {}): NewLink => ({
	id: `id-${key}`,
	key,
	url: `https://www.example.com/${key}`,
	utm_source: null,
	utm_medium: null,
	utm_campaign: null,
	utm_term: null,
	utm_content: null,
	note: null,
	by: "tok_1",
	now: at,
	...more,
});

const made = <T>(outcome: Outcome<T> | null): T => {
	if (outcome === null || isRefused(outcome)) throw new Error(JSON.stringify(outcome));
	return outcome;
};

describe("links", () => {
	it("makes a link, marked an agent's where a limited credential made it", () => {
		const { links } = setup();
		const { link } = made(links.create(fields("spring", NOW, { utm_source: "news" })));
		expect(link).toEqual({
			id: "id-spring",
			key: "spring",
			url: "https://www.example.com/spring",
			utm_source: "news",
			utm_medium: null,
			utm_campaign: null,
			utm_term: null,
			utm_content: null,
			note: null,
			archived: false,
			agent_made: false,
			created_at: NOW,
			created_by: "tok_1",
			updated_at: NOW,
			updated_by: "tok_1",
		} satisfies StoredLink);
		expect(made(links.create(fields("bot", NOW, { agent: true }))).link.agent_made).toBe(true);
		expect(links.get("id-spring")).toEqual(link);
		expect(links.byKey("spring")).toEqual(link);
		expect(links.get("nope")).toBeNull();
		expect(links.byKey("nope")).toBeNull();
	});

	it("refuses a key another link has, keeping the first", () => {
		const { links } = setup();
		made(links.create(fields("spring")));
		const again = links.create({ ...fields("spring"), id: "other", url: "https://b.example/" });
		expect(again).toMatchObject({ refused: { status: 409, code: "key_taken", attr: "key" } });
		expect(links.byKey("spring")?.id).toBe("id-spring");
		expect(links.list({ limit: 10 }).links).toHaveLength(1);
	});

	it("changes the fields sent over what it has, and answers what it was", () => {
		const { links } = setup();
		made(links.create(fields("spring", NOW, { utm_source: "news", note: "first" })));
		const changed = made(
			links.update("id-spring", {
				url: "https://www.example.com/new",
				utm_source: null,
				by: "tok_2",
				now: NOW + 5,
			}),
		);
		expect(changed.before).toMatchObject({
			url: "https://www.example.com/spring",
			utm_source: "news",
		});
		expect(changed.link).toMatchObject({
			key: "spring",
			url: "https://www.example.com/new",
			utm_source: null,
			note: "first",
			created_at: NOW,
			created_by: "tok_1",
			updated_at: NOW + 5,
			updated_by: "tok_2",
		});
		expect(links.update("nope", { note: "x", by: "tok_1", now: NOW })).toBeNull();
	});

	it("keeps an archived link by its key, out of the list unless asked", () => {
		const { links } = setup();
		made(links.create(fields("kept")));
		made(links.create(fields("old", NOW + 1)));
		made(links.update("id-old", { archived: true, by: "tok_1", now: NOW + 2 }));
		expect(links.byKey("old")?.archived).toBe(true);
		const keys = (archived?: boolean) =>
			links.list({ limit: 10, ...(archived ? { archived } : {}) }).links.map((link) => link.key);
		expect(keys()).toEqual(["kept"]);
		expect(keys(true)).toEqual(["old", "kept"]);
	});

	it("pages newest first, ties by id, and searches the key, the destination and the note", () => {
		const { links } = setup();
		for (const [i, key] of ["a", "b", "c", "d", "e"].entries()) {
			// Two made in the same millisecond: their ids order them.
			made(
				links.create(fields(key, NOW + Math.floor(i / 2), { note: i === 1 ? "50%_off" : null })),
			);
		}
		const first = links.list({ limit: 2 });
		expect(first.links.map((link) => link.key)).toEqual(["e", "d"]);
		expect(first.has_more).toBe(true);
		const last = first.links[1] as StoredLink;
		const next = links.list({ limit: 2, after: { created_at: last.created_at, id: last.id } });
		expect(next.links.map((link) => link.key)).toEqual(["c", "b"]);
		const end = links.list({ limit: 2, after: { created_at: NOW, id: "id-b" } });
		expect(end).toMatchObject({ has_more: false });
		expect(end.links.map((link) => link.key)).toEqual(["a"]);
		const found = (search: string) =>
			links.list({ limit: 10, search }).links.map((link) => link.key);
		expect(found("50%_off")).toEqual(["b"]);
		expect(found("5_%")).toEqual([]);
		expect(found("EXAMPLE.com/c")).toEqual(["c"]);
		expect(found("example")).toHaveLength(5);
	});

	it("refuses a link past what a project keeps", () => {
		const { sql, links } = setup();
		sql.db.exec(
			`WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM n WHERE i < ${MAX_LINKS})
			 INSERT INTO links (id, key, url, created_at, created_by, updated_at, updated_by)
			 SELECT 'id' || i, 'k' || i, 'https://www.example.com/', ${NOW}, 't', ${NOW}, 't' FROM n`,
		);
		expect(links.create(fields("one-more"))).toMatchObject({
			refused: { status: 409, code: "too_many_links" },
		});
	});
});
