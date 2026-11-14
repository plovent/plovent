// Preview links (API.md §5.46, the internal plan's A5): `POST
// /v0/flags/{key}/preview` makes a link that shows one of a flag's variants,
// a draft experiment's too, signed with the project's preview key, which the
// local flags feed carries to the site's own server; each is recorded.

import { decodePreviewKey, previewKeyFor, readPreview } from "@plovent/flags";
import { describe, expect, it } from "vitest";
import { nodeSql } from "../../destinations/src/sql.fixture.ts";
import { type Json, libraryProject } from "./library.fixture.ts";

const DEPLOYMENT_KEY = new Uint8Array(32).fill(3);
const PROJECT_TOKEN = "phc_preview";

function setup(withKey = true) {
	const p = libraryProject(nodeSql(), {
		env: { PROJECT_TOKEN },
		...(withKey ? { previewKey: async () => DEPLOYMENT_KEY } : {}),
	});
	const experiment = async () => {
		const made = await p.call("POST", "/v0/experiments", {
			name: "Checkout copy",
			feature_flag_key: "checkout-copy",
		});
		expect(made.status, JSON.stringify(made.body)).toBe(201);
		return made.body;
	};
	return { ...p, experiment };
}

const PAGE = "https://site.example.com/pricing?plan=team#faq";

