/**
 * Campaign links (API.md §5.71) through the API, over a project's real
 * `LibraryDO` on `node:sqlite`: what a link holds and refuses, that a key
 * is one link's and never changes, that an archived link is kept, the
 * activity record's entries, and the two rules a limited credential's link
 * is held to (§5.45): its destination one of the project's own hosts or one
 * a person listed (`links.agent_hosts`), and a change only to a link limited
 * credentials made. And the `links` settings: read strictly, set only with
 * full access, a changed `site_path` remembered among the former ones.
 */

import { describe, expect, it } from "vitest";
import { nodeSql } from "../../destinations/src/sql.fixture.ts";
import { type Json, libraryProject } from "./library.fixture.ts";
import { KEY_ALPHABET, KEY_LENGTH, linkId, randomKey } from "./links.ts";
import { agentHostOf, hostAllowed, linksSettingsChanged, sitePathOf } from "./linksettings.ts";

function project(more: Parameters<typeof libraryProject>[1] = {}) {
	const p = libraryProject(nodeSql(), {
		approvalPage: (id, project) => `https://auth.example/approve?request=${id}&project=${project}`,
		...more,
	});
	return {
		...p,
		agent: () => p.issue(["link:read", "link:write"]),
		person: () => p.issue(["link:read", "link:write", "project:write"], true),
		make: async (body: Json, token?: string): Promise<Json> => {
			const made = await p.call("POST", "/v0/links", body, ...(token ? [token] : []));
			expect(made.status, JSON.stringify(made.body)).toBe(201);
			return made.body;
		},
		settings: async (links: Json) => {
			const set = await p.call("PATCH", "/v0/project/settings", { links });
			expect(set.status, JSON.stringify(set.body)).toBe(200);
			return set.body.links as Json;
		},
	};
}

