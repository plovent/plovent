/**
 * A brand pack: `plovent/brand.json` in a site's repository (API.md §5.53).
 * The repository is its source: the
 * `capturing-brand` skill writes it, a pull request reviews it, `plovent
 * brand push` uploads it (`PUT /v0/brand`), and the deployment keeps it,
 * versioned by its content hash, for the agent that drafts a slot's variants
 * (`get_brand`) and for the lints that check them (`lint.ts`). Staying on
 * brand comes from the slot's schema, token enums and those lints, never
 * from wording a prompt: the pack is data the gates read.
 *
 * ```json
 * {
 *   "format": 1,
 *   "name": "Acme",
 *   "tokens": { "color": { "$type": "color", "brand": { "$value": { "colorSpace": "srgb", "components": [1, 0.37, 0.12], "hex": "#ff5e1f" } } } },
 *   "components": ["hero", "pricing.cta"],
 *   "voice": {
 *     "language": "en",
 *     "summary": "Plain, warm, specific. Numbers over adjectives.",
 *     "samples": { "headline": ["Analytics that live in your Cloudflare account", "…"] },
 *     "do": ["Name the outcome"], "dont": ["Exclamation marks"],
 *     "banned": ["revolutionary", "synergy"],
 *     "claims": { "phrases": ["carbon neutral"], "substantiated": [{ "phrase": "SOC 2 Type II", "evidence": "https://acme.com/trust" }] },
 *     "reading_level": { "max_grade": 8 }
 *   },
 *   "links": { "allow": ["acme.com", "*.acme.com", "docs.acme.dev"] },
 *   "assets": { "logo": { "kind": "logo", "src": "public/logo.svg", "alt": "Acme" } }
 * }
 * ```
 *
 * - `tokens` is a DTCG 2025.10 document (`dtcg.ts`): colour, typography,
 *   spacing and radius as the site's stylesheet has them (`extract.ts`).
 * - `components` names the slots the brand covers, by key (the slot catalogue's, API.md §5.52).
 * - `voice.samples` holds real copy, 5 to 10 a kind: a slot's key, or a role
 *   such as `headline`, `cta` or `body`. Fewer or more is a warning.
 * - `banned` phrases fail a variant; `claims.phrases`, beside the defaults
 *   unless `claims.defaults` is false, warn that they need substantiation,
 *   and `claims.substantiated` names the ones the brand can back.
 * - `links.allow` is where a variant may link, beside the project's own hosts.
 * - `assets` are repository paths or `https:` URLs, by name.
 *
 * A pack is strict: a name it does not know is a problem, so a typo is
 * caught rather than read as nothing. Its version is the SHA-256 of its
 * canonical JSON (`brandHash`): keys sorted, no whitespace, as sent.
 */

import { type DtcgType, type FlatToken, type Problem, readTokens } from "./dtcg.ts";

/** The format this module reads. */
export const BRAND_FORMAT = 1;

/** A pack at most, as canonical JSON. */
export const BRAND_BYTES = 262_144;

/** A slot's key or a copy kind: letters, digits, `_`, `.` and `-`, up to 100 (as the slot catalogue's keys). */
export const BRAND_KEY = /^[A-Za-z0-9][A-Za-z0-9_.-]{0,99}$/u;

/** The samples a kind should have: fewer or more is a warning, never a refusal. */
export const SAMPLES_WANTED = { min: 5, max: 10 } as const;

export const ASSET_KINDS = ["logo", "icon", "image", "font", "other"] as const;

export interface BrandClaims {
	/** Whether Plovent's default claims list is read too (`lint.ts`'s `DEFAULT_CLAIMS`): true unless false. */
	defaults?: boolean;
	/** More phrases that need substantiation. */
	phrases?: string[];
	/** Claims the brand can back, and with what: a match inside one is no finding. */
	substantiated?: Array<{ phrase: string; evidence: string }>;
}

