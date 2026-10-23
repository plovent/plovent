/**
 * Plovent from the site's own code. `plovent` is the page's client: a promise
 * in the browser, undefined on the server and where capture is off, so each
 * of these does nothing there.
 */

import { ErrorsExtension } from "@plovent/browser/errors";
import { type FeatureFlagResult, FeatureFlagsExtension } from "@plovent/browser/flags";
import { useEffect, useState } from "react";
import { plovent } from "virtual:plovent/client";

/** A custom event. */
export function capture(event: string, properties?: Record<string, unknown>): void {
	void plovent?.then((client) => client.capture(event, properties));
}

/** An error caught by the site's own code; uncaught ones are captured without this. */
export function captureException(exception: unknown, properties?: Record<string, unknown>): void {
	void plovent?.then((client) =>
		client.getExtension(ErrorsExtension)?.captureException(exception, properties),
	);
}

/**
 * A flag, once the client has it: undefined on the server and until then.
 * Reading it reports the visitor's exposure, which experiments count.
 */
export function useFlag(key: string): FeatureFlagResult | undefined {
	const [flag, setFlag] = useState<FeatureFlagResult>();
	useEffect(() => {
		let live = true;
		let subscription: { dispose(): void } | undefined;
		void plovent?.then((client) => {
			const flags = client.getExtension(FeatureFlagsExtension);
			if (live) subscription = flags?.onFeatureFlags(() => setFlag(flags.getFeatureFlag(key)));
		});
		return () => {
			live = false;
			subscription?.dispose();
		};
	}, [key]);
	return flag;
}
