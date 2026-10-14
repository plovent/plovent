/**
 * Notebooks (API.md §5.31), held to PostHog's tests of them at `6e7cc9f`
 * (MIT, (c) PostHog Inc.): `posthog/api/test/notebooks/test_notebook.py`,
 * `test_notebook_filtering.py`, and of
 * `products/notebooks/backend/test/`, `test_collab_api.py`
 * (`TestNotebookMarkdownSaveAPI`), `test_collab.py`
 * (`TestMarkdownCollabStream`, onto the object's kept changes) and
 * `test_notebook_api_serializers.py`. Each test is named after PostHog's, a
 * parameterized one's rows as pytest names them. They run over a project's
 * real `LibraryDO`, on `node:sqlite`.
 *
 * Asserted as PostHog asserts, but where plovent differs by design:
 * - A notebook is its `markdown`: PostHog's ProseMirror `content` and its
 *   `text_content` are refused by name, so its rich-text cases are refused
 *   here, and its filtering cases, seeded as rich text, are written as the
 *   markdown tags PostHog writes for them (`<Insight id>` for a
 *   `SavedInsightNode` query, `<FeatureFlag id={1} />`, …).
 * - One `PATCH` is PostHog's `PATCH` and `collab/markdown_save`: behind the
 *   stored version, 409 `conflict` with `extra.updates`, `by` a token's id
 *   for PostHog's `client_id`; 410 `conflict_stale`. Markdown without its
 *   `version` is a 400.
 * - Unknown fields are refused, `short_id` on a change among them.
 * - Lists are `{"notebooks", "next_cursor"}`; `created_by` a token's id.
 * - "Another team" is another project, its own object.
 *
 * Left out: the activity log and analytics, PostHog's query-node fix-ups
 * (`test_create_notebook_unwraps_insight_viz_node_wrapping_sql_chart`,
 * `test_update_notebook_normalizes_invalid_query_node`), the `markdown`
 * endpoint (here the markdown is the notebook), `internal` notebooks,
 * folders, `recording_comments`, variables and the cell limit (no cells
 * here), presence and cursors, and ProseMirror steps.
 */

import { applyUtf16TextChanges, markdownCrc } from "@plovent/library";
import { describe, expect, it } from "vitest";
import { nodeSql } from "../../destinations/src/sql.fixture.ts";
import { type Answer, ADMIN, type Json, libraryProject, type Project } from "./library.fixture.ts";

const project = () => libraryProject(nodeSql());

async function create(p: Project, data: Json = {}, expected = 201, token = ADMIN): Promise<Json> {
	const made = await p.call("POST", "/v0/notebooks", data, token);
	expect(made.status, JSON.stringify(made.body)).toBe(expected);
	return made.body;
}

async function list(p: Project, query = "", token = ADMIN): Promise<Json[]> {
	const got = await p.call("GET", `/v0/notebooks${query}`, undefined, token);
	expect(got.status, JSON.stringify(got.body)).toBe(200);
	return got.body.notebooks as Json[];
}

const patch = (p: Project, shortId: unknown, data: Json, token = ADMIN): Promise<Answer> =>
	p.call("PATCH", `/v0/notebooks/${shortId as string}`, data, token);

/** A save, as PostHog's `markdown_save` makes one: the markdown, at the version it was made from. */
function save(p: Project, notebook: Json, version: number, markdown: string, title?: string) {
	return patch(p, notebook.short_id, {
		version,
		markdown,
		...(title === undefined ? {} : { title }),
	});
}

/** The token's own id, as `GET /v0` says it. */
async function tokenId(p: Project, token: string): Promise<string> {
	return ((await p.call("GET", "/v0", undefined, token)).body.token as Json).id as string;
}