export interface BrandVoice {
	/** BCP 47; `en` unless set. The reading level is measured only in English. */
	language?: string;
	/** The voice in a paragraph, for the agent. */
	summary?: string;
	/** Real copy by kind: a slot's key, or a role (`headline`, `cta`, `body`). */
	samples?: Record<string, string[]>;
	do?: string[];
	dont?: string[];
	/** Phrases a variant may never hold: a failed lint. */
	banned?: string[];
	claims?: BrandClaims;
	reading_level?: { max_grade: number };
}

export interface BrandAsset {
	kind: (typeof ASSET_KINDS)[number];
	/** A path in the repository, or an `https:` URL. */
	src: string;
	alt?: string;
	/** The file's SHA-256, hex, where known. */
	sha256?: string;
}

export interface BrandPack {
	$schema?: string;
	format: typeof BRAND_FORMAT;
	name: string;
	tokens: Record<string, unknown>;
	components?: string[];
	voice?: BrandVoice;
	links?: { allow: string[] };
	assets?: Record<string, BrandAsset>;
	$extensions?: Record<string, unknown>;
}

export interface BrandCheck {
	/** The pack, where nothing refuses it. */
	pack: BrandPack | null;
	/** What refuses it, each at a JSON Pointer. */
	problems: Problem[];
	/** What it should have, and is taken without. */
	warnings: Problem[];
	/** Its tokens, flattened, where they read. */
	tokens: Map<string, FlatToken>;
}

const isObject = (value: unknown): value is Record<string, unknown> =>
	typeof value === "object" && value !== null && !Array.isArray(value);

/** JSON with every object's keys sorted and nothing undefined: what a pack's hash is taken over. */
export function canonicalJson(value: unknown): string {
	if (Array.isArray(value))
		return `[${value.map((item) => canonicalJson(item ?? null)).join(",")}]`;
	if (isObject(value)) {
		const keys = Object.keys(value)
			.filter((key) => value[key] !== undefined)
			.sort();
		return `{${keys.map((key) => `${JSON.stringify(key)}:${canonicalJson(value[key])}`).join(",")}}`;
	}
	return JSON.stringify(value ?? null);
}

/** A pack's version: SHA-256 of its canonical JSON, hex. */
export async function brandHash(pack: unknown): Promise<string> {
	const bytes = new TextEncoder().encode(canonicalJson(pack));
	const digest = await crypto.subtle.digest("SHA-256", bytes);
	return [...new Uint8Array(digest)].map((b) => b.toString(16).padStart(2, "0")).join("");
}

/** A host as the allow-list keeps it: lower case, no port, `*.` kept. Null where it is no host. */
export function allowedHostOf(entry: string): string | null {
	let text = entry.trim().toLowerCase();
	if (text === "") return null;
	const wild = text.startsWith("*.");
	if (wild) text = text.slice(2);
	if (/^[a-z][a-z0-9+.-]*:\/\//u.test(text)) {
		try {
			const url = new URL(text);
			if (url.protocol !== "https:" && url.protocol !== "http:") return null;
			text = url.hostname;
		} catch {
			return null;
		}
	}
	text = text.replace(/\/.*$/u, "").replace(/:\d+$/u, "").replace(/\.$/u, "");
	if (!/^[a-z0-9-]+(\.[a-z0-9-]+)*$/u.test(text) && !/^\[[0-9a-f:.]+\]$/u.test(text)) return null;
	return wild ? `*.${text}` : text;
}

interface Field {
	min?: number;
	max?: number;
	items?: number;
}

/**
 * Checks a pack: refused for a problem (an unknown name, a wrong type, a
 * value past its limit, a token DTCG refuses), warned for what it should
 * have (5 to 10 samples a kind, a logo, colour tokens).
 */
