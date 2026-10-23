/*
 * posthog-js's cookieless mode on the wire (Apache-2.0, (c) PostHog Inc.,
 * commit 9a196f9143d4434a3f3c650a374c367240c33dff: `COOKIELESS_SENTINEL_VALUE`
 * and `COOKIELESS_MODE_FLAG_PROPERTY` in packages/browser/src/constants.ts),
 * apart from the rest of consent.ts so that an extension can name them
 * without carrying it.
 */

/** posthog-js's distinct id for every cookieless visitor, which the deployment replaces with theirs. */
export const COOKIELESS_SENTINEL = "$posthog_cookieless";
/** The property that tells the deployment an event is cookieless (Capture V1's `cookieless_mode`). */
export const COOKIELESS_PROPERTY = "$cookieless_mode";

/**
 * Plovent's: the event a cookieless visit sends, still cookieless, as its
 * visitor says yes and is carried over to an identity of their own (API.md
 * §5.46), so that an experiment counting visit days counts it as that
 * identity alone. It carries nothing else.
 */
export const COOKIELESS_CARRIED_EVENT = "$cookieless_carried";
