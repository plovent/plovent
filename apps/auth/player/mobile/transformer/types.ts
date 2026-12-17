/*
 * Ported from PostHog (MIT, (c) PostHog Inc.), commit
 * 904f80264e6788cdaf4514fd225b71e59b402632,
 * common/replay-shared/src/mobile/transformer/types.ts: part of PostHog's mobile transformer,
 * which turns a mobile app's recorded wireframes into rrweb's events.
 *
 * Changed for Plovent: imports only (`@rrweb/types` for posthog-js's copy of
 * rrweb's types, and support.ts for PostHog's telemetry and utils).
 */

import { type MobileStyles } from "../mobile-types.ts";

export interface ConversionResult<T> {
	result: T;
	context: ConversionContext;
}

export interface ConversionContext {
	timestamp: number;
	idSequence: Generator<number>;
	styleOverride?: StyleOverride;
}

// StyleOverride is defined here and not in the schema
// because these are overrides that the transformer is allowed to make
// not that clients are allowed to request
export type StyleOverride = MobileStyles & {
	bottom?: true;
	backgroundRepeat?: "no-repeat" | "unset";
	"z-index"?: number;
};