describe("TestNotebooks (posthog/api/test/notebooks/test_notebook.py)", () => {
	it("test_empty_notebook_list", async () => {
		const p = project();
		const got = await p.call("GET", "/v0/notebooks");
		expect(got.status).toBe(200);
		expect(got.body).toEqual({ notebooks: [], next_cursor: null });
	});

	it("test_cannot_list_deleted_notebook", async () => {
		const p = project();
		const one = await create(p);
		p.later();
		const two = await create(p);
		p.later();
		const three = await create(p);
		expect((await patch(p, two.short_id, { deleted: true })).status).toBe(200);
		const listed = await list(p);
		expect(listed).toHaveLength(2);
		expect(listed.map((n) => n.short_id)).toEqual([three.short_id, one.short_id]);
	});

	describe("test_create_a_notebook", () => {
		it("test_create_a_notebook_without_content", async () => {
			const p = project();
			const made = await create(p, {});
			expect(made).toEqual({
				id: made.id,
				short_id: made.short_id,
				title: null,
				deleted: false,
				created_at: made.created_at,
				created_by: "admin",
				last_modified_at: made.last_modified_at,
				last_modified_by: "admin",
				markdown: "",
				version: 0,
				references: [],
			});
		});

		it("test_create_a_notebook_with_rich_text_content", async () => {
			// Adapted: ProseMirror is refused by name; a notebook is its markdown.
			const p = project();
			const refused = await create(
				p,
				{
					content: {
						type: "doc",
						content: [
							{ type: "heading", attrs: { level: 1 }, content: [{ type: "text", text: "Test" }] },
						],
					},
				},
				400,
			);
			expect(refused).toMatchObject({ code: "unknown_field", attr: "content" });
			expect(String(refused.detail)).toContain("`markdown`");
		});

		it("test_create_a_notebook_with_markdown_content_and_stale_text", async () => {
			// Adapted: the markdown is sent as itself, and `text_content`, which search reads,
			// is the markdown: a stale one sent is refused.
			const p = project();
			const stale = await create(
				p,
				{ markdown: "# Test\n\nBody", text_content: "stale search text" },
				400,
			);
			expect(stale.attr).toBe("text_content");
			const made = await create(p, { markdown: "# Test\n\nBody" });
			expect(made).toMatchObject({ markdown: "# Test\n\nBody", version: 0, title: null });
			expect((await list(p, "?search=body")).map((n) => n.short_id)).toEqual([made.short_id]);
			expect(await list(p, "?search=stale")).toEqual([]);
		});
	});

	it("test_gets_individual_notebook_by_shortid", async () => {
		const p = project();
		const made = await create(p);
		const got = await p.call("GET", `/v0/notebooks/${made.short_id as string}`);
		expect(got.status).toBe(200);
		expect(got.body.short_id).toBe(made.short_id);
	});

	it("test_updates_notebook", async () => {
		const p = project();
		const made = await create(p);
		p.travel("2022-01-02T00:00:00Z");
		const changed = await patch(p, made.short_id, {
			markdown: "updated content",
			version: made.version,
			title: "New title",
		});
		expect(changed.status, JSON.stringify(changed.body)).toBe(200);
		expect(changed.body).toMatchObject({
			short_id: made.short_id,
			markdown: "updated content",
			title: "New title",
			version: 1,
			last_modified_at: "2022-01-02T00:00:00Z",
		});
	});

	it("test_cannot_change_short_id", async () => {
		// Adapted: refused, as every field a change does not take, where PostHog ignores it.
		const p = project();
		const made = await create(p);
		const refused = await patch(p, made.short_id, {
			short_id: "something else",
			version: made.version,
		});
		expect(refused.status).toBe(400);
		expect(refused.body.attr).toBe("short_id");
		expect((await p.call("GET", `/v0/notebooks/${made.short_id as string}`)).status).toBe(200);
	});

	describe("test_create_notebook_rejects_invalid_content", () => {
		it("test_create_notebook_rejects_invalid_content_insight_viz_wrapping_unknown_kind", async () => {
			// Adapted: a PostHog query node in a `<Query>`, refused naming this API's shape.
			const p = project();
			const refused = await create(
				p,
				{
					markdown:
						'<Query nodeId="n1" query={{"kind": "InsightVizNode", "source": {"kind": "DefinitelyNotAQuery"}}} />',
				},
				400,
			);
			expect(refused.attr).toBe("markdown");
			expect(String(refused.detail)).toContain("InsightVizNode");
			expect(String(refused.detail)).toContain("POST /v0/query");
			expect(await list(p)).toEqual([]);
		});

		it("test_create_notebook_rejects_invalid_content_rich_text_that_cannot_convert", async () => {
			const p = project();
			const refused = await create(
				p,
				{
					content: {
						type: "doc",
						content: [{ type: "paragraph", content: [{ type: "text", text: "x", marks: 1 }] }],
					},
				},
				400,
			);
			expect(refused.attr).toBe("content");
			expect(await list(p)).toEqual([]);
		});
	});

	it("test_listing_does_not_leak_between_teams", async () => {
		const other = libraryProject(nodeSql(), { id: "other" });
		await create(other);
		const p = project();
		const mine = await create(p);
		const listed = await list(p);
		expect(listed.map((n) => n.short_id)).toEqual([mine.short_id]);
	});

	it("test_creating_does_not_leak_between_teams", async () => {
		// Adapted: a token is its project's; another project's notebook is not here to write.
		const other = libraryProject(nodeSql(), { id: "other" });
		const theirs = await create(other);
		const p = project();
		expect((await p.call("GET", `/v0/notebooks/${theirs.short_id as string}`)).status).toBe(404);
	});

	it("test_patching_does_not_leak_between_teams", async () => {
		const other = libraryProject(nodeSql(), { id: "other" });
		const theirs = await create(other);
		const p = project();
		const changed = await patch(p, theirs.short_id, { title: "here" });
		expect(changed.status).toBe(404);
	});

	it("test_responds_not_modified_if_versions_match", async () => {
		const p = project();
		const made = await create(p, { markdown: "" });
		const response = await (async () => {
			const { handleApi } = await import("./api.ts");
			return handleApi(
				new Request(`https://example.com/v0/notebooks/${made.short_id as string}`, {
					headers: { authorization: `Bearer ${ADMIN}`, "if-none-match": String(made.version) },
				}),
				{ ADMIN_TOKEN: ADMIN, PROJECT_ID: "test" },
				{ library: p.library, now: () => p.now() },
			);
		})();
		expect(response?.status).toBe(304);
		expect(await response?.text()).toBe("");
	});

	it("test_create_notebook_with_custom_short_id", async () => {
		const p = project();
		const made = await create(p, { title: "From Artifact", short_id: "abcd" });
		expect(made.short_id).toBe("abcd");
		expect((await p.call("GET", "/v0/notebooks/abcd")).body.title).toBe("From Artifact");
	});

	it("test_create_notebook_without_short_id_auto_generates", async () => {
		const p = project();
		const made = await create(p, { title: "Auto ID" });
		expect(String(made.short_id).length).toBeGreaterThan(0);
	});

	describe("test_create_notebook_rejects_invalid_short_id", () => {
		for (const [name, bad] of [
			["too long", "a".repeat(13)],
			["non alphanumeric", "ab-cd!"],
		] as const) {
			it(`test_create_notebook_rejects_invalid_short_id_${name.replace(" ", "_")}`, async () => {
				const p = project();
				const refused = await create(p, { title: "Bad ID", short_id: bad }, 400);
				expect(refused).toMatchObject({
					attr: "short_id",
					detail: "short_id must be an alphanumeric string up to 12 characters.",
				});
			});
		}
	});
});

