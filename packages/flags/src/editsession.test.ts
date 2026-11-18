import { createHmac } from "node:crypto";
import { describe, expect, it } from "vitest";
import {
	EDIT_SESSION_MAX_SECONDS,
	type EditGrant,
	editorOriginOk,
	isEditToken,
	mintEditSession,
	mintPreview,
	previewKeyFor,
	readEditSession,
	readPreview,
} from "./preview.ts";

const DEPLOYMENT = new Uint8Array(32).map((_, i) => 255 - i);
const NOW = Date.parse("2026-11-18T12:00:00Z");
const MINUTE = 60_000;

const b64url = (bytes: Uint8Array | Buffer) =>
	Buffer.from(bytes)
		.toString("base64")
		.replaceAll("+", "-")
		.replaceAll("/", "_")
		.replace(/=+$/u, "");

const grant = (over: Partial<EditGrant> = {}): EditGrant => ({
	project: "shop",
	person: "oauth:u_1",
	origin: "https://plovent.example.com",
	flag: "slot-hero",
	variant: "variant_1",
	expiresAt: NOW + 15 * MINUTE,
	...over,
});

/** A token signed as the key would, over any payload: what a forger with the key could make. */
function signed(key: Uint8Array, payload: unknown, prefix = "pe1."): string {
	const body = `${prefix}${b64url(Buffer.from(JSON.stringify(payload)))}`;
	return `${body}.${b64url(createHmac("sha256", key).update(body).digest())}`;
}

describe("an editor's session token", () => {
	it("reads back what it was minted with, signed under the project's preview key", async () => {
		const key = await previewKeyFor(DEPLOYMENT, "shop");
		const token = await mintEditSession(key, grant());
		expect(token.startsWith("pe1.")).toBe(true);
		expect(isEditToken(token)).toBe(true);
		expect(await readEditSession(key, "shop", token, NOW)).toEqual({
			...grant(),
			expiresAt: Math.floor(grant().expiresAt / 1000) * 1000,
		});
		// The page as decided: no flag and no variant.
		const plain = await mintEditSession(key, grant({ flag: null, variant: null }));
		expect(await readEditSession(key, "shop", plain, NOW)).toMatchObject({
			flag: null,
			variant: null,
		});
	});

	it("is bound to its project, its key, its person and its lapse", async () => {
		const key = await previewKeyFor(DEPLOYMENT, "shop");
		const other = await previewKeyFor(DEPLOYMENT, "blog");
		const token = await mintEditSession(key, grant());
		expect(await readEditSession(other, "shop", token, NOW)).toBe("forged");
		expect(await readEditSession(key, "blog", token, NOW)).toBe("forged");
		expect(await readEditSession(key, "shop", token, NOW + 15 * MINUTE)).toBe("expired");
		expect(await readEditSession(key, "shop", token, NOW + 15 * MINUTE - 1000)).not.toBe("expired");
		// One signature byte changed.
		const flipped = `${token.slice(0, -2)}${token.endsWith("AA") ? "AB" : "AA"}`;
		expect(await readEditSession(key, "shop", flipped, NOW)).toBe("forged");
		// Signed with the key, but naming no person, or not a signed-in one: never anonymous.
		const x = Math.floor((NOW + MINUTE) / 1000);
		const base = { p: "shop", o: "https://a.example", f: null, v: null, x };
		expect(await readEditSession(key, "shop", signed(key, base), NOW)).toBe("malformed");
		expect(await readEditSession(key, "shop", signed(key, { ...base, u: "tok_1" }), NOW)).toBe(
			"malformed",
		);
		expect(
			await readEditSession(key, "shop", signed(key, { ...base, u: "oauth:u" }), NOW),
		).toMatchObject({ person: "oauth:u" });
		// A lapse further off than an hour was never minted.
		const far = {
			...base,
			u: "oauth:u",
			x: Math.floor(NOW / 1000) + EDIT_SESSION_MAX_SECONDS + 120,
		};
		expect(await readEditSession(key, "shop", signed(key, far), NOW)).toBe("forged");
	});

	it("names only an origin an editor may be, and a flag with its variant or neither", async () => {
		const key = await previewKeyFor(DEPLOYMENT, "shop");
		expect(editorOriginOk("https://plovent.example.com")).toBe(true);
		expect(editorOriginOk("http://localhost:5173")).toBe(true);
		expect(editorOriginOk("http://evil.example")).toBe(false);
		expect(editorOriginOk("https://a.example/path")).toBe(false);
		expect(editorOriginOk("https://a.example https://b.example")).toBe(false);
		expect(editorOriginOk("*")).toBe(false);
		await expect(mintEditSession(key, grant({ origin: "*" }))).rejects.toThrow();
		await expect(mintEditSession(key, grant({ variant: null }))).rejects.toThrow();
		const x = Math.floor((NOW + MINUTE) / 1000);
		const base = { p: "shop", u: "oauth:u", f: null, v: null, x };
		for (const o of ["*", "https://a.example 'unsafe-inline'", "javascript:alert(1)"]) {
			expect(await readEditSession(key, "shop", signed(key, { ...base, o }), NOW)).toBe(
				"malformed",
			);
		}
		expect(
			await readEditSession(
				key,
				"shop",
				signed(key, { ...base, o: "https://a.example", f: "x", v: null }),
				NOW,
			),
		).toBe("malformed");
	});

	it("is never read as a preview link, nor a preview link as one", async () => {
		const key = await previewKeyFor(DEPLOYMENT, "shop");
		const edit = await mintEditSession(key, grant());
		const preview = await mintPreview(key, {
			project: "shop",
			flag: "slot-hero",
			variant: "variant_1",
			expiresAt: NOW + MINUTE,
		});
		expect(await readPreview(key, "shop", edit, NOW)).toBe("malformed");
		expect(await readEditSession(key, "shop", preview, NOW)).toBe("malformed");
		// The prefix is inside what is signed: the same payload under the other prefix fails.
		const swapped = `pv1.${edit.slice(4)}`;
		expect(await readPreview(key, "shop", swapped, NOW)).toBe("forged");
	});
});
