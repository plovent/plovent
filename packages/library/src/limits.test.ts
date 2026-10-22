/**
 * Every list the library object binds, past a Durable Object's 100 values a
 * statement, over the stand-in that holds `node:sqlite` to its limits (API.md
 * §5.28 to §5.44): each module's reads of a page or a filter of 150, its
 * writes to 150 rows at once, and what an insight's delete takes with it. A
 * list asked in parts (`inParts`) is asked of 150 values beside the
 * statement's others, so a part one value too long fails here; a filter bound
 * as one JSON array is given 150. And a skill version whose row would pass
 * 2 MB is refused, keeping nothing, where the object would fail its write;
 * and a notebook whose search index would pass it is kept, its index what
 * fits.
 */

import { rowBytes } from "@plovent/schema";
import { describe, expect, it } from "vitest";
import { nodeSql } from "../../destinations/src/sql.fixture.ts";
import { alertRow, checksOf, insightRow, PROJECT, SETTINGS } from "./alerts.fixture.ts";
import { Library } from "./object.ts";
import { isRefused, type Outcome } from "./refusals.ts";
import type { NewSkill } from "./skills.ts";
import { dashboardRow, subscriptionRow, textTileRow, tileRow } from "./subscriptions.fixture.ts";

const N = 150;
const NOW = Date.parse("2026-10-07T12:00:00Z");
const HOUR = 3_600_000;
const BY = { by: "tok_1", now: NOW };

const range = (n: number) => Array.from({ length: n }, (_, i) => i);
/** 150 values, the first one that matches. */
const many = (first: string) => [first, ...range(N - 1).map((i) => `${first}-${i}`)];

function setup() {
	const sql = nodeSql();
	return { sql, library: new Library(sql, { now: NOW }) };
}

const count = (sql: ReturnType<typeof nodeSql>, table: string) =>
	(sql.db.prepare(`SELECT count(*) AS n FROM ${table}`).get() as { n: number }).n;

const made = <T>(outcome: Outcome<T> | null): T => {
	if (outcome === null) throw new Error("nothing was made");
	if (isRefused(outcome)) throw new Error(JSON.stringify(outcome.refused));
	return outcome;
};

describe("insights", () => {
	it("are read, listed, searched and deleted 150 at once", () => {
		const { library } = setup();
		const ids = range(N).map(
			(i) =>
				library.createInsight({
					name: `insight ${i}`,
					derived_name: null,
					description: null,
					question: { v: 1, kind: "trend", series: [] },
					display: null,
					favorited: false,
					tags: ["shared"],
					actions: [],
					...BY,
				}).id,
		);
		expect(library.insightsById(ids).map((insight) => insight.id)).toEqual(ids);
		const filter = {
			ids,
			tags: many("shared"),
			created_by: many("tok_1"),
			kinds: many("trend"),
		};
		const listed = library.listInsights({
			...filter,
			order: { field: "id", descending: false },
			limit: 1000,
			offset: 0,
		});
		expect(listed.insights.map((insight) => insight.id)).toEqual(ids);
		expect(library.insightSearchRows(filter)).toHaveLength(N);
		library.insights.setDeleted(ids, true, NOW);
		expect(library.insightsById(ids)).toEqual([]);
		library.insights.setDeleted(ids, false, NOW);
		expect(library.insightsById(ids)).toHaveLength(N);
	});
});

describe("dashboards", () => {
	it("show 150 insights and 150 texts, each insight's tiles found", () => {
		const { library } = setup();
		const board = dashboardRow(library);
		const insights = range(N).map(() => insightRow(library));
		for (const [y, id] of insights.entries()) tileRow(library, board, id, { y });
		for (const y of range(N)) textTileRow(library, board, `text ${y}`, N + y);
		const view = library.dashboard(board);
		expect(view?.tiles.filter(({ insight }) => insight?.dashboard_tiles.length === 1)).toHaveLength(
			N,
		);
		expect(view?.tiles.filter(({ text }) => text !== null)).toHaveLength(N);
		expect(library.dashboards.tilesOfInsights(insights).map((tile) => tile.insight_id)).toEqual(
			insights,
		);
	});

	it("delete their 150 insights with them, and bring them back", () => {
		const { library } = setup();
		const board = dashboardRow(library);
		const insights = range(N).map(() => insightRow(library));
		for (const [y, id] of insights.entries()) tileRow(library, board, id, { y });
		made(library.updateDashboard(board, { deleted: true, delete_insights: true, ...BY }));
		expect(library.insightsById(insights)).toEqual([]);
		made(library.updateDashboard(board, { deleted: false, ...BY }));
		expect(library.insightsById(insights)).toHaveLength(N);
	});

	it("are read, listed and searched 150 at once, and an insight found on all 150", () => {
		const { library } = setup();
		const shared = insightRow(library);
		const boards = range(N).map((i) =>
			library.dashboards.insert({
				name: `dashboard ${i}`,
				description: "",
				pinned: false,
				filters: {},
				tags: ["shared"],
				creation_mode: "default",
				deleted: false,
				created_at: NOW,
				created_by: "tok_1",
				agent_made: false,
				updated_at: NOW,
			}),
		);
		for (const board of boards) tileRow(library, board, shared);
		expect(library.dashboardsById(boards).map((board) => board.id)).toEqual(boards);
		const filter = { ids: boards, tags: many("shared") };
		expect(library.listDashboards(filter, 1000, 0).dashboards).toHaveLength(N);
		expect(library.dashboardSearchRows(filter)).toHaveLength(N);
		expect(library.dashboards.insightsOnAll(boards)).toEqual([shared]);
		expect(library.insight(String(shared))?.dashboard_tiles).toHaveLength(N);
	});
});

