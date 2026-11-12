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
 *
 * The page's own events go by `window.plovent.capture(name, properties)`,
 * or a click on an element that names one (`data-plovent-event`). A call
 * made before the deferred script runs is kept by this stub, in the page
 * ahead of the tag, and sent once it does:
 *
 *     <script>window.plovent=window.plovent||{q:[],capture:function(){this.q.push(arguments)}}</script>
 *
 * Where `window.plovent` is the browser library's own, it is left as it is.
 */

import { capture, pageviewBeacon } from "./beacon.ts";

const tag = document.currentScript as HTMLScriptElement | null;
pageviewBeacon(tag?.src ? { path: new URL("v", tag.src).href, token: tag.dataset.token } : {});

const page = window as unknown as {
	plovent?: { q?: ArrayLike<unknown>[]; capture?: typeof capture };
};
const stub = page.plovent;
if (!stub || stub.q) {
	page.plovent = { capture };
	for (const call of stub?.q ?? []) {
		capture(call[0] as string, call[1] as Record<string, unknown> | undefined);
	}
}
