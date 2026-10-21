/**
 * Share links in the library object, over `node:sqlite` (API.md §5.47): a
 * token made on the first write and replaced on rotation, the link off with
 * what it shares deleted and left off when it comes back, and the sessions a
 * password opens ended by every change that should end them. PostHog's own
 * tests of its sharing API, through this API, are
 * `packages/api/src/sharing.test.ts`.
 */

import { describe, expect, it } from "vitest";
import { nodeSql } from "../../destinations/src/sql.fixture.ts";
import { MIGRATIONS } from "./migrations.ts";
import { type DashboardOutcome, Library, type SharedObject } from "./object.ts";
import type { Outcome } from "./refusals.ts";
import { newShareToken, SHARE_SESSION_MS, type ShareChanged } from "./sharing.ts";

const NOW = Date.parse("2026-10-21T12:00:00Z");
const BY = { by: "tok_1", now: NOW };
const TREND = { v: 1, kind: "trend", series: [{ event: "$pageview" }] };

function setup() {
	const library = new Library(nodeSql());
	const insight = library.createInsight({
		name: "Pageviews",
		derived_name: null,
		description: null,
		question: TREND,
		display: null,
		favorited: false,
		tags: [],
		actions: [],
		...BY,
	});
	return { library, insight };
}

function changed(outcome: Outcome<ShareChanged>): ShareChanged {
	if ("refused" in outcome) throw new Error(JSON.stringify(outcome.refused));
	return outcome;
}

