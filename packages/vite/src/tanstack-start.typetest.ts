/**
 * Types only: `ploventRequest` is what TanStack Start's
 * `createMiddleware().server()` takes, as a site's `src/start.ts` passes it.
 */

import { createMiddleware, createStart } from "@tanstack/react-start";
import { ploventRequest } from "./tanstack-start.ts";

export const startInstance = createStart(() => ({
	requestMiddleware: [createMiddleware().server(ploventRequest)],
}));
