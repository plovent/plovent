/**
 * `@plovent/browser/flags`: feature flags (`extension.ts`), with what asks
 * `/flags` (`remote.ts`) in the same download, so that a page that must ask
 * as it loads asks at once rather than after one more download. A first
 * visit is such a page on every site: a server writes the flags only of a
 * returning visitor. `@plovent/browser/on-demand`'s `flags` leaves that part
 * to load once a page must ask, for a site whose server writes every
 * visitor's flags.
 */

import { bundleRemote } from "./feature-flags.ts";
import * as remote from "./remote.ts";

bundleRemote(remote);

export * from "./extension.ts";
