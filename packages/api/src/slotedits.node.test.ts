// The props editor (API.md §5.67, the internal plan's B7), through the
// API: an editor's session minted only for a person signed in, bound to them,
// to the app's origin and to the slot's variant, and short; the slot's props
// as a form; a person's edit saved as the slot's draft through a proposal's
// path, gate 1 first and nothing written where it fails, never a running
// experiment's; the draft asked to launch as a change request whoever asks,
// carrying its props and checks, and launched only by a person approving it;
// images uploaded by the person; and the queue of requests to the
// developer's agent, claimed by one agent at a time and answered with a link.

import { createHash } from "node:crypto";
import {
	EDIT_SESSION_DEFAULT_SECONDS,
	MemoryFlagStore,
	PREVIEW_PARAMETER,
	previewKeyFor,
	readEditSession,
} from "@plovent/flags";
import { describe, expect, it } from "vitest";
import { nodeSql } from "../../destinations/src/sql.fixture.ts";
import { WEBP_LOSSY } from "../../flags/src/slotassets.fixture.ts";
import type { Caller } from "./auth.ts";
import { ACME_PACK } from "../../schema/src/brand/brand.fixture.ts";
import { type Json, libraryProject } from "./library.fixture.ts";
import { MemoryAssets } from "./slotassets.ts";
import { accessOf, PRESETS } from "./scopes.ts";

const DEPLOYMENT_KEY = new Uint8Array(32).fill(9);
const APP = "https://plovent.shop.example";
const PAGE_URL = "https://shop.example/";
const MINUTE = 60_000;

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

const IMAGE = {
	type: "object",
	properties: {
		id: { type: "string", pattern: "^[0-9a-f]{64}\\.(?:png|jpg|webp|avif)$" },
		w: { type: "integer", exclusiveMinimum: 0 },
		h: { type: "integer", exclusiveMinimum: 0 },
		alt: { type: "string", minLength: 1, maxLength: 300 },
	},
	required: ["w", "h", "alt"],
	"x-plovent": "image",
};

const HERO_SCHEMA = {
	$schema: "https://json-schema.org/draft/2020-12/schema",
	type: "object",
	properties: {
		headline: { type: "string", maxLength: 60 },
		body: { type: "string", maxLength: 400 },
		tone: { type: "string", enum: ["default", "bold"] },
		accent: { type: "string" },
		image: IMAGE,
		price: { type: "string" },
	},
	required: ["headline"],
	additionalProperties: false,
};

const CATALOGUE = {
	format: 1,
	build_id: "build-1",
	release: { name: "shop", version: "abc123" },
	slots: [
		{
			key: "hero",
			version: 1,
			schema: HERO_SCHEMA,
			schema_hash: sha256(HERO_SCHEMA),
			locked: ["price"],
			migrate: false,
			file: "src/hero.tsx",
			line: 4,
			routes: ["/"],
		},
	],
	routes: { "/": ["hero"] },
};

/** Mia, a marketer signed in to the app: a person, limited, holding the `marketer` preset. */
const MIA: Caller = {
	id: "oauth:mia",
	label: "Mia",
	scopes: [...PRESETS.marketer],
	projects: ["*"],
	template: "marketer",
	limited: true,
};

/** Ed, an editor signed in: a person with full access. */
const ED: Caller = {
	id: "oauth:ed",
	label: "Ed",
	scopes: [...PRESETS.editor],
	projects: ["*"],
	template: "editor",
	limited: false,
};

