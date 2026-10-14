/*
 * Ported from PostHog (MIT, (c) PostHog Inc.), commit
 * dea3a53a4094c7bef72ab60f0e365a68000dfd75:
 * posthog-js packages/browser-common/src/utils/event-utils.ts; and from
 * c360da1e93 (posthog-js#5046), the OpenAI Ads click id `oppref`.
 *
 * Changed for plovent: `getEventProperties` leaves out `$lib`,
 * `$lib_version`, `$insert_id`, `$time` and `$sdk_dist_channel`. Capture V1
 * names the library in the PostHog-Sdk-Info header, which the server puts on
 * every event, and every event has its own uuid and timestamp. The initial
 * person props posthog-js derives from the same information are not sent yet.
 */

import { globals } from "./globals.ts";
import {
	each,
	extend,
	isNull,
	isUndefined,
	stripEmptyProperties,
	stripUrlHash,
} from "./helpers.ts";
import { convertToURL, getCookieValue, getQueryParam, maskQueryParams } from "./request-utils.ts";
import {
	type BrowserDetectionHints,
	type BrowserDetectionOptions,
	detectBrowser,
	detectBrowserVersion,
	detectDevice,
	detectDeviceType,
	detectOS,
} from "./user-agent.ts";
import { detectWebviewApp } from "./webview-app.ts";

const URL_REGEX_PREFIX = "https?://(.*)";

// CAMPAIGN_PARAMS should be kept in sync with the person properties PostHog's
// server copies from events (nodejs/src/utils/db/utils.ts).

/**
 * The campaign parameters that could be considered personal data under e.g.
 * GDPR. These can be masked in URLs and properties before they are sent.
 */
export const PERSONAL_DATA_CAMPAIGN_PARAMS = [
	"gclid", // google ads
	"gclsrc", // google ads 360
	"dclid", // google display ads
	"gbraid", // google ads, web to app
	"wbraid", // google ads, app to web
	"fbclid", // facebook
	"msclkid", // microsoft
	"twclid", // twitter
	"li_fat_id", // linkedin
	"igshid", // instagram
	"ttclid", // tiktok
	"rdt_cid", // reddit
	"epik", // pinterest
	"qclid", // quora
	"sccid", // snapchat
	"oppref", // openai ads
	"irclid", // impact
	"_kx", // klaviyo
];

export const CAMPAIGN_PARAMS = [
	"utm_source",
	"utm_medium",
	"utm_campaign",
	"utm_content",
	"utm_term",
	"gad_source", // google ads source
	"mc_cid", // mailchimp campaign id
	...PERSONAL_DATA_CAMPAIGN_PARAMS,
];

export const MASKED = "<masked>";

/** Campaign parameters that can also be read from the cookie store. */
export const COOKIE_CAMPAIGN_PARAMS = [
	"li_fat_id", // linkedin
];

export function getCampaignParams(
	customTrackedParams?: string[],
	maskPersonalDataProperties?: boolean,
	customPersonalDataProperties?: string[] | undefined,
	readCookies = true,
): Record<string, string> {
	const document = globals.document;
	if (!document) {
		return {};
	}

	const paramsToMask = maskPersonalDataProperties
		? [...PERSONAL_DATA_CAMPAIGN_PARAMS, ...(customPersonalDataProperties || [])]
		: [];

	// Initially get campaign params from the URL
	const urlCampaignParams = getCampaignParamsFromUrl(
		maskQueryParams(document.URL, paramsToMask, MASKED),
		customTrackedParams,
	);

	// But some of them can also be found in the cookie store, e.g. LinkedIn's:
	// https://learn.microsoft.com/en-us/linkedin/marketing/conversions/enabling-first-party-cookies?view=li-lms-2025-05#reading-li_fat_id-from-cookies
	// plovent: not while capture is cookieless, as posthog-js reads no click-id cookie then.
	const cookieCampaignParams = readCookies ? getCampaignParamsFromCookie() : {};

	// The URL's values win where both have one.
	return extend(cookieCampaignParams, urlCampaignParams);
}

function getCampaignParamsFromUrl(url: string, customParams?: string[]): Record<string, string> {
	const campaignKeywords = CAMPAIGN_PARAMS.concat(customParams || []);

	const params: Record<string, any> = {};
	each(campaignKeywords, (kwkey) => {
		const kw = getQueryParam(url, kwkey);
		params[kwkey] = kw ? kw : null;
	});

	return params;
}

