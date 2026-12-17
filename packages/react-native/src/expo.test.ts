/**
 * The config plugin's changes to what `expo prebuild` writes for Expo SDK 58
 * (`fixtures/expo-58`): the bundle phase's script, which is then run by a
 * shell with stand-ins for React Native's script and Plovent's steps, and the
 * app's `build.gradle`.
 */

import { execFileSync, spawnSync } from "node:child_process";
import {
	chmodSync,
	mkdirSync,
	mkdtempSync,
	readFileSync,
	realpathSync,
	rmSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
	addToXcodeProject,
	APPLY_GRADLE,
	COLLECTED_DATA,
	withCollectedData,
	withPloventInAppBuildGradle,
	withPloventInBundlePhase,
	withPloventPrivacy,
} from "./expo.ts";

const fixture = (name: string) =>
	readFileSync(join(import.meta.dirname, "fixtures/expo-58", name), "utf8");
const STORED = fixture("bundle-phase.pbxstring").trim();
const SCRIPT = JSON.parse(STORED) as string;
const GRADLE = fixture("build.gradle");

describe("the bundle phase", () => {
	it("gets a source map and Plovent's composer before React Native's line, and the upload after it", () => {
		const script = withPloventInBundlePhase(SCRIPT) as string;
		const lines = script.split("\n");
		const react = lines.findIndex((line) => line.includes("/scripts/react-native-xcode.sh"));
		expect(lines.slice(react - 5, react)).toEqual([
			"# @plovent/react-native: Hermes source maps, composed with their chunk id and uploaded.",
			expect.stringMatching(
				/^PLOVENT_STEPS="\$\("\$NODE_BINARY" --print ".*'@plovent\/react-native\/package\.json'.*'dist'\)"\)"$/u,
			),
			'export SOURCEMAP_FILE="${SOURCEMAP_FILE:-$DERIVED_FILE_DIR/main.jsbundle.map}"',
			'export PLOVENT_COMPOSE_SOURCEMAP_PATH="${COMPOSE_SOURCEMAP_PATH:-}"',
			'export COMPOSE_SOURCEMAP_PATH="$PLOVENT_STEPS/compose-source-maps.js"',
		]);
		expect(lines[react]).toBe(
			SCRIPT.split("\n").find((line) => line.includes("react-native-xcode.sh")),
		);
		expect(lines.slice(react + 1, react + 4)).toEqual([
			"PLOVENT_BUNDLED=$?",
			'if [ "$PLOVENT_BUNDLED" -ne 0 ]; then exit "$PLOVENT_BUNDLED"; fi',
			'"$NODE_BINARY" "$PLOVENT_STEPS/build-step.js" xcode',
		]);
		expect(withPloventInBundlePhase(script)).toBe(script);
		expect(execFileSync("bash", ["-n"], { input: script })).toHaveLength(0);
	});

	it("is left where it runs no react-native-xcode.sh", () => {
		expect(withPloventInBundlePhase("echo bundling elsewhere")).toBeUndefined();
	});

	it("is rewritten in the project as the pbxproj keeps it, once", () => {
		const phase = { shellScript: STORED };
		const project = { pbxItemByComment: () => phase };
		addToXcodeProject(project);
		const once = phase.shellScript;
		expect(JSON.parse(once)).toBe(withPloventInBundlePhase(SCRIPT));
		addToXcodeProject(project);
		expect(phase.shellScript).toBe(once);
		const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
		addToXcodeProject({ pbxItemByComment: () => undefined });
		expect(warn).toHaveBeenCalledWith(
			expect.stringContaining("no 'Bundle React Native code and images' build phase"),
		);
		warn.mockRestore();
	});

	describe("run by a shell", () => {
		let dir: string;
		beforeEach(() => {
			dir = mkdtempSync(join(tmpdir(), "plovent-phase-"));
		});
		afterEach(() => {
			rmSync(dir, { recursive: true, force: true });
		});

		/** The phase run with React Native's script and Plovent's steps stood in for, each logging what it saw. */
		function runPhase(bundled: number) {
			const app = join(dir, "app");
			const steps = join(app, "node_modules/@plovent/react-native/dist");
			const native = join(app, "node_modules/react-native/scripts");
			mkdirSync(steps, { recursive: true });
			mkdirSync(native, { recursive: true });
			mkdirSync(join(app, "ios"));
			writeFileSync(join(app, "node_modules/@plovent/react-native/package.json"), "{}");
			writeFileSync(join(app, "node_modules/react-native/package.json"), "{}");
			const log = join(dir, "log");
			const reactNative = join(native, "react-native-xcode.sh");
			writeFileSync(
				reactNative,
				`#!/bin/sh\necho "bundle SOURCEMAP_FILE=$SOURCEMAP_FILE COMPOSE=$COMPOSE_SOURCEMAP_PATH BEFORE=$PLOVENT_COMPOSE_SOURCEMAP_PATH" >> "${log}"\nexit ${bundled}\n`,
			);
			chmodSync(reactNative, 0o755);
			writeFileSync(
				join(steps, "build-step.js"),
				`require("fs").appendFileSync(${JSON.stringify(log)}, "step " + process.argv.slice(2).join(" ") + "\\n");`,
			);
			const script = withPloventInBundlePhase(SCRIPT) as string;
			const result = spawnSync("bash", ["-c", script], {
				cwd: join(app, "ios"),
				env: {
					PATH: process.env.PATH,
					NODE_BINARY: process.execPath,
					SRCROOT: join(app, "ios"),
					PROJECT_DIR: join(app, "ios"),
					DERIVED_FILE_DIR: join(dir, "derived"),
					CONFIGURATION: "Release",
					COMPOSE_SOURCEMAP_PATH: "/their/composer.js",
					// What Expo's lines would otherwise ask the expo package, which is not here.
					ENTRY_FILE: join(app, "index.js"),
					CLI_PATH: join(app, "cli.js"),
					BUNDLE_COMMAND: "export:embed",
				},
				encoding: "utf8",
			});
			let logged = "";
			try {
				logged = readFileSync(log, "utf8");
			} catch {
				// Nothing ran.
			}
			return { status: result.status, logged, stderr: result.stderr };
		}

		it("bundles with a map and Plovent's composer, keeping the one named before, then uploads", () => {
			const { status, logged, stderr } = runPhase(0);
			expect(stderr).toBe("");
			expect(status).toBe(0);
			const steps = join(realpathSync(dir), "app/node_modules/@plovent/react-native/dist");
			expect(logged).toBe(
				`bundle SOURCEMAP_FILE=${join(dir, "derived")}/main.jsbundle.map COMPOSE=${steps}/compose-source-maps.js BEFORE=/their/composer.js\nstep xcode\n`,
			);
		});

		it("fails as React Native's script failed, uploading nothing", () => {
			const { status, logged } = runPhase(3);
			expect(status).toBe(3);
			expect(logged).not.toContain("step");
		});
	});
});

