/*
 * Ported from PostHog (MIT, (c) PostHog Inc.), commit
 * dea3a53a4094c7bef72ab60f0e365a68000dfd75:
 * posthog-js packages/browser-common/src/utils/request-utils.ts
 * (`convertToURL`, `getQueryParam`, `maskQueryParams`) and cookie-utils.ts
 * (`getCookieValue`).
 */

import { globals } from "./globals.ts";
import { isArray, isUndefined } from "./helpers.ts";

/**
 * Parses a URL with an anchor element, whose `host` and `pathname` match
 * `URL`'s. posthog-js does it this way for IE11, which has no `URL`.
 */
export const convertToURL = (url: string): HTMLAnchorElement | null => {
	const location = globals.document?.createElement("a");
	if (isUndefined(location)) {
		return null;
	}
	location.href = url;
	return location;
};

export const getQueryParam = (url: string, param: string): string => {
	const withoutHash: string = url.split("#")[0] || "";

	// Split only on the first ? to sort problem out for those with multiple ?s
	// and then remove them
	const queryParams: string = withoutHash.split(/\?(.*)/)[1] || "";
	const cleanedQueryParams = queryParams.replace(/^\?+/g, "");

	const queryParts = cleanedQueryParams.split("&");
	let keyValuePair: string[] | undefined;

	for (let i = 0; i < queryParts.length; i++) {
		const parts = queryParts[i]!.split("=");
		if (parts[0] === param) {
			keyValuePair = parts;
			break;
		}
	}

	if (!isArray(keyValuePair) || keyValuePair.length < 2) {
		return "";
	}
	let result = keyValuePair[1]!;
	try {
		result = decodeURIComponent(result);
	} catch {
		// A malformed escape is kept as it was.
	}
	return result.replace(/\+/g, " ");
};

/**
 * Replaces the values of the named query parameters with `mask`, keeping the
 * rest of the URL — ordering, duplicates and malformed text — as it was.
 */
export const maskQueryParams = <T extends string | undefined>(
	url: T,
	maskedParams: string[] | undefined,
	mask: string,
): T extends string ? string : undefined => {
	if (!url || !maskedParams?.length) {
		return url as any;
	}

	const splitHash = url.split("#");
	const withoutHash: string = splitHash[0] || "";
	const hash = splitHash[1];

	const splitQuery: string[] = withoutHash.split("?");
	const queryString: string | undefined = splitQuery[1];
	const urlWithoutQueryAndHash: string = splitQuery[0]!;
	const queryParts = (queryString || "").split("&");

	// An array of strings rather than an object, to preserve ordering and duplicates.
	const paramStrings: string[] = [];

	for (let i = 0; i < queryParts.length; i++) {
		const keyValuePair = queryParts[i]!.split("=");
		if (!isArray(keyValuePair)) {
		} else if (maskedParams.includes(keyValuePair[0]!)) {
			paramStrings.push(keyValuePair[0] + "=" + mask);
		} else {
			paramStrings.push(queryParts[i]!);
		}
	}

	let result = urlWithoutQueryAndHash;
	if (queryString != null) {
		result += "?" + paramStrings.join("&");
	}
	if (hash != null) {
		result += "#" + hash;
	}
	return result as any;
};

export const getCookieValue = (name: string): string | null | undefined => {
	const document = globals.document;
	if (!document) {
		return;
	}
	try {
		const nameEQ = name + "=";
		const cookies = document.cookie.split(";").filter((cookie) => cookie.length);
		for (let i = 0; i < cookies.length; i++) {
			let cookie = cookies[i]!;
			while (cookie.charAt(0) === " ") {
				cookie = cookie.substring(1, cookie.length);
			}
			if (cookie.indexOf(nameEQ) === 0) {
				return decodeURIComponent(cookie.substring(nameEQ.length, cookie.length));
			}
		}
	} catch {
		// An unreadable cookie jar has no campaign parameters.
	}
	return null;
};
