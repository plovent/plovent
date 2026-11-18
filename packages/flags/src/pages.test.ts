// Landing pages made without a merge (API.md §5.68): entries and their versions
// kept alike in SQLite and in memory, a slug once a project, versions numbered
// and content-addressed, saved only over the version read, published only
// over the version that was live when asked, the live one never pruned nor
// removed, and the index the site reads holding live pages alone. Their
// preview links bound to project, slug, version and lapse; and the
// near-duplicate measure a table's rows and a project's pages are held to.

import { DatabaseSync } from "node:sqlite";
import { describe, expect, it } from "vitest";
import {
	jaccard,
	NEAR_DUPLICATE_FAIL,
	nearDuplicates,
	proseOf,
	shinglesOf,
	signatureOf,
	similarityOf,
	wordsOf,
} from "./neardup.ts";
import { mintPagePreview, PAGE_PREVIEW_MAX_SECONDS, readPagePreview } from "./pagepreview.ts";
import {
	canonicalOk,
	memoryPages,
	PAGE_SECTION_BYTES,
	PAGE_VERSIONS_KEPT,
	type PageContent,
	type PageEntry,
	type PageVersion,
	PAGES_MOST,
	type PagesAnswer,
	type PagesOp,
	pageContentProblems,
	pageHash,
	sqlPages,
} from "./pages.ts";
import { previewKeyFor } from "./preview.ts";

const NOW = Date.parse("2026-11-18T12:00:00Z");
const MIA = { id: "oauth:mia", label: "Mia" };
const ED = { id: "oauth:ed", label: "Ed" };

/** SQLite as a Durable Object's `sql` is asked, over Node's own. */
function sqlOf(): SqlStorage {
	const db = new DatabaseSync(":memory:");
	return {
		exec: (query: string, ...bindings: unknown[]) => {
			const statements = query.split(";").filter((one) => one.trim() !== "");
			let rows: unknown[] = [];
			for (const statement of statements) {
				const prepared = db.prepare(statement);
				rows = statement.trim().toUpperCase().startsWith("SELECT")
					? prepared.all(...(bindings as never[]))
					: (prepared.run(...(bindings as never[])), []);
			}
			return { toArray: () => rows };
		},
	} as unknown as SqlStorage;
}

const content = (headline: string, indexable = false): PageContent => ({
	title: `Spring sale: ${headline}`,
	description: "Twenty percent off every plan until April.",
	canonical: null,
	indexable,
	sections: [{ slot: "section.hero", props: { headline, cta: "Start free" } }],
});

const versionOf = (page: string, n: number, body: PageContent, at = NOW): PageVersion => ({
	page,
	version: n,
	hash: pageHash(body),
	content: body,
	at,
	by: MIA,
	note: null,
	checks: [],
	worst: "pass",
	from: null,
});

const entryOf = (id: string, slug: string, body: PageContent): PageEntry => ({
	id,
	slug,
	created_at: NOW,
	created_by: MIA,
	updated_at: NOW,
	updated_by: MIA,
	latest: 1,
	latest_hash: pageHash(body),
	live: null,
	live_hash: null,
	live_indexable: false,
	published_at: null,
	published_by: null,
	request: null,
});

const refused = (answer: PagesAnswer) =>
	answer && "refused" in answer ? (answer as { refused: string }).refused : null;

