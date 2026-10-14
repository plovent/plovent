/*
 * Ported from PostHog (MIT, (c) PostHog Inc.), commit
 * 524cc47fa90e521e9c3fa65d09bba87c1b5c7e2a:
 * posthog-js packages/browser-common/src/utils/request-reachability.ts.
 */

const isBrowserOnline = (): boolean => {
	try {
		const scope = globalThis as { window?: { navigator?: { onLine?: boolean } } };
		return scope.window !== undefined && scope.window.navigator?.onLine !== false;
	} catch {
		return false;
	}
};

export const isStatusZeroFailureCircuitBreakerTripped = (
	consecutiveStatusZeroFailures: number,
	maxConsecutiveStatusZeroFailures: number,
): boolean => {
	return consecutiveStatusZeroFailures >= maxConsecutiveStatusZeroFailures && isBrowserOnline();
};

export const updateStatusZeroFailureCount = (
	statusCode: number,
	consecutiveStatusZeroFailures: number,
	maxConsecutiveStatusZeroFailures: number,
	onCircuitBreakerTripped: () => void,
): number => {
	if (statusCode === 0) {
		if (isBrowserOnline()) {
			const updatedConsecutiveStatusZeroFailures = consecutiveStatusZeroFailures + 1;
			if (updatedConsecutiveStatusZeroFailures === maxConsecutiveStatusZeroFailures) {
				onCircuitBreakerTripped();
			}
			return updatedConsecutiveStatusZeroFailures;
		}
		return consecutiveStatusZeroFailures;
	}

	return 0;
};