describe("the app's build.gradle", () => {
	it("applies Plovent's script last, once", () => {
		const contents = withPloventInAppBuildGradle(GRADLE);
		expect(contents.startsWith(GRADLE.trimEnd())).toBe(true);
		expect(contents.endsWith(`\n${APPLY_GRADLE}\n`)).toBe(true);
		expect(withPloventInAppBuildGradle(contents)).toBe(contents);
	});
});

describe("the privacy manifest", () => {
	const types = (manifest: Record<string, unknown>) =>
		(manifest.NSPrivacyCollectedDataTypes as Array<{ NSPrivacyCollectedDataType: string }>).map(
			(entry) => entry.NSPrivacyCollectedDataType.replace("NSPrivacyCollectedDataType", ""),
		);

	it("says what the client collects, linked to the person, none for tracking", () => {
		const manifest = withCollectedData(undefined);
		expect(types(manifest)).toEqual([
			"DeviceID",
			"ProductInteraction",
			"OtherUsageData",
			"CrashData",
			"OtherDiagnosticData",
			"CoarseLocation",
		]);
		for (const entry of manifest.NSPrivacyCollectedDataTypes as typeof COLLECTED_DATA) {
			expect(entry.NSPrivacyCollectedDataTypeLinked).toBe(true);
			expect(entry.NSPrivacyCollectedDataTypeTracking).toBe(false);
			expect(entry.NSPrivacyCollectedDataTypePurposes.length).toBe(1);
		}
	});

	it("leaves what the app declares as it says it, and the rest of its manifest", () => {
		const own = {
			NSPrivacyCollectedDataType: "NSPrivacyCollectedDataTypeCrashData",
			NSPrivacyCollectedDataTypeLinked: false,
			NSPrivacyCollectedDataTypeTracking: false,
			NSPrivacyCollectedDataTypePurposes: ["NSPrivacyCollectedDataTypePurposeAnalytics"],
		};
		const userId = { ...own, NSPrivacyCollectedDataType: "NSPrivacyCollectedDataTypeUserID" };
		const before = {
			NSPrivacyTracking: false,
			NSPrivacyAccessedAPITypes: [
				{ NSPrivacyAccessedAPIType: "NSPrivacyAccessedAPICategoryUserDefaults" },
			],
			NSPrivacyCollectedDataTypes: [own, userId],
		};
		const manifest = withCollectedData(before);
		expect(manifest.NSPrivacyTracking).toBe(false);
		expect(manifest.NSPrivacyAccessedAPITypes).toEqual(before.NSPrivacyAccessedAPITypes);
		expect(types(manifest)).toEqual([
			"CrashData",
			"UserID",
			"DeviceID",
			"ProductInteraction",
			"OtherUsageData",
			"OtherDiagnosticData",
			"CoarseLocation",
		]);
		expect((manifest.NSPrivacyCollectedDataTypes as unknown[])[0]).toBe(own);
		// Once is enough: the plugin run again adds nothing.
		expect(withCollectedData(manifest)).toEqual(manifest);
		expect(before.NSPrivacyCollectedDataTypes).toHaveLength(2);
	});

	it("is given to the app's config, unless the plugin is told not to", () => {
		const config = { name: "Probe", ios: { bundleIdentifier: "com.example.probe" } };
		const given = withPloventPrivacy(config);
		expect(given.ios).toMatchObject({ bundleIdentifier: "com.example.probe" });
		expect(
			types((given.ios as { privacyManifests: Record<string, unknown> }).privacyManifests),
		).toHaveLength(6);
		expect(withPloventPrivacy(config, { privacyManifest: false })).toBe(config);
		expect(config.ios).not.toHaveProperty("privacyManifests");
	});
});
