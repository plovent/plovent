/*
 * Ported from PostHog (MIT, (c) PostHog Inc.), commit
 * dea3a53a4094c7bef72ab60f0e365a68000dfd75:
 * posthog-js packages/browser-common/src/token.ts.
 */

/** Phantom brand carrying an extension type without emitting runtime code. */
declare const extensionTokenType: unique symbol;

/**
 * A typed stable name for resolving an installed extension.
 *
 * Tokens are plain strings at runtime, so independently compiled scripts can
 * share them without a registry or object-identity contract. The generic brand
 * lets `Client.getExtension` infer the extension type. A token's string
 * value must exactly match its extension's stable `name`.
 */
export type ExtensionToken<T> = string & {
	readonly [extensionTokenType]: T;
};
