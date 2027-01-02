import { describe, expect, it } from "vitest";
import { changesOf } from "./changes.ts";
import {
	API_SCOPES,
	APP_WRITES,
	CAP_SCOPES,
	capOf,
	EVERYTHING,
	FULL,
	OFFLINE,
	oauthScopes,
} from "./scopes.ts";

/**
 * Every scope OAuth offered on 2026-11-05, when a cap first held the app's
 * own writes (fa2d834), in the order a cap was stored with them: logs',
 * metrics' and tracing's reads among them, retired on 11-10.
 */
const OFFERED_BEFORE =
	"query:read event:read person:read sql:read feature_flag:read cohort:read action:read group:read session_recording:read project:read ingestion_warning:read heatmap:read survey:read early_access_feature:read experiment:read activity_log:read error_tracking:read logs:read metrics:read tracing:read llm_analytics:read evaluation:read llm_provider_key:read hog_function:read batch_export:read integration:read external_data_source:read insight:read dashboard:read alert:read subscription:read annotation:read notebook:read session_recording_playlist:read endpoint:read warehouse_view:read llm_skill:read llm_prompt:read annotation:write feature_flag:write experiment:write event_definition:write property_definition:write llm_skill:write hog_function:write insight:write alert:write survey:write early_access_feature:write cohort:write dashboard:write budget:write".split(
		" ",
	);

