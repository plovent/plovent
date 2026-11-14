/**
 * Plovent from the site's own code. `plovent` is the page's client: a promise
 * in the browser, undefined on the server and where capture is off, so each
 * of these does nothing there. Experiments are `@plovent/vite/react`'s
 * (`useVariant`, `<Experiment>`), rendered from the page's view, which is
 * anyone's shown its variants, so the page may be kept and served from the
 * cache; a flag that is no experiment's is the browser's (`useBrowserFlag`).
 */

import { ErrorsExtension } from "@plovent/browser/errors";
import type { FeatureFlags } from "@plovent/browser/flags";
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
 * Whether a flag that is no experiment's (a rollout, a rule on the visitor) is
 * on, read in the browser once its flags are had, its exposure reported as it
 * is read: false on the server and as the page hydrates, so the page itself
 * stays anyone's. A page that must render such a flag on its server names it
 * in `ploventContext`'s `flags`, which makes the page the visitor's own.
 */
export function useBrowserFlag(key: string): boolean {
	const [on, setOn] = useState(false);
	useEffect(() => {
		let live = true;
		let stop: (() => void) | undefined;
		void plovent?.then((client) => {
			const flags = client?.getExtension<FeatureFlags>("featureFlags");
			if (!live || !flags) return;
			const subscription = flags.onFeatureFlags(() => setOn(flags.isFeatureEnabled(key) === true));
			stop = () => subscription.dispose();
		});
		return () => {
			live = false;
			stop?.();
		};
	}, [key]);
	return on;
}