function getCampaignParamsFromCookie(): Record<string, string> {
	const params: Record<string, any> = {};
	each(COOKIE_CAMPAIGN_PARAMS, (kwkey) => {
		const kw = getCookieValue(kwkey);
		params[kwkey] = kw ? kw : null;
	});

	return params;
}

function getSearchEngine(referrer: string): string | null {
	if (!referrer) {
		return null;
	}
	if (referrer.search(URL_REGEX_PREFIX + "google.([^/?]*)") === 0) {
		return "google";
	} else if (referrer.search(URL_REGEX_PREFIX + "bing.com") === 0) {
		return "bing";
	} else if (referrer.search(URL_REGEX_PREFIX + "yahoo.com") === 0) {
		return "yahoo";
	} else if (referrer.search(URL_REGEX_PREFIX + "duckduckgo.com") === 0) {
		return "duckduckgo";
	}
	return null;
}

function getSearchInfoFromReferrer(referrer: string): Record<string, any> {
	const search = getSearchEngine(referrer);
	const param = search !== "yahoo" ? "q" : "p";
	const ret: Record<string, any> = {};

	if (!isNull(search)) {
		ret.$search_engine = search;

		const document = globals.document;
		const keyword = document ? getQueryParam(document.referrer, param) : "";
		if (keyword.length) {
			ret.ph_keyword = keyword;
		}
	}

	return ret;
}

export function getSearchInfo(): Record<string, any> {
	const referrer = globals.document?.referrer;
	if (!referrer) {
		return {};
	}
	return getSearchInfoFromReferrer(referrer);
}

export function getBrowserLanguage(): string | undefined {
	const navigator = globals.navigator as (Navigator & Record<string, any>) | undefined;
	return (
		navigator?.language || // Any modern browser
		navigator?.userLanguage // IE11
	);
}

export function getBrowserLanguagePrefix(): string | undefined {
	const lang = getBrowserLanguage();
	return typeof lang === "string" ? lang.split("-")[0] : undefined;
}

const DIRECT = "$direct";

export function getReferrer(): string {
	return globals.document?.referrer || DIRECT;
}

export function getReferringDomain(): string {
	const referrer = globals.document?.referrer;
	if (!referrer) {
		return DIRECT;
	}
	return convertToURL(referrer)?.host || DIRECT;
}

export function getReferrerInfo(): Record<string, any> {
	return {
		$referrer: getReferrer(),
		$referring_domain: getReferringDomain(),
	};
}

/** The referrer and URL of the current page, as compactly as posthog-js stores them. */
export function getPersonInfo(
	maskPersonalDataProperties?: boolean,
	customPersonalDataProperties?: string[],
	disableCaptureUrlHashes = false,
): { r: string; u: string | undefined } {
	const paramsToMask = maskPersonalDataProperties
		? [...PERSONAL_DATA_CAMPAIGN_PARAMS, ...(customPersonalDataProperties || [])]
		: [];
	const location = globals.location;
	const href = disableCaptureUrlHashes ? stripUrlHash(location?.href) : location?.href;
	const url = href?.substring(0, 1000);
	return {
		r: getReferrer().substring(0, 1000),
		u: url ? maskQueryParams(url, paramsToMask, MASKED) : undefined,
	};
}

export function getPersonPropsFromInfo(
	info: Record<string, any>,
	disableCaptureUrlHashes = false,
): Record<string, any> {
	const { r: referrer, u } = info;
	const url = disableCaptureUrlHashes ? stripUrlHash(u) : u;
	const referringDomain =
		referrer == null ? undefined : referrer === DIRECT ? DIRECT : convertToURL(referrer)?.host;

	const props: Record<string, string | undefined> = {
		$referrer: referrer,
		$referring_domain: referringDomain,
	};
	if (url) {
		props.$current_url = url;
		const location = convertToURL(url);
		props.$host = location?.host;
		props.$pathname = location?.pathname;
		const campaignParams = getCampaignParamsFromUrl(url);
		extend(props, campaignParams);
	}
	if (referrer) {
		const searchInfo = getSearchInfoFromReferrer(referrer);
		extend(props, searchInfo);
	}
	return props;
}

