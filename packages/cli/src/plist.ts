/**
 * An iOS app's release coordinates from its Info.plist, as posthog-cli reads
 * them for `--info-plist` (`cli/src/utils/xcode.rs` in PostHog's repository,
 * MIT): `CFBundleIdentifier`, `CFBundleShortVersionString` and
 * `CFBundleVersion`, each a literal or exactly one build setting, `$(NAME)` or
 * `${NAME}`, read from the build's environment; else `PRODUCT_BUNDLE_IDENTIFIER`,
 * `MARKETING_VERSION` and `CURRENT_PROJECT_VERSION` from it. A value that
 * mixes text and a setting, or a setting naming another, is not guessed at.
 *
 * Only the XML form is read, the one an Xcode project keeps in its sources;
 * the binary one Xcode writes into a built app is refused in words.
 */

import { readFileSync } from "node:fs";

export interface PlistRelease {
	/** `CFBundleIdentifier`: the app's namespace, as `$app_namespace` names it. */
	name?: string;
	/** `CFBundleShortVersionString`: `$app_version`. */
	version?: string;
	/** `CFBundleVersion`: `$app_build`. */
	build?: string;
}

type Env = Record<string, string | undefined>;

export class PlistError extends Error {
	override readonly name = "PlistError";
}

/** The top-level strings of an XML property list's root dictionary, by key. */
export function plistStrings(text: string): Map<string, string> {
	if (text.startsWith("bplist")) {
		throw new PlistError(
			"Info.plist is a binary property list, which is not read here: name the project's own Info.plist (its INFOPLIST_FILE), or pass --release-name, --release-version and --build",
		);
	}
	const out = new Map<string, string>();
	const tag = /<(\/?)([A-Za-z]+)(\s*\/)?>|<\?[^>]*\?>|<!--[\s\S]*?-->|<!DOCTYPE[^>]*>/gu;
	let depth = 0;
	let key: string | undefined;
	let match: RegExpExecArray | null;
	while ((match = tag.exec(text)) !== null) {
		const [, closing, name, selfClosing] = match;
		if (name === undefined) continue;
		if (name === "plist") continue;
		const container = name === "dict" || name === "array";
		if (selfClosing) {
			if (depth === 1) key = undefined;
			continue;
		}
		if (closing) {
			if (container) depth--;
			continue;
		}
		if (container) {
			if (depth === 1) key = undefined;
			depth++;
			continue;
		}
		const end = text.indexOf(`</${name}>`, tag.lastIndex);
		if (end === -1) throw new PlistError(`Info.plist has a <${name}> that never closes`);
		const value = unescape(text.slice(tag.lastIndex, end));
		tag.lastIndex = end + name.length + 3;
		if (depth !== 1) continue;
		if (name === "key") key = value;
		else {
			if (name === "string" && key !== undefined) out.set(key, value);
			key = undefined;
		}
	}
	return out;
}

const ENTITIES: Record<string, string> = {
	amp: "&",
	lt: "<",
	gt: ">",
	quot: '"',
	apos: "'",
};

function unescape(text: string): string {
	return text.replace(/&(#x[0-9a-fA-F]+|#[0-9]+|[a-z]+);/gu, (whole, entity: string) => {
		if (entity.startsWith("#x")) return String.fromCodePoint(Number.parseInt(entity.slice(2), 16));
		if (entity.startsWith("#")) return String.fromCodePoint(Number.parseInt(entity.slice(1), 10));
		return ENTITIES[entity] ?? whole;
	});
}

/** A value with no build setting left in it, or none. */
function literal(value: string): string | undefined {
	return value !== "" && !value.includes("$(") && !value.includes("${") ? value : undefined;
}

/** `$(NAME)` or `${NAME}`, alone: the setting's name. */
function exactSetting(value: string): string | undefined {
	const inner =
		value.startsWith("$(") && value.endsWith(")")
			? value.slice(2, -1)
			: value.startsWith("${") && value.endsWith("}")
				? value.slice(2, -1)
				: undefined;
	return inner !== undefined && /^[A-Za-z0-9_]+$/u.test(inner) ? inner : undefined;
}

function fromEnv(name: string, env: Env): string | undefined {
	const value = env[name];
	return value === undefined ? undefined : literal(value);
}

/** `resolve_build_setting_value`. */
export function resolveBuildSetting(value: string | undefined, env: Env): string | undefined {
	if (value === undefined) return undefined;
	const setting = exactSetting(value);
	return setting !== undefined ? fromEnv(setting, env) : literal(value);
}

/** The release fields of the Info.plist at `path`, with the build's settings from `env`. */
export function plistRelease(path: string, env: Env): PlistRelease {
	let text: string;
	try {
		text = readFileSync(path, "utf8");
	} catch {
		throw new PlistError(`Info.plist not found at ${path}`);
	}
	const strings = plistStrings(text);
	const name =
		resolveBuildSetting(strings.get("CFBundleIdentifier"), env) ??
		fromEnv("PRODUCT_BUNDLE_IDENTIFIER", env);
	const version =
		resolveBuildSetting(strings.get("CFBundleShortVersionString"), env) ??
		fromEnv("MARKETING_VERSION", env);
	const build =
		resolveBuildSetting(strings.get("CFBundleVersion"), env) ??
		fromEnv("CURRENT_PROJECT_VERSION", env);
	return {
		...(name ? { name } : {}),
		...(version ? { version } : {}),
		...(build ? { build } : {}),
	};
}
