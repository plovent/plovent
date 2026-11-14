/**
 * `plovent brand`: tokens extracted from a site's stylesheets into its pack,
 * the rest of the pack kept; the pack checked as the deployment checks it;
 * and pushed to a real API, `@plovent/api`'s own, over a memory store.
 */

import { createHash } from "node:crypto";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { type ApiOptions, handleApi, MemoryTokenStore } from "@plovent/api";
import { canonicalJson } from "@plovent/schema/brand";
import { afterEach, describe, expect, it } from "vitest";
import { run } from "./cli.ts";

const THEME = `@import "tailwindcss";
@theme {
  --color-brand: #ff5e1f;
  --color-ink: oklch(20.5% 0 0);
  --font-sans: "Inter Variable", sans-serif;
  --radius-lg: 0.5rem;
  --shadow-card: 0 1px 2px #0001;
}
`;

const dirs: string[] = [];
afterEach(async () => {
	for (const dir of dirs.splice(0)) await rm(dir, { recursive: true, force: true });
});

async function site(files: Record<string, string>) {
	const dir = await mkdtemp(join(tmpdir(), "plovent-brand-"));
	dirs.push(dir);
	for (const [path, text] of Object.entries(files)) {
		await mkdir(join(dir, path, ".."), { recursive: true });
		await writeFile(join(dir, path), text);
	}
	const lines: string[] = [];
	const io = {
		cwd: dir,
		env: {},
		out: (line: string) => lines.push(line),
		err: (line: string) => lines.push(`! ${line}`),
	};
	return { dir, lines, io };
}

const readPack = async (dir: string) =>
	JSON.parse(await readFile(join(dir, "plovent", "brand.json"), "utf8")) as Record<string, unknown>;

describe("plovent brand extract", () => {
	it("writes a new pack from the site's stylesheets, node_modules' aside, then says it is current", async () => {
		const { dir, lines, io } = await site({
			"package.json": JSON.stringify({ name: "acme-site" }),
			"src/styles/app.css": THEME,
			"src/plain.css": "body { margin: 0 }",
			"node_modules/tailwindcss/theme.css":
				"@theme default { --color-red-500: oklch(63.7% 0.237 25.331); }",
			"dist/assets/app.css": ":root { --color-old: #000 }",
		});
		expect(await run(["brand", "extract"], io)).toBe(0);
		const pack = await readPack(dir);
		expect(pack).toEqual({
			format: 1,
			name: "acme-site",
			tokens: {
				color: {
					$type: "color",
					brand: {
						$value: { colorSpace: "srgb", components: [1, 0.3686, 0.1216], hex: "#ff5e1f" },
					},
					ink: { $value: { colorSpace: "oklch", components: [0.205, 0, 0] } },
				},
				font: { $type: "fontFamily", sans: { $value: ["Inter Variable", "sans-serif"] } },
				radius: { $type: "dimension", lg: { $value: { value: 0.5, unit: "rem" } } },
			},
		});
		expect(lines).toEqual([
			"plovent brand extract: 4 tokens from src/styles/app.css into plovent/brand.json.",
			"Skipped 1, which DTCG cannot hold or this does not read:",
			"  --shadow-card: a namespace DTCG has no type for here (shadows, breakpoints, animations and the like)",
		]);
		lines.length = 0;
		expect(await run(["brand", "extract", "--check"], io)).toBe(0);
		expect(await run(["brand", "extract"], io)).toBe(0);
		expect(lines[0]).toBe(
			"plovent brand extract: 4 tokens from src/styles/app.css into plovent/brand.json (current).",
		);
	});

	it("replaces only the tokens of a pack there already, and fails --check once the stylesheet moves on", async () => {
		const voice = { banned: ["synergy"], reading_level: { max_grade: 8 } };
		const { dir, lines, io } = await site({
			"app.css": THEME,
			"plovent/brand.json": JSON.stringify({ format: 1, name: "Acme", tokens: {}, voice }),
		});
		expect(await run(["brand", "extract", "--check"], io)).toBe(1);
		expect(lines.at(-1)).toBe(
			"! plovent brand extract: plovent/brand.json's tokens are not the stylesheets': run `plovent brand extract`.",
		);
		expect(await run(["brand", "extract", "--css", "app.css"], io)).toBe(0);
		const pack = await readPack(dir);
		expect(pack).toMatchObject({ format: 1, name: "Acme", voice });
		expect(Object.keys(pack.tokens as object)).toEqual(["color", "font", "radius"]);
		await writeFile(join(dir, "app.css"), THEME.replace("#ff5e1f", "#ff7038"));
		expect(await run(["brand", "extract", "--check"], io)).toBe(1);
	});

	it("says where no stylesheet declares tokens", async () => {
		const { lines, io } = await site({ "a.css": "p { color: red }" });
		expect(await run(["brand", "extract"], io)).toBe(1);
		expect(lines[0]).toMatch(/no stylesheet with an @theme or a :root/u);
	});
});

