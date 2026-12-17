/**
 * The steps a native release build runs: the composer Xcode is pointed at,
 * which copies the chunk id across, and the uploads after Xcode's and
 * Gradle's bundling, against a stand-in for the deployment's routes
 * (`tests/deployment.ts`; `@plovent/cli`'s own tests upload to Plovent's
 * handlers). None fails a build.
 */

import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { releaseHashId } from "@plovent/cli";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { type BuildIo, buildStep, composeSourceMaps, originalComposer } from "./native-build.ts";
import { type StandIn, startStandIn } from "./tests/deployment.ts";

const CHUNK = "bfccccb2-e207-453b-a05a-65e3424162ee";
const COMPOSED = JSON.stringify({
	version: 3,
	sources: ["/app/index.js"],
	names: ["c"],
	mappings: "AAAA",
	x_hermes_function_offsets: { 0: [0, 10] },
});

let dir: string;
beforeEach(() => {
	dir = mkdtempSync(join(tmpdir(), "plovent-native-"));
});
afterEach(() => {
	rmSync(dir, { recursive: true, force: true });
});

function io(env: Record<string, string | undefined>) {
	const out: string[] = [];
	const err: string[] = [];
	const value: BuildIo = { env, out: (line) => out.push(line), err: (line) => err.push(line) };
	return { io: value, out, err };
}

/** A composer as React Native's is run: `<metro map> <compiler map> -o <out>`, writing the composed map. */
function composer(status = 0) {
	const path = join(dir, "composer.cjs");
	writeFileSync(
		path,
		`const [, , , , flag, out] = process.argv; if (${status}) process.exit(${status}); require("fs").writeFileSync(out, ${JSON.stringify(COMPOSED)});`,
	);
	return path;
}

describe("the composer Xcode is pointed at", () => {
	it("runs the composer it replaced, then copies Metro's chunk id into the composed map", async () => {
		const metro = join(dir, "main.jsbundle.map");
		const compiler = join(dir, "main.jsbundle.hbc.map");
		const out = join(dir, "composed.map");
		writeFileSync(metro, JSON.stringify({ version: 3, mappings: "", debugId: CHUNK }));
		writeFileSync(compiler, "{}");
		const cli = io({ PLOVENT_COMPOSE_SOURCEMAP_PATH: composer() });
		expect(await composeSourceMaps([metro, compiler, "-o", out], cli.io)).toBe(0);
		expect(JSON.parse(readFileSync(out, "utf8"))).toMatchObject({
			chunk_id: CHUNK,
			mappings: "AAAA",
		});
		expect(cli.err).toEqual([]);
	});

	it("fails as the composer failed, and says where Metro's map named no chunk", async () => {
		const metro = join(dir, "m.map");
		writeFileSync(metro, JSON.stringify({ version: 3, mappings: "" }));
		const failing = io({ PLOVENT_COMPOSE_SOURCEMAP_PATH: composer(4) });
		expect(await composeSourceMaps([metro, "c.map", "-o", join(dir, "o.map")], failing.io)).toBe(4);
		const unnamed = io({ PLOVENT_COMPOSE_SOURCEMAP_PATH: composer() });
		expect(await composeSourceMaps([metro, "c.map", "-o", join(dir, "o.map")], unnamed.io)).toBe(0);
		expect(unnamed.err[0]).toContain("names no chunk");
	});

	it("is React Native's own where none was named before", () => {
		writeFileSync(join(dir, "package.json"), "{}");
		mkdirSync(join(dir, "node_modules/react-native"), { recursive: true });
		writeFileSync(join(dir, "node_modules/react-native/package.json"), "{}");
		expect(originalComposer({}, dir)).toBe(
			join(realpathSync(dir), "node_modules/react-native/scripts/compose-source-maps.js"),
		);
		expect(originalComposer({ PLOVENT_COMPOSE_SOURCEMAP_PATH: "/x.js" }, dir)).toBe("/x.js");
	});
});