async function setup(options: { editorOrigin?: string | null } = {}) {
	const assets = new MemoryAssets();
	const p = libraryProject(nodeSql(), {
		id: "shop",
		flags: new MemoryFlagStore(),
		previewKey: async () => DEPLOYMENT_KEY,
		approvalPage: (id, project) => `${APP}/approve?request=${id}&project=${project}`,
		slotAssets: assets,
		experimentPoints: { start: async () => {} },
		env: { PROJECT_TOKEN: "phc_shop" },
		...(options.editorOrigin === null ? {} : { editorOrigin: options.editorOrigin ?? APP }),
	});
	expect((await p.call("POST", "/v0/slots/catalogue", CATALOGUE)).status).toBe(200);
	/** A call as a person signed in to the app. */
	const as = (caller: Caller, method: string, path: string, body?: unknown) =>
		p.call(method, path, body, undefined, { options: { caller } });
	/** A call as an assistant the person signed in through MCP. */
	const viaMcp = (caller: Caller, method: string, path: string, body?: unknown) =>
		p.call(method, path, body, undefined, { options: { caller, via: { via: "mcp" } } });
	return { ...p, assets, as, viaMcp };
}

describe("an editor's session", () => {
	it("is minted for a person signed in, bound to them, the app's origin and the variant, fifteen minutes long", async () => {
		const p = await setup();
		const made = await p.as(MIA, "POST", "/v0/slots/edit_sessions", { url: PAGE_URL });
		expect(made.status, JSON.stringify(made.body)).toBe(201);
		expect(made.body).toMatchObject({ editor_origin: APP, slot: null, flag: null, variant: null });
		const url = new URL(made.body.url as string);
		expect(`${url.origin}${url.pathname}`).toBe(PAGE_URL);
		const token = url.searchParams.get(PREVIEW_PARAMETER) as string;
		const key = await previewKeyFor(DEPLOYMENT_KEY, "shop");
		const now = p.now();
		const grant = await readEditSession(key, "shop", token, now);
		expect(grant).toMatchObject({ person: "oauth:mia", origin: APP, flag: null, variant: null });
		expect(typeof grant === "object" && grant.expiresAt - now).toBeLessThanOrEqual(
			EDIT_SESSION_DEFAULT_SECONDS * 1000,
		);
		expect(await readEditSession(key, "shop", token, now + 15 * MINUTE)).toBe("expired");

		// A slot's variant, once its draft has one; the control where none is named.
		const saved = await p.as(MIA, "POST", "/v0/slots/hero/drafts", {
			props: { headline: "Ship today" },
		});
		expect(saved.status, JSON.stringify(saved.body)).toBeLessThan(300);
		const shown = await p.as(MIA, "POST", "/v0/slots/edit_sessions", {
			url: PAGE_URL,
			slot: "hero",
			variant: saved.body.variant,
		});
		expect(shown.status, JSON.stringify(shown.body)).toBe(201);
		expect(shown.body).toMatchObject({ slot: "hero", flag: "slot-hero", variant: "variant_1" });
		const control = await p.as(MIA, "POST", "/v0/slots/edit_sessions", {
			url: PAGE_URL,
			slot: "hero",
		});
		expect(control.body.variant).toBe("control");
		expect(
			(
				await p.as(MIA, "POST", "/v0/slots/edit_sessions", {
					url: PAGE_URL,
					slot: "hero",
					variant: "variant_9",
				})
			).status,
		).toBe(400);
	});

	it("is never a token's, an assistant's, or one without the app's origin", async () => {
		const p = await setup();
		const token = await p.call("POST", "/v0/tokens", {
			label: "a marketer's script",
			scopes: ["marketer"],
		});
		expect(token.status).toBe(201);
		const refused = await p.call(
			"POST",
			"/v0/slots/edit_sessions",
			{ url: PAGE_URL },
			token.body.token as string,
		);
		expect(refused.status).toBe(403);
		expect(refused.body.code).toBe("person_only");
		expect(
			(await p.viaMcp(MIA, "POST", "/v0/slots/edit_sessions", { url: PAGE_URL })).body.code,
		).toBe("person_only");
		// The admin token: nobody's person.
		expect((await p.call("POST", "/v0/slots/edit_sessions", { url: PAGE_URL })).status).toBe(403);
		// A viewer holds no `slot_draft:write`.
		const viewer: Caller = {
			...MIA,
			id: "oauth:vi",
			scopes: [...PRESETS.viewer],
			template: "viewer",
		};
		expect((await p.as(viewer, "POST", "/v0/slots/edit_sessions", { url: PAGE_URL })).status).toBe(
			403,
		);
		// An `http:` page off this machine, and credentials in it.
		for (const url of ["http://shop.example/", "https://a:b@shop.example/"]) {
			expect((await p.as(MIA, "POST", "/v0/slots/edit_sessions", { url })).status).toBe(400);
		}
		const bare = await setup({ editorOrigin: null });
		const unset = await bare.as(MIA, "POST", "/v0/slots/edit_sessions", { url: PAGE_URL });
		expect(unset.status).toBe(404);
		expect(unset.body.code).toBe("not_configured");
	});

	it("is never on the agent template, which may not hold the props editor's scope", () => {
		expect(typeof accessOf(["agent", "slot_draft:write"], undefined)).toBe("string");
		expect(typeof accessOf(["agent", "marketer"], undefined)).toBe("string");
		expect(accessOf(["marketer"], undefined)).toEqual({ template: "marketer", limited: true });
		expect(PRESETS.agent as readonly string[]).not.toContain("slot_draft:write");
		expect(PRESETS.editor as readonly string[]).toContain("slot_draft:write");
	});
});

