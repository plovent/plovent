/**
 * `@plovent/browser/flags`: feature flags (`extension.ts`), with what asks
 * `/flags` (`remote.ts`) in the same download, so that a page that must ask
 * as it loads asks at once rather than after one more download. A first
 * visit is such a page on every site: a server writes the flags only of a
 * returning visitor. `@plovent/browser/on-demand`'s `flags` leaves that part
 * to load once a page must ask, for a site whose server writes every
 * visitor's flags.
 *
 * The remote half is bundled as `flags` is made, not by a statement of its
 * own: the package says it has no side effects (package.json), and a site's
 * bundler takes it at its word, so it left such a statement out while still
 * taking `flags` from here (Vite 8's Rolldown did), and every page asked one
 * download later. What `flags` is cannot be left out where `flags` is used,
 * and is where it is not: a server that takes `fetchFlags` alone from here
 * carries none of the remote half.
 */

import { flags as withoutRemote } from "./extension.ts";
import { bundleRemote } from "./feature-flags.ts";
import * as remote from "./remote.ts";

export * from "./extension.ts";

/** `flags`, the remote half with it. */
const withRemote = (extension: typeof withoutRemote): typeof withoutRemote => {
	bundleRemote(remote);
	return extension;
};

/** Feature flags from Plovent's `/flags` v3, what asks it in the same download. */
export const flags = withRemote(withoutRemote);
