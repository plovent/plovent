// Landing pages made without a merge (API.md §5.68), through the API: a page
// made of the landing route's section slots,
// each checked against its slot's deployed schema and locked props before
// anything is written; drafted by a person or, where the project lets agents
// write, an agent, only a person marking one indexable; versioned over the
// version read; measured against the project's other pages for near
// duplicates; made live only by a person's approval of a change request,
// whoever asks, over the version live when it was asked; put back by
// publishing an older version again; taken down; previewed by a signed link;
// and read by the site's own server as an index and content by hash.

import { createHash } from "node:crypto";
import { MemoryFlagStore, previewKeyFor, readPagePreview } from "@plovent/flags";
import { FORM_SECTION } from "@plovent/schema/forms";
import { describe, expect, it } from "vitest";
import { nodeSql } from "../../destinations/src/sql.fixture.ts";
import type { Caller } from "./auth.ts";
import { SqlFormStore } from "./formstore.ts";
import { type Json, libraryProject } from "./library.fixture.ts";
import { PRESETS } from "./scopes.ts";

const DEPLOYMENT_KEY = new Uint8Array(32).fill(9);
const APP = "https://plovent.shop.example";

const canonical = (value: unknown): string => {
	if (Array.isArray(value)) return `[${value.map(canonical).join(",")}]`;
	if (typeof value === "object" && value !== null) {
		const object = value as Json;
		return `{${Object.keys(object)
			.filter((key) => object[key] !== undefined)
			.sort()
			.map((key) => `${JSON.stringify(key)}:${canonical(object[key])}`)
			.join(",")}}`;
	}
	return JSON.stringify(value ?? null);
};
const sha256 = (value: unknown) => createHash("sha256").update(canonical(value)).digest("hex");

const HERO = {
	$schema: "https://json-schema.org/draft/2020-12/schema",
	type: "object",
	properties: {
		headline: { type: "string", maxLength: 80 },
		subhead: { type: "string", maxLength: 200 },
		cta: { type: "string", enum: ["Start free", "Book a demo"] },
		price: { type: "string" },
	},
	required: ["headline", "cta"],
	additionalProperties: false,
};

const FAQ = {
	$schema: "https://json-schema.org/draft/2020-12/schema",
	type: "object",
	properties: {
		items: {
			type: "array",
			maxItems: 8,
			items: {
				type: "object",
				properties: { q: { type: "string" }, a: { type: "string" } },
				required: ["q", "a"],
				additionalProperties: false,
			},
		},
	},
	required: ["items"],
	additionalProperties: false,
};

const slot = (key: string, schema: Json, routes: string[], locked: string[] = []) => ({
	key,
	version: 1,
	schema,
	schema_hash: sha256(schema),
	locked,
	migrate: false,
	file: "src/sections.tsx",
	line: 1,
	routes,
});

const CATALOGUE = {
	format: 1,
	build_id: "build-1",
	release: { name: "shop", version: "abc123" },
	slots: [
		slot("section.hero", HERO, ["/lp/$slug"], ["price"]),
		slot("section.faq", FAQ, ["/lp/$slug"]),
		slot("hero", HERO, ["/"], ["price"]),
	],
	routes: { "/": ["hero"], "/lp/$slug": ["section.faq", "section.hero"] },
};

const MIA: Caller = {
	id: "oauth:mia",
	label: "Mia",
	scopes: [...PRESETS.marketer],
	projects: ["*"],
	template: "marketer",
	limited: true,
};

const ED: Caller = {
	id: "oauth:ed",
	label: "Ed",
	scopes: [...PRESETS.editor],
	projects: ["*"],
	template: "editor",
	limited: false,
};

const hero = (headline: string, extra: Json = {}) => ({
	slot: "section.hero",
	props: { headline, cta: "Start free", ...extra },
});

const faq = (items: Array<[string, string]>) => ({
	slot: "section.faq",
	props: { items: items.map(([q, a]) => ({ q, a })) },
});

const SPRING = {
	slug: "spring",
	title: "Spring sale",
	description: "Twenty percent off every plan until April.",
	sections: [
		hero("Analytics on your own Cloudflare, for less"),
		faq([
			["Where is my data kept?", "In your own Cloudflare account: R2, Durable Objects and Basin."],
			["Can I leave?", "Your data is yours, in open formats: Iceberg tables you keep."],
		]),
	],
};