describe.each([
	["memory", () => memoryPages()],
	["SQLite", () => sqlPages(sqlOf())],
])("page entries, in %s", (_name, make) => {
	const fresh = () => {
		const store = make() as (op: PagesOp) => PagesAnswer;
		const first = content("Ship faster");
		store({
			op: "create",
			entry: entryOf("pg_1", "spring", first),
			version: versionOf("pg_1", 1, first),
		});
		return store;
	};

	it("keeps one page a slug, and a project's most", () => {
		const store = fresh();
		const again = content("Again");
		expect(
			refused(
				store({
					op: "create",
					entry: entryOf("pg_2", "spring", again),
					version: versionOf("pg_2", 1, again),
				}),
			),
		).toBe("slug_taken");
		for (let i = 2; i <= PAGES_MOST; i++) {
			const body = content(`Page ${i}`);
			const made = store({
				op: "create",
				entry: entryOf(`pg_${i}`, `page-${i}`, body),
				version: versionOf(`pg_${i}`, 1, body),
			});
			expect(refused(made)).toBeNull();
		}
		const over = content("One too many");
		expect(
			refused(
				store({
					op: "create",
					entry: entryOf("pg_x", "over", over),
					version: versionOf("pg_x", 1, over),
				}),
			),
		).toBe("too_many");
	});

	it("saves a version only over the one read, numbered and content-addressed, the oldest pruned but never the live one", () => {
		const store = fresh();
		const next = content("Ship faster, measured");
		const { version: _v, ...draft } = versionOf("pg_1", 0, next);
		expect(refused(store({ op: "draft", id: "pg_1", expected: 0, version: draft }))).toBe("stale");
		const saved = store({ op: "draft", id: "pg_1", expected: 1, version: draft }) as PageVersion;
		expect(saved.version).toBe(2);
		expect(saved.hash).toBe(pageHash(next));
		expect((store({ op: "get", id: "pg_1" }) as PageEntry).latest_hash).toBe(saved.hash);
		expect(store({ op: "content", hash: saved.hash })).toEqual(next);
		// Version 1 live; then far more saves than are kept.
		expect(
			refused(
				store({ op: "publish", id: "pg_1", version: 1, expected_live: null, by: ED, now: NOW }),
			),
		).toBeNull();
		for (let n = 2; n < PAGE_VERSIONS_KEPT + 10; n++) {
			const body = content(`Take ${n}`);
			const { version: _x, ...one } = versionOf("pg_1", 0, body);
			store({ op: "draft", id: "pg_1", expected: n, version: one });
		}
		const kept = store({ op: "versions", id: "pg_1" }) as PageVersion[];
		expect(kept).toHaveLength(PAGE_VERSIONS_KEPT);
		expect(kept.map((one) => one.version)).toContain(1);
		expect(kept[0]?.version).toBe(PAGE_VERSIONS_KEPT + 10);
	});

	it("publishes only over the version live when asked, and indexes live pages alone", () => {
		const store = fresh();
		const body = content("Indexed", true);
		store({
			op: "create",
			entry: entryOf("pg_2", "indexed", body),
			version: versionOf("pg_2", 1, body),
		});
		expect(store({ op: "index" })).toEqual([]);
		store({ op: "submit", id: "pg_1", version: 1, request: 7, now: NOW });
		expect((store({ op: "get", id: "pg_1" }) as PageEntry).request).toEqual({ id: 7, version: 1 });
		const live = store({
			op: "publish",
			id: "pg_1",
			version: 1,
			expected_live: null,
			by: ED,
			now: NOW + 1000,
		}) as PageEntry;
		expect(live).toMatchObject({ live: 1, published_by: ED, request: null, live_indexable: false });
		// An approval of a change asked while nothing was live, once something is.
		expect(
			refused(
				store({ op: "publish", id: "pg_1", version: 1, expected_live: null, by: ED, now: NOW }),
			),
		).toBe("live_changed");
		expect(
			refused(
				store({ op: "publish", id: "pg_2", version: 1, expected_live: null, by: ED, now: NOW }),
			),
		).toBeNull();
		expect(store({ op: "index" })).toEqual([
			{
				slug: "indexed",
				version: 1,
				hash: pageHash(body),
				indexable: true,
				published_at: new Date(NOW).toISOString(),
			},
			{
				slug: "spring",
				version: 1,
				hash: pageHash(content("Ship faster")),
				indexable: false,
				published_at: new Date(NOW + 1000).toISOString(),
			},
		]);
		// Taken down: out of the index, and only then removed.
		expect(refused(store({ op: "remove", id: "pg_2" }))).toBe("live");
		store({ op: "unpublish", id: "pg_2", by: ED, now: NOW });
		expect((store({ op: "index" }) as unknown[]).length).toBe(1);
		expect(refused(store({ op: "remove", id: "pg_2" }))).toBeNull();
		expect(store({ op: "get", id: "pg_2" })).toBeNull();
		expect(store({ op: "slug", slug: "indexed" })).toBeNull();
	});
});

describe("a page's content", () => {
	it("is held to its limits and a canonical that names a site", () => {
		const body = content("Fine");
		expect(pageContentProblems(body)).toEqual([]);
		const big = {
			...body,
			sections: [{ slot: "section.hero", props: { text: "x".repeat(PAGE_SECTION_BYTES) } }],
		};
		expect(pageContentProblems(big).map((one) => one.attr)).toEqual(["sections[0].props"]);
		expect(
			pageContentProblems({ ...body, title: " ", sections: [] }).map((one) => one.attr),
		).toEqual(["title", "sections"]);
		expect(canonicalOk("https://shop.example/spring")).toBe(true);
		expect(canonicalOk("/spring")).toBe(true);
		for (const bad of [
			"http://shop.example/",
			"//evil.example/",
			"javascript:alert(1)",
			"https://u:p@x.example/",
		]) {
			expect(canonicalOk(bad), bad).toBe(false);
		}
	});

	it("hashes the same whatever its keys' order", () => {
		const a = content("Same");
		const b = {
			sections: a.sections,
			indexable: a.indexable,
			canonical: a.canonical,
			description: a.description,
			title: a.title,
		};
		expect(pageHash(b)).toBe(pageHash(a));
		expect(pageHash({ ...a, indexable: true })).not.toBe(pageHash(a));
	});
});