export function checkBrand(value: unknown): BrandCheck {
	const problems: Problem[] = [];
	const warnings: Problem[] = [];
	const fail = (path: string, message: string) => problems.push({ path, message });
	if (!isObject(value)) {
		fail("", "a brand pack is a JSON object");
		return { pack: null, problems, warnings, tokens: new Map() };
	}
	const size = new TextEncoder().encode(canonicalJson(value)).length;
	if (size > BRAND_BYTES) {
		fail(
			"",
			`the pack is ${size} bytes as canonical JSON, past ${BRAND_BYTES}: keep long copy out of it`,
		);
		return { pack: null, problems, warnings, tokens: new Map() };
	}
	const known = (object: Record<string, unknown>, at: string, names: readonly string[]) => {
		for (const key of Object.keys(object)) {
			if (!names.includes(key))
				fail(`${at}/${key}`, `\`${key}\` is not part of ${at === "" ? "a brand pack" : at}`);
		}
	};
	const text = (v: unknown, at: string, limits: Field = {}): v is string => {
		const { min = 1, max = 2_000 } = limits;
		if (typeof v !== "string") {
			fail(at, "is a string");
			return false;
		}
		const length = [...v].length;
		if (length < min || length > max) {
			fail(
				at,
				min === max ? `is ${min} characters` : `is ${min} to ${max} characters, not ${length}`,
			);
			return false;
		}
		return true;
	};
	const texts = (v: unknown, at: string, limits: Field = {}): v is string[] => {
		if (!Array.isArray(v)) {
			fail(at, "is a list of strings");
			return false;
		}
		const most = limits.items ?? 100;
		if (v.length > most) {
			fail(at, `holds ${most} at most, not ${v.length}`);
			return false;
		}
		let ok = true;
		for (const [i, item] of v.entries()) ok = text(item, `${at}/${i}`, limits) && ok;
		return ok;
	};
	known(value, "", [
		"$schema",
		"format",
		"name",
		"tokens",
		"components",
		"voice",
		"links",
		"assets",
		"$extensions",
	]);
	if (value.$schema !== undefined) text(value.$schema, "/$schema", { max: 500 });
	if (value.format !== BRAND_FORMAT)
		fail("/format", `is ${BRAND_FORMAT}, the only format there is`);
	text(value.name, "/name", { max: 100 });
	if (value.$extensions !== undefined && !isObject(value.$extensions))
		fail("/$extensions", "is an object");

	let tokens = new Map<string, FlatToken>();
	if (!isObject(value.tokens)) {
		fail("/tokens", "is a DTCG design tokens document, an object of groups");
	} else {
		const read = readTokens(value.tokens, "/tokens");
		problems.push(...read.problems);
		tokens = read.tokens;
		if (![...tokens.values()].some((token) => token.type === "color")) {
			warnings.push({
				path: "/tokens",
				message: "no colour tokens: every colour a variant names will fail its lint",
			});
		}
	}

	if (
		value.components !== undefined &&
		texts(value.components, "/components", { max: 100, items: 500 })
	) {
		const seen = new Set<string>();
		for (const [i, key] of value.components.entries()) {
			if (!BRAND_KEY.test(key)) fail(`/components/${i}`, `\`${key}\` is not a slot key`);
			if (seen.has(key)) fail(`/components/${i}`, `\`${key}\` is listed twice`);
			seen.add(key);
		}
	}

	if (value.voice !== undefined) checkVoice(value.voice, fail, warnings, texts, text, known);
	else
		warnings.push({
			path: "/voice",
			message: "no voice: no copy samples, banned phrases or reading level",
		});

	if (value.links !== undefined) {
		if (!isObject(value.links)) fail("/links", "is an object: `allow`");
		else {
			known(value.links, "/links", ["allow"]);
			if (texts(value.links.allow, "/links/allow", { max: 300, items: 200 })) {
				for (const [i, entry] of value.links.allow.entries()) {
					if (allowedHostOf(entry) === null)
						fail(
							`/links/allow/${i}`,
							`\`${entry}\` is not a host, \`*.\` and a domain, or an http(s) origin`,
						);
				}
			}
		}
	}

	if (value.assets !== undefined) {
		if (!isObject(value.assets)) fail("/assets", "is an object of assets by name");
		else {
			const names = Object.keys(value.assets);
			if (names.length > 100) fail("/assets", `holds 100 at most, not ${names.length}`);
			for (const [name, asset] of Object.entries(value.assets)) {
				const at = `/assets/${name}`;
				if (!BRAND_KEY.test(name))
					fail(at, `\`${name}\` is not a name: letters, digits, \`_\`, \`.\` and \`-\``);
				if (!isObject(asset)) {
					fail(at, "is an object: `kind`, `src`, `alt` and `sha256`");
					continue;
				}
				known(asset, at, ["kind", "src", "alt", "sha256"]);
				if (!(ASSET_KINDS as readonly unknown[]).includes(asset.kind))
					fail(`${at}/kind`, `is one of ${ASSET_KINDS.join(", ")}`);
				if (text(asset.src, `${at}/src`, { max: 2_000 })) {
					const src = asset.src;
					const remote = /^[a-z][a-z0-9+.-]*:/iu.test(src);
					if (remote && !src.startsWith("https://"))
						fail(`${at}/src`, "is a path in the repository or an `https:` URL");
					if (!remote && (src.startsWith("/") || src.split(/[\\/]/u).includes(".."))) {
						fail(`${at}/src`, "is a path relative to the repository's root, never above it");
					}
				}
				if (asset.alt !== undefined) text(asset.alt, `${at}/alt`, { max: 500 });
				if (
					asset.sha256 !== undefined &&
					(typeof asset.sha256 !== "string" || !/^[0-9a-f]{64}$/u.test(asset.sha256))
				) {
					fail(`${at}/sha256`, "is 64 lower-case hex digits");
				}
			}
			if (!Object.values(value.assets).some((asset) => isObject(asset) && asset.kind === "logo")) {
				warnings.push({ path: "/assets", message: "no logo among the assets" });
			}
		}
	} else {
		warnings.push({ path: "/assets", message: "no assets: name the logo at least" });
	}

	return {
		pack: problems.length === 0 ? (value as unknown as BrandPack) : null,
		problems,
		warnings,
		tokens,
	};
}