export function getTimezone(): string | undefined {
	try {
		return Intl.DateTimeFormat().resolvedOptions().timeZone;
	} catch {
		return undefined;
	}
}

export function getTimezoneOffset(): number | undefined {
	try {
		return new Date().getTimezoneOffset();
	} catch {
		return undefined;
	}
}

/**
 * Signals that aren't in the UA string. Desktop and Android Brave is
 * Chromium-based and exposes `navigator.brave` rather than a UA marker. (Brave
 * on iOS is picked up by its `Brave/` UA marker, so it needs no hint.)
 */
export function getBrowserDetectionHints(): BrowserDetectionHints {
	const nav = globals.navigator as Record<string, any> | undefined;
	return nav?.brave ? { brave: true } : {};
}

/** The page, device and browser context posthog-js puts on every event. */
export function getEventProperties(
	maskPersonalDataProperties?: boolean,
	customPersonalDataProperties?: string[],
	detectGoogleSearchApp?: boolean,
	disableCaptureUrlHashes = false,
): Record<string, any> {
	const userAgent = globals.userAgent;
	if (!userAgent) {
		return {};
	}
	const navigator = globals.navigator as (Navigator & Record<string, any>) | undefined;
	const window = globals.window;
	const location = globals.location;
	const paramsToMask = maskPersonalDataProperties
		? [...PERSONAL_DATA_CAMPAIGN_PARAMS, ...(customPersonalDataProperties || [])]
		: [];
	const [osName, osVersion] = detectOS(userAgent);
	const [webviewApp, webviewAppVersion] = detectWebviewApp(userAgent);
	const browserHints = getBrowserDetectionHints();
	const browserOptions: BrowserDetectionOptions = {};
	if (!isUndefined(detectGoogleSearchApp)) {
		browserOptions.detectGoogleSearchApp = detectGoogleSearchApp;
	}

	type DeviceDetectionOptions = NonNullable<Parameters<typeof detectDeviceType>[1]>;
	const deviceOptions: DeviceDetectionOptions = {};
	const userAgentDataPlatform = navigator?.userAgentData?.platform;
	const maxTouchPoints = navigator?.maxTouchPoints;
	const screenWidth = window?.screen?.width;
	const screenHeight = window?.screen?.height;
	const devicePixelRatio = window?.devicePixelRatio;
	if (!isUndefined(userAgentDataPlatform)) {
		deviceOptions.userAgentDataPlatform = userAgentDataPlatform;
	}
	if (!isUndefined(maxTouchPoints)) {
		deviceOptions.maxTouchPoints = maxTouchPoints;
	}
	if (!isUndefined(screenWidth)) {
		deviceOptions.screenWidth = screenWidth;
	}
	if (!isUndefined(screenHeight)) {
		deviceOptions.screenHeight = screenHeight;
	}
	if (!isUndefined(devicePixelRatio)) {
		deviceOptions.devicePixelRatio = devicePixelRatio;
	}

	return extend(
		stripEmptyProperties({
			$os: osName,
			$os_version: osVersion,
			$browser: detectBrowser(userAgent, navigator?.vendor, browserHints, browserOptions),
			$webview_app: webviewApp,
			$webview_app_version: webviewAppVersion,
			$device: detectDevice(userAgent),
			$device_type: detectDeviceType(userAgent, deviceOptions),
			$timezone: getTimezone(),
			$timezone_offset: getTimezoneOffset(),
		}),
		{
			$current_url: maskQueryParams(
				disableCaptureUrlHashes ? stripUrlHash(location?.href) : location?.href,
				paramsToMask,
				MASKED,
			),
			$host: location?.host,
			$pathname: location?.pathname,
			$raw_user_agent: userAgent.length > 1000 ? userAgent.substring(0, 997) + "..." : userAgent,
			$browser_version: detectBrowserVersion(
				userAgent,
				navigator?.vendor,
				browserHints,
				browserOptions,
			),
			$browser_language: getBrowserLanguage(),
			$browser_language_prefix: getBrowserLanguagePrefix(),
			$screen_height: window?.screen.height,
			$screen_width: window?.screen.width,
			$viewport_height: window?.innerHeight,
			$viewport_width: window?.innerWidth,
		},
	);
}
