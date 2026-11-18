/**
 * Each ad platform's own normalisation and hashing of what a conversion
 * says of a person, never one shared hash: the rules differ on Gmail's
 * dots, on a phone's `+`, on names' spaces and on hex or Base64, and a hash
 * made by another platform's rule matches no one. Each rule is the
 * platform's formatting page as read on 2026-11-18:
 *
 * - **Meta** ([customer information parameters](https://developers.facebook.com/docs/marketing-api/conversions-api/parameters/customer-information-parameters)):
 *   emails trimmed and lower-cased; phones digits only with the country
 *   code, no `+` and no leading zeros; names, city and state lower-cased with
 *   no punctuation (UTF-8 kept); zip lower-cased with no spaces or dashes,
 *   five digits in the US; country two lower-case letters. SHA-256, hex.
 * - **Google** (Data Manager's [formatting](https://developers.google.com/data-manager/api/devguides/concepts/formatting)):
 *   emails trimmed and lower-cased, and at `gmail.com` and `googlemail.com`
 *   only, the local part's dots and `+…` removed; phones E.164 with the `+`;
 *   names trimmed and lower-cased, a title or suffix ("Mrs.", "Jr.")
 *   removed; region and postal code not hashed. SHA-256, hex (`HEX`).
 * - **OpenAI** ([Conversions API](https://developers.openai.com/ads/conversions-api.md)):
 *   emails trimmed and lower-cased, no Gmail rule; phones 8 to 15 digits,
 *   no `+`, no leading zeros; names lower-cased with whitespace and ASCII
 *   punctuation removed, other characters kept. SHA-256, lower-case hex.
 * - **Microsoft** ([UET Conversions API](https://learn.microsoft.com/en-us/advertising/guides/uet-conversion-api-integration)):
 *   emails trimmed, the local part's dots and `+alias` removed at every
 *   domain, then lower-cased; phones E.164 with the `+`. SHA-256,
 *   lower-case hex.
 *
 * A phone written without its country (no `+`, no `00`) is used only where
 * the destination names one (`phone_country_code`), its trunk zero dropped:
 * no platform can match a number whose country is guessed.
 */

/** SHA-256 of the UTF-8 text, as lower-case hex. */
export async function sha256Hex(text: string): Promise<string> {
	const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(text));
	return [...new Uint8Array(digest)].map((byte) => byte.toString(16).padStart(2, "0")).join("");
}

/** A value hashed already: 64 hex characters, as each platform's hash is written. */
export const isSha256Hex = (value: string): boolean => /^[0-9a-f]{64}$/i.test(value);

const EMAIL = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

/** Trimmed and lower-cased, where it reads as an email at all. */
function plainEmail(raw: string): string | null {
	const email = raw.trim().toLowerCase();
	return EMAIL.test(email) ? email : null;
}

/** Digits and a country, as E.164 without its `+`; null where the country is not known or the length is not a phone's. */
function e164Digits(raw: string, countryCode?: string): string | null {
	const text = raw.trim();
	let digits: string;
	if (text.startsWith("+")) digits = text.replace(/\D/g, "");
	else if (/^\s*00/.test(text)) digits = text.replace(/\D/g, "").slice(2);
	else {
		const code = countryCode?.replace(/\D/g, "") ?? "";
		if (code === "") return null;
		digits = code + text.replace(/\D/g, "").replace(/^0+/, "");
	}
	digits = digits.replace(/^0+/, "");
	return digits.length >= 8 && digits.length <= 15 ? digits : null;
}

/** Letters and digits of any script, lower-cased: what Meta keeps of a name, a city or a state. */
const lettersAndDigits = (raw: string) =>
	raw
		.trim()
		.toLowerCase()
		.replace(/[^\p{L}\p{N}]/gu, "");

