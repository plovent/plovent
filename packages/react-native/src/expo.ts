/**
 * `@plovent/react-native`'s Expo config plugin (`app.plugin.js`): a release
 * build's Hermes source maps uploaded by the build itself, so an EAS build or
 * a local `expo run --configuration Release` needs no command of its own.
 *
 * iOS: Expo's "Bundle React Native code and images" phase is given a source
 * map (`SOURCEMAP_FILE`, which React Native's script otherwise leaves unset)
 * and Plovent's composer (`COMPOSE_SOURCEMAP_PATH`, keeping any other the
 * phase named), and after React Native's script, Plovent's upload. Android:
 * the app's `build.gradle` applies `tooling/plovent.gradle`, which uploads
 * after each release bundle is made; React Native writes Android's maps
 * unasked. Both run `native-build.ts` from the package's `dist/`.
 *
 * And the app's privacy manifest (`ios.privacyManifests`, which Expo writes
 * into `PrivacyInfo.xcprivacy` at prebuild) is given what the client collects
 * (`COLLECTED_DATA`), each type the app declares itself left as it says it;
 * `privacyManifest: false` in the plugin's options leaves it to the app.
 *
 * The approach is posthog-react-native's (`expoconfig.ts` in posthog-js,
 * MIT): the same build phase found by its name, its script read and written
 * as the pbxproj keeps it (a JSON string), and React Native's line found by
 * its pattern. Plovent's lines go around that line, not into it, so another
 * plugin that wraps it still can. Running the plugin again changes nothing.
 */

import { createRequire } from "node:module";
import { join } from "node:path";

/** The phase Expo's template bundles in, by the name Xcode shows. */
export const BUNDLE_PHASE = "Bundle React Native code and images";

/** React Native's bundling line: `packager/` or `scripts/react-native-xcode.sh`, not an assignment. */
const REACT_NATIVE_XCODE_LINE =
	/^([ \t]*)(?![A-Za-z_][A-Za-z0-9_]*=)([^\n]*(?:packager|scripts)\/react-native-xcode\.sh\b[^\n]*)$/mu;

const MARKER = "@plovent/react-native";

/** Where the package's built steps are, found from the app's own `node_modules`. */
const STEPS_DIR = `"$("$NODE_BINARY" --print "require('path').join(require('path').dirname(require.resolve('@plovent/react-native/package.json', { paths: [process.env.PROJECT_ROOT || process.cwd()] })), 'dist')")"`;

/**
 * The bundle phase's script with Plovent's lines around React Native's;
 * undefined where it has no such line. Unchanged where they are there already.
 */
export function withPloventInBundlePhase(script: string): string | undefined {
	if (script.includes(MARKER)) return script;
	const match = REACT_NATIVE_XCODE_LINE.exec(script);
	if (!match) return undefined;
	const [line, indent = ""] = match;
	const before = [
		`# ${MARKER}: Hermes source maps, composed with their chunk id and uploaded.`,
		`PLOVENT_STEPS=${STEPS_DIR}`,
		'export SOURCEMAP_FILE="${SOURCEMAP_FILE:-$DERIVED_FILE_DIR/main.jsbundle.map}"',
		'export PLOVENT_COMPOSE_SOURCEMAP_PATH="${COMPOSE_SOURCEMAP_PATH:-}"',
		'export COMPOSE_SOURCEMAP_PATH="$PLOVENT_STEPS/compose-source-maps.js"',
	];
	const after = [
		"PLOVENT_BUNDLED=$?",
		'if [ "$PLOVENT_BUNDLED" -ne 0 ]; then exit "$PLOVENT_BUNDLED"; fi',
		'"$NODE_BINARY" "$PLOVENT_STEPS/build-step.js" xcode',
	];
	const indented = (lines: string[]) => lines.map((one) => `${indent}${one}`).join("\n");
	const at = match.index;
	return `${script.slice(0, at)}${indented(before)}\n${line}\n${indented(after)}${script.slice(at + line.length)}`;
}

/** The line that applies Plovent's Gradle script, found from the app's own `node_modules`. */
export const APPLY_GRADLE = `apply from: new File(["node", "--print", "require('path').join(require('path').dirname(require.resolve('@plovent/react-native/package.json')), 'tooling', 'plovent.gradle')"].execute(null, rootDir).text.trim())`;

/** The app's `build.gradle` applying Plovent's script last; unchanged where it does already. */
export function withPloventInAppBuildGradle(contents: string): string {
	if (contents.includes("plovent.gradle")) return contents;
	return `${contents.replace(/\s*$/u, "")}\n\n// ${MARKER}: Hermes source maps uploaded after each release bundle.\n${APPLY_GRADLE}\n`;
}

/** An Xcode project as `xcode` reads it, as much of it as the plugin uses. */
interface XcodeProject {
	pbxItemByComment(comment: string, section: string): { shellScript?: unknown } | undefined;
}

type Config = Record<string, unknown>;
type Mod<Results> = (config: Config & { modResults: Results }) => Config | Promise<Config>;

interface ConfigPlugins {
	withXcodeProject(config: Config, action: Mod<XcodeProject>): Config;
	withAppBuildGradle(config: Config, action: Mod<{ language: string; contents: string }>): Config;
}

const warn = (message: string) => console.warn(`[${MARKER}] ${message}`);