describe("skills", () => {
	const skill = (fields: Partial<NewSkill> = {}): NewSkill => ({
		name: "my-skill",
		description: "A test skill",
		body: "# Test\nDo the thing.",
		license: "",
		compatibility: "",
		allowed_tools: [],
		metadata: {},
		files: [],
		by: "tok_1",
		now: NOW,
		store_max_bytes: 1e12,
		...fields,
	});

	it("are listed 150 at once, each with its history and files, by 150 names or makers", () => {
		const { library } = setup();
		const names = range(N).map((i) => `skill-${i}`);
		for (const name of names)
			made(
				library.skills.create(
					skill({ name, files: [{ path: "a.md", content: name, content_type: "text/markdown" }] }),
				),
			);
		const all = library.skills.list({ limit: 1000, offset: 0 }).skills;
		expect(all).toHaveLength(N);
		expect(all.every((one) => one.files.length === 1 && one.version_count === 1)).toBe(true);
		const named = library.skills.list({ names, created_by: many("tok_1"), limit: 1000, offset: 0 });
		expect(named.skills).toHaveLength(N);
	});

	it("refuse a version whose row would pass 2 MB, keeping nothing of it", () => {
		const { sql, library } = setup();
		// Its metadata kept twice, as JSON and in the frontmatter rendered from it: 2,040,000 bytes.
		const metadata = library.skills.create(skill({ metadata: { notes: "x".repeat(1_020_000) } }));
		expect(isRefused(metadata) && metadata.refused.detail).toMatch(
			/hold at most 2000000 bytes together, what one row of the project's object holds/,
		);
		// A body of 1 MB of headings, whose outline is several times that.
		const outline = library.skills.create(
			skill({ name: "headings", body: "# a\n".repeat(250_000) }),
		);
		expect(isRefused(outline)).toBe(true);
		expect(count(sql, "skills")).toBe(0);
		expect(count(sql, "skill_blobs")).toBe(0);
		// A body of 1 MB with no headings is kept, as a blob of its own; and metadata of 1,900,000
		// bytes together.
		made(library.skills.create(skill({ name: "long", body: "x".repeat(999_000) })));
		expect(library.skills.read("long")).toMatchObject({ skill: { body: "x".repeat(999_000) } });
		made(library.skills.create(skill({ name: "noted", metadata: { notes: "x".repeat(950_000) } })));
	});
});

describe("playlists", () => {
	it("list a page of 150 with their pins counted, by 150 makers", () => {
		const { library } = setup();
		for (const i of range(N)) {
			const { short_id } = library.playlists.create({
				name: `playlist ${i}`,
				derived_name: null,
				description: "",
				pinned: false,
				type: "collection",
				filters: {},
				...BY,
			});
			const pins = range(i % 3).map((n) => ({
				session_id: `session-${n}`,
				start_time: null,
				expires_at: null,
			}));
			made(library.playlists.pin(short_id, pins, NOW));
		}
		const page = library.playlists.list({
			created_by: many("tok_1"),
			order: { field: "created_at", descending: false },
			limit: N,
			now: NOW,
		});
		expect(page.playlists.map((one) => one.pin_count)).toEqual(range(N).map((i) => i % 3));
	});
});