describe("the uploads after bundling", () => {
	let deployment: StandIn;
	beforeEach(async () => {
		deployment = await startStandIn();
	});
	afterEach(async () => {
		await deployment.close();
	});
	const deployed = () => ({ PLOVENT_HOST: deployment.url, PLOVENT_API_TOKEN: deployment.token });

	it("in Xcode, upload the composed map under the Info.plist's release", async () => {
		const map = join(dir, "main.jsbundle.map");
		writeFileSync(map, JSON.stringify({ ...JSON.parse(COMPOSED), chunk_id: CHUNK }));
		writeFileSync(
			join(dir, "Info.plist"),
			"<plist><dict><key>CFBundleIdentifier</key><string>$(PRODUCT_BUNDLE_IDENTIFIER)</string><key>CFBundleShortVersionString</key><string>1.4.0</string><key>CFBundleVersion</key><string>42</string></dict></plist>",
		);
		const xcode = io({
			...deployed(),
			SOURCEMAP_FILE: map,
			SRCROOT: dir,
			INFOPLIST_FILE: "Info.plist",
			PROJECT_ROOT: dir,
			PRODUCT_BUNDLE_IDENTIFIER: "com.example.app",
		});
		expect(await buildStep(["xcode"], xcode.io)).toBe(0);
		expect(xcode.out).toEqual([
			"Plovent: Hermes source maps for com.example.app@1.4.0+42: 1 uploaded, 0 already held.",
		]);
		expect(deployment.releases).toEqual([
			{
				hashId: releaseHashId("com.example.app", "1.4.0+42"),
				project: "com.example.app",
				version: "1.4.0+42",
			},
		]);
		expect([...deployment.sets]).toEqual([CHUNK]);
	});

	it("in Xcode, do nothing where bundling was skipped, and never fail the build", async () => {
		const skipped = io({ ...deployed(), SKIP_BUNDLING: "1" });
		expect(await buildStep(["xcode"], skipped.io)).toBe(0);
		expect([...skipped.out, ...skipped.err]).toEqual([]);
		const map = join(dir, "main.jsbundle.map");
		writeFileSync(map, JSON.stringify({ ...JSON.parse(COMPOSED), chunk_id: CHUNK }));
		const refused = io({
			PLOVENT_HOST: deployment.url,
			PLOVENT_API_TOKEN: "prc_wrong",
			SOURCEMAP_FILE: map,
			PROJECT_ROOT: dir,
		});
		expect(await buildStep(["xcode"], refused.io)).toBe(0);
		expect(refused.err.at(-1)).toBe(
			"Plovent: source maps not uploaded, as said above; the build goes on.",
		);
		const missing = io({ ...deployed(), SOURCEMAP_FILE: join(dir, "none.map") });
		expect(await buildStep(["xcode"], missing.io)).toBe(0);
		expect(missing.err[0]).toContain("no source map at");
	});

	it("in Gradle, copy Metro's chunk id, then upload under the variant's release, unless PLOVENT_RELEASE_* names another", async () => {
		const composed = join(dir, "index.android.bundle.map");
		const packager = join(dir, "index.android.bundle.packager.map");
		writeFileSync(composed, COMPOSED);
		writeFileSync(packager, JSON.stringify({ version: 3, mappings: "", debugId: CHUNK }));
		const args = [
			"gradle",
			"--project-root",
			dir,
			"--composed",
			composed,
			"--packager",
			packager,
			"--application-id",
			"com.example.app",
			"--version-name",
			"1.4.0",
			"--version-code",
			"42",
		];
		const gradle = io(deployed());
		expect(await buildStep(args, gradle.io)).toBe(0);
		expect(gradle.out).toEqual([
			`Plovent: ${composed} names chunk ${CHUNK}.`,
			"Plovent: Hermes source maps for com.example.app@1.4.0+42: 1 uploaded, 0 already held.",
		]);
		const named = io({ ...deployed(), PLOVENT_RELEASE_NAME: "com.example.app.staging" });
		expect(await buildStep(args, named.io)).toBe(0);
		expect(named.out.at(-1)).toBe(
			"Plovent: Hermes source maps for com.example.app.staging@1.4.0+42: 0 uploaded, 1 already held.",
		);
	});

	it("in Gradle, say so where the variant wrote no map", async () => {
		const gradle = io(deployed());
		expect(await buildStep(["gradle", "--composed", join(dir, "none.map")], gradle.io)).toBe(0);
		expect(gradle.err[0]).toContain("-output-source-map");
	});
});
