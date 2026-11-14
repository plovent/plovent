/**
 * Plovent from the site's own code. `plovent` is the page's client: a promise
 * in the browser, undefined on the server and where capture is off, so each
 * of these does nothing there. Flags and experiments are `@plovent/vite/react`'s
 * (`useVariant`, `<Experiment>`), read from the page's snapshot.
 */

import { ErrorsExtension } from "@plovent/browser/errors";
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
