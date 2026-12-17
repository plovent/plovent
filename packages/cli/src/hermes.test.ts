/**
 * `plovent-cli hermes upload` and `hermes clone`, against Plovent's own
 * handlers (`tests/deployment.ts`), and the maps and Info.plists they read.
 * The composed map is a real one, cymbal's `composed_example.map` (PostHog
 * 91bf421, MIT), borrowed by path from `@plovent/error-tracking`'s fixtures,
 * with the stack its bytecode threw: uploaded by the command, its frames
 * resolve through the deployment's own resolver to the lines and names
 * cymbal's `final_stack.txt` gives.
 */

import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
	frameCache,
	mobileReleaseHashId,
	processExceptions,
	readHermesMap,
	SymbolCaches,
	symbolResolver,
} from "@plovent/error-tracking";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { type CliIo, run } from "./cli.ts";
import { appRelease, chunkIdOfMap, cloneChunkId, hermesSetOf } from "./hermes.ts";
import { PlistError, plistRelease, plistStrings, resolveBuildSetting } from "./plist.ts";
import { startDeployment, type TestDeployment } from "./tests/deployment.ts";

const COMPOSED = await readFile(
	join(
		import.meta.dirname,
		"../../error-tracking/src/fixtures/sourcemaps/cymbal/hermes/composed_example.map",
	),
	"utf8",
);
const CHUNK = "bfccccb2-e207-453b-a05a-65e3424162ee";
const NOW = Date.parse("2026-12-17T12:00:00Z");

/** A small Hermes map, as Expo's export writes one: its `debugId`, and the compiler's offsets. */
const hermesMap = (extra: Record<string, unknown> = {}) =>
	JSON.stringify({
		version: 3,
		sources: ["/index.js"],
		names: [],
		mappings: "AAAA",
		x_hermes_function_offsets: { 0: [0, 10] },
		debugId: CHUNK,
		...extra,
	});

let dir: string;
beforeEach(async () => {
	dir = await mkdtemp(join(tmpdir(), "plovent-cli-"));
});
afterEach(async () => {
	await rm(dir, { recursive: true, force: true });
});

function io(env: Record<string, string | undefined>, cwd = dir) {
	const out: string[] = [];
	const err: string[] = [];
	const value: CliIo = { cwd, env, out: (line) => out.push(line), err: (line) => err.push(line) };
	return { io: value, out, err };
}

describe("a Hermes map read", () => {
	it("names its chunk by chunk_id, else chunkId, else Expo's debugId", () => {
		expect(chunkIdOfMap({ chunk_id: "a", chunkId: "b", debugId: "c" })).toBe("a");
		expect(chunkIdOfMap({ chunkId: "b", debugId: "c" })).toBe("b");
		expect(chunkIdOfMap({ debugId: "c" })).toBe("c");
		expect(chunkIdOfMap({ chunk_id: " ", debugId: 4 })).toBeUndefined();
	});

	it("becomes a HermesMap symbol set of the map as it is", () => {
		const text = hermesMap();
		const set = hermesSetOf("a.map", text);
		expect(set).toMatchObject({ chunkId: CHUNK });
		expect(readHermesMap((set as { data: Uint8Array }).data)).toBe(text);
	});

	it("is refused, saying why, where it is no Hermes map, names no chunk, is empty or does not read", () => {
		const plain = JSON.stringify({
			version: 3,
			sources: ["a.js"],
			names: [],
			mappings: "AAAA",
			debugId: CHUNK,
		});
		expect(hermesSetOf("web.map", plain)).toEqual({ path: "web.map", reason: "not_hermes" });
		expect(hermesSetOf("a.map", hermesMap({ debugId: undefined }))).toEqual({
			path: "a.map",
			reason: "no_chunk_id",
		});
		expect(hermesSetOf("a.map", hermesMap({ sources: [], names: [], mappings: "" }))).toEqual({
			path: "a.map",
			reason: "empty",
		});
		expect(hermesSetOf("a.map", "{")).toMatchObject({ reason: "unreadable" });
	});

	it("is refused past 16 MB, what the deployment reads", () => {
		const big = hermesMap({ sourcesContent: ["x".repeat(16_000_001)] });
		expect(hermesSetOf("a.map", big)).toMatchObject({ reason: "too_large" });
	});
});

