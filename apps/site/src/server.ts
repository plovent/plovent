/**
 * The Worker's entry: TanStack Start's own handler for every request, and
 * the Durable Object each install runs in (features/start/installer).
 */

import handler from "@tanstack/react-start/server-entry";

export { Installs } from "./features/start/installer/installs.ts";

export default { fetch: handler.fetch };