describe("a slot's form", () => {
	it("draws each prop from the schema, the brand's colour tokens and the slot's locked props", async () => {
		const p = await setup();
		expect((await p.call("PUT", "/v0/brand", ACME_PACK)).status).toBeLessThan(300);
		const form = await p.as(MIA, "GET", "/v0/slots/hero/form");
		expect(form.status, JSON.stringify(form.body)).toBe(200);
		const fields = form.body.fields as Json[];
		const byName = Object.fromEntries(fields.map((one) => [one.name, one]));
		expect(byName.headline).toMatchObject({ kind: "text", max_length: 60, required: true });
		expect(byName.body).toMatchObject({ kind: "textarea", max_length: 400 });
		expect(byName.tone).toMatchObject({ kind: "enum" });
		expect(byName.accent).toMatchObject({ kind: "token", token_type: "color" });
		expect(((byName.accent?.options ?? []) as Json[]).map((one) => one.value)).toEqual(
			expect.arrayContaining(["color.brand", "color.ink", "color.accent"]),
		);
		expect(byName.image).toMatchObject({ kind: "image", generated_allowed: false });
		expect(byName.price).toMatchObject({ locked: true });
		expect(form.body).toMatchObject({ experiment: null, requests_open: 0, editor: true });
	});
});

describe("a person's edit", () => {
	it("is saved as the slot's draft through a proposal's path, its schema first, by the person", async () => {
		const p = await setup();
		const bad = await p.as(MIA, "POST", "/v0/slots/hero/drafts", {
			props: { headline: "x".repeat(61) },
		});
		expect(bad.status).toBe(400);
		const locked = await p.as(MIA, "POST", "/v0/slots/hero/drafts", {
			props: { headline: "Ok", price: "$1" },
		});
		expect(locked.status).toBe(400);
		// Nothing written by either.
		expect((await p.as(MIA, "GET", "/v0/slots/hero/form")).body.experiment).toBeNull();

		const saved = await p.as(MIA, "POST", "/v0/slots/hero/drafts", {
			props: { headline: "Ship today", tone: "bold" },
			page: PAGE_URL,
		});
		expect(saved.status, JSON.stringify(saved.body)).toBeLessThan(300);
		expect(saved.body.variant).toBe("variant_1");
		expect(String(saved.body.next)).toContain("/drafts/submit");
		const form = await p.as(MIA, "GET", "/v0/slots/hero/form");
		const experiment = form.body.experiment as Json;
		expect(experiment.status).toBe("draft");
		const variant = (experiment.variants as Json[]).find((one) => one.key === "variant_1");
		expect(variant).toMatchObject({
			props: { headline: "Ship today", tone: "bold" },
			checks: { by: "oauth:mia", current: true },
		});
		// Saved again under its key: replaced, not added.
		const again = await p.as(MIA, "POST", "/v0/slots/hero/drafts", {
			props: { headline: "Ship tonight" },
			variant: "variant_1",
		});
		expect(again.status, JSON.stringify(again.body)).toBeLessThan(300);
		const drafts = await p.as(MIA, "GET", "/v0/slots/drafts");
		const listed = (drafts.body.results as Json[])[0] as Json;
		expect(listed.slot).toBe("hero");
		expect(((listed.experiment as Json).variants as Json[]).map((one) => one.key)).toEqual([
			"control",
			"variant_1",
		]);
		// A token holding the scope is still no person.
		const token = await p.call("POST", "/v0/tokens", { label: "script", scopes: ["marketer"] });
		const refused = await p.call(
			"POST",
			"/v0/slots/hero/drafts",
			{ props: { headline: "x" } },
			token.body.token as string,
		);
		expect(refused.body.code).toBe("person_only");
	});

	it("is asked of a person to launch, whoever submits it, and launched only by their approval", async () => {
		const p = await setup();
		await p.as(MIA, "POST", "/v0/slots/hero/drafts", {
			props: { headline: "Ship today" },
			page: PAGE_URL,
		});
		const submitted = await p.as(MIA, "POST", "/v0/slots/hero/drafts/submit", {
			note: "For the spring sale",
			acknowledge_unrendered: true,
		});
		expect(submitted.status, JSON.stringify(submitted.body)).toBe(202);
		const request = submitted.body.request as Json;
		expect(request).toMatchObject({
			operation: "launchExperiment",
			refused: { code: "slot_edit_review" },
			principal: { id: "oauth:mia" },
		});
		expect(String(request.approve_url)).toContain(`${APP}/approve?request=`);
		const evidence = request.evidence as Json;
		const changes = (evidence.diff as Json).changes as Json[];
		expect(changes).toContainEqual(
			expect.objectContaining({ path: "/variants/variant_1/props/headline", after: "Ship today" }),
		);
		// Nothing launched yet.
		const form = await p.as(MIA, "GET", "/v0/slots/hero/form");
		expect((form.body.experiment as Json).status).toBe("draft");
		expect(((form.body.experiment as Json).requests as Json[]).map((one) => one.id)).toEqual([
			request.id,
		]);
		// An editor with full access is asked too: the draft was made by hand.
		const byEd = await p.as(ED, "POST", "/v0/slots/hero/drafts/submit", {
			acknowledge_unrendered: true,
		});
		expect(byEd.status, JSON.stringify(byEd.body)).toBe(202);
		// The marketer decides nothing.
		expect((await p.as(MIA, "POST", `/v0/approvals/${request.id}/approve`, {})).status).toBe(403);
		// A person who decides requests launches it by approving.
		const approved = await p.call("POST", `/v0/approvals/${request.id}/approve`, {});
		expect(approved.status, JSON.stringify(approved.body)).toBeLessThan(300);
		const after = await p.as(MIA, "GET", "/v0/slots/hero/form");
		expect((after.body.experiment as Json).status).toBe("running");
		// Running now: the editor changes drafts only, and there is none to submit.
		const edit = await p.as(MIA, "POST", "/v0/slots/hero/drafts", {
			props: { headline: "Later" },
		});
		expect(edit.status).toBe(409);
		expect(edit.body.code).toBe("slot_experiment_running");
		expect((await p.as(MIA, "POST", "/v0/slots/hero/drafts/submit", {})).status).toBe(409);
	});

	it("is not submitted where the project asks no one", async () => {
		const p = await setup();
		await p.as(MIA, "POST", "/v0/slots/hero/drafts", { props: { headline: "Ship today" } });
		const off = await p.call("PATCH", "/v0/project/settings", {
			agent_writes: { approvals: false },
		});
		expect(off.status, JSON.stringify(off.body)).toBe(200);
		const submitted = await p.as(MIA, "POST", "/v0/slots/hero/drafts/submit", {});
		expect(submitted.status).toBe(409);
		expect(submitted.body.code).toBe("approvals_off");
		expect((await p.as(MIA, "GET", "/v0/slots/hero/form")).body.experiment).toMatchObject({
			status: "draft",
		});
	});

	it("uploads an image for the person, alt text required, and refuses a token", async () => {
		const p = await setup();
		const put = await p.as(MIA, "POST", "/v0/slots/drafts/assets", {
			data: WEBP_LOSSY,
			alt: "The team at a desk",
			source: "uploaded",
		});
		expect(put.status, JSON.stringify(put.body)).toBe(201);
		expect(put.body).toMatchObject({ alt: "The team at a desk" });
		expect(
			(
				await p.as(MIA, "POST", "/v0/slots/drafts/assets", {
					data: WEBP_LOSSY,
					source: "uploaded",
				})
			).status,
		).toBe(400);
		const token = await p.call("POST", "/v0/tokens", { label: "script", scopes: ["marketer"] });
		expect(
			(
				await p.call(
					"POST",
					"/v0/slots/drafts/assets",
					{ data: WEBP_LOSSY, alt: "x", source: "uploaded" },
					token.body.token as string,
				)
			).status,
		).toBe(403);
	});
});