describe("TestNotebooksFiltering (posthog/api/test/notebooks/test_notebook_filtering.py)", () => {
	/** A notebook of these tags, as PostHog's rich-text seeds write them in markdown. */
	async function notebookWith(p: Project, markdown: string, title = "the title"): Promise<string> {
		p.later();
		return (await create(p, { markdown, title })).short_id as string;
	}

	const PLAYLIST = `<RecordingPlaylist universalFilters={{"filter_group": {"type": "AND", "values": []}}} />`;
	const FEATURE_FLAG = (id: number) => `<FeatureFlag id={${id}} />`;
	const PERSON = (id: string) => `<Person id="${id}" />`;
	const RECORDING = (id: string) => `<Recording id="${id}" />`;
	/** A component tag is a block of its own: the comment's text is the paragraph after it. */
	const RECORDING_COMMENT = (id: string) =>
		`<ReplayTimestamp sessionRecordingId="${id}" playbackTime={0} />\n\nwhat the person typed`;
	/** PostHog's `SavedInsightNode` query, written as its current tag. */
	const QUERY = (id: string) => `<Insight id="${id}" />`;

	const ids = async (p: Project, query: string) => (await list(p, query)).map((n) => n.short_id);
	const sorted = (values: unknown[]) => [...values].sort();

	describe("test_filters_based_on_title", () => {
		const cases: Array<[string, number[]]> = [
			["i ride", [0]],
			["pony", [0]],
			["ponies", [0]],
			["my hobby", [1]],
			["around", [0, 1]],
			["random", []],
		];
		for (const [search, expected] of cases) {
			it(`test_filters_based_on_title_${search.replace(" ", "_")}`, async () => {
				const p = project();
				const notebooks = [
					await notebookWith(p, "my important notes", "i ride around on a pony"),
					await notebookWith(p, "my important notes", "my hobby is to fish around"),
				];
				expect(sorted(await ids(p, `?search=${encodeURIComponent(search)}`))).toEqual(
					sorted(expected.map((i) => notebooks[i])),
				);
			});
		}
	});

	describe("test_filters_based_on_text_content", () => {
		// PostHog's is indented inside the test above, so it never runs; its cases, here.
		const cases: Array<[string, number[]]> = [
			["pony", [0]],
			["pOnY", [0]],
			["ponies", [0]],
			["goat", [1]],
			["ride", [0, 1]],
			["neither", []],
		];
		for (const [search, expected] of cases) {
			it(`test_filters_based_on_text_content_${search}`, async () => {
				const p = project();
				const notebooks = [
					await notebookWith(p, "you may ride a pony", "never matches"),
					await notebookWith(p, "but may not ride a goat", "never matches"),
				];
				expect(sorted(await ids(p, `?search=${encodeURIComponent(search)}`))).toEqual(
					sorted(expected.map((i) => notebooks[i])),
				);
			});
		}
	});

	it("test_filters_based_on_params", async () => {
		const p = project();
		const other = await p.issue(["notebook:write"]);
		const one = await create(p);
		p.later();
		const two = await create(p);
		p.later();
		const theirs = await create(p, {}, 201, other);
		expect(await ids(p, "?user=true")).toEqual([two.short_id, one.short_id]);
		expect(await ids(p, `?created_by=${await tokenId(p, other)}`)).toEqual([theirs.short_id]);
	});

	async function seedTypes(p: Project) {
		return {
			playlist: await notebookWith(p, PLAYLIST),
			insight: await notebookWith(p, QUERY("insight_id")),
			flag: await notebookWith(p, FEATURE_FLAG(1)),
			person: await notebookWith(p, PERSON("person_id")),
			comment: await notebookWith(p, RECORDING_COMMENT("session_recording_id")),
			recording: await notebookWith(p, RECORDING("recording_one")),
		};
	}

	it("test_filtering_by_types", async () => {
		const p = project();
		const seeded = await seedTypes(p);
		expect(await list(p)).toHaveLength(6);
		expect(await ids(p, "?contains=query:true")).toEqual([seeded.insight]);
		expect(await ids(p, "?contains=recording-playlist:true")).toEqual([seeded.playlist]);
		expect(await ids(p, "?contains=feature-flag:true")).toEqual([seeded.flag]);
		expect(await ids(p, "?contains=person:true")).toEqual([seeded.person]);
		expect(await ids(p, "?contains=replay-timestamp:true")).toEqual([seeded.comment]);
		expect(await ids(p, "?contains=recording:true")).toEqual([seeded.recording]);
	});

	it("test_filtering_by_abscence_of_types", async () => {
		const p = project();
		const seeded = await seedTypes(p);
		const all = Object.values(seeded);
		const without = (...gone: string[]) => sorted(all.filter((id) => !gone.includes(id)));
		expect(sorted(await ids(p, "?contains=query:false"))).toEqual(without(seeded.insight));
		expect(sorted(await ids(p, "?contains=recording-playlist:false"))).toEqual(
			without(seeded.playlist),
		);
		expect(sorted(await ids(p, "?contains=feature-flag:false"))).toEqual(without(seeded.flag));
		expect(sorted(await ids(p, "?contains=person:false"))).toEqual(without(seeded.person));
		expect(sorted(await ids(p, "?contains=replay-timestamp:false"))).toEqual(
			without(seeded.comment),
		);
		expect(sorted(await ids(p, "?contains=recording:false"))).toEqual(without(seeded.recording));
	});

	describe("test_filtering_by_just_the_target_name_is_truthy", () => {
		for (const target of ["query", "queries"]) {
			it(`test_filtering_by_just_the_target_name_is_truthy_${target}`, async () => {
				const p = project();
				const insight = await notebookWith(p, QUERY("insight_id_one"));
				await notebookWith(p, FEATURE_FLAG(1));
				expect(await ids(p, `?contains=${target}`)).toEqual([insight]);
			});
		}
	});

	it("test_filtering_by_id_of_types", async () => {
		const p = project();
		await notebookWith(p, PLAYLIST);
		const insightOne = await notebookWith(p, QUERY("insight_id_one"));
		await notebookWith(p, QUERY("insight_id_two"));
		const flagOne = await notebookWith(p, FEATURE_FLAG(1));
		await notebookWith(p, FEATURE_FLAG(2));
		const personOne = await notebookWith(p, PERSON("person_id_one"));
		await notebookWith(p, PERSON("person_id_two"));
		const commentOne = await notebookWith(p, RECORDING_COMMENT("session_recording_id_one"));
		await notebookWith(p, RECORDING_COMMENT("session_recording_id_two"));
		const recordingOne = await notebookWith(p, RECORDING("session_recording_id_one"));
		await notebookWith(p, RECORDING("session_recording_id_two"));
		expect(await list(p)).toHaveLength(11);
		expect(await ids(p, "?contains=query:insight_id_one")).toEqual([insightOne]);
		expect(await ids(p, "?contains=feature-flag:1")).toEqual([flagOne]);
		expect(await ids(p, "?contains=person:person_id_one")).toEqual([personOne]);
		expect(await ids(p, "?contains=replay-timestamp:session_recording_id_one")).toEqual([
			commentOne,
		]);
		expect(await ids(p, "?contains=recording:session_recording_id_one")).toEqual([recordingOne]);
	});

	it("test_notebook_filter_can_combine", async () => {
		const p = project();
		const both = await notebookWith(
			p,
			`${RECORDING("recording_one")}\n\n${RECORDING("recording_two")}`,
		);
		const one = await notebookWith(p, RECORDING("recording_one"));
		const two = await notebookWith(p, RECORDING("recording_two"));
		expect(sorted(await ids(p, ""))).toEqual(sorted([both, one, two]));
		expect(await ids(p, "?contains=recording:recording_two")).toEqual([two, both]);
		expect(await ids(p, "?contains=recording:recording_three")).toEqual([]);
		// With several pairs, every one holds.
		expect(await ids(p, "?contains=recording:false,recording:recording_two")).toEqual([]);
		expect(
			await ids(p, `?contains=${encodeURIComponent("recording:true recording:recording_two")}`),
		).toEqual([two, both]);
	});
});

