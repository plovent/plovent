// The brand pack (API.md §5.53, the internal plan's B4) through the
// API: uploaded, checked strictly, kept by its content hash and read back,
// the same pack again changing nothing, an older one made current again, and
// the scopes that keep the agent from loosening what its variants are held to.

import { createHash } from "node:crypto";
import { PRESETS } from "@plovent/api";
import { MemoryFlagStore } from "@plovent/flags";
import { describe, expect, it } from "vitest";
import { nodeSql } from "../../destinations/src/sql.fixture.ts";
import { ACME_PACK } from "../../schema/src/brand/brand.fixture.ts";
import { lintWithBrand } from "./brand.ts";
import { type Json, libraryProject } from "./library.fixture.ts";

/** Canonical JSON, written again here: keys sorted, undefined left out. */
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

describe("the brand pack", () => {
	it("is none until uploaded, then kept by its hash and read back with its enums and warnings", async () => {
		const p = libraryProject(nodeSql());
		const before = await p.call("GET", "/v0/brand");
		expect(before.status).toBe(404);
		expect(before.body.detail).toMatch(/plovent brand push/u);

		const put = await p.call("PUT", "/v0/brand", ACME_PACK);
		expect(put.status).toBe(200);
		const hash = sha256(ACME_PACK);
		expect(put.body).toMatchObject({
			hash,
			current: true,
			changed: true,
			uploaded_by: "admin",
			uploaded_at: "2026-10-02T12:00:00.000Z",
			bytes: canonical(ACME_PACK).length,
			pack: ACME_PACK,
			enums: {
				color: ["color.accent", "color.brand", "color.ink"],
				dimension: ["radius.lg", "spacing.$root"],
				fontFamily: ["font.sans"],
			},
			warnings: [{ path: "/voice/samples/cta", message: expect.stringMatching(/3 samples/u) }],
		});

		const read = await p.call("GET", "/v0/brand");
		expect(read.status).toBe(200);
		expect(read.body).toEqual({ ...put.body, changed: undefined, versions: put.body.versions });
		expect(read.body.versions).toEqual([
			{
				hash,
				bytes: put.body.bytes,
				uploaded_at: "2026-10-02T12:00:00.000Z",
				uploaded_by: "admin",
			},
		]);
	});

	it("changes nothing for the same pack sent again, in any key order, and makes an older one current again", async () => {
		const p = libraryProject(nodeSql());
		const first = await p.call("PUT", "/v0/brand", ACME_PACK);
		p.later(60_000);
		const reordered = Object.fromEntries(Object.entries(structuredClone(ACME_PACK)).reverse());
		const again = await p.call("PUT", "/v0/brand", reordered);
		expect(again.body).toMatchObject({
			hash: first.body.hash,
			changed: false,
			uploaded_at: first.body.uploaded_at,
		});

		p.later(60_000);
		const next = structuredClone(ACME_PACK);
		next.voice?.banned?.push("game-changing");
		const second = await p.call("PUT", "/v0/brand", next);
		expect(second.body).toMatchObject({ changed: true, current: true });
		expect(second.body.hash).not.toBe(first.body.hash);
		expect((second.body.versions as Json[]).map((one) => one.hash)).toEqual([
			second.body.hash,
			first.body.hash,
		]);

		const old = await p.call("GET", `/v0/brand?hash=${first.body.hash as string}`);
		expect(old.body).toMatchObject({ hash: first.body.hash, current: false, pack: ACME_PACK });
		expect((await p.call("GET", "/v0/brand")).body.hash).toBe(second.body.hash);

		p.later(60_000);
		const back = await p.call("PUT", "/v0/brand", ACME_PACK);
		expect(back.body).toMatchObject({ hash: first.body.hash, changed: true, current: true });
		expect((back.body.versions as Json[]).map((one) => one.hash)).toEqual([
			first.body.hash,
			second.body.hash,
		]);
	});

	it("refuses a pack with every problem at its pointer, and keeps nothing", async () => {
		const p = libraryProject(nodeSql());
		const bad = {
			...structuredClone(ACME_PACK),
			format: 2,
			colours: {},
			tokens: { color: { $type: "color", brand: { $value: "#ff5e1f" } } },
		};
		const refused = await p.call("PUT", "/v0/brand", bad);
		expect(refused.status).toBe(400);
		expect(refused.body).toMatchObject({
			type: "validation_error",
			code: "invalid_brand",
			attr: "/colours",
		});
		expect((refused.body.extra as { problems: Json[] }).problems.map((one) => one.path)).toEqual([
			"/colours",
			"/format",
			"/tokens/color/brand/$value",
		]);
		expect(refused.body.detail).toMatch(
			/^The brand pack is refused: \/colours `colours` is not part of a brand pack; /u,
		);
		expect((await p.call("GET", "/v0/brand")).status).toBe(404);
		expect((await p.call("PUT", "/v0/brand", [])).body.code).toBe("invalid_brand");
		const huge = { ...structuredClone(ACME_PACK), $extensions: { pad: "x".repeat(300_000) } };
		expect((await p.call("PUT", "/v0/brand", huge)).body.detail).toMatch(/past 262144/u);
		const tooBig = { ...structuredClone(ACME_PACK), $extensions: { pad: "x".repeat(1_100_000) } };
		expect((await p.call("PUT", "/v0/brand", tooBig)).status).toBe(413);
	});

	it("refuses a hash that is none, and says when no such pack is kept", async () => {
		const p = libraryProject(nodeSql());
		await p.call("PUT", "/v0/brand", ACME_PACK);
		const bad = await p.call("GET", "/v0/brand?hash=nope");
		expect(bad).toMatchObject({ status: 400, body: { attr: "hash", code: "invalid_value" } });
		const missing = await p.call("GET", `/v0/brand?hash=${"0".repeat(64)}`);
		expect(missing.status).toBe(404);
		expect(missing.body.detail).toMatch(/the last 20 are/u);
	});

	it("is read with project:read, the agent's and the approver's, and written only with project:write, which the agent lacks", async () => {
		const p = libraryProject(nodeSql());
		await p.call("PUT", "/v0/brand", ACME_PACK);
		const agent = await p.issue([...PRESETS.agent]);
		const approver = await p.issue([...PRESETS.approver]);
		const writer = await p.issue(["project:write"], true);
		expect((await p.call("GET", "/v0/brand", undefined, agent)).status).toBe(200);
		expect((await p.call("GET", "/v0/brand", undefined, approver)).status).toBe(200);
		const loosened = { ...structuredClone(ACME_PACK), voice: { ...ACME_PACK.voice, banned: [] } };
		const refused = await p.call("PUT", "/v0/brand", loosened, agent);
		expect(refused).toMatchObject({
			status: 403,
			body: { code: "missing_scope", extra: { scope: "project:write" } },
		});
		expect((await p.call("PUT", "/v0/brand", loosened, approver)).status).toBe(403);
		const kept = await p.call("PUT", "/v0/brand", loosened, writer);
		expect(kept.status).toBe(200);
		expect(kept.body.uploaded_by).not.toBe("admin");
		const none = await p.issue(["query:read"]);
		expect((await p.call("GET", "/v0/brand", undefined, none)).status).toBe(403);
	});

	it("says a store that keeps no pack is not configured", async () => {
		const store = new MemoryFlagStore();
		Object.assign(store, { brandPack: undefined });
		const p = libraryProject(nodeSql(), { flags: store });
		expect((await p.call("GET", "/v0/brand")).body.code).toBe("not_configured");
	});
});

describe("lintWithBrand", () => {
	it("lints a variant's props against the current pack and names its hash, or none", async () => {
		const p = libraryProject(nodeSql());
		const schema = {
			type: "object",
			properties: { headline: { type: "string", maxLength: 20 }, bg: { type: "string" } },
		};
		const none = await lintWithBrand({
			props: { headline: "Hi", bg: "#ff0000" },
			schema,
			hosts: [],
			store: p.flags,
		});
		expect(none.brand).toBeNull();
		expect(none.findings.find((f) => f.id === "colour_token")?.severity).toBe("warn");
		await p.call("PUT", "/v0/brand", ACME_PACK);
		const linted = await lintWithBrand({
			props: { headline: "A revolutionary dashboard", bg: "#ff0000" },
			schema,
			hosts: ["acme.com"],
			store: p.flags,
		});
		expect(linted.brand).toBe(sha256(ACME_PACK));
		expect(
			linted.findings.filter((f) => f.severity === "fail").map((f) => `${f.id} ${f.path}`),
		).toEqual(["text_length /headline", "colour_token /bg", "banned_phrase /headline"]);
	});
});
