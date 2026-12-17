/*
 * Ported from PostHog (MIT, (c) PostHog Inc.), commit
 * 904f80264e6788cdaf4514fd225b71e59b402632,
 * common/replay-shared/src/telemetry.ts and utils.ts (`isObject`): what the
 * mobile transformer reports through, which the player leaves silent, as
 * PostHog's own does by default (`noOpTelemetry`).
 */

export interface ReplayTelemetry {
	capture(event: string, properties?: Record<string, unknown>): void;
	captureException(error: Error, properties?: Record<string, unknown>): void;
}

export const noOpTelemetry: ReplayTelemetry = {
	capture: () => {},
	captureException: () => {},
};

export function isObject(candidate: unknown): candidate is Record<string, unknown> {
	return typeof candidate === "object" && candidate !== null && !Array.isArray(candidate);
}