function checkVoice(
	voice: unknown,
	fail: (path: string, message: string) => void,
	warnings: Problem[],
	texts: (v: unknown, at: string, limits?: Field) => v is string[],
	text: (v: unknown, at: string, limits?: Field) => v is string,
	known: (object: Record<string, unknown>, at: string, names: readonly string[]) => void,
) {
	if (!isObject(voice)) {
		fail("/voice", "is an object");
		return;
	}
	known(voice, "/voice", [
		"language",
		"summary",
		"samples",
		"do",
		"dont",
		"banned",
		"claims",
		"reading_level",
	]);
	if (voice.language !== undefined && text(voice.language, "/voice/language", { max: 35 })) {
		if (!/^[a-z]{2,3}(-[A-Za-z0-9]{2,8})*$/u.test(voice.language))
			fail("/voice/language", "is a BCP 47 tag: `en`, `en-GB`, `de`");
	}
	if (voice.summary !== undefined) text(voice.summary, "/voice/summary", { max: 2_000 });
	if (voice.samples === undefined) {
		warnings.push({
			path: "/voice/samples",
			message: "no copy samples: gather 5 to 10 real ones a kind",
		});
	} else if (!isObject(voice.samples)) {
		fail("/voice/samples", "is an object of copy samples by kind");
	} else {
		const kinds = Object.entries(voice.samples);
		if (kinds.length > 100) fail("/voice/samples", `holds 100 kinds at most, not ${kinds.length}`);
		for (const [kind, samples] of kinds) {
			const at = `/voice/samples/${kind}`;
			if (!BRAND_KEY.test(kind))
				fail(at, `\`${kind}\` is not a kind: a slot's key, or a role such as \`headline\``);
			if (!texts(samples, at, { max: 2_000, items: 20 })) continue;
			if (samples.length < SAMPLES_WANTED.min || samples.length > SAMPLES_WANTED.max) {
				warnings.push({
					path: at,
					message: `${samples.length} samples: ${SAMPLES_WANTED.min} to ${SAMPLES_WANTED.max} real ones show a voice best`,
				});
			}
		}
	}
	for (const list of ["do", "dont"] as const) {
		if (voice[list] !== undefined) texts(voice[list], `/voice/${list}`, { max: 500, items: 50 });
	}
	if (voice.banned !== undefined) texts(voice.banned, "/voice/banned", { max: 200, items: 500 });
	if (voice.claims !== undefined) {
		if (!isObject(voice.claims))
			fail("/voice/claims", "is an object: `defaults`, `phrases` and `substantiated`");
		else {
			const claims = voice.claims;
			known(claims, "/voice/claims", ["defaults", "phrases", "substantiated"]);
			if (claims.defaults !== undefined && typeof claims.defaults !== "boolean")
				fail("/voice/claims/defaults", "is true or false");
			if (claims.phrases !== undefined)
				texts(claims.phrases, "/voice/claims/phrases", { max: 200, items: 500 });
			if (claims.substantiated !== undefined) {
				if (!Array.isArray(claims.substantiated) || claims.substantiated.length > 200) {
					fail("/voice/claims/substantiated", "is a list of up to 200 `{phrase, evidence}`");
				} else {
					for (const [i, item] of claims.substantiated.entries()) {
						const at = `/voice/claims/substantiated/${i}`;
						if (!isObject(item)) {
							fail(at, "is `{phrase, evidence}`");
							continue;
						}
						known(item, at, ["phrase", "evidence"]);
						text(item.phrase, `${at}/phrase`, { max: 200 });
						text(item.evidence, `${at}/evidence`, { max: 2_000 });
					}
				}
			}
		}
	}
	if (voice.reading_level !== undefined) {
		const level = voice.reading_level;
		if (!isObject(level)) fail("/voice/reading_level", "is `{max_grade}`");
		else {
			known(level, "/voice/reading_level", ["max_grade"]);
			if (typeof level.max_grade !== "number" || !(level.max_grade >= 1 && level.max_grade <= 20)) {
				fail("/voice/reading_level/max_grade", "is a US school grade from 1 to 20");
			}
		}
	}
}

/** Each token type's paths, the deprecated left out, sorted: what a slot's schema may enumerate. */
export function tokenEnums(
	tokens: ReadonlyMap<string, FlatToken>,
): Partial<Record<DtcgType, string[]>> {
	const enums: Partial<Record<DtcgType, string[]>> = {};
	for (const token of tokens.values()) {
		if (token.deprecated) continue;
		(enums[token.type] ??= []).push(token.path);
	}
	for (const list of Object.values(enums)) list.sort();
	return enums;
}

/** A pack read once for its lints: its tokens, its hosts, its phrases. */
export interface PreparedBrand {
	pack: BrandPack;
	tokens: ReadonlyMap<string, FlatToken>;
	enums: Partial<Record<DtcgType, string[]>>;
	/** `links.allow`, as hosts. */
	hosts: string[];
}

/** A checked pack, ready for `lintSlotProps`; null where it is refused. */
export function prepareBrand(value: unknown): PreparedBrand | null {
	const checked = checkBrand(value);
	if (!checked.pack) return null;
	const hosts = (checked.pack.links?.allow ?? []).flatMap((entry) => allowedHostOf(entry) ?? []);
	return { pack: checked.pack, tokens: checked.tokens, enums: tokenEnums(checked.tokens), hosts };
}