describe("TestNotebookMarkdownSaveAPI (products/notebooks/backend/test/test_collab_api.py)", () => {
	async function markdownNotebook(p: Project, markdown = "# Title\n\nHello"): Promise<Json> {
		return create(p, { markdown });
	}

	it("test_markdown_save_accepted", async () => {
		const p = project();
		const notebook = await markdownNotebook(p, "# Title\n\nHello");
		const saved = await save(p, notebook, notebook.version as number, "# Title\n\nHello world");
		expect(saved.status, JSON.stringify(saved.body)).toBe(200);
		expect(saved.body).toMatchObject({ version: 1, markdown: "# Title\n\nHello world" });
		// What search reads is the markdown saved.
		expect((await list(p, "?search=world")).map((n) => n.short_id)).toEqual([notebook.short_id]);
	});

	it("test_markdown_save_appends_replayable_diff_to_stream", async () => {
		const p = project();
		const notebook = await markdownNotebook(p, "# Title\n\nHello");
		await save(p, notebook, 0, "# Title\n\nHello world");
		// Behind it, a save is answered the change kept: its version, base and diff.
		const behind = await save(p, notebook, 0, "# Title\n\nHello there");
		expect(behind.status).toBe(409);
		const [update] = (behind.body.extra as { updates: Json[] }).updates;
		expect(update).toMatchObject({ version: 1, by: "admin" });
		expect(update?.base_crc).toBe(markdownCrc("# Title\n\nHello"));
		expect(applyUtf16TextChanges("# Title\n\nHello", update?.diff as unknown[])).toBe(
			"# Title\n\nHello world",
		);
	});

	it("test_markdown_save_conflict_returns_foldable_updates", async () => {
		const p = project();
		const notebook = await markdownNotebook(p, "base text");
		const a = await p.issue(["notebook:write"]);
		const b = await p.issue(["notebook:write"]);
		const first = await patch(
			p,
			notebook.short_id,
			{ version: 0, markdown: "base text plus A" },
			a,
		);
		expect(first.status).toBe(200);
		const second = await patch(
			p,
			notebook.short_id,
			{ version: 0, markdown: "base text plus B" },
			b,
		);
		expect(second.status).toBe(409);
		expect(second.body).toMatchObject({ code: "conflict", extra: { version: 1 } });
		const updates = (second.body.extra as { updates: Json[] }).updates;
		expect(updates).toHaveLength(1);
		expect(updates[0]).toMatchObject({ version: 1, by: await tokenId(p, a) });
		expect(applyUtf16TextChanges("base text", updates[0]?.diff as unknown[])).toBe(
			"base text plus A",
		);
		// The losing save was not kept.
		const stored = await p.call("GET", `/v0/notebooks/${notebook.short_id as string}`);
		expect(stored.body).toMatchObject({ version: 1, markdown: "base text plus A" });
	});

	it("test_markdown_save_conflict_replays_legacy_patch_diff", async () => {
		// One `PATCH` here: a change saved with a title too replays as any other.
		const p = project();
		const notebook = await markdownNotebook(p, "base text");
		const patched = await patch(p, notebook.short_id, {
			markdown: "base text via patch",
			version: 0,
			title: "Titled",
		});
		expect(patched.status).toBe(200);
		const behind = await save(p, notebook, 0, "base text plus mine");
		expect(behind.status).toBe(409);
		const updates = (behind.body.extra as { updates: Json[] }).updates;
		expect(behind.body.extra).toMatchObject({ version: 1 });
		expect(applyUtf16TextChanges("base text", updates[0]?.diff as unknown[])).toBe(
			"base text via patch",
		);
	});

	it("test_markdown_save_with_unreplayable_gap_returns_410", async () => {
		const p = project();
		const notebook = await markdownNotebook(p, "base text");
		// The stored version moved on with no change kept: nothing to replay.
		p.work.annotations.state.sql.exec(
			"UPDATE notebooks SET version = version + 1 WHERE short_id = ?",
			notebook.short_id,
		);
		const behind = await save(p, notebook, 0, "base text plus mine");
		expect(behind.status).toBe(410);
		expect(behind.body.code).toBe("conflict_stale");
	});

	it("test_markdown_save_rejects_non_markdown_content", async () => {
		const p = project();
		const notebook = await markdownNotebook(p);
		const refused = await patch(p, notebook.short_id, {
			version: 0,
			content: { type: "doc", content: [{ type: "paragraph" }] },
		});
		expect(refused.status).toBe(400);
		expect(refused.body.attr).toBe("content");
	});

	it("test_markdown_save_preserves_title_when_omitted_and_clears_when_blank", async () => {
		const p = project();
		const notebook = await markdownNotebook(p);
		expect((await patch(p, notebook.short_id, { title: "Keep me" })).status).toBe(200);
		const once = await save(p, notebook, 0, "changed once");
		expect(once.status).toBe(200);
		expect(once.body.title).toBe("Keep me");
		const twice = await save(p, notebook, 1, "changed twice", "");
		expect(twice.status).toBe(200);
		expect(twice.body.title).toBe("");
	});

	it("test_markdown_save_requires_authentication", async () => {
		const p = project();
		const notebook = await markdownNotebook(p);
		const { handleApi } = await import("./api.ts");
		const response = await handleApi(
			new Request(`https://example.com/v0/notebooks/${notebook.short_id as string}`, {
				method: "PATCH",
				body: JSON.stringify({ version: 0, markdown: "anything" }),
			}),
			{ ADMIN_TOKEN: ADMIN, PROJECT_ID: "test" },
			{ library: p.library },
		);
		expect(response?.status).toBe(401);
	});
});

