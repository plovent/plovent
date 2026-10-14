/*
 * Ported from PostHog (MIT, (c) PostHog Inc.), commit
 * 524cc47fa90e521e9c3fa65d09bba87c1b5c7e2a:
 * posthog-js packages/browser/src/extensions/replay/external/denylist.ts.
 */

import type { NetworkRecordOptions } from "./network-types.ts";

function hostnameFromURL(url: string | URL | RequestInfo): string | null {
	try {
		if (typeof url === "string") {
			return new URL(url).hostname;
		}
		if ("url" in url) {
			return new URL(url.url).hostname;
		}
		return url.hostname;
	} catch {
		return null;
	}
}

export function isHostOnDenyList(
	url: string | URL | Request,
	options: Pick<NetworkRecordOptions, "payloadHostDenyList">,
): { hostname: string | null; isHostDenied: boolean } {
	const hostname = hostnameFromURL(url);
	const defaultNotDenied = { hostname, isHostDenied: false };

	if (!options.payloadHostDenyList?.length || !hostname?.trim().length) {
		return defaultNotDenied;
	}

	for (const deny of options.payloadHostDenyList) {
		if (hostname.endsWith(deny)) {
			return { hostname, isHostDenied: true };
		}
	}

	return defaultNotDenied;
}