describe("plovent brand check", () => {
	it("prints the hash the deployment will keep it by, and refuses a pack in its words", async () => {
		const pack = {
			format: 1,
			name: "Acme",
			tokens: {},
			voice: { banned: ["synergy"] },
			assets: { logo: { kind: "logo", src: "logo.svg" } },
		};
		const { lines, io } = await site({ "plovent/brand.json": JSON.stringify(pack, null, 2) });
		expect(await run(["brand", "check"], io)).toBe(0);
		const hash = createHash("sha256").update(canonicalJson(pack)).digest("hex");
		expect(lines).toEqual([
			"! warning /tokens: no colour tokens: every colour a variant names will fail its lint",
			"! warning /voice/samples: no copy samples: gather 5 to 10 real ones a kind",
			`plovent brand check: plovent/brand.json is a brand pack, ${hash}.`,
		]);
		const bad = await site({
			"plovent/brand.json": JSON.stringify({ ...pack, voice: { baned: [] } }),
		});
		expect(await run(["brand", "check"], bad.io)).toBe(1);
		expect(bad.lines).toContain("! /voice/baned: `baned` is not part of /voice");
		const none = await site({});
		expect(await run(["brand", "check"], none.io)).toBe(1);
		expect(none.lines[0]).toMatch(/no plovent\/brand.json/u);
		expect(await run(["brand", "nope"], none.io)).toBe(2);
	});
});

describe("plovent brand push", () => {
	it("uploads the pack to the deployment, which keeps it by the same hash, and says so again", async () => {
		// The flags object's brand rows alone, as `GET` and `PUT /v0/brand` read them.
		const kept: Array<{ hash: string }> = [];
		const flags = {
			brandPack: async () => kept.at(-1) ?? null,
			brandVersions: async () => kept.toReversed(),
			putBrandPack: async (brand: { hash: string }) => {
				const changed = kept.at(-1)?.hash !== brand.hash;
				if (changed) kept.push(brand);
				return { brand: kept.at(-1), changed };
			},
		} as unknown as NonNullable<ApiOptions["flags"]>;
		const tokens = new MemoryTokenStore();
		const deployment = (async (input: RequestInfo | URL, init?: RequestInit) => {
			const answer = await handleApi(
				new Request(input, init),
				{ ADMIN_TOKEN: "admin-secret", PROJECT_ID: "test" },
				{ flags, tokens, now: () => 0 },
			);
			return answer ?? new Response(null, { status: 404 });
		}) as typeof fetch;
		const pack = { format: 1, name: "Acme", tokens: {} };
		const { lines, io } = await site({
			".env": "PLOVENT_HOST=https://plovent.example.com/\nPLOVENT_API_TOKEN=admin-secret\n",
			"plovent/brand.json": JSON.stringify(pack),
		});
		const withFetch = { ...io, fetch: deployment };
		expect(await run(["brand", "push"], withFetch)).toBe(0);
		const hash = createHash("sha256").update(canonicalJson(pack)).digest("hex");
		expect(lines.at(-1)).toBe(`plovent brand push: uploaded, ${hash}.`);
		expect(kept.map((one) => one.hash)).toEqual([hash]);
		expect(await run(["brand", "push"], withFetch)).toBe(0);
		expect(lines.at(-1)).toBe(`plovent brand push: current already, ${hash}.`);

		const made = await handleApi(
			new Request("https://plovent.example.com/v0/tokens", {
				method: "POST",
				headers: { authorization: "Bearer admin-secret", "content-type": "application/json" },
				body: JSON.stringify({ label: "ci", scopes: ["project:read"] }),
			}),
			{ ADMIN_TOKEN: "admin-secret", PROJECT_ID: "test" },
			{ flags, tokens, now: () => 0 },
		);
		if (!made) throw new Error("no token made");
		const reader = ((await made.json()) as { token: string }).token;
		expect(await run(["brand", "push"], { ...withFetch, env: { PLOVENT_API_TOKEN: reader } })).toBe(
			1,
		);
		expect(lines.at(-1)).toMatch(
			/refused the pack \(403\): this token does not have `project:write` \(the token needs project:write\)$/u,
		);
		expect(await run(["brand", "push"], { ...withFetch, cwd: join(io.cwd, "plovent") })).toBe(1);
	});
});
