/**
 * The currencies revenue analytics converts between, as PostHog lists them
 * (`posthog/models/exchange_rate/currencies.py` at `938cae8f0d`, MIT): the
 * 152 codes a project's base currency may be, its exchange rates are kept
 * for, and a revenue amount may be converted from. Python names Turkey's
 * `TRY_`, a reserved word there; its code is `TRY`.
 */

export const CURRENCY_CODES = [
	"AED",
	"AFN",
	"ALL",
	"AMD",
	"ANG",
	"AOA",
	"ARS",
	"AUD",
	"AWG",
	"AZN",
	"BAM",
	"BBD",
	"BDT",
	"BGN",
	"BHD",
	"BIF",
	"BMD",
	"BND",
	"BOB",
	"BRL",
	"BSD",
	"BTC",
	"BTN",
	"BWP",
	"BYN",
	"BZD",
	"CAD",
	"CDF",
	"CHF",
	"CLP",
	"CNY",
	"COP",
	"CRC",
	"CVE",
	"CZK",
	"DJF",
	"DKK",
	"DOP",
	"DZD",
	"EGP",
	"ERN",
	"ETB",
	"EUR",
	"FJD",
	"GBP",
	"GEL",
	"GHS",
	"GIP",
	"GMD",
	"GNF",
	"GTQ",
	"GYD",
	"HKD",
	"HNL",
	"HRK",
	"HTG",
	"HUF",
	"IDR",
	"ILS",
	"INR",
	"IQD",
	"IRR",
	"ISK",
	"JMD",
	"JOD",
	"JPY",
	"KES",
	"KGS",
	"KHR",
	"KMF",
	"KRW",
	"KWD",
	"KYD",
	"KZT",
	"LAK",
	"LBP",
	"LKR",
	"LRD",
	"LSL",
	"LTL",
	"LVL",
	"LYD",
	"MAD",
	"MDL",
	"MGA",
	"MKD",
	"MMK",
	"MNT",
	"MOP",
	"MRU",
	"MTL",
	"MUR",
	"MVR",
	"MWK",
	"MXN",
	"MYR",
	"MZN",
	"NAD",
	"NGN",
	"NIO",
	"NOK",
	"NPR",
	"NZD",
	"OMR",
	"PAB",
	"PEN",
	"PGK",
	"PHP",
	"PKR",
	"PLN",
	"PYG",
	"QAR",
	"RON",
	"RSD",
	"RUB",
	"RWF",
	"SAR",
	"SBD",
	"SCR",
	"SDG",
	"SEK",
	"SGD",
	"SRD",
	"SSP",
	"STN",
	"SYP",
	"SZL",
	"THB",
	"TJS",
	"TMT",
	"TND",
	"TOP",
	"TRY",
	"TTD",
	"TWD",
	"TZS",
	"UAH",
	"UGX",
	"USD",
	"UYU",
	"UZS",
	"VES",
	"VND",
	"VUV",
	"WST",
	"XAF",
	"XCD",
	"XOF",
	"XPF",
	"YER",
	"ZAR",
	"ZMW",
] as const;

export type CurrencyCode = (typeof CURRENCY_CODES)[number];

const KNOWN: ReadonlySet<string> = new Set(CURRENCY_CODES);

/** Whether a code is one of the 152. */
export function isCurrencyCode(code: string): code is CurrencyCode {
	return KNOWN.has(code);
}

/** A project's base currency until it sets one: PostHog's `DEFAULT_CURRENCY`. */
export const DEFAULT_BASE_CURRENCY: CurrencyCode = "USD";

/**
 * The currencies Stripe counts in whole units, not hundredths
 * (`ZERO_DECIMAL_CURRENCIES_IN_STRIPE`, from Stripe's own list): an amount
 * in any other is divided by 100.
 */
export const ZERO_DECIMAL_CURRENCIES: readonly CurrencyCode[] = [
	"BIF",
	"CLP",
	"DJF",
	"GNF",
	"JPY",
	"KMF",
	"KRW",
	"MGA",
	"PYG",
	"RWF",
	"UGX",
	"VND",
	"VUV",
	"XAF",
	"XOF",
	"XPF",
];

/**
 * The exchange rates' table, in the catalog's `warehouse` namespace: from
 * PostHog's `historical.csv` through `RATES_SEED_THROUGH`, and fetched daily
 * since, each a table of its own (`packages/warehouse/src/rates.ts`).
 */
export const EXCHANGE_RATE_TABLE = "exchange_rate";
export const EXCHANGE_RATE_HISTORICAL_TABLE = "exchange_rate_historical";
export const EXCHANGE_RATE_DAILY_TABLE = "exchange_rate_daily";

/** The last day PostHog's `historical.csv` has rates for, at the pinned commit. */
export const RATES_SEED_THROUGH = "2024-12-31";