describe("hermes clone", () => {
	it("copies the packager map's chunk id into the composed map, which React Native's composer drops", async () => {
		const packager = join(dir, "index.android.bundle.packager.map");
		const composed = join(dir, "index.android.bundle.map");
		await writeFile(packager, JSON.stringify({ version: 3, mappings: "", debugId: CHUNK }));
		await writeFile(composed, COMPOSED);
		const { io: cli, out } = io({});
		expect(
			await run(
				["hermes", "clone", "--minified-map-path", packager, "--composed-map-path", composed],
				cli,
			),
		).toBe(0);
		expect(out).toEqual([`Plovent: ${composed} names chunk ${CHUNK}.`]);
		const written = JSON.parse(await readFile(composed, "utf8")) as Record<string, unknown>;
		expect(written.chunk_id).toBe(CHUNK);
		expect(written.x_facebook_sources).toEqual(
			(JSON.parse(COMPOSED) as Record<string, unknown>).x_facebook_sources,
		);
		// Again: the same id, and the file left as it is.
		expect(await cloneChunkId(packager, composed)).toBe(CHUNK);
	});

	it("fails where the packager map names no chunk, leaving the composed map", async () => {
		const packager = join(dir, "p.map");
		const composed = join(dir, "c.map");
		await writeFile(packager, JSON.stringify({ version: 3, mappings: "" }));
		await writeFile(composed, COMPOSED);
		const { io: cli, err } = io({});
		expect(await run(["hermes", "clone", "-m", packager, "-c", composed], cli)).toBe(1);
		expect(err[0]).toContain("names no chunk");
		expect(await readFile(composed, "utf8")).toBe(COMPOSED);
	});
});

describe("an Info.plist", () => {
	it("gives its root dictionary's strings, not a nested one's, entities read", () => {
		const strings = plistStrings(`<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
	<key>CFBundleURLTypes</key>
	<array>
		<dict>
			<key>CFBundleIdentifier</key>
			<string>nested</string>
		</dict>
	</array>
	<key>LSRequiresIPhoneOS</key>
	<true/>
	<key>CFBundleIdentifier</key>
	<string>$(PRODUCT_BUNDLE_IDENTIFIER)</string>
	<key>CFBundleDisplayName</key>
	<string>Fish &amp; Chips</string>
	<key>CFBundleVersion</key>
	<string>42</string>
</dict>
</plist>`);
		expect(Object.fromEntries(strings)).toEqual({
			CFBundleIdentifier: "$(PRODUCT_BUNDLE_IDENTIFIER)",
			CFBundleDisplayName: "Fish & Chips",
			CFBundleVersion: "42",
		});
	});

	it("resolves a literal or exactly one build setting, as posthog-cli does", () => {
		const env = { VERSION: "1.2.3", BUILD: "42", INDIRECT: "$(VERSION)" };
		const cases: Array<[string | undefined, string | undefined]> = [
			["1.2.3", "1.2.3"],
			["$(VERSION)", "1.2.3"],
			["${BUILD}", "42"],
			["$(MISSING)", undefined],
			["v$(VERSION)", undefined],
			["${VERSION}-release", undefined],
			["$(INDIRECT)", undefined],
			["", undefined],
			[undefined, undefined],
		];
		for (const [value, expected] of cases) expect(resolveBuildSetting(value, env)).toBe(expected);
	});

	it("names the release from Expo's Info.plist, the build's settings filling the rest", async () => {
		const path = join(dir, "Info.plist");
		await writeFile(
			path,
			`<plist version="1.0"><dict>
<key>CFBundleIdentifier</key><string>$(PRODUCT_BUNDLE_IDENTIFIER)</string>
<key>CFBundleShortVersionString</key><string>1.4.0</string>
<key>CFBundleVersion</key><string>$(UNSET)</string>
</dict></plist>`,
		);
		expect(
			plistRelease(path, {
				PRODUCT_BUNDLE_IDENTIFIER: "com.example.app",
				CURRENT_PROJECT_VERSION: "42",
			}),
		).toEqual({ name: "com.example.app", version: "1.4.0", build: "42" });
	});

	it("is refused in words where it is binary, or not there", async () => {
		const path = join(dir, "Info.plist");
		await writeFile(path, "bplist00\u0000\u0001");
		expect(() => plistRelease(path, {})).toThrow(PlistError);
		expect(() => plistRelease(join(dir, "none.plist"), {})).toThrow("Info.plist not found");
	});
});

