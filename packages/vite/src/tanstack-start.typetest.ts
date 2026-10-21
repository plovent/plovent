/**
 * Types only: `ploventRequest` is what TanStack Start's
 * `createMiddleware().server()` takes, as a site's `src/start.ts` passes it,
 * alone or inside a middleware that passes the page's CSP nonce on.
 */

import { createMiddleware, createStart } from "@tanstack/react-start";
import { ploventRequest } from "./tanstack-start.ts";

export const startInstance = createStart(() => ({
	requestMiddleware: [createMiddleware().server(ploventRequest)],
}));

const withNonce = createMiddleware().server(({ next }) =>
	next({ context: { nonce: crypto.randomUUID() } }),
);

export const nonced = createStart(() => ({
	requestMiddleware: [withNonce, createMiddleware().server(ploventRequest)],
}));