describe("a link made (§5.71)", () => {
	it("keeps what it is sent, and answers the address it redirects on", async () => {
		const p = project();
		const link = await p.make({
			key: "spring-sale",
			url: "https://www.example.com/pricing?plan=pro#top",
			utm_source: " newsletter ",
			utm_medium: "email",
			utm_campaign: "spring",
			utm_term: "",
			note: "April's issue",
		});
		expect(link).toMatchObject({
			key: "spring-sale",
			url: "https://www.example.com/pricing?plan=pro#top",
			utm_source: "newsletter",
			utm_medium: "email",
			utm_campaign: "spring",
			utm_term: null,
			utm_content: null,
			note: "April's issue",
			archived: false,
			agent_made: false,
			short_urls: ["https://example.com/l/spring-sale"],
			created_by: link.updated_by,
		});
		expect(link.id).toMatch(
			/^[0-9a-f]{8}-[0-9a-f]{4}-7[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/,
		);
		expect(link.created_at).toBe("2026-10-02T12:00:00Z");
		const read = await p.call("GET", `/v0/links/${link.id}`);
		expect(read.status).toBe(200);
		expect(read.body).toEqual(link);
	});

	it("is given a key where none is sent: seven characters that do not read alike", async () => {
		const p = project();
		const link = await p.make({ url: "https://www.example.com/" });
		expect(link.key).toMatch(new RegExp(`^[${KEY_ALPHABET}]{${KEY_LENGTH}}$`));
		expect(KEY_ALPHABET).not.toMatch(/[01ilo]/);
		const keys = new Set(Array.from({ length: 200 }, randomKey));
		expect(keys.size).toBe(200);
	});

	it("answers its address under PUBLIC_URL where the deployment has one", async () => {
		const p = project({ env: { PUBLIC_URL: "https://stats.example.org/" } });
		const link = await p.make({ key: "a", url: "https://www.example.com/" });
		expect(link.short_urls).toEqual(["https://stats.example.org/l/a"]);
	});

	it("refuses a key another link has, and never makes one twice", async () => {
		const p = project();
		await p.make({ key: "launch", url: "https://www.example.com/a" });
		const again = await p.call("POST", "/v0/links", {
			key: "launch",
			url: "https://www.example.com/b",
		});
		expect(again.status).toBe(409);
		expect(again.body).toMatchObject({ code: "key_taken", attr: "key" });
		expect((await p.call("GET", "/v0/links")).body.links).toHaveLength(1);
	});

	it.each([
		[{ url: "https://www.example.com/", key: "Spring" }, "key"],
		[{ url: "https://www.example.com/", key: "-spring" }, "key"],
		[{ url: "https://www.example.com/", key: "a/b" }, "key"],
		[{ url: "https://www.example.com/", key: "a".repeat(65) }, "key"],
		[{ url: "http://www.example.com/" }, "url"],
		[{ url: "www.example.com/pricing" }, "url"],
		[{ url: "javascript:alert(1)" }, "url"],
		[{ url: "https://user:pass@www.example.com/" }, "url"],
		[{ url: "https://www.example.com/?plv_l=other" }, "url"],
		[{ url: `https://www.example.com/${"a".repeat(2048)}` }, "url"],
		[{ url: "https://www.example.com/", utm_source: "a".repeat(201) }, "utm_source"],
		[{ url: "https://www.example.com/", utm_campaign: "spring\nsale" }, "utm_campaign"],
		[{ url: "https://www.example.com/", note: "a".repeat(501) }, "note"],
		[{ url: "https://www.example.com/", utm_medium: 5 }, "utm_medium"],
		[{ url: "https://www.example.com/", archived: true }, "archived"],
		[{ url: "https://www.example.com/", id: "mine" }, "id"],
		[{ key: "no-destination" }, "url"],
	] as Array<[Json, string]>)("refuses %j at its field", async (body, attr) => {
		const p = project();
		const made = await p.call("POST", "/v0/links", body);
		expect(made.status, JSON.stringify(made.body)).toBe(400);
		expect(made.body.attr).toBe(attr);
		expect((await p.call("GET", "/v0/links")).body.links).toEqual([]);
	});
});

describe("a link changed (§5.71)", () => {
	it("changes the fields sent and only those, and never its key", async () => {
		const p = project();
		const link = await p.make({
			key: "launch",
			url: "https://www.example.com/a",
			utm_source: "x",
			note: "first",
		});
		p.later(60_000);
		const changed = await p.call("PATCH", `/v0/links/${link.id}`, {
			url: "https://www.example.com/b",
			utm_source: null,
		});
		expect(changed.status, JSON.stringify(changed.body)).toBe(200);
		expect(changed.body).toMatchObject({
			key: "launch",
			url: "https://www.example.com/b",
			utm_source: null,
			note: "first",
			created_at: "2026-10-02T12:00:00Z",
			updated_at: "2026-10-02T12:01:00Z",
		});
		const rekeyed = await p.call("PATCH", `/v0/links/${link.id}`, { key: "relaunch" });
		expect(rekeyed.status).toBe(400);
		expect(rekeyed.body).toMatchObject({ code: "read_only", attr: "key" });
		expect((await p.call("GET", `/v0/links/${link.id}`)).body.key).toBe("launch");
	});

	it("is 404 for a link that is not there, and has no delete", async () => {
		const p = project();
		const none = linkId(p.now());
		expect((await p.call("GET", `/v0/links/${none}`)).status).toBe(404);
		expect((await p.call("PATCH", `/v0/links/${none}`, { note: "x" })).status).toBe(404);
		expect((await p.call("GET", "/v0/links/not-an-id")).status).toBe(404);
		const link = await p.make({ url: "https://www.example.com/" });
		expect((await p.call("DELETE", `/v0/links/${link.id}`)).status).toBe(405);
	});

	it("keeps an archived link, out of the list unless asked for", async () => {
		const p = project();
		const kept = await p.make({ key: "kept", url: "https://www.example.com/kept" });
		p.later();
		const old = await p.make({ key: "old", url: "https://www.example.com/old" });
		const archived = await p.call("PATCH", `/v0/links/${old.id}`, { archived: true });
		expect(archived.body.archived).toBe(true);
		const keys = async (query = "") =>
			((await p.call("GET", `/v0/links${query}`)).body.links as Json[]).map((l) => l.key);
		expect(await keys()).toEqual(["kept"]);
		expect(await keys("?archived=true")).toEqual(["old", "kept"]);
		// Still there by its id and by its key, which is what the redirect reads.
		expect((await p.call("GET", `/v0/links/${old.id}`)).status).toBe(200);
		expect((await p.library.linkByKey("old"))?.id).toBe(old.id);
		const back = await p.call("PATCH", `/v0/links/${old.id}`, { archived: false });
		expect(back.body.archived).toBe(false);
		expect(await keys()).toEqual(["old", "kept"]);
		expect(kept.archived).toBe(false);
	});
});

describe("the list (§5.71)", () => {
	it("pages newest first by cursor, and searches the key, the destination and the note", async () => {
		const p = project();
		for (const [key, url, note] of [
			["one", "https://www.example.com/pricing", null],
			["two", "https://www.example.com/docs", "The 50%_off banner"],
			["three", "https://shop.example.com/", null],
		] as const) {
			await p.make({ key, url, note });
			p.later();
		}
		const first = await p.call("GET", "/v0/links?limit=2");
		expect((first.body.links as Json[]).map((l) => l.key)).toEqual(["three", "two"]);
		const next = await p.call("GET", `/v0/links?limit=2&cursor=${first.body.next_cursor}`);
		expect((next.body.links as Json[]).map((l) => l.key)).toEqual(["one"]);
		expect(next.body.next_cursor).toBeNull();
		const found = async (search: string) =>
			(
				(await p.call("GET", `/v0/links?search=${encodeURIComponent(search)}`)).body.links as Json[]
			).map((l) => l.key);
		expect(await found("THREE")).toEqual(["three"]);
		expect(await found("docs")).toEqual(["two"]);
		expect(await found("50%_off")).toEqual(["two"]);
		// `%` and `_` are themselves, not wildcards.
		expect(await found("5_%")).toEqual([]);
		expect(await found("example.com")).toEqual(["three", "two", "one"]);
		const bad = await p.call("GET", "/v0/links?cursor=nonsense");
		expect(bad.status).toBe(400);
		expect((await p.call("GET", "/v0/links?archived=yes")).status).toBe(400);
		expect((await p.call("GET", "/v0/links?sort=key")).status).toBe(400);
	});
});

describe("the privacy notice (§5.46)", () => {
	it("says a followed link is counted, and names `plv_l`, once the project keeps a link, archived or not", async () => {
		const p = project();
		const notice = async () => (await p.call("GET", "/v0/privacy/notice")).body;
		const none = await notice();
		expect((none.facts as Json).link_parameter).toBeNull();
		expect(JSON.stringify(none.sections)).not.toContain("plv_l");
		const link = await p.make({ key: "launch", url: "https://www.example.com/a" });
		await p.call("PATCH", `/v0/links/${link.id}`, { archived: true });
		const kept = await notice();
		expect((kept.facts as Json).link_parameter).toMatchObject({ name: "plv_l" });
		expect((kept.facts as Json).collected).toContain("link_clicks");
		expect(JSON.stringify(kept.sections)).toContain(
			"when you follow one of the site's own short links, that it was followed is counted",
		);
	});
});

describe("the activity record (§5.45)", () => {
	it("holds a link made and each change that changed it", async () => {
		const p = project();
		const link = await p.make({ key: "launch", url: "https://www.example.com/a" });
		await p.call("PATCH", `/v0/links/${link.id}`, { url: "https://www.example.com/b" });
		// A change that changes nothing leaves no entry.
		await p.call("PATCH", `/v0/links/${link.id}`, { url: "https://www.example.com/b" });
		const record = await p.call("GET", "/v0/activity?scope=Link");
		expect(record.status, JSON.stringify(record.body)).toBe(200);
		const entries = Object.values(record.body).find(Array.isArray) as Json[];
		expect(entries.map((entry) => entry.activity)).toEqual(["updated", "created"]);
		expect(entries[0]).toMatchObject({
			scope: "Link",
			item_id: link.id,
			item_key: "launch",
			reversible: false,
		});
		const whole = await p.call("GET", `/v0/activity/${entries[0]?.id}`);
		expect(JSON.stringify(whole.body)).toContain("https://www.example.com/a");
		expect(JSON.stringify(whole.body)).toContain("https://www.example.com/b");
		// Never put back by a revert: a link is changed back by changing it.
		const back = await p.call("POST", `/v0/activity/${entries[0]?.id}/revert`, {});
		expect(back.status, JSON.stringify(back.body)).toBe(409);
		expect(String(back.body.detail)).toContain("PATCH /v0/links/{id}");
		expect((await p.call("GET", `/v0/links/${link.id}`)).body.url).toBe(
			"https://www.example.com/b",
		);
		expect((await p.call("GET", "/v0")).body.features).toMatchObject({ links: true });
	});
});

describe("a limited credential's link (§5.45)", () => {
	const OWN = { site_hosts: ["www.example.com"] };

	it("is made at once to one of the project's own hosts, and marked as an agent's", async () => {
		const p = project();
		await p.call("PATCH", "/v0/project/settings", OWN);
		const agent = await p.agent();
		const link = await p.make({ url: "https://www.example.com/pricing" }, agent);
		expect(link.agent_made).toBe(true);
		// Theirs to change, by any limited credential.
		const changed = await p.call(
			"PATCH",
			`/v0/links/${link.id}`,
			{ note: "for the spring campaign" },
			await p.agent(),
		);
		expect(changed.status, JSON.stringify(changed.body)).toBe(200);
	});

	it("waits for a person where its host is neither the project's nor listed, and is made once approved", async () => {
		const p = project();
		await p.call("PATCH", "/v0/project/settings", OWN);
		const agent = await p.agent();
		const asked = await p.call(
			"POST",
			"/v0/links",
			{ key: "app", url: "https://apps.apple.com/app/id1" },
			agent,
		);
		expect(asked.status, JSON.stringify(asked.body)).toBe(202);
		expect(asked.body).toMatchObject({
			approval_required: true,
			request: { scope: "Link", item_key: "app", operation: "createLink" },
			refused: { code: "agent_link_host" },
		});
		expect((await p.call("GET", "/v0/links")).body.links).toEqual([]);
		const approved = await p.call("POST", "/v0/approvals/1/approve", {}, await p.person());
		expect(approved.status, JSON.stringify(approved.body)).toBe(200);
		const links = (await p.call("GET", "/v0/links")).body.links as Json[];
		expect(links.map((l) => [l.key, l.url])).toEqual([["app", "https://apps.apple.com/app/id1"]]);
	});

	it("is refused, naming the host and the setting, where the project has approvals off", async () => {
		const p = project();
		await p.call("PATCH", "/v0/project/settings", { ...OWN, agent_writes: { approvals: false } });
		const refused = await p.call(
			"POST",
			"/v0/links",
			{ url: "https://evil.example.net/" },
			await p.agent(),
		);
		expect(refused.status, JSON.stringify(refused.body)).toBe(403);
		expect(refused.body).toMatchObject({
			code: "agent_link_host",
			extra: { host: "evil.example.net", setting: "links.agent_hosts" },
		});
		expect(String(refused.body.detail)).toContain("links.agent_hosts");
	});

	it("is made at once to a host a person listed: by name, or under a `*.` entry and never its bare name", async () => {
		const p = project();
		await p.call("PATCH", "/v0/project/settings", OWN);
		expect(await p.settings({ agent_hosts: ["Apps.Apple.com", "*.partner.com"] })).toMatchObject({
			agent_hosts: ["apps.apple.com", "*.partner.com"],
		});
		const agent = await p.agent();
		await p.make({ url: "https://apps.apple.com/app/id1" }, agent);
		await p.make({ url: "https://shop.partner.com/" }, agent);
		await p.make({ url: "https://a.b.partner.com/x" }, agent);
		for (const url of ["https://partner.com/", "https://notpartner.com/", "https://apple.com/"]) {
			const asked = await p.call("POST", "/v0/links", { url }, agent);
			expect(asked.status, url).toBe(202);
		}
	});

	it("changes a link limited credentials made only to a host it may link to", async () => {
		const p = project();
		await p.call("PATCH", "/v0/project/settings", OWN);
		const agent = await p.agent();
		const link = await p.make({ url: "https://www.example.com/a" }, agent);
		const moved = await p.call(
			"PATCH",
			`/v0/links/${link.id}`,
			{ url: "https://evil.example.net/" },
			agent,
		);
		expect(moved.status, JSON.stringify(moved.body)).toBe(202);
		expect(moved.body).toMatchObject({
			request: { scope: "Link", item_id: link.id, item_key: link.key, operation: "updateLink" },
			refused: { code: "agent_link_host" },
		});
		expect((await p.call("GET", `/v0/links/${link.id}`)).body.url).toBe(
			"https://www.example.com/a",
		);
	});

	it("waits for a person to change a link a person made, even to archive it", async () => {
		const p = project();
		await p.call("PATCH", "/v0/project/settings", OWN);
		const link = await p.make({ key: "launch", url: "https://www.example.com/a" });
		expect(link.agent_made).toBe(false);
		const agent = await p.agent();
		const asked = await p.call("PATCH", `/v0/links/${link.id}`, { archived: true }, agent);
		expect(asked.status, JSON.stringify(asked.body)).toBe(202);
		expect(asked.body).toMatchObject({
			request: { scope: "Link", item_key: "launch" },
			refused: { code: "agent_not_yours" },
		});
		expect((await p.call("GET", `/v0/links/${link.id}`)).body.archived).toBe(false);
		const approved = await p.call("POST", "/v0/approvals/1/approve", {}, await p.person());
		expect(approved.status, JSON.stringify(approved.body)).toBe(200);
		expect((await p.call("GET", `/v0/links/${link.id}`)).body.archived).toBe(true);
		// One that is not there is the write's to answer, never a request that says it is.
		const none = await p.call("PATCH", `/v0/links/${linkId(p.now())}`, { note: "x" }, agent);
		expect(none.status).toBe(404);
	});

	it("may not change the links settings: a host it listed would be one it links to", async () => {
		const p = project();
		const agent = await p.issue(["link:write", "project:write", "project:read"]);
		const refused = await p.call(
			"PATCH",
			"/v0/project/settings",
			{ links: { agent_hosts: ["evil.example.net"] } },
			agent,
		);
		expect(refused.status, JSON.stringify(refused.body)).toBe(403);
		expect(refused.body).toMatchObject({ code: "agent_no_limits", attr: "links" });
		expect((await p.call("GET", "/v0/project/settings")).body.links).toEqual({
			site_path: null,
			former_site_paths: [],
			agent_hosts: [],
		});
	});

	it("needs `link:write` to write and `link:read` to read", async () => {
		const p = project();
		const reader = await p.issue(["link:read"]);
		expect((await p.call("GET", "/v0/links", undefined, reader)).status).toBe(200);
		const refused = await p.call("POST", "/v0/links", { url: "https://www.example.com/" }, reader);
		expect(refused.status).toBe(403);
		const other = await p.issue(["annotation:read"]);
		expect((await p.call("GET", "/v0/links", undefined, other)).status).toBe(403);
	});
});

describe("the links settings (§5.16)", () => {
	it("lists the site's own addresses first where the project says its site serves links", async () => {
		const p = project();
		await p.call("PATCH", "/v0/project/settings", {
			site_hosts: ["www.example.com", "example.com"],
		});
		const link = await p.make({ key: "launch", url: "https://www.example.com/a" });
		expect(link.short_urls).toEqual(["https://example.com/l/launch"]);
		expect(await p.settings({ site_path: "/go/" })).toMatchObject({ site_path: "/go" });
		expect((await p.call("GET", `/v0/links/${link.id}`)).body.short_urls).toEqual([
			"https://www.example.com/go/launch",
			"https://example.com/go/launch",
			"https://example.com/l/launch",
		]);
	});

	it("remembers the path the site served links under when it changes, once, and never the current one", async () => {
		const p = project();
		expect(await p.settings({ site_path: "/go" })).toEqual({
			site_path: "/go",
			former_site_paths: [],
			agent_hosts: [],
		});
		expect(await p.settings({ site_path: "/r" })).toMatchObject({
			site_path: "/r",
			former_site_paths: ["/go"],
		});
		// Back again: `/go` is current, so it leaves the former ones, and `/r` joins them.
		expect(await p.settings({ site_path: "/go" })).toMatchObject({
			site_path: "/go",
			former_site_paths: ["/r"],
		});
		expect(await p.settings({ site_path: "/r" })).toMatchObject({ former_site_paths: ["/go"] });
		expect(await p.settings({ site_path: "/l" })).toMatchObject({
			former_site_paths: ["/go", "/r"],
		});
		// Turned off, nothing is added; a person's own list replaces it.
		expect(await p.settings({ site_path: null })).toMatchObject({
			site_path: null,
			former_site_paths: ["/go", "/r"],
		});
		expect(await p.settings({ former_site_paths: ["/old"] })).toMatchObject({
			former_site_paths: ["/old"],
		});
		// The other settings are kept by a change to one.
		expect(await p.settings({ agent_hosts: ["apps.apple.com"] })).toEqual({
			site_path: null,
			former_site_paths: ["/old"],
			agent_hosts: ["apps.apple.com"],
		});
	});

	it.each([
		[{ site_path: "go" }, "links.site_path"],
		[{ site_path: "/" }, "links.site_path"],
		[{ site_path: "/go?x=1" }, "links.site_path"],
		[{ site_path: "/_p/go" }, "links.site_path"],
		[{ former_site_paths: ["/go", "/a b"] }, "links.former_site_paths[1]"],
		[{ agent_hosts: ["*"] }, "links.agent_hosts[0]"],
		[{ agent_hosts: ["apps.apple.com", "https://x.com"] }, "links.agent_hosts[1]"],
		[{ agent_hosts: ["x.com:443"] }, "links.agent_hosts[0]"],
		[{ agent_hosts: ["x.com/path"] }, "links.agent_hosts[0]"],
		[{ agent_hosts: ["localhost"] }, "links.agent_hosts[0]"],
		[{ agent_hosts: ["10.0.0.1"] }, "links.agent_hosts[0]"],
		[{ agent_hosts: ["*.*.com"] }, "links.agent_hosts[0]"],
		[
			{ agent_hosts: Array.from({ length: 51 }, (_, i) => `h${i}.example.com`) },
			"links.agent_hosts",
		],
		[{ hosts: [] }, "links.hosts"],
	] as Array<[Json, string]>)("refuses %j at its field", async (links, attr) => {
		const p = project();
		const set = await p.call("PATCH", "/v0/project/settings", { links });
		expect(set.status, JSON.stringify(set.body)).toBe(400);
		expect(set.body.attr).toBe(attr);
	});
});

describe("the links settings' rules", () => {
	it("reads a host entry as a name or a `*.` name, lower case", () => {
		expect(agentHostOf(" Apps.Apple.COM ")).toBe("apps.apple.com");
		expect(agentHostOf("*.Partner.com")).toBe("*.partner.com");
		for (const bad of ["", "*", "*.", "*.com", "com", "a..b", "-a.com", "a.com.", "a_b.com"]) {
			expect(agentHostOf(bad), bad).toBeNull();
		}
	});

	it("matches a host by name, or under a `*.` entry", () => {
		const allowed = ["apps.apple.com", "*.partner.com"];
		expect(hostAllowed("APPS.apple.com", allowed)).toBe(true);
		expect(hostAllowed("x.partner.com", allowed)).toBe(true);
		expect(hostAllowed("partner.com", allowed)).toBe(false);
		expect(hostAllowed("evilpartner.com", allowed)).toBe(false);
		expect(hostAllowed("apps.apple.com.evil.net", allowed)).toBe(false);
		expect(hostAllowed("apple.com", allowed)).toBe(false);
	});

	it("reads a site path without the slash after it", () => {
		expect(sitePathOf("/go")).toBe("/go");
		expect(sitePathOf("/links/go/")).toBe("/links/go");
		for (const bad of ["", "/", "go", "/go#x", "/go?x", "/_p", "/_p/x", "//go", "/go//x"]) {
			expect(sitePathOf(bad), bad).toBeNull();
		}
	});

	it("keeps what a change does not say", () => {
		const kept = { site_path: "/go", former_site_paths: ["/x"], agent_hosts: ["a.example.com"] };
		expect(linksSettingsChanged(kept, {})).toEqual(kept);
		expect(linksSettingsChanged(kept, { site_path: "/x" })).toEqual({
			site_path: "/x",
			former_site_paths: ["/go"],
			agent_hosts: ["a.example.com"],
		});
	});
});