describe("a request to the developer's agent", () => {
	it("waits until one agent claims it, and is answered with a pull request", async () => {
		const p = await setup();
		const asked = await p.as(MIA, "POST", "/v0/slots/requests", {
			slot: "hero",
			note: "Put the price beside the button",
			page: PAGE_URL,
			props: { headline: "Ship today" },
		});
		expect(asked.status, JSON.stringify(asked.body)).toBe(201);
		expect(asked.body).toMatchObject({
			status: "open",
			asked_by: { id: "oauth:mia", label: "Mia" },
			page: PAGE_URL,
		});
		const id = asked.body.id as string;
		expect(
			(await p.as(MIA, "POST", "/v0/slots/requests", { slot: "nope", note: "x" })).status,
		).toBe(404);

		const agent = await p.call("POST", "/v0/tokens", { label: "Claude Code", scopes: ["agent"] });
		const other = await p.call("POST", "/v0/tokens", { label: "Another", scopes: ["agent"] });
		const a = agent.body.token as string;
		const b = other.body.token as string;
		const listed = await p.call("GET", "/v0/slots/requests?status=open", undefined, a);
		expect(listed.status).toBe(200);
		expect(listed.body.open).toBe(1);
		expect((listed.body.results as Json[]).map((one) => one.id)).toEqual([id]);

		const claimed = await p.call("POST", `/v0/slots/requests/${id}`, { action: "claim" }, a);
		expect(claimed.status, JSON.stringify(claimed.body)).toBe(200);
		expect(claimed.body).toMatchObject({ status: "claimed", claimed_by: { label: "Claude Code" } });
		expect(claimed.body.claim_until).not.toBeNull();
		const taken = await p.call("POST", `/v0/slots/requests/${id}`, { action: "claim" }, b);
		expect(taken.status).toBe(409);
		expect(taken.body.code).toBe("request_claimed");
		// Done names its pull request.
		expect((await p.call("POST", `/v0/slots/requests/${id}`, { action: "done" }, a)).status).toBe(
			400,
		);
		const done = await p.call(
			"POST",
			`/v0/slots/requests/${id}`,
			{ action: "done", link: "https://github.com/acme/shop/pull/7", answer: "A price prop" },
			a,
		);
		expect(done.status, JSON.stringify(done.body)).toBe(200);
		expect(done.body).toMatchObject({
			status: "done",
			link: "https://github.com/acme/shop/pull/7",
		});
		expect((await p.call("GET", "/v0/slots/requests", undefined, a)).body.open).toBe(0);
		// A marketer reads the queue, and claims nothing.
		expect((await p.as(MIA, "GET", "/v0/slots/requests")).status).toBe(200);
		expect((await p.as(MIA, "POST", `/v0/slots/requests/${id}`, { action: "claim" })).status).toBe(
			403,
		);
	});
});