/** Meta's rules: hashed where Meta hashes, as Meta's examples have them. */
export const meta = {
	email: plainEmail,
	phone: (raw: string, countryCode?: string) => e164Digits(raw, countryCode),
	/** `Mary` → `mary`, `Valéry` → `valéry`, `정` as it is. */
	name: (raw: string) => lettersAndDigits(raw) || null,
	city: (raw: string) => lettersAndDigits(raw) || null,
	state: (raw: string) => lettersAndDigits(raw) || null,
	/** `M1 1AE` → `m11ae`; a US zip's first five digits. */
	zip(raw: string, country?: string): string | null {
		const zip = raw.trim().toLowerCase().replace(/[\s-]/g, "");
		if (zip === "") return null;
		return country?.toLowerCase() === "us" && /^\d{5}/.test(zip) ? zip.slice(0, 5) : zip;
	},
	country: (raw: string) => {
		const code = raw.trim().toLowerCase();
		return /^[a-z]{2}$/.test(code) ? code : null;
	},
} as const;

const GMAIL_DOMAINS = new Set(["gmail.com", "googlemail.com"]);

const NAME_PREFIXES = /^(?:mr|mrs|ms|miss|mx|dr|prof|sir|dame)\.?\s+/;
const NAME_SUFFIXES = /,?\s+(?:jr|sr|ii|iii|iv|phd|md|esq)\.?$/;

/** Google's rules. */
export const google = {
	/** `cloudy.sanfrancisco+shopping@gmail.com` → `cloudysanfrancisco@gmail.com`; elsewhere only lower-cased. */
	email(raw: string): string | null {
		const email = plainEmail(raw);
		if (email === null) return null;
		const at = email.lastIndexOf("@");
		const local = email.slice(0, at);
		const domain = email.slice(at + 1);
		if (!GMAIL_DOMAINS.has(domain)) return email;
		const kept = local.split("+")[0]?.replace(/\./g, "") ?? "";
		return kept === "" ? null : `${kept}@${domain}`;
	},
	/** `(800)555-0100` in the US → `+18005550100`. */
	phone: (raw: string, countryCode?: string) => {
		const digits = e164Digits(raw, countryCode);
		return digits === null ? null : `+${digits}`;
	},
	/** Lower-cased and trimmed, "Mrs." and "Jr." removed. */
	name: (raw: string) =>
		raw.trim().toLowerCase().replace(NAME_PREFIXES, "").replace(NAME_SUFFIXES, "").trim() || null,
	/** Two letters, not hashed. */
	region: (raw: string) => {
		const code = raw.trim().toUpperCase();
		return /^[A-Z]{2}$/.test(code) ? code : null;
	},
	/** Not hashed; a US code's five digits or five and four. */
	postal: (raw: string) => raw.trim() || null,
} as const;

/** ASCII punctuation, which OpenAI removes from names with whitespace. */
const ASCII_PUNCTUATION = /[!-/:-@[-`{-~]/g;

/** OpenAI's rules. */
export const openai = {
	email: plainEmail,
	/** `+1 (415) 555-2671` → `14155552671`. */
	phone: (raw: string, countryCode?: string) => e164Digits(raw, countryCode),
	/** `Mary Jane` → `maryjane`, `O'Connor` → `oconnor`, `José` → `josé`. */
	name: (raw: string) =>
		raw.toLowerCase().replace(/\s+/g, "").replace(ASCII_PUNCTUATION, "") || null,
} as const;

/** Microsoft's rules. */
export const microsoft = {
	/** Dots and `+alias` gone from the local part at every domain, then lower-cased. */
	email(raw: string): string | null {
		const trimmed = raw.trim();
		const at = trimmed.lastIndexOf("@");
		if (at <= 0) return null;
		const local = (trimmed.slice(0, at).split("+")[0] ?? "").replace(/\./g, "");
		return local === "" ? null : plainEmail(`${local}@${trimmed.slice(at + 1)}`);
	},
	/** E.164 with its `+`: `+14255551234`. */
	phone: (raw: string, countryCode?: string) => {
		const digits = e164Digits(raw, countryCode);
		return digits === null ? null : `+${digits}`;
	},
	/** Microsoft's click id: a UUID written without its hyphens, lower-cased. */
	clickId: (raw: string) => {
		const id = raw.trim().toLowerCase().replace(/-/g, "");
		return /^[0-9a-f]{32}$/.test(id) ? id : null;
	},
} as const;