async function setup(options: { catalogue?: unknown; forms?: SqlFormStore } = {}) {
	const flags = new MemoryFlagStore();
	const p = libraryProject(nodeSql(), {
		id: "shop",
		flags,
		previewKey: async () => DEPLOYMENT_KEY,
		approvalPage: (id, project) => `${APP}/approve?request=${id}&project=${project}`,
		experimentPoints: { start: async () => {} },
		env: { PROJECT_TOKEN: "phc_shop" },
		...(options.forms
			? { forms: { store: () => options.forms as SqlFormStore, box: null, emailKey: null } }
			: {}),
	});
	expect((await p.call("POST", "/v0/slots/catalogue", options.catalogue ?? CATALOGUE)).status).toBe(
		200,
	);
	const as = (caller: Caller, method: string, path: string, body?: unknown) =>
		p.call(method, path, body, undefined, { options: { caller } });
	return { ...p, as };
}

describe("a landing page made without a merge", () => {
	it("offers built forms and hashes their layouts into the page, with no client-supplied markup", async () => {
		const store = new SqlFormStore(nodeSql());
		const p = await setup({ forms: store });
		const layout = {
			button: "Join",
			blocks: [{ type: "email", name: "email", label: "Your email" }],
		};
		expect(
			(await p.call("POST", "/v0/forms", { id: "waitlist", name: "Waitlist", layout })).status,
		).toBe(201);
		const offered = await p.as(MIA, "GET", "/v0/pages/sections");
		expect(offered.body.sections).toContainEqual(
			expect.objectContaining({
				slot: FORM_SECTION,
				fields: [
					expect.objectContaining({
						name: "form",
						options: [{ value: "waitlist", label: "Waitlist" }],
					}),
				],
			}),
		);
		const embed = { slot: FORM_SECTION, props: { form: "waitlist" } };
		const made = await p.as(MIA, "POST", "/v0/pages", {
			...SPRING,
			sections: [hero("Sign up"), embed],
		});
		expect(made.status, JSON.stringify(made.body)).toBe(201);
		expect(made.body.version).toMatchObject({
			content: {
				sections: [
					hero("Sign up"),
					{
						...embed,
						props: { form: "waitlist", layout: { button: "Join" } },
					},
				],
			},
		});
		const submit = () => p.as(MIA, "POST", `/v0/pages/${made.body.id}/submit`, {});
		const pending = await submit();
		expect(pending.status, JSON.stringify(pending.body)).toBe(202);
		await p.call("PATCH", "/v0/forms/waitlist", { layout: { ...layout, button: "Sign up" } });
		expect(await submit()).toMatchObject({ status: 409, body: { code: "page_form_changed" } });
		const request = pending.body.request as Json;
		await p.as(ED, "POST", `/v0/approvals/${String(request.id)}/approve`, {});
		const saved = await p.as(MIA, "GET", `/v0/pages/${made.body.id}`);
		expect(saved.body.live).toBeNull();
		expect(saved.body.version).toMatchObject({
			content: {
				sections: [
					hero("Sign up"),
					{
						...embed,
						props: { form: "waitlist", layout: { button: "Join" } },
					},
				],
			},
		});
		const forged = await p.as(MIA, "POST", "/v0/pages", {
			...SPRING,
			sections: [
				{
					...embed,
					props: { ...embed.props, layout: { button: "Fake" } },
				},
			],
		});
		expect(forged.body.attr).toBe("sections[0].props.form");
	});
	it("is made by a person of the landing route's sections, at version 1, shown to no one, out of search", async () => {
		const p = await setup();
		const made = await p.as(MIA, "POST", "/v0/pages", SPRING);
		expect(made.status, JSON.stringify(made.body)).toBe(201);
		expect(made.body).toMatchObject({
			slug: "spring",
			path: "/lp/spring",
			status: "draft",
			latest: 1,
			live: null,
			created_by: { id: "oauth:mia", label: "Mia" },
			version: { version: 1, by: { id: "oauth:mia" }, content: { indexable: false } },
		});
		const checks = ((made.body.version as Json).checks as Json[]).map((one) => [
			one.id,
			one.status,
		]);
		expect(checks).toContainEqual(["schema", "pass"]);
		expect(checks).toContainEqual(["near_duplicate", "pass"]);
		const listed = await p.as(MIA, "GET", "/v0/pages");
		expect(listed.body.landing).toEqual({
			routes: ["/lp/$slug"],
			prefix: "/lp",
			sections: ["section.faq", "section.hero"],
		});
		expect((listed.body.results as Json[]).map((one) => one.status)).toEqual(["draft"]);
		expect((listed.body.routes as Json[]).map((one) => one.route)).toEqual(["/", "/lp/$slug"]);
		// The site's index holds nothing: nothing is live.
		const index = await p.call("GET", "/v0/pages/local?token=phc_shop");
		expect(index.body).toEqual({ format: 1, pages: [] });
		// The slug is the page's.
		const again = await p.as(MIA, "POST", "/v0/pages", SPRING);
		expect(again.status).toBe(409);
		expect(again.body.code).toBe("page_slug_taken");
	});

	it("is refused before anything is written where a section is no landing section, sets a locked prop or breaks its schema", async () => {
		const p = await setup();
		const cases: Array<[unknown[], string]> = [
			[[{ slot: "hero", props: { headline: "Hi", cta: "Start free" } }], "sections[0].slot"],
			[[hero("Hi", { price: "$0" })], "sections[0].props.price"],
			[
				[
					hero("Hi"),
					{ slot: "section.hero", props: { headline: "x".repeat(81), cta: "Start free" } },
				],
				"sections[1].props.headline",
			],
			[
				[{ slot: "section.hero", props: { headline: "Hi", cta: "Buy now" } }],
				"sections[0].props.cta",
			],
		];
		for (const [sections, attr] of cases) {
			const refused = await p.as(MIA, "POST", "/v0/pages", { ...SPRING, sections });
			expect(refused.status, attr).toBe(400);
			expect(refused.body.attr).toBe(attr);
		}
		expect((await p.as(MIA, "GET", "/v0/pages")).body.results).toEqual([]);
		const noTitle = await p.as(MIA, "POST", "/v0/pages", { ...SPRING, slug: "Bad Slug" });
		expect(noTitle.status).toBe(400);
	});

	it("needs the landing route installed first", async () => {
		const p = await setup({
			catalogue: { ...CATALOGUE, slots: [CATALOGUE.slots[2]], routes: { "/": ["hero"] } },
		});
		const refused = await p.as(MIA, "POST", "/v0/pages", SPRING);
		expect(refused.status).toBe(409);
		expect(refused.body.code).toBe("no_landing_route");
	});

	it("is deleted by an agent only where it is the agent's alone: never a person's draft, nor one a person saved to or another agent made", async () => {
		const p = await setup();
		const agent = await p.issue(["experiment:read", "experiment:write"]);
		const other = await p.issue(["experiment:read", "experiment:write"]);
		// A person's draft, shown to no visitor: an agent's `DELETE` took it, and its versions, at once.
		const mine = await p.as(MIA, "POST", "/v0/pages", SPRING);
		const refused = await p.call("DELETE", `/v0/pages/${String(mine.body.id)}`, undefined, agent);
		expect(refused.status, JSON.stringify(refused.body)).toBe(403);
		expect(refused.body.code).toBe("agent_not_yours");
		expect(String(refused.body.detail)).toContain("Mia");
		expect((await p.as(MIA, "GET", `/v0/pages/${String(mine.body.id)}`)).status).toBe(200);
		// Its own, which no one else saved to, it deletes.
		const own = await p.call("POST", "/v0/pages", { ...SPRING, slug: "agents" }, agent);
		expect(own.status, JSON.stringify(own.body)).toBe(201);
		// Another agent's is not this one's.
		const theirs = await p.call("DELETE", `/v0/pages/${String(own.body.id)}`, undefined, other);
		expect([theirs.status, theirs.body.code]).toEqual([403, "agent_not_yours"]);
		expect(
			(await p.call("DELETE", `/v0/pages/${String(own.body.id)}`, undefined, agent)).status,
		).toBe(200);
		// One it made that a person then saved a version of holds the person's work.
		const shared = await p.call("POST", "/v0/pages", { ...SPRING, slug: "shared" }, agent);
		const saved = await p.as(MIA, "POST", `/v0/pages/${String(shared.body.id)}/versions`, {
			expected_version: 1,
			title: "Mia's title",
		});
		expect(saved.status, JSON.stringify(saved.body)).toBe(201);
		const held = await p.call("DELETE", `/v0/pages/${String(shared.body.id)}`, undefined, agent);
		expect([held.status, held.body.code]).toEqual([403, "agent_not_yours"]);
		// A person deletes any that no visitor is shown, as before.
		expect((await p.as(ED, "DELETE", `/v0/pages/${String(shared.body.id)}`)).status).toBe(200);
		expect((await p.as(MIA, "DELETE", `/v0/pages/${String(mine.body.id)}`)).status).toBe(200);
	});

	it("is drafted by an agent where the project lets agents write, never marked indexable by one, and not by a viewer", async () => {
		const p = await setup();
		const agent = await p.issue(["experiment:read", "experiment:write"]);
		const made = await p.call("POST", "/v0/pages", { ...SPRING, slug: "agents" }, agent);
		expect(made.status, JSON.stringify(made.body)).toBe(201);
		const indexed = await p.call(
			"POST",
			"/v0/pages",
			{ ...SPRING, slug: "agents-2", indexable: true },
			agent,
		);
		expect(indexed.status).toBe(403);
		expect(indexed.body.code).toBe("person_marks_indexable");
		const raised = await p.call(
			"POST",
			`/v0/pages/${String(made.body.id)}/versions`,
			{ expected_version: 1, indexable: true },
			agent,
		);
		expect(raised.body.code).toBe("person_marks_indexable");
		// A person marks it; an agent's later draft keeps what the person said.
		const marked = await p.as(MIA, "POST", `/v0/pages/${String(made.body.id)}/versions`, {
			expected_version: 1,
			indexable: true,
		});
		expect(marked.status, JSON.stringify(marked.body)).toBe(201);
		const kept = await p.call(
			"POST",
			`/v0/pages/${String(made.body.id)}/versions`,
			{ expected_version: 2, title: "Spring sale, again" },
			agent,
		);
		expect(kept.status, JSON.stringify(kept.body)).toBe(201);
		expect(((kept.body.version as Json).content as Json).indexable).toBe(true);
		// The project stops agents' writes: no agent drafts.
		await p.call("PATCH", "/v0/project/settings", { agent_writes: { enabled: false } });
		const off = await p.call("POST", "/v0/pages", { ...SPRING, slug: "agents-3" }, agent);
		expect(off.status).toBe(403);
		expect(off.body.code).toBe("agent_writes_off");
		// A viewer reads pages and drafts none.
		const viewer = await p.issue(["experiment:read"]);
		expect((await p.call("POST", "/v0/pages", { ...SPRING, slug: "v" }, viewer)).status).toBe(403);
		expect((await p.call("GET", "/v0/pages", undefined, viewer)).status).toBe(200);
	});

	it("saves only over the version read, and lays what is sent over it or over an older one", async () => {
		const p = await setup();
		const made = await p.as(MIA, "POST", "/v0/pages", SPRING);
		const id = String(made.body.id);
		const stale = await p.as(MIA, "POST", `/v0/pages/${id}/versions`, {
			expected_version: 2,
			title: "Late",
		});
		expect(stale.status).toBe(409);
		expect(stale.body.code).toBe("page_stale");
		const second = await p.as(MIA, "POST", `/v0/pages/${id}/versions`, {
			expected_version: 1,
			sections: [hero("A new headline")],
		});
		expect(second.status, JSON.stringify(second.body)).toBe(201);
		expect(second.body.version).toMatchObject({
			version: 2,
			content: { title: "Spring sale", sections: [hero("A new headline")] },
		});
		const back = await p.as(MIA, "POST", `/v0/pages/${id}/versions`, {
			expected_version: 2,
			from: 1,
		});
		expect(back.body.version).toMatchObject({ version: 3, from: 1 });
		expect((back.body.version as Json).hash).toBe((made.body.version as Json).hash);
		// A page is never its own near duplicate: a title changed, its sections as they were.
		const retitled = await p.as(MIA, "POST", `/v0/pages/${id}/versions`, {
			expected_version: 3,
			title: "Spring sale, now",
		});
		expect(
			((retitled.body.version as Json).checks as Json[]).find((one) => one.id === "near_duplicate"),
		).toMatchObject({ status: "pass" });
		const versions = await p.as(MIA, "GET", `/v0/pages/${id}/versions`);
		expect((versions.body.results as Json[]).map((one) => one.version)).toEqual([4, 3, 2, 1]);
		const one = await p.as(MIA, "GET", `/v0/pages/${id}?version=2`);
		expect((one.body.version as Json).version).toBe(2);
	});

	it("fails a page that says what another says, and never asks for it to go live", async () => {
		const p = await setup();
		await p.as(MIA, "POST", "/v0/pages", SPRING);
		const copy = await p.as(MIA, "POST", "/v0/pages", { ...SPRING, slug: "spring-copy" });
		expect(copy.status).toBe(201);
		const near = ((copy.body.version as Json).checks as Json[]).find(
			(one) => one.id === "near_duplicate",
		);
		expect(near).toMatchObject({ status: "fail" });
		expect(String(near?.detail)).toContain("`spring`");
		expect((copy.body.version as Json).worst).toBe("fail");
		const submitted = await p.as(MIA, "POST", `/v0/pages/${String(copy.body.id)}/submit`, {});
		expect(submitted.status).toBe(409);
		expect(submitted.body.code).toBe("page_checks_failed");
	});

	it("goes live only by a person's approval, whoever asks, over the version live when asked, and the site reads it", async () => {
		const p = await setup();
		const made = await p.as(MIA, "POST", "/v0/pages", SPRING);
		const id = String(made.body.id);
		const submitted = await p.as(MIA, "POST", `/v0/pages/${id}/submit`, {
			note: "For the spring campaign",
		});
		expect(submitted.status, JSON.stringify(submitted.body)).toBe(202);
		const request = submitted.body.request as Json;
		expect(request).toMatchObject({
			operation: "publishPage",
			refused: { code: "page_publish_review" },
			principal: { id: "oauth:mia" },
		});
		const evidence = request.evidence as Json;
		expect((evidence.checks as Json[]).map((one) => one.id)).toContain("page.schema");
		expect((await p.as(MIA, "GET", `/v0/pages/${id}`)).body).toMatchObject({
			status: "submitted",
			request: { id: request.id, version: 1 },
		});
		// An editor with full access calling publish directly is asked too.
		const direct = await p.as(ED, "POST", `/v0/pages/${id}/publish`, { version: 1, live: null });
		expect(direct.status, JSON.stringify(direct.body)).toBe(202);
		expect((await p.as(MIA, "GET", `/v0/pages/${id}`)).body.live).toBeNull();
		// The marketer decides nothing; an editor's approval makes it live.
		expect(
			(await p.as(MIA, "POST", `/v0/approvals/${String(request.id)}/approve`, {})).status,
		).toBe(403);
		const approved = await p.as(ED, "POST", `/v0/approvals/${String(request.id)}/approve`, {});
		expect(approved.status, JSON.stringify(approved.body)).toBeLessThan(300);
		const live = await p.as(MIA, "GET", `/v0/pages/${id}`);
		expect(live.body).toMatchObject({
			status: "live",
			live: 1,
			request: null,
			published_by: { id: "oauth:ed" },
		});
		// The other request, asked while nothing was live, is refused by the write itself.
		const other = (direct.body.request as Json).id;
		// (Ed asked that one, so another decides it: the deployment's admin.)
		const late = await p.call("POST", `/v0/approvals/${String(other)}/approve`, {});
		expect(late.status).toBe(409);
		expect(late.body.code).toBe("request_failed");
		// The site's server: the index, then the content by its hash.
		const hash = String((made.body.version as Json).hash);
		const index = await p.call("GET", "/v0/pages/local?token=phc_shop");
		expect(index.body.pages).toEqual([
			expect.objectContaining({ slug: "spring", version: 1, hash, indexable: false }),
		]);
		const etag = index.headers.get("etag") as string;
		const same = await p.call("GET", "/v0/pages/local?token=phc_shop", undefined, undefined, {
			headers: { "if-none-match": etag },
		});
		expect(same.status).toBe(304);
		const content = await p.call("GET", `/v0/pages/local/${hash}?token=phc_shop`);
		expect(content.body).toMatchObject({ hash, content: { title: "Spring sale" } });
		expect(content.headers.get("cache-control")).toContain("immutable");
		// Asked as the flags feed is: a token with `feature_flag:read`, for this project's token.
		const site = await p.issue(["feature_flag:read"]);
		expect((await p.call("GET", "/v0/pages/local?token=phc_shop", undefined, site)).status).toBe(
			200,
		);
		expect((await p.call("GET", "/v0/pages/local?token=phc_other", undefined, site)).status).toBe(
			403,
		);
		const reader = await p.issue(["experiment:read"]);
		expect((await p.call("GET", "/v0/pages/local?token=phc_shop", undefined, reader)).status).toBe(
			403,
		);
	});

	it("puts an older version back by asking for it to go live again, and is taken down by a person at once", async () => {
		const p = await setup();
		const made = await p.as(MIA, "POST", "/v0/pages", SPRING);
		const id = String(made.body.id);
		const approve = async () => {
			const asked = await p.as(MIA, "POST", `/v0/pages/${id}/submit`, {});
			expect(asked.status, JSON.stringify(asked.body)).toBe(202);
			const done = await p.as(
				ED,
				"POST",
				`/v0/approvals/${String((asked.body.request as Json).id)}/approve`,
				{},
			);
			expect(done.status, JSON.stringify(done.body)).toBeLessThan(300);
		};
		await approve();
		await p.as(MIA, "POST", `/v0/pages/${id}/versions`, {
			expected_version: 1,
			sections: [hero("A headline that did worse")],
		});
		await approve();
		expect((await p.as(MIA, "GET", `/v0/pages/${id}`)).body.live).toBe(2);
		await p.as(MIA, "POST", `/v0/pages/${id}/versions`, { expected_version: 2, from: 1 });
		await approve();
		const back = await p.as(MIA, "GET", `/v0/pages/${id}`);
		expect(back.body).toMatchObject({ live: 3, status: "live" });
		const index = await p.call("GET", "/v0/pages/local?token=phc_shop");
		expect((index.body.pages as Json[])[0]?.hash).toBe((made.body.version as Json).hash);
		// An agent asks a person to take it down; an editor takes it down at once.
		const agent = await p.issue(["experiment:read", "experiment:write"]);
		const asked = await p.call("POST", `/v0/pages/${id}/unpublish`, {}, agent);
		expect(asked.status, JSON.stringify(asked.body)).toBe(202);
		const down = await p.as(ED, "POST", `/v0/pages/${id}/unpublish`, {});
		expect(down.body).toMatchObject({ status: "unpublished", live: null });
		expect((await p.call("GET", "/v0/pages/local?token=phc_shop")).body.pages).toEqual([]);
		// Removed only once no visitor is shown it, which it is not now.
		expect((await p.as(MIA, "DELETE", `/v0/pages/${id}`)).status).toBe(200);
		expect((await p.as(MIA, "GET", `/v0/pages/${id}`)).status).toBe(404);
	});

	it("is not asked where the project asks no one", async () => {
		const p = await setup();
		const made = await p.as(MIA, "POST", "/v0/pages", SPRING);
		await p.call("PATCH", "/v0/project/settings", { agent_writes: { approvals: false } });
		const submitted = await p.as(MIA, "POST", `/v0/pages/${String(made.body.id)}/submit`, {});
		expect(submitted.status).toBe(409);
		expect(submitted.body.code).toBe("approvals_off");
	});

	it("is previewed by a signed link on the site's own landing route", async () => {
		const p = await setup();
		const made = await p.as(MIA, "POST", "/v0/pages", SPRING);
		const preview = await p.as(MIA, "POST", `/v0/pages/${String(made.body.id)}/preview`, {
			origin: "https://shop.example",
		});
		expect(preview.status, JSON.stringify(preview.body)).toBe(201);
		const url = new URL(String(preview.body.url));
		expect(`${url.origin}${url.pathname}`).toBe("https://shop.example/lp/spring");
		const key = await previewKeyFor(DEPLOYMENT_KEY, "shop");
		const grant = await readPagePreview(
			key,
			"shop",
			url.searchParams.get("__plovent_page") as string,
			p.now(),
		);
		expect(grant).toMatchObject({ slug: "spring", hash: (made.body.version as Json).hash });
		expect(
			(
				await p.as(MIA, "POST", `/v0/pages/${String(made.body.id)}/preview`, {
					origin: "http://shop.example",
				})
			).status,
		).toBe(400);
	});

	it("gives the landing route's sections as forms", async () => {
		const p = await setup();
		const sections = await p.as(MIA, "GET", "/v0/pages/sections");
		expect(sections.body.landing).toEqual({ routes: ["/lp/$slug"], prefix: "/lp" });
		const heroSection = (sections.body.sections as Json[]).find(
			(one) => one.slot === "section.hero",
		);
		expect(heroSection?.locked).toEqual(["price"]);
		expect(((heroSection?.fields as Json[]) ?? []).map((one) => one.name)).toEqual(
			expect.arrayContaining(["headline", "cta"]),
		);
	});
});
