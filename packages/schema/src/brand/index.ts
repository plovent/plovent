/**
 * `@plovent/schema/brand`: a site's brand pack, `plovent/brand.json` (API.md
 * §5.53): its format and check (`format.ts`), its DTCG 2025.10 tokens
 * (`dtcg.ts`), the extractor that reads them out of a stylesheet
 * (`extract.ts`), and the lints a slot variant's props are held to
 * (`lint.ts`). Pure: the deployment, the `plovent` command and CI run the same.
 */

export {
	aliasPath,
	COLOUR_RANGES,
	COLOUR_SPACES,
	colourRangeProblem,
	type ColourSpace,
	DTCG_TYPES,
	type DtcgColour,
	type DtcgDimension,
	type DtcgType,
	type FlatToken,
	FONT_WEIGHT_NAMES,
	MAX_TOKENS,
	type Problem,
	readTokens,
	valueProblem,
} from "./dtcg.ts";
export {
	allowedHostOf,
	ASSET_KINDS,
	BRAND_BYTES,
	BRAND_FORMAT,
	BRAND_KEY,
	type BrandAsset,
	type BrandCheck,
	type BrandClaims,
	brandHash,
	type BrandPack,
	type BrandVoice,
	canonicalJson,
	checkBrand,
	prepareBrand,
	type PreparedBrand,
	SAMPLES_WANTED,
	tokenEnums,
} from "./format.ts";
export {
	evaluateCalc,
	parseCssColour,
	parseCssDimension,
	parseCssFontFamily,
	parseCssFontWeight,
	sameColour,
} from "./css.ts";
export { type Extracted, extractTokens, type Skipped } from "./extract.ts";
export {
	DEFAULT_CLAIMS,
	type Finding,
	LINT_IDS,
	type LintId,
	type LintInput,
	lintSlotProps,
	normalise,
	phraseAt,
	type Severity,
	worstOf,
} from "./lint.ts";
export { MIN_WORDS, type Readability, readability, syllables } from "./readability.ts";
