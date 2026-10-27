/**
 * The Worker's entry: TanStack Start's own handler for every request, and
 * the Durable Objects each install runs in and that list a person's
 * installs (features/start/installer).
 */

import handler from "@tanstack/react-start/server-entry";

export { InstallList } from "./features/start/installer/install-list.ts";
export { Installs } from "./features/start/installer/installs.ts";

export default { fetch: handler.fetch };