describe("test_collab_save_serializer_handles_blank_and_omitted_title (test_notebook_api_serializers.py)", () => {
	for (const [name, sent, expected] of [
		["blank-title", { title: "" }, ""],
		["omitted-title", {}, "Kept"],
	] as const) {
		it(`test_collab_save_serializer_handles_blank_and_omitted_title[${name}]`, async () => {
			const p = project();
			const notebook = await create(p, { title: "Kept" });
			const saved = await patch(p, notebook.short_id, { version: 0, markdown: "x", ...sent });
			expect(saved.status).toBe(200);
			expect(saved.body.title).toBe(expected);
		});
	}
});

describe("TestMarkdownCollabStream (products/notebooks/backend/test/test_collab.py)", () => {
	it("test_submit_markdown_update_accepted", async () => {
		const p = project();
		const notebook = await create(p);
		const saved = await save(p, notebook, 0, "hi");
		expect(saved.status).toBe(200);
		expect(saved.body.version).toBe(1);
	});

	it("test_submit_at_old_baseline_returns_missed_updates_in_order", async () => {
		const p = project();
		const notebook = await create(p);
		for (const [i, text] of ["one", "one two", "one two three"].entries()) {
			expect((await save(p, notebook, i, text)).status).toBe(200);
		}
		const behind = await save(p, notebook, 1, "x one");
		expect(behind.status).toBe(409);
		expect(behind.body.extra).toMatchObject({ version: 3 });
		const updates = (behind.body.extra as { updates: Json[] }).updates;
		expect(updates.map((update) => update.version)).toEqual([2, 3]);
		// Folding the replayed diffs makes the stored markdown exactly.
		let markdown = "one";
		for (const update of updates) {
			expect(update.base_crc).toBe(markdownCrc(markdown));
			markdown = applyUtf16TextChanges(markdown, update.diff as unknown[]) as string;
		}
		expect(markdown).toBe("one two three");
	});

	it("test_missed_range_with_diffless_ping_is_stale", async () => {
		const p = project();
		const notebook = await create(p);
		expect((await save(p, notebook, 0, "a")).status).toBe(200);
		// A change over 64 KiB keeps no diff: a save behind it cannot replay it.
		expect((await save(p, notebook, 1, "b".repeat(70 * 1024))).status).toBe(200);
		const behind = await save(p, notebook, 0, "c");
		expect(behind.status).toBe(410);
		expect(behind.body).toMatchObject({ code: "conflict_stale", extra: { version: 2 } });
	});

	it("test_published_update_with_diff_is_replayable", async () => {
		const p = project();
		const notebook = await create(p);
		await save(p, notebook, 0, "hello");
		const behind = await save(p, notebook, 0, "other");
		const [update] = (behind.body.extra as { updates: Json[] }).updates;
		expect(update).toEqual({
			version: 1,
			diff: [{ start: 0, end: 0, text: "hello" }],
			base_crc: markdownCrc(""),
			by: "admin",
		});
	});

	it("test_submit_after_published_update_continues_version_sequence", async () => {
		const p = project();
		const notebook = await create(p);
		await save(p, notebook, 0, "hello");
		const next = await save(p, notebook, 1, "hello!");
		expect(next.status).toBe(200);
		expect(next.body.version).toBe(2);
	});

	it("test_fetch_with_current_at_or_below_baseline_is_stale", async () => {
		const p = project();
		const notebook = await create(p);
		const ahead = await save(p, notebook, 5, "x");
		expect(ahead.status).toBe(410);
		expect(ahead.body.code).toBe("conflict_stale");
	});
});