describe("the app's release", () => {
	it("is found again by the hash the deployment makes of an event's namespace, version and build", async () => {
		const release = appRelease({ name: "com.example.app", version: "1.4.0", build: "42" }, dir, {});
		expect(release).toMatchObject({ name: "com.example.app", version: "1.4.0+42", complete: true });
		expect(release?.hashId).toBe(await mobileReleaseHashId("com.example.app", "1.4.0", "42"));
		expect(appRelease({ name: "com.example.app", version: "1.4.0" }, dir, {})?.complete).toBe(
			false,
		);
		expect(appRelease({ name: "com.example.app" }, dir, {})).toBeUndefined();
	});
});

describe("hermes upload", () => {
	let deployment: TestDeployment;
	beforeEach(async () => {
		deployment = await startDeployment();
	});
	afterEach(async () => {
		await deployment.close();
	});
	const env = () => ({ PLOVENT_HOST: `${deployment.url}/`, PLOVENT_API_TOKEN: deployment.token });

	/** `expo export`'s output: a Hermes bundle's map for Android, and a web bundle's, which is not one. */
	async function exported() {
		const android = join(dir, "dist", "_expo", "static", "js", "android");
		const web = join(dir, "dist", "_expo", "static", "js", "web");
		await mkdir(android, { recursive: true });
		await mkdir(web, { recursive: true });
		await writeFile(
			join(android, "index-bf36.hbc.map"),
			JSON.stringify({ ...(JSON.parse(COMPOSED) as object), debugId: CHUNK }),
		);
		await writeFile(join(android, "index-bf36.hbc"), "bytecode");
		await writeFile(
			join(web, "entry-1a2b.js.map"),
			JSON.stringify({
				version: 3,
				sources: ["a.js"],
				names: [],
				mappings: "AAAA",
				debugId: "web",
			}),
		);
		return join(dir, "dist");
	}

	it("uploads nothing, and succeeds, without a token", async () => {
		await exported();
		const { io: cli, out } = io({ PLOVENT_HOST: deployment.url });
		expect(await run(["hermes", "upload", "--directory", "dist"], cli)).toBe(0);
		expect(out[0]).toContain("PLOVENT_API_TOKEN is not set");
		expect(deployment.requests).toEqual([]);
	});

	it("reads the token and host from the app's .env files", async () => {
		await exported();
		await writeFile(
			join(dir, ".env.production"),
			`PLOVENT_HOST=${deployment.url}\nPLOVENT_API_TOKEN=${deployment.token}\n`,
		);
		const { io: cli, out } = io({});
		expect(
			await run(
				[
					"hermes",
					"upload",
					"-d",
					"dist",
					"--release-name",
					"a",
					"--release-version",
					"1",
					"--build",
					"2",
				],
				cli,
			),
		).toBe(0);
		expect(out).toEqual(["Plovent: Hermes source maps for a@1+2: 1 uploaded, 0 already held."]);
	});

	it("uploads an export's Hermes map, makes the app's release, and its frames resolve to their source", async () => {
		const dist = await exported();
		const { io: cli, out, err } = io(env());
		const args = ["hermes", "upload", "--directory", dist, "--release-name", "com.example.app"];
		expect(await run([...args, "--release-version", "1.4.0", "--build", "42"], cli)).toBe(0);
		expect(err).toEqual([]);
		expect(out).toEqual([
			"Plovent: Hermes source maps for com.example.app@1.4.0+42: 1 uploaded, 0 already held.",
		]);
		const [release] = await deployment.issues.releases();
		expect(release).toMatchObject({
			project: "com.example.app",
			version: "1.4.0+42",
			hash_id: await mobileReleaseHashId("com.example.app", "1.4.0", "42"),
		});

		// The stack the bundle threw (cymbal's raw_stack.txt), as the app reports it.
		const frames = [
			["c", 8258],
			["b", 8277],
			["anonymous", 8228],
		].map(([name, offset]) => ({
			platform: "hermes",
			filename: "index.android.bundle",
			function: name,
			colno: offset,
			chunkId: CHUNK,
		}));
		const caches = new SymbolCaches();
		const [event] = await processExceptions(
			[
				{
					uuid: "0192d0a8-0000-7000-8000-0000000000e9",
					timestamp: NOW,
					properties: {
						$exception_list: [
							{ type: "Error", value: "kaboom from Hermes", stacktrace: { type: "raw", frames } },
						],
						$app_namespace: "com.example.app",
						$app_version: "1.4.0",
						$app_build: "42",
					},
				},
			],
			{
				rules: [],
				resolver: symbolResolver({
					store: deployment.issues,
					bucket: deployment.symbols,
					caches,
					now: () => NOW,
				}),
				link: (items) => deployment.issues.link(items, NOW),
				now: NOW,
				frames: frameCache(deployment.issues, caches, () => NOW),
			},
		);
		const properties = (event as { properties: Record<string, unknown> }).properties;
		const list = properties.$exception_list as Array<{
			stacktrace: { frames: Array<Record<string, unknown>> };
		}>;
		const resolved = list[0]?.stacktrace.frames.map((frame) => [
			frame.resolved_name,
			frame.source,
			frame.line,
		]);
		expect(resolved).toEqual([
			["c", "/Users/olly/Documents/work/test-rn/HermesMapsDemo/mini-entry.js", 1],
			["b", "/Users/olly/Documents/work/test-rn/HermesMapsDemo/mini-entry.js", 2],
			["a", "/Users/olly/Documents/work/test-rn/HermesMapsDemo/mini-entry.js", 3],
		]);
		expect(properties.$exception_release).toMatchObject({
			project: "com.example.app",
			version: "1.4.0+42",
		});

		// Again: held already, nothing sent twice.
		const again = io(env());
		expect(await run([...args, "--release-version", "1.4.0", "--build", "42"], again.io)).toBe(0);
		expect(again.out).toEqual([
			"Plovent: Hermes source maps for com.example.app@1.4.0+42: 0 uploaded, 1 already held.",
		]);
	});

	it("names the release from an Info.plist, and warns where it lacks the build", async () => {
		const dist = await exported();
		const plist = join(dir, "Info.plist");
		await writeFile(
			plist,
			"<plist><dict><key>CFBundleIdentifier</key><string>com.example.app</string><key>CFBundleShortVersionString</key><string>2.0</string></dict></plist>",
		);
		const { io: cli, out, err } = io(env());
		expect(await run(["hermes", "upload", "-d", dist, "--info-plist", plist], cli)).toBe(0);
		expect(err[0]).toContain("pass --release-name, --release-version and --build");
		expect(out).toEqual([
			"Plovent: Hermes source maps for com.example.app@2.0: 1 uploaded, 0 already held.",
		]);
	});

	it("fails where it finds no Hermes map with a chunk id, and says a named file is not one", async () => {
		const web = join(dir, "web.map");
		await writeFile(web, JSON.stringify({ version: 3, sources: [], names: [], mappings: "" }));
		const { io: cli, err } = io(env());
		expect(await run(["hermes", "upload", "--file", web], cli)).toBe(1);
		expect(err).toEqual([
			`Plovent: ${web} is not uploaded: it is not a Hermes map (no x_hermes_function_offsets).`,
			expect.stringContaining("no Hermes source maps with a chunk id found in the files named"),
		]);
		expect(deployment.requests).toEqual([]);
	});

	it("fails, saying where, when the deployment refuses the token", async () => {
		await exported();
		const { io: cli, err } = io({ PLOVENT_HOST: deployment.url, PLOVENT_API_TOKEN: "prc_wrong" });
		expect(await run(["hermes", "upload", "-d", "dist"], cli)).toBe(1);
		expect(err.at(-1)).toMatch(/^plovent-cli: source maps not uploaded: .* answered 401/u);
		expect(err.join("\n")).not.toContain("prc_wrong");
	});

	it("refuses a token without a host, and arguments it does not take", async () => {
		const missing = io({ PLOVENT_API_TOKEN: "prc_x" });
		expect(await run(["hermes", "upload", "-d", "dist"], missing.io)).toBe(1);
		expect(missing.err[0]).toContain("PLOVENT_HOST is not");
		const both = io({});
		expect(await run(["hermes", "upload", "-d", "dist", "--file", "a.map"], both.io)).toBe(2);
		const unknown = io({});
		expect(await run(["hermes", "upload", "--dir", "dist"], unknown.io)).toBe(2);
		expect(await run(["sourcemap", "upload"], unknown.io)).toBe(2);
		expect(await run(["--help"], unknown.io)).toBe(0);
	});
});