describe("a page's preview link", () => {
	it("shows one version of one slug of one project, until it lapses", async () => {
		const key = await previewKeyFor(new Uint8Array(32).fill(3), "shop");
		const hash = pageHash(content("Draft"));
		const token = await mintPagePreview(key, {
			project: "shop",
			slug: "spring",
			hash,
			expiresAt: NOW + 3_600_000,
		});
		expect(token.startsWith("pg1.")).toBe(true);
		expect(await readPagePreview(key, "shop", token, NOW)).toEqual({
			project: "shop",
			slug: "spring",
			hash,
			expiresAt: NOW + 3_600_000,
		});
		expect(await readPagePreview(key, "other", token, NOW)).toBe("forged");
		expect(await readPagePreview(key, "shop", token, NOW + 3_600_000)).toBe("expired");
		const otherKey = await previewKeyFor(new Uint8Array(32).fill(3), "other");
		expect(await readPagePreview(otherKey, "shop", token, NOW)).toBe("forged");
		// Its payload changed: the signature no longer holds.
		const [prefix, payload, signature] = token.split(".");
		const changed = JSON.parse(Buffer.from(payload as string, "base64url").toString());
		changed.s = "another";
		const swapped = `${prefix}.${Buffer.from(JSON.stringify(changed)).toString("base64url")}.${signature}`;
		expect(await readPagePreview(key, "shop", swapped, NOW)).toBe("forged");
		// A slot's preview token is never read as a page's.
		expect(await readPagePreview(key, "shop", `pv1.${payload}.${signature}`, NOW)).toBe(
			"malformed",
		);
		const long = await mintPagePreview(key, {
			project: "shop",
			slug: "spring",
			hash,
			expiresAt: NOW + (PAGE_PREVIEW_MAX_SECONDS + 3600) * 1000,
		});
		expect(await readPagePreview(key, "shop", long, NOW)).toBe("forged");
	});
});

describe("near-duplicate pages", () => {
	const template = (tool: string, extra = "") =>
		`Compare ${tool} with Plovent. Plovent runs analytics, flags and experiments on your own Cloudflare account, so your data stays yours and the bill stays small. ${extra}`;

	it("reads words lower-cased and unaccented, and shingles of three", () => {
		expect(wordsOf("Café, CAFÉ! a b 42")).toEqual(["cafe", "cafe", "42"]);
		// An accent taken off, never a word cut at it.
		expect(wordsOf("naïve façade")).toEqual(["naive", "facade"]);
		expect([...shinglesOf("one two")]).toEqual(["one two"]);
		expect(shinglesOf("one two three four five").size).toBe(3);
	});

	it("estimates Jaccard from MinHash within its error", () => {
		const a = shinglesOf(template("Mixpanel"));
		const b = shinglesOf(template("Amplitude"));
		const exact = jaccard(a, b);
		const estimate = similarityOf(signatureOf(a) as Uint32Array, signatureOf(b) as Uint32Array);
		expect(Math.abs(estimate - exact)).toBeLessThan(0.15);
	});

	it("fails a name swapped into a template, warns at a page that adds a little, and passes one that says its own", () => {
		const rows = [
			{ id: "mixpanel", text: template("Mixpanel") },
			{ id: "amplitude", text: template("Amplitude") },
			{
				id: "heap",
				text: template("Heap", "Heap captures every click."),
			},
			{
				id: "posthog",
				text: "PostHog is an open source product suite; it is hosted by PostHog in its own cloud, priced per event after a free tier, with session replay, surveys and a data warehouse beside its analytics.",
			},
		];
		const found = nearDuplicates(rows);
		expect(found[0]).toMatchObject({ a: "mixpanel", b: "amplitude", level: "fail" });
		expect((found[0]?.similarity ?? 0) >= NEAR_DUPLICATE_FAIL).toBe(true);
		expect(found.find((one) => one.b === "heap" || one.a === "heap")?.level).toBe("warn");
		expect(found.some((one) => one.a === "posthog" || one.b === "posthog")).toBe(false);
		// Thresholds of the caller's.
		expect(nearDuplicates(rows, { warn: 0.99, fail: 1 }).length).toBeLessThanOrEqual(1);
	});

	it("reads the prose of props, never their links, assets or colours", () => {
		expect(
			proseOf({
				headline: "Ship faster",
				href: "https://shop.example/x",
				image: { id: `${"a".repeat(64)}.webp`, alt: "A person at a desk" },
				accent: "#ff5e1f",
				items: [{ q: "Note: it works", a: "mailto:x@example.com" }],
			}),
		).toBe("Ship faster A person at a desk Note: it works");
	});
});