describe("alerts", () => {
	it("are listed 150 at once with the checks that fired, and go with their insight", () => {
		const { sql, library } = setup();
		const insight = insightRow(library);
		const ids = range(N).map(() => alertRow(sql, library, { insightId: insight }));
		for (const [i, id] of ids.entries())
			sql.exec(
				"INSERT INTO alert_checks (id, alert_id, created_at, state, triggered_points) VALUES (?, ?, ?, 'Firing', '[1]')",
				`check-${i}`,
				id,
				NOW + i,
			);
		const listed = library.alerts.list();
		expect(listed).toHaveLength(N);
		expect(listed.every((view) => view.checks?.length === 1)).toBe(true);
		library.updateInsight(String(insight), { deleted: true, ...BY });
		expect(library.alerts.list()).toEqual([]);
		expect(count(sql, "alert_checks")).toBe(0);
	});
});

describe("endpoints", () => {
	it("are listed by 150 makers and tags, and their runs counted by 150 names", () => {
		const { library } = setup();
		const names = range(N).map((i) => `endpoint-${i}`);
		for (const name of names) {
			const { endpoint } = made(
				library.endpoints.create({
					name,
					query: { kind: "HogQLQuery", query: "select 1" },
					description: "",
					is_active: true,
					data_freshness_seconds: 86_400,
					max_bytes: null,
					derived_from_insight: null,
					tags: ["shared"],
					...BY,
				}),
			);
			library.endpoints.record({
				endpoint: endpoint.id,
				version: 1,
				token: "tok_1",
				at: NOW,
				outcome: "answered",
				ms: 10,
				scanned_bytes: 0,
				billed_bytes: 0,
				cost_usd: 0,
			});
		}
		const listed = library.endpoints.list({
			created_by: many("tok_1"),
			tags: many("shared"),
			limit: 1000,
			offset: 0,
		});
		expect(listed.endpoints).toHaveLength(N);
		const hour = Math.floor(NOW / HOUR) * HOUR;
		const usage = library.endpoints.usage({ from: hour, to: hour + HOUR, names, by: "endpoint" });
		expect(usage).toHaveLength(N);
		expect(usage.every((row) => row.calls === 1)).toBe(true);
	});
});

describe("notebooks", () => {
	it("are listed by 150 `contains` pairs, makers and editors", () => {
		const { library } = setup();
		const write = (markdown: string) =>
			made(library.notebooks.create({ title: null, markdown, ...BY })).notebook.short_id;
		const insight = write(`<Insight id="insight_one" />\n\n<Person id="person_one" />`);
		const flag = write("<FeatureFlag id={1} />");
		const list = (query: {
			contains?: string;
			created_by?: string[];
			last_modified_by?: string[];
		}) =>
			library.notebooks
				.list({ ...query, order: { field: "created_at", descending: false }, limit: 100 })
				.notebooks.map((notebook) => notebook.short_id);
		// None has a recording: each of 148 pairs holds of both.
		const absent = range(N - 2).map((i) => `recording:false recording-${i}:false`);
		expect(list({ contains: ["query:insight_one", "person:true", ...absent].join(" ") })).toEqual([
			insight,
		]);
		expect(list({ contains: ["query:false", ...absent, "feature-flag:1"].join(",") })).toEqual([
			flag,
		]);
		expect(list({ created_by: many("tok_1"), last_modified_by: many("tok_1") })).toEqual([
			insight,
			flag,
		]);
	});

	it("keep a megabyte of words whole, and search what of them fits the index's row", () => {
		const { sql, library } = setup();
		// Words starting with x are kept in hex: 18 bytes of index each, 465 more than the row
		// holds beside the title's.
		const words = range(111_137).map((i) => `xw${String(i).padStart(6, "0")}`);
		const markdown = words.join(" ");
		expect(markdown.length).toBeLessThanOrEqual(1024 * 1024);
		const shortId = made(library.notebooks.create({ title: "Words", markdown, ...BY })).notebook
			.short_id;
		const found = (search: string) =>
			library.notebooks
				.list({ search, order: { field: "created_at", descending: false }, limit: 10 })
				.notebooks.map((notebook) => notebook.short_id);
		// Kept whole; the index holds its words in PostgreSQL's order, as many as its row holds.
		expect(library.notebooks.get(shortId)?.markdown).toBe(markdown);
		expect(found(words[0] as string)).toEqual([shortId]);
		expect(found(words[100_000] as string)).toEqual([shortId]);
		expect(found(words.at(-1) as string)).toEqual([]);
		expect(found("words")).toEqual([shortId]);
		// Its row within what one row holds, and filled to the last token that fits.
		const row = sql.db.prepare("SELECT * FROM notebook_search_content").get() as Record<
			string,
			string | number
		>;
		const bytes = rowBytes(...Object.values(row));
		expect(bytes).toBeLessThanOrEqual(2_000_000);
		expect(bytes).toBeGreaterThan(2_000_000 - 18);
		// Whole tokens only, each a word's 17 characters of hex.
		expect(
			new Set(
				String(row.c1)
					.split(" ")
					.map((token) => token.length),
			),
		).toEqual(new Set([17]));
		// A save that keeps it so changes nothing of the index's bound.
		const saved = library.notebooks.update(shortId, { title: "More words", ...BY });
		expect(saved && !isRefused(saved)).toBe(true);
	});
});