describe("a person's cap as it stands today", () => {
	// Everything, as it is stored: marked, with what it was in scopes then, before error_tracking:write.
	const everything = [
		"query:read",
		"feature_flag:write",
		FULL,
		...APP_WRITES,
		EVERYTHING,
		OFFLINE,
	].join(" ");

	it("holds every scope there is now where it was given everything, and is marked so", () => {
		expect(capOf(everything)).toEqual(expect.arrayContaining([...CAP_SCOPES]));
		// The mark is no scope: nothing is granted by it, or shown.
		expect(capOf(everything)).not.toContain(EVERYTHING);
		// Nor a refresh token, held only where it is stored: a person signed in as a `*` token has none.
		const token = [...API_SCOPES, FULL, ...APP_WRITES, EVERYTHING].join(" ");
		expect(capOf(token)).toEqual(
			expect.arrayContaining(CAP_SCOPES.filter((scope) => scope !== OFFLINE)),
		);
		expect(capOf(token)).not.toContain(OFFLINE);
		expect(changesOf({ scopes: everything })).toEqual([
			"error_tracking:write",
			"feature_flag:write",
			FULL,
			"cohort:write",
			"person:write",
			"experiment:write",
			"insight:write",
			"dashboard:write",
			"change_request:write",
			"activity_log:read",
			"slot_draft:write",
			"project:write",
			"link:write",
			"alert:write",
			"hog_function:write",
			"form:write",
			"survey:write",
			"early_access_feature:write",
			"notebook:write",
			"llm_prompt:write",
			"evaluation:write",
			"warehouse_view:write",
			"endpoint:write",
			"subscription:write",
			"batch_export:write",
		]);
	});

	it("is never taken for everything by what it holds: full access and the app's own writes, however it came by them", () => {
		for (const stored of [
			// An account `/setup` named the three for, beside a read and a write: as stored now.
			["query:read", "feature_flag:write", FULL, ...APP_WRITES, OFFLINE],
			// Someone Access lets in, whose groups come to the three together.
			["query:read", "feature_flag:write", FULL, OFFLINE, ...APP_WRITES],
			// A person signed in as an API token with full access that holds the two.
			["query:read", "project:read", FULL, ...APP_WRITES],
			// Every scope there is, each named: those, and none added later.
			[...API_SCOPES, FULL, ...APP_WRITES, OFFLINE],
		]) {
			const text = stored.join(" ");
			expect(capOf(text), text).toEqual(stored);
			// Nor erasure, which only everything holds.
			expect(changesOf({ scopes: text }), text).not.toContain("person:write");
		}
		const three = ["query:read", "feature_flag:write", FULL, ...APP_WRITES, OFFLINE].join(" ");
		expect(changesOf({ scopes: three })).toEqual(["feature_flag:write", FULL, "project:write"]);
	});

	it("reads a cap stored before the mark as everything only where everything had been given it", () => {
		// The owner's, as the owner's link stored it, and an `admin`'s as `/setup` did, from
		// 2026-11-05: every scope OAuth offered then, the app's writes, and full access after them.
		const owner = [...OFFERED_BEFORE, ...APP_WRITES, FULL, OFFLINE];
		expect(capOf(owner.join(" "))).toEqual(expect.arrayContaining([...CAP_SCOPES]));
		expect(changesOf({ scopes: owner.join(" ") })).toEqual(
			expect.arrayContaining(["error_tracking:write", "person:write"]),
		);
		// One stored since error tracking's write was offered (11-09) and the three reads retired (11-10).
		const retired = new Set(["logs:read", "metrics:read", "tracing:read"]);
		const later = [
			...OFFERED_BEFORE.filter((scope) => !retired.has(scope)),
			"error_tracking:write",
			...APP_WRITES,
			FULL,
			OFFLINE,
		];
		expect(capOf(later.join(" "))).toEqual(expect.arrayContaining([...CAP_SCOPES]));

		// Given less, it holds that: an editor's and the two, without destinations' write; a
		// viewer's read and the three, which was read as everything until 2026-11-12.
		const editor = owner.filter((scope) => scope !== "hog_function:write");
		expect(capOf(editor.join(" "))).toEqual(editor);
		const viewer = ["query:read", "project:read", ...APP_WRITES, FULL, OFFLINE];
		expect(capOf(viewer.join(" "))).toEqual(viewer);
		expect(changesOf({ scopes: viewer.join(" ") })).toEqual([FULL, "project:write"]);
		// And as Access and a token's sign-in stored the same scopes, neither naming the app's
		// writes before full access: what is stored, until the next sign-in stores it marked.
		for (const stored of [
			[...OFFERED_BEFORE, FULL, OFFLINE, ...APP_WRITES],
			[...OFFERED_BEFORE, FULL, ...APP_WRITES],
		]) {
			expect(capOf(stored.join(" ")), stored.slice(-4).join(" ")).toEqual(stored);
		}
	});

	it("is stored marked only where a name is everything, and never as one was before the mark", () => {
		for (const names of [["admin"], ["all_access"], ["viewer", "admin"]]) {
			const { scopes } = oauthScopes(names);
			expect(scopes, names.join(" ")).toContain(EVERYTHING);
			expect(capOf([...scopes, OFFLINE].join(" ")), names.join(" ")).toEqual(
				expect.arrayContaining([...CAP_SCOPES]),
			);
		}
		// The three, and every scope there is, each named: not everything. Nor is `*` a name.
		for (const names of [
			["viewer", FULL, ...APP_WRITES],
			["editor", ...APP_WRITES],
			[...API_SCOPES, FULL, ...APP_WRITES],
		]) {
			const { scopes } = oauthScopes(names);
			expect(scopes, names.join(" ")).not.toContain(EVERYTHING);
			expect(capOf([...scopes, OFFLINE].join(" ")), names.join(" ")).toEqual([...scopes, OFFLINE]);
			// Full access is named before the app's writes, as no cap from before the mark was.
			expect(scopes.slice(-3)).toEqual([FULL, ...APP_WRITES]);
		}
		expect(oauthScopes(["query:read", EVERYTHING]).unknown).toEqual([EVERYTHING]);
	});

	it("holds erasure only where it holds everything", () => {
		const editor = ["query:read", "cohort:write", "feature_flag:write", FULL].join(" ");
		expect(changesOf({ scopes: editor })).toEqual(["feature_flag:write", FULL, "cohort:write"]);
		expect(capOf(`query:read ${APP_WRITES.join(" ")}`)).not.toContain("person:write");
		// Never named for a cap: only holding everything gives it.
		expect(oauthScopes(["person:write"]).unknown).toEqual(["person:write"]);
		expect(oauthScopes(["admin"]).scopes).not.toContain("person:write");
	});

	it("holds only what it was given otherwise", () => {
		// Full access without the app's own writes: an editor's.
		const editor = ["query:read", "feature_flag:write", FULL].join(" ");
		expect(capOf(editor)).toEqual(["query:read", "feature_flag:write", FULL]);
		expect(capOf(`query:read ${APP_WRITES.join(" ")}`)).not.toContain("error_tracking:write");
		expect(capOf(undefined)).toEqual([]);
	});
});
