/**
 * The beacon as a page's own script tag, `plovent-beacon.min.js`, which a
 * deployment serves as `/posthog/beacon.js`, and so a site's own domain as
 * `/_p/beacon.js` where its capture is served there:
 *
 *     <script defer src="/_p/beacon.js" data-token="phc_…"></script>
 *
 * Each view goes beside the script, to the `v` next to it (`/_p/v`), with
 * the project token its tag names. A tag with no token reports to a site's
 * own server, which records its own project's.
 */

import { pageviewBeacon } from "./beacon.ts";

const tag = document.currentScript as HTMLScriptElement | null;
pageviewBeacon(tag?.src ? { path: new URL("v", tag.src).href, token: tag.dataset.token } : {});