describe("a preview link", () => {
	it("is made for a draft experiment's variant, signed with the project's key, and recorded", async () => {
		const p = setup();
		const made = await p.experiment();
		const flag = (await p.call("GET", "/v0/flags/checkout-copy")).body;
		// A draft: its flag is off, and no one is split.
		expect(flag.active).toBe(false);
		const answer = await p.call("POST", "/v0/flags/checkout-copy/preview", {
			variant: "test",
			url: PAGE,
		});
		expect(answer.status, JSON.stringify(answer.body)).toBe(201);
		const link = new URL(answer.body.url as string);
		expect(`${link.origin}${link.pathname}`).toBe("https://site.example.com/pricing");
		expect(link.searchParams.get("plan")).toBe("team");
		expect(link.hash).toBe("#faq");
		expect(link.searchParams.get("__plovent_preview")).toBe(answer.body.token);
		// An hour unless asked.
		expect(Date.parse(answer.body.expires_at as string)).toBe(p.now() + 3600_000);
		const key = await previewKeyFor(DEPLOYMENT_KEY, "test");
		expect(await readPreview(key, "test", answer.body.token as string, p.now())).toEqual({
			project: "test",
			flag: "checkout-copy",
			variant: "test",
			expiresAt: p.now() + 3600_000,
		});
		// Recorded: who, which variant, until when and where, never the token; nothing changed.
		const entry = (await p.call("GET", `/v0/activity/${answer.body.activity_id}`)).body;
		expect(entry).toMatchObject({
			scope: "FeatureFlag",
			item_key: "checkout-copy",
			activity: "previewed",
			experiment_id: made.id,
			exposure: "none",
			reversible: false,
			after: {
				preview: {
					variant: "test",
					expires_at: answer.body.expires_at,
					page: "https://site.example.com/pricing",
				},
			},
		});
		expect(JSON.stringify(entry)).not.toContain(answer.body.token as string);
		expect((await p.call("POST", `/v0/activity/${answer.body.activity_id}/revert`)).status).toBe(
			409,
		);
		// Nothing of the flag changed.
		expect((await p.call("GET", "/v0/flags/checkout-copy")).body.version).toBe(flag.version);
	});

	it("lasts as long as asked, a week at most, and opens only an https page or this machine's", async () => {
		const p = setup();
		await p.experiment();
		const path = "/v0/flags/checkout-copy/preview";
		const week = await p.call("POST", path, { variant: "control", url: PAGE, expires_in: 604_800 });
		expect(week.status).toBe(201);
		expect(Date.parse(week.body.expires_at as string)).toBe(p.now() + 604_800_000);
		const local = await p.call("POST", path, { variant: "control", url: "http://localhost:5173/" });
		expect(local.status).toBe(201);
		for (const [body, status] of [
			[{ variant: "control", url: PAGE, expires_in: 604_801 }, 400],
			[{ variant: "control", url: PAGE, expires_in: 59 }, 400],
			[{ variant: "control", url: "http://site.example.com/" }, 400],
			[{ variant: "control", url: "https://me:secret@site.example.com/" }, 400],
			[{ variant: "control", url: "site.example.com/pricing" }, 400],
			[{ variant: "control", url: "javascript:alert(1)" }, 400],
			[{ variant: "loud", url: PAGE }, 422],
			[{ url: PAGE }, 400],
			[{ variant: "control", url: PAGE, token: "x" }, 400],
		] as const) {
			const refused = await p.call("POST", path, body);
			expect([JSON.stringify(body), refused.status]).toEqual([JSON.stringify(body), status]);
		}
		// A flag with no experiment has no variant to preview, and one not there is not found.
		await p.call("POST", "/v0/flags", {
			key: "plain",
			filters: { version: 2, return_type: "boolean", default_value: false, rules: [] },
		});
		const plain = await p.call("POST", "/v0/flags/plain/preview", { variant: "true", url: PAGE });
		expect(plain.status).toBe(422);
		expect(plain.body.detail).toContain("no experiment");
		expect(
			(await p.call("POST", "/v0/flags/none/preview", { variant: "a", url: PAGE })).status,
		).toBe(404);
	});

	it("is made by whoever may read the flag, and by nothing else", async () => {
		const p = setup();
		await p.experiment();
		const reader = await p.issue(["feature_flag:read"]);
		const made = await p.call(
			"POST",
			"/v0/flags/checkout-copy/preview",
			{ variant: "test", url: PAGE },
			reader,
		);
		expect(made.status, JSON.stringify(made.body)).toBe(201);
		const entry = (await p.call("GET", `/v0/activity/${made.body.activity_id}`)).body as Json;
		expect(entry.limited).toBe(true);
		const other = await p.issue(["query:read"]);
		const refused = await p.call(
			"POST",
			"/v0/flags/checkout-copy/preview",
			{ variant: "test", url: PAGE },
			other,
		);
		expect([refused.status, refused.body.code]).toEqual([403, "missing_scope"]);
		// The token is a link's alone: no API request is taken with it.
		expect((await p.call("GET", "/v0/flags", undefined, made.body.token as string)).status).toBe(
			401,
		);
	});

	it("is not made where the deployment keeps no key, and the feed carries none", async () => {
		const p = setup(false);
		await p.experiment();
		const refused = await p.call("POST", "/v0/flags/checkout-copy/preview", {
			variant: "test",
			url: PAGE,
		});
		expect([refused.status, refused.body.code]).toEqual([404, "not_configured"]);
		const feed = await p.call("GET", `/v0/flags/local?token=${PROJECT_TOKEN}`);
		expect(feed.status).toBe(200);
		expect(feed.body.previewKey).toBeUndefined();
	});

	it("is checked with the key the local flags feed carries: the project's own, never the deployment's", async () => {
		const p = setup();
		await p.experiment();
		const feed = await p.call("GET", `/v0/flags/local?token=${PROJECT_TOKEN}`);
		expect(feed.status).toBe(200);
		const key = decodePreviewKey(feed.body.previewKey);
		expect(key).toEqual(await previewKeyFor(DEPLOYMENT_KEY, "test"));
		expect(key).not.toEqual(DEPLOYMENT_KEY);
		expect(key).not.toEqual(await previewKeyFor(DEPLOYMENT_KEY, "other"));
		const made = await p.call("POST", "/v0/flags/checkout-copy/preview", {
			variant: "test",
			url: PAGE,
		});
		expect(
			await readPreview(key as Uint8Array, "test", made.body.token as string, p.now()),
		).toMatchObject({
			flag: "checkout-copy",
			variant: "test",
		});
		// Another project's key reads it as forged.
		expect(
			await readPreview(
				await previewKeyFor(DEPLOYMENT_KEY, "other"),
				"other",
				made.body.token as string,
				p.now(),
			),
		).toBe("forged");
	});
});