describe("notebooks: plovent's own", () => {
	it("needs the version a markdown save was made from", async () => {
		const p = project();
		const notebook = await create(p);
		const refused = await patch(p, notebook.short_id, { markdown: "x" });
		expect(refused.status).toBe(400);
		expect(refused.body).toMatchObject({ code: "missing_field", attr: "version" });
		// A title alone needs none, and moves no version.
		const titled = await patch(p, notebook.short_id, { title: "t" });
		expect(titled.body).toMatchObject({ title: "t", version: 0 });
	});

	it("keeps the same markdown saved again replayable", async () => {
		const p = project();
		const notebook = await create(p, { markdown: "same" });
		expect((await save(p, notebook, 0, "same")).body.version).toBe(1);
		const behind = await save(p, notebook, 0, "other");
		expect(behind.status).toBe(409);
		expect((behind.body.extra as { updates: Json[] }).updates[0]?.diff).toEqual([]);
	});

	it("checks a `<Query>` as `/v0/query` and `/v0/sql` read it, naming its line", async () => {
		const p = project();
		const good = await create(p, {
			markdown: `# Pageviews\n\n<Query query={{"kind": "trend", "series": [{"event": "$pageview"}]}} />\n\n<Query query={{"kind": "sql", "query": "SELECT 1", "window": {"from": "-7d"}}} />`,
		});
		expect(good.references).toEqual([{ type: "query", id: null, tag: "Query" }]);
		const bad = await create(
			p,
			{ markdown: `text\n\n<Query query={{"kind": "trend", "series": [{"evnt": "x"}]}} />` },
			400,
		);
		expect(bad.attr).toBe("markdown");
		expect(String(bad.detail)).toMatch(/^the `<Query>` on line 3: /);
		expect(String(bad.detail)).toContain("series[0].evnt");
		const saved = await create(
			p,
			{ markdown: `<Query query={{"kind": "SavedInsightNode", "shortId": "abc"}} />` },
			400,
		);
		expect(String(saved.detail)).toContain('`<Insight id="…" />`');
		const sql = await create(
			p,
			{ markdown: `<Query query={{"kind": "sql", "query": ""}} />` },
			400,
		);
		expect(sql.attr).toBe("markdown");
	});

	it("answers what a notebook refers to, and finds it by those", async () => {
		const p = project();
		const made = await create(p, {
			markdown:
				'<Recording id="0199a1b2-0000-7000-8000-000000000001" />\n\n<Group id="acme" groupTypeIndex={0} />\n\n![chart](https://example.com/c.png)',
		});
		expect(made.references).toEqual([
			{ type: "recording", id: "0199a1b2-0000-7000-8000-000000000001", tag: "Recording" },
			{ type: "group", id: "acme", tag: "Group", group_type_index: 0 },
		]);
		expect((await list(p, "?contains=group:acme")).map((n) => n.short_id)).toEqual([made.short_id]);
	});

	it("searches PostgreSQL's way: stems, drops stop words, and finds nothing for stop words alone", async () => {
		const p = project();
		const made = await create(p, {
			title: "Checkout funnel",
			markdown: "Users abandoned carts quickly",
		});
		const search = async (term: string) =>
			(await list(p, `?search=${encodeURIComponent(term)}`)).map((n) => n.short_id);
		expect(await search("abandoning cart")).toEqual([made.short_id]);
		expect(await search("funnels")).toEqual([made.short_id]);
		// Every word in one of them: the title's and the markdown's are not mixed.
		expect(await search("checkout carts")).toEqual([]);
		expect(await search("the and of")).toEqual([]);
	});

	it("keeps a revision a stretch of a token's saves, and a new one after ten minutes or by another", async () => {
		const p = project();
		const notebook = await create(p, { markdown: "v0" });
		p.later(60_000);
		await save(p, notebook, 0, "v1");
		p.later(60_000);
		await save(p, notebook, 1, "v2");
		p.later(11 * 60_000);
		await save(p, notebook, 2, "v3");
		const other = await p.issue(["notebook:write"]);
		p.later(1000);
		expect((await patch(p, notebook.short_id, { version: 3, markdown: "v4" }, other)).status).toBe(
			200,
		);
		const revisions = await p.call("GET", `/v0/notebooks/${notebook.short_id as string}/revisions`);
		expect(revisions.status).toBe(200);
		const listed = revisions.body.revisions as Json[];
		expect(listed.map((one) => one.version)).toEqual([4, 3, 2]);
		expect(listed.every((one) => !("markdown" in one))).toBe(true);
		const one = await p.call("GET", `/v0/notebooks/${notebook.short_id as string}/revisions/2`);
		expect(one.body).toMatchObject({ version: 2, markdown: "v2", by: "admin" });
		expect(
			(await p.call("GET", `/v0/notebooks/${notebook.short_id as string}/revisions/1`)).status,
		).toBe(404);
		expect((await p.call("GET", "/v0/notebooks/nope/revisions")).status).toBe(404);
	});

	it("holds markdown to 1 MiB, and takes a body near it", async () => {
		const p = project();
		const notebook = await create(p);
		const big = await save(p, notebook, 0, "a".repeat(1024 * 1024 + 1));
		expect(big.status).toBe(400);
		expect(big.body).toMatchObject({ code: "max_length", attr: "markdown" });
		const near = await save(p, notebook, 0, "a".repeat(1024 * 1024));
		expect(near.status).toBe(200);
		const over = await save(p, notebook, 1, "\n".repeat(700 * 1024));
		expect(over.status).toBe(413);
		const limits = (await p.call("GET", "/v0")).body.limits as Json;
		expect(limits.max_notebook_body_bytes).toBe(1_179_648);
	});

	it("orders by title, and pages by cursor without repeating one", async () => {
		const p = project();
		for (const title of ["b", null, "a", "c", null]) {
			p.later();
			await create(p, { title });
		}
		const walk = async (order: string) => {
			const seen: unknown[] = [];
			let cursor: string | null = null;
			do {
				const page: Answer = await p.call(
					"GET",
					`/v0/notebooks?order=${order}&limit=2${cursor ? `&cursor=${cursor}` : ""}`,
				);
				seen.push(...(page.body.notebooks as Json[]).map((n) => n.title));
				cursor = page.body.next_cursor as string | null;
			} while (cursor);
			return seen;
		};
		expect(await walk("title")).toEqual(["a", "b", "c", null, null]);
		expect(await walk("-title")).toEqual([null, null, "c", "b", "a"]);
		expect((await p.call("GET", "/v0/notebooks?order=content")).status).toBe(400);
	});

	it("needs the notebook scopes", async () => {
		const p = project();
		const reader = await p.issue(["notebook:read"]);
		expect((await p.call("GET", "/v0/notebooks", undefined, reader)).status).toBe(200);
		const write = await p.call("POST", "/v0/notebooks", {}, reader);
		expect(write.status).toBe(403);
		expect(write.body).toMatchObject({ extra: { scope: "notebook:write" } });
		expect((await p.call("DELETE", "/v0/notebooks/abc")).status).toBe(405);
	});
});
