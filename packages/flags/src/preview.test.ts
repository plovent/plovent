import { createHmac, hkdfSync } from "node:crypto";
import { describe, expect, it } from "vitest";
import {
	decodePreviewKey,
	encodePreviewKey,
	mintPreview,
	PREVIEW_MAX_SECONDS,
	previewKeyFor,
	readPreview,
} from "./preview.ts";

const DEPLOYMENT = new Uint8Array(32).map((_, i) => i);
const NOW = Date.parse("2026-11-14T12:00:00Z");
const HOUR = 3600_000;

const b64url = (bytes: Uint8Array | Buffer) =>
	Buffer.from(bytes)
		.toString("base64")
		.replaceAll("+", "-")
		.replaceAll("/", "_")
		.replace(/=+$/u, "");

describe("a project's preview key", () => {
	it("is HKDF-SHA-256 over the deployment's key, its own label, the project as info, as Node works it out", async () => {
		const key = await previewKeyFor(DEPLOYMENT, "proj-1");
		const node = new Uint8Array(
			hkdfSync("sha256", DEPLOYMENT, "plovent-preview-link-v1", "proj-1", 32),
		);
		expect(key).toEqual(node);
		// Each project's its own, none the deployment's nor the carry key's label.
		expect(key).not.toEqual(await previewKeyFor(DEPLOYMENT, "proj-2"));
		expect(key).not.toEqual(DEPLOYMENT);
		expect(key).not.toEqual(
			new Uint8Array(hkdfSync("sha256", DEPLOYMENT, "plovent-cookieless-carry", "proj-1", 32)),
		);
	});

	it("is given as base64url, and read back only as 32 bytes of it", async () => {
		const key = await previewKeyFor(DEPLOYMENT, "proj-1");
		expect(decodePreviewKey(encodePreviewKey(key))).toEqual(key);
		for (const bad of [undefined, 3, "", "abc", `${encodePreviewKey(key)}A`, "+".repeat(43)]) {
			expect(decodePreviewKey(bad)).toBeNull();
		}
	});
});

describe("a preview token", () => {
	const grant = { project: "proj-1", flag: "hero", variant: "bold", expiresAt: NOW + HOUR };

	it("is `pv1.` and the payload, signed with HMAC-SHA-256 over both, as Node signs it", async () => {
		const key = await previewKeyFor(DEPLOYMENT, "proj-1");
		const token = await mintPreview(key, grant);
		const [prefix, payload, signature] = token.split(".");
		expect(prefix).toBe("pv1");
		expect(JSON.parse(Buffer.from(payload as string, "base64url").toString())).toEqual({
			p: "proj-1",
			f: "hero",
			v: "bold",
			x: (NOW + HOUR) / 1000,
		});
		expect(signature).toBe(b64url(createHmac("sha256", key).update(`pv1.${payload}`).digest()));
		expect(await readPreview(key, "proj-1", token, NOW)).toEqual(grant);
	});

	it("is refused when forged, tampered with, for another project, lapsed or not one at all", async () => {
		const key = await previewKeyFor(DEPLOYMENT, "proj-1");
		const token = await mintPreview(key, grant);
		const [, payload, signature] = token.split(".");
		// Signed with another project's key, or read as another project's.
		const other = await previewKeyFor(DEPLOYMENT, "proj-2");
		expect(await readPreview(other, "proj-2", token, NOW)).toBe("forged");
		expect(await readPreview(key, "proj-2", token, NOW)).toBe("forged");
		// Its payload changed: another variant, a later lapse.
		const swapped = b64url(
			Buffer.from(JSON.stringify({ p: "proj-1", f: "hero", v: "calm", x: (NOW + HOUR) / 1000 })),
		);
		expect(await readPreview(key, "proj-1", `pv1.${swapped}.${signature}`, NOW)).toBe("forged");
		// Signed by a key that is this one, for another project, payload and all: still not this project's.
		const theirs = await mintPreview(key, { ...grant, project: "proj-2" });
		expect(await readPreview(key, "proj-1", theirs, NOW)).toBe("forged");
		// Lapsed, to the millisecond.
		expect(await readPreview(key, "proj-1", token, NOW + HOUR)).toBe("expired");
		expect(await readPreview(key, "proj-1", token, NOW + HOUR - 1)).toEqual(grant);
		// One lasting past the longest a link may, as none is made: refused.
		const forever = await mintPreview(key, {
			...grant,
			expiresAt: NOW + (PREVIEW_MAX_SECONDS + 3600) * 1000,
		});
		expect(await readPreview(key, "proj-1", forever, NOW)).toBe("forged");
		for (const bad of [
			"",
			"pv1.",
			`pv2.${payload}.${signature}`,
			`pv1.${payload}`,
			`pv1.${payload}.${signature}.x`,
			`pv1.${payload}.short`,
			`pv1.${payload}!.${signature}`,
			`pv1.${"a".repeat(3000)}.${signature}`,
		]) {
			expect(await readPreview(key, "proj-1", bad, NOW), bad).toBe("malformed");
		}
		// Signed, but not a grant: an empty variant, a lapse that is no whole second.
		for (const body of [
			{ p: "proj-1", f: "hero", v: "", x: NOW / 1000 + 60 },
			{ p: "proj-1", f: "hero", v: "bold", x: "later" },
			{ p: "proj-1", f: "hero", v: "bold", x: NOW / 1000 + 0.5 },
			["not", "an", "object"],
		]) {
			const signed = `pv1.${b64url(Buffer.from(JSON.stringify(body)))}`;
			const sig = b64url(createHmac("sha256", key).update(signed).digest());
			expect(await readPreview(key, "proj-1", `${signed}.${sig}`, NOW)).toBe("malformed");
		}
	});
});