describe("subscriptions", () => {
	it("are listed for 150 insights, and an insight's 150 go with it", () => {
		const { sql, library } = setup();
		const insights = range(N).map(() => insightRow(library));
		for (const insight of insights) subscriptionRow(sql, { insight });
		expect(library.subscriptions.list({ insights })).toHaveLength(N);
		const one = insightRow(library);
		for (const _ of range(N)) subscriptionRow(sql, { insight: one });
		library.updateInsight(String(one), { deleted: true, ...BY });
		expect(library.subscriptions.list({ insight: one })).toEqual([]);
		expect(count(sql, "subscriptions")).toBe(N);
	});
});

describe("annotations", () => {
	it("draw on an insight's chart those of the 150 dashboards it is on", () => {
		const { library } = setup();
		const insight = insightRow(library);
		const boards = range(N).map(() => dashboardRow(library));
		for (const board of boards) {
			tileRow(library, board, insight);
			made(
				library.annotations.create({
					content: `on ${board}`,
					date_marker: NOW,
					scope: "dashboard",
					insight_id: null,
					dashboard_id: board,
					emoji: null,
					creation_type: "USR",
					hidden_in_user_interface: null,
					...BY,
				}),
			);
		}
		const listed = made(
			library.annotations.list({ limit: 1000, overlay: { insight: String(insight) } }),
		);
		expect(listed.annotations).toHaveLength(N);
	});
});

describe("an alert check's labels and words", () => {
	/** A breakdown's value of 3 MB, as a line's label in what a check found. */
	const LABEL = `$pageview - ${"v".repeat(3_000_000)}`;
	const firing = (label: string) => ({
		kind: "result" as const,
		result: {
			value: 500,
			breaches: [
				`The insight value (${label}) for previous day (500) is more than upper threshold (100.0)`,
			],
			triggeredMetadata: { breaching_rows: [{ label, value: 500 }], breaching_row_count: 1 },
		},
	});

	function checked(outcome: Parameters<Library["alerts"]["record"]>[3]) {
		const { sql, library } = setup();
		const id = alertRow(sql, library);
		const fingerprint = library.alerts.checkContext(id, SETTINGS.timezone)?.fingerprint as string;
		const recorded = library.alerts.record(
			id,
			`alert-${id}`,
			fingerprint,
			outcome,
			NOW,
			SETTINGS,
			PROJECT,
		);
		const check = checksOf(library, id)[0];
		const notification = recorded.check
			? library.alerts.pendingNotification(recorded.check.id)
			: null;
		return { recorded, check, notification };
	}

	/** The rows a check found breaching, as it keeps them. */
	const breachingRows = (check: { triggered_metadata: unknown } | undefined) =>
		(check?.triggered_metadata as { breaching_rows?: Array<{ label: string }> } | null)
			?.breaching_rows ?? [];

	it("keeps a check whose labels would pass its row, each text cut to 10,000 characters", () => {
		const { recorded, check, notification } = checked(firing(LABEL));
		expect(recorded.check?.state).toBe("Firing");
		const rows = breachingRows(check);
		expect(rows[0]?.label).toBe(`${LABEL.slice(0, 9_997)}...`);
		const breaches = String(notification?.properties.breaches);
		expect(breaches).toHaveLength(10_000);
		expect(breaches.startsWith("The insight value ($pageview - vvv")).toBe(true);
	});

	it("keeps an errored check whose words would pass its row, its message cut", () => {
		const { check } = checked({
			kind: "error",
			error: { message: `R2 SQL answered 400: ${LABEL}` },
		});
		expect(check?.state).toBe("Errored");
		expect(check?.error?.message).toHaveLength(10_000);
	});

	it("keeps a check that fits as it came", () => {
		const { check, notification } = checked(firing("$pageview - Chrome"));
		const rows = breachingRows(check);
		expect(rows[0]?.label).toBe("$pageview - Chrome");
		expect(String(notification?.properties.breaches)).toContain("($pageview - Chrome)");
	});
});