describe("a share link in the library object", () => {
	it("is the thirteenth migration, its three tables", () => {
		expect(MIGRATIONS[12]).toMatchObject({ version: 13, name: "sharing" });
	});

	it("makes its token on the first write, PostHog's 30 URL-safe characters, and keeps it", () => {
		const { library, insight } = setup();
		expect(library.sharing.get("insight", insight.id)).toEqual({ share: null, passwords: [] });
		const made = changed(library.changeShare("insight", insight.id, { enabled: true }, BY));
		expect(made.before).toBeNull();
		expect(made.after.access_token).toMatch(/^[A-Za-z0-9_-]{30}$/);
		const again = changed(library.changeShare("insight", insight.id, { enabled: false }, BY));
		expect(again.after.access_token).toBe(made.after.access_token);
		expect(again.before?.enabled).toBe(true);
		expect(newShareToken()).not.toBe(newShareToken());
	});

	it("shows what it shares only while on, and its token no more once rotated", () => {
		const { library, insight } = setup();
		const on = changed(library.changeShare("insight", insight.id, { enabled: true }, BY)).after;
		expect(
			(library.shared(on.access_token) as SharedObject & { insight: unknown }).insight,
		).toMatchObject({
			id: insight.id,
		});
		const rotated = changed(library.rotateShare("insight", insight.id, BY)).after;
		expect(rotated.access_token).not.toBe(on.access_token);
		expect(rotated.enabled).toBe(true);
		expect(library.shared(on.access_token)).toBeNull();
		expect(library.shared(rotated.access_token)).not.toBeNull();
		changed(library.changeShare("insight", insight.id, { enabled: false }, BY));
		expect(library.shared(rotated.access_token)).toBeNull();
		expect(library.shared("no-such-token-at-all")).toBeNull();
	});

	it("goes off with what it shares, and stays off when it is brought back", () => {
		const { library, insight } = setup();
		const token = changed(library.changeShare("insight", insight.id, { enabled: true }, BY)).after
			.access_token;
		library.updateInsight(insight.short_id, { deleted: true, ...BY });
		expect(library.shared(token)).toBeNull();
		expect(library.sharing.get("insight", insight.id).share?.enabled).toBe(false);
		library.updateInsight(insight.short_id, { deleted: false, ...BY });
		expect(library.shared(token)).toBeNull();
		// A deleted insight's share is not written: 404, as its own read.
		library.updateInsight(insight.short_id, { deleted: true, ...BY });
		expect(library.changeShare("insight", insight.id, { enabled: true }, BY)).toMatchObject({
			refused: { status: 404 },
		});
	});

	it("goes off with a dashboard deleted, and with the insights its delete took", () => {
		const { library, insight } = setup();
		const made = library.createDashboard({
			name: "Board",
			description: "",
			pinned: false,
			tags: [],
			...BY,
		}) as Exclude<DashboardOutcome, { refused: unknown }>;
		const id = made.dashboard.dashboard.id;
		library.createInsightTile(id, { insight: insight.short_id, ...BY });
		const board = changed(library.changeShare("dashboard", id, { enabled: true }, BY)).after;
		const alone = changed(library.changeShare("insight", insight.id, { enabled: true }, BY)).after;
		const shown = library.shared(board.access_token) as { dashboard: { tiles: unknown[] } };
		expect(shown.dashboard.tiles).toHaveLength(1);
		library.updateDashboard(id, { deleted: true, delete_insights: true, ...BY });
		expect(library.shared(board.access_token)).toBeNull();
		expect(library.shared(alone.access_token)).toBeNull();
	});

	it("keeps a password's hash, refused until the share asks for one, at most ten", () => {
		const { library, insight } = setup();
		changed(library.changeShare("insight", insight.id, { enabled: true }, BY));
		const hash = { hash: "pbkdf2_sha256$1$salt$x", note: "for the board" };
		expect(library.addSharePassword("insight", insight.id, hash, BY)).toMatchObject({
			refused: { status: 400, code: "password_not_required" },
		});
		changed(library.changeShare("insight", insight.id, { password_required: true }, BY));
		for (let i = 0; i < 10; i++) {
			expect(library.addSharePassword("insight", insight.id, hash, BY)).toHaveProperty("password");
		}
		expect(library.addSharePassword("insight", insight.id, hash, BY)).toMatchObject({
			refused: { code: "limit_exceeded" },
		});
		const listed = library.sharing.get("insight", insight.id).passwords;
		expect(listed).toHaveLength(10);
		expect(listed[0]).toEqual({
			id: 10,
			note: "for the board",
			created_at: NOW,
			created_by: "tok_1",
		});
		expect(JSON.stringify(listed)).not.toContain("pbkdf2");
	});

	it("ends a session with its password, its token, the share going off or its password asked no more", () => {
		const { library, insight } = setup();
		const share = () => library.sharing.get("insight", insight.id).share;
		const token = () => share()?.access_token as string;
		changed(
			library.changeShare("insight", insight.id, { enabled: true, password_required: true }, BY),
		);
		const added = library.addSharePassword("insight", insight.id, { hash: "h", note: "" }, BY);
		const password = ("password" in added ? added.password.id : 0) as number;
		const open = (hash: string) => library.sharing.openSession(token(), password, hash, NOW);
		const unlocks = (hash: string) => library.sharing.unlocks(share()?.id as number, hash, NOW);

		expect(open("a")).toEqual({ expires_at: NOW + SHARE_SESSION_MS });
		expect(unlocks("a")).toBe(true);
		expect(unlocks("b")).toBe(false);
		expect(library.sharing.unlocks(share()?.id as number, "a", NOW + SHARE_SESSION_MS)).toBe(false);

		changed(library.rotateShare("insight", insight.id, BY));
		expect(unlocks("a")).toBe(false);

		open("b");
		changed(library.changeShare("insight", insight.id, { enabled: false }, BY));
		expect(unlocks("b")).toBe(false);
		// Off, nothing opens one.
		expect(open("c")).toBeNull();

		changed(library.changeShare("insight", insight.id, { enabled: true }, BY));
		open("d");
		changed(library.changeShare("insight", insight.id, { settings: { legend: true } }, BY));
		expect(unlocks("d")).toBe(true);
		changed(library.changeShare("insight", insight.id, { password_required: false }, BY));
		expect(unlocks("d")).toBe(false);

		changed(library.changeShare("insight", insight.id, { password_required: true }, BY));
		open("e");
		expect(library.sharing.removePassword("insight", insight.id, password)).toBe(true);
		expect(unlocks("e")).toBe(false);
		expect(library.sharing.removePassword("insight", insight.id, password)).toBe(false);
		// A password gone opens nothing.
		expect(open("f")).toBeNull();
	});
});
