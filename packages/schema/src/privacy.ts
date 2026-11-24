/**
 * Who runs a site, and how to reach them about their data, as its privacy
 * notice names them (API.md §5.46): checked alike where a project's settings
 * set them and where a deployment's `PROJECTS` does.
 */

/** The longest a controller's name may be. */
export const PRIVACY_CONTROLLER_MAX = 200;
/** The longest a contact may be. */
export const PRIVACY_CONTACT_MAX = 300;

const EMAIL = /^[^\s@<>()[\]",;:\\]+@[^\s@<>()[\]",;:\\]+\.[A-Za-z]{2,}$/u;
// oxlint-disable-next-line no-control-regex
const CONTROL = /[\x00-\x1f\x7f-\x9f]/u;

/** Why a controller's name is not one, as the notice writes it in its text; null where it is. */
export function privacyControllerProblem(value: string): string | null {
	if (value.trim() === "" || value.length > PRIVACY_CONTROLLER_MAX) {
		return `a name of 1 to ${PRIVACY_CONTROLLER_MAX} characters`;
	}
	if (CONTROL.test(value) || /[`*[\]<>]/u.test(value)) {
		return "plain text on one line, with no `, *, [, ], < or >";
	}
	return null;
}

/** What a contact is: an email address, or a page's URL. */
export function privacyContactKind(value: string): "email" | "url" | null {
	if (value.length > PRIVACY_CONTACT_MAX || /\s|[()]/u.test(value)) return null;
	if (EMAIL.test(value)) return "email";
	try {
		const url = new URL(value);
		return (url.protocol === "https:" || url.protocol === "http:") && url.hostname !== ""
			? "url"
			: null;
	} catch {
		return null;
	}
}

/** Why a contact is not one; null where it is. */
export function privacyContactProblem(value: string): string | null {
	return privacyContactKind(value)
		? null
		: `an email address, or an http or https URL with no spaces or parentheses, of up to ${PRIVACY_CONTACT_MAX} characters`;
}

/**
 * Where consent to advertising is an opt-out, not an opt-in (API.md §5.63):
 * Switzerland, whose Telecommunications Act (Art. 45c(b)) lets a site
 * process data on the visitor's device given information and a free way to
 * refuse, so a visitor counted with cookies there is sent to the site's ad
 * platforms unless they refused it. Plovent's banner asks the question
 * there ticked (remote config's `consent.advertising_opt_out`), the
 * conversions destinations send an event that says nothing of it, and one
 * that says `ad_consent: false`, unticked, never. The 2026-11-24 legal
 * research found every other country that asks consent requires it for
 * ad measurement.
 */
export const AD_OPT_OUT_COUNTRIES: readonly string[] = ["CH"];

/**
 * The ad platforms a project's conversions destinations send to (API.md
 * §5.63), by the template each is made from, under the name a visitor knows
 * them by: what remote config's `consent.advertising_partners` names for the
 * consent banner's question about advertising (§5.46), and what the privacy
 * notice names as recipients. `@plovent/destinations` holds every
 * conversions template it has to a name here, in its tests, so a new
 * platform is never sent to unnamed.
 */
export const AD_PARTNERS: Readonly<Record<string, string>> = {
	"template-google-conversions": "Google Ads",
	"template-meta-conversions": "Meta",
	"template-microsoft-conversions": "Microsoft Advertising",
	"template-openai-conversions": "OpenAI",
};

/** A hog function as far as `adPartnerTemplatesOf` reads it. */
export interface AdPartnerFunction {
	readonly template_id?: unknown;
	readonly enabled?: unknown;
	readonly deleted?: unknown;
}

/**
 * The templates of a project's ad conversions destinations that run
 * (enabled, not deleted), each once, in `AD_PARTNERS`' order: where there
 * is any, Plovent's consent banner asks about advertising too.
 */
export function adPartnerTemplatesOf(functions: readonly AdPartnerFunction[]): string[] {
	const running = new Set(
		functions
			.filter((fn) => fn.enabled === true && fn.deleted !== true)
			.map((fn) => fn.template_id),
	);
	return Object.keys(AD_PARTNERS).filter((template) => running.has(template));
}

/** The names of the ad platforms a project's running conversions destinations send to (`adPartnerTemplatesOf`). */
export function adPartnersOf(functions: readonly AdPartnerFunction[]): string[] {
	return adPartnerTemplatesOf(functions).map((template) => AD_PARTNERS[template] as string);
}