/** A data type the app collects, as Apple's privacy manifest declares it (`NSPrivacyCollectedDataTypes`). */
export interface CollectedDataType {
	NSPrivacyCollectedDataType: string;
	NSPrivacyCollectedDataTypeLinked: boolean;
	NSPrivacyCollectedDataTypeTracking: boolean;
	NSPrivacyCollectedDataTypePurposes: string[];
}

const ANALYTICS = "NSPrivacyCollectedDataTypePurposeAnalytics";
const APP_FUNCTIONALITY = "NSPrivacyCollectedDataTypePurposeAppFunctionality";

/**
 * What the client collects unless told not to: the id it keeps on the device,
 * screens and the app's launches, the app's own events, the errors nothing
 * caught and those the app reports, and the coarse location a deployment
 * places each event at by its address. Each is linked to the person, as
 * `identify` joins their events to them, and none is used for tracking. The
 * person's own id (User ID) is the app's to declare, where it calls `identify`.
 */
export const COLLECTED_DATA: readonly CollectedDataType[] = (
	[
		["DeviceID", ANALYTICS],
		["ProductInteraction", ANALYTICS],
		["OtherUsageData", ANALYTICS],
		["CrashData", APP_FUNCTIONALITY],
		["OtherDiagnosticData", APP_FUNCTIONALITY],
		["CoarseLocation", ANALYTICS],
	] as const
).map(([type, purpose]) => ({
	NSPrivacyCollectedDataType: `NSPrivacyCollectedDataType${type}`,
	NSPrivacyCollectedDataTypeLinked: true,
	NSPrivacyCollectedDataTypeTracking: false,
	NSPrivacyCollectedDataTypePurposes: [purpose],
}));

/**
 * The app's privacy manifest with what the client collects: each type the app
 * declares already left as it says it, and the rest of the manifest as it is.
 */
export function withCollectedData(
	manifests: Readonly<Record<string, unknown>> | undefined,
): Record<string, unknown> {
	const listed = manifests?.NSPrivacyCollectedDataTypes;
	const declared: unknown[] = Array.isArray(listed) ? listed : [];
	const named = new Set(
		declared.map((entry) =>
			typeof entry === "object" && entry !== null
				? (entry as { NSPrivacyCollectedDataType?: unknown }).NSPrivacyCollectedDataType
				: undefined,
		),
	);
	const added = COLLECTED_DATA.filter((entry) => !named.has(entry.NSPrivacyCollectedDataType)).map(
		(entry) => ({
			...entry,
			NSPrivacyCollectedDataTypePurposes: [...entry.NSPrivacyCollectedDataTypePurposes],
		}),
	);
	return { ...manifests, NSPrivacyCollectedDataTypes: [...declared, ...added] };
}

/** The plugin's options, given in `app.json` as `["@plovent/react-native", { … }]`. */
export interface PloventPluginOptions {
	/** Whether the plugin adds what the client collects to the app's privacy manifest: yes unless false. */
	privacyManifest?: boolean;
}

/** The app's config with what the client collects in its privacy manifest, unless the options say not to. */
export function withPloventPrivacy(config: Config, options: PloventPluginOptions = {}): Config {
	if (options.privacyManifest === false) return config;
	const ios = (config.ios ?? {}) as Record<string, unknown>;
	const manifests = ios.privacyManifests as Record<string, unknown> | undefined;
	return { ...config, ios: { ...ios, privacyManifests: withCollectedData(manifests) } };
}

/** The Xcode half: the bundle phase found and its script rewritten. */
export function addToXcodeProject(project: XcodeProject): void {
	const phase = project.pbxItemByComment(BUNDLE_PHASE, "PBXShellScriptBuildPhase");
	if (typeof phase?.shellScript !== "string") {
		warn(`no '${BUNDLE_PHASE}' build phase, so iOS source maps are not uploaded.`);
		return;
	}
	const script = JSON.parse(phase.shellScript) as string;
	const changed = withPloventInBundlePhase(script);
	if (changed === undefined) {
		warn(`'${BUNDLE_PHASE}' runs no react-native-xcode.sh, so iOS source maps are not uploaded.`);
		return;
	}
	phase.shellScript = JSON.stringify(changed);
}

/**
 * Expo's own plugin helpers, from the app, which depends on `expo`: this
 * package does not, so an app's one Expo is the one used.
 */
function configPlugins(config: Config): ConfigPlugins {
	const internal = config._internal as { projectRoot?: unknown } | undefined;
	const root = typeof internal?.projectRoot === "string" ? internal.projectRoot : process.cwd();
	return createRequire(join(root, "package.json"))("expo/config-plugins") as ConfigPlugins;
}

const withPlovent = (config: Config, options?: PloventPluginOptions): Config => {
	const plugins = configPlugins(config);
	const ios = plugins.withXcodeProject(withPloventPrivacy(config, options ?? {}), (mod) => {
		addToXcodeProject(mod.modResults);
		return mod;
	});
	return plugins.withAppBuildGradle(ios, (mod) => {
		if (mod.modResults.language !== "groovy") {
			warn("the app's build.gradle is not Groovy, so Android source maps are not uploaded.");
			return mod;
		}
		mod.modResults.contents = withPloventInAppBuildGradle(mod.modResults.contents);
		return mod;
	});
};

export default withPlovent;
