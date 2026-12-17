/*
 * Consent on a device, where the app asks first (`consent`). Before the
 * person answers, the client counts this launch alone: it makes an id for
 * it, held in memory, and writes nothing to the device, so each launch
 * before a yes is counted as someone new, and sessions are counted rather
 * than people. Its events leave out what the app reads of the device: the
 * maker and model, the OS's version, the locale, the time zone and the
 * screen's size. On a yes, what this launch holds is kept, its id among it,
 * so the launch's events and every one after are the same person's. On a
 * no, nothing more is captured and the device keeps the answer alone.
 *
 * On the web a visitor who has not answered is counted by a daily hash of
 * their address, browser and site, which keeps nothing on their device.
 * Every install of an app sends the same user agent, so that hash would
 * make one visitor of everyone behind an address: a device counts the
 * launch instead.
 *
 * `"auto"` asks the deployment, as a site's client does, whether this
 * person must be asked, by their country (remote config's `consent`);
 * until it says, as where they must. Where it said they need not be, the
 * device keeps that, so a launch that cannot reach it counts in full, its
 * events kept for later; a first launch that cannot reach it counts alone.
 */

import { ADVERTISING_SUFFIX, type RemoteConfig, remoteConsentOf } from "./core.ts";

/** The key the answer is kept under, posthog-js's, and the advertising answer's beside it. */
export const answerKeys = (projectToken: string): [string, string] => {
	const key = `__ph_opt_in_out_${projectToken}`;
	return [key, `${key}${ADVERTISING_SUFFIX}`];
};

/**
 * Where `"auto"` keeps that the deployment said the person need not be
 * asked (`0`): a store of its own, so that taking it away where they must
 * be asked touches nothing else the device keeps.
 */
export const VERDICT = { store: "consent", key: "required" } as const;

/** The answer as kept: posthog-js's `1` or `0`, and what reads as either. */
export function answerOf(value: string | null): "granted" | "denied" | undefined {
	const normalized = value?.trim().toLowerCase();
	if (normalized === "1" || normalized === "true" || normalized === "yes") return "granted";
	if (normalized === "0" || normalized === "false" || normalized === "no") return "denied";
	return undefined;
}

/** What the app reads of the device, left out of events and flags before a yes. */
export const DEVICE_PROPERTIES: readonly string[] = [
	"$device_manufacturer",
	"$device_name",
	"$os_version",
	"$is_emulator",
	"$locale",
	"$timezone",
	"$screen_width",
	"$screen_height",
];

export const withoutDevice = (properties: Record<string, unknown>): Record<string, unknown> =>
	Object.fromEntries(
		Object.entries(properties).filter(([key]) => !DEVICE_PROPERTIES.includes(key)),
	);

/** What the deployment says of consent for this person: whether they must be asked, and their country. */
export const deploymentConsent = (
	config: unknown,
): { required: boolean; country: string | null } | undefined => {
	const said = remoteConsentOf(config);
	return said ? { required: said.required, country: said.country } : undefined;
};

/**
 * The deployment's remote config, as the core asks it
 * (`/array/<token>/config`), within `timeoutMs`; undefined where it does not
 * answer in time, or not as one.
 */
export async function loadRemoteConfig(
	fetch: typeof globalThis.fetch,
	apiHost: string,
	projectToken: string,
	timeoutMs: number,
): Promise<RemoteConfig | undefined> {
	const controller = typeof AbortController === "function" ? new AbortController() : undefined;
	let timer: ReturnType<typeof setTimeout> | undefined;
	const late = new Promise<undefined>((resolve) => {
		timer = setTimeout(() => {
			controller?.abort();
			resolve(undefined);
		}, timeoutMs);
	});
	const asked = (async () => {
		try {
			const host = apiHost.trim().replace(/\/+$/u, "");
			const response = await fetch(
				`${host}/array/${encodeURIComponent(projectToken)}/config`,
				controller ? { signal: controller.signal } : {},
			);
			if (response.status !== 200) return undefined;
			const config: unknown = await response.json();
			return config &&
				typeof config === "object" &&
				Array.isArray((config as { supportedCompression?: unknown }).supportedCompression)
				? (config as RemoteConfig)
				: undefined;
		} catch {
			return undefined;
		}
	})();
	try {
		return await Promise.race([asked, late]);
	} finally {
		clearTimeout(timer);
	}
}
