// plovent.client.ts: Plovent's browser client, started once a page from the bootstrap its server wrote,
// so it begins with the flags the page was rendered with. Copied into your app beside plovent.server.ts.
// Call `startPlovent()` from the browser only: a client component's effect, a client plugin, onMount.

import { consentBanner, createPostHog, type PostHog } from "@plovent/browser";
import { identityCookie, readIdentityCookie } from "@plovent/browser/cookie";
import { errors } from "@plovent/browser/errors";
import { FeatureFlagsExtension, type FlagsBootstrap, flags } from "@plovent/browser/flags";
import { sessionReplay } from "@plovent/browser/on-demand";
import { recordOf } from "./plovent";

/** The project's public token: the same `phc_…` as the server's. */
const PROJECT_TOKEN = "phc_…";
/** Capture at `/_p` on your own domain, which plovent.server.ts serves; or your deployment's `…/posthog`. */
const API_PATH = "/_p";

let started: Promise<PostHog> | undefined;

/** The page's one client, started from its bootstrap; capture goes to `/_p` on your own domain. */
export function startPlovent(bootstrap: FlagsBootstrap | undefined | null): Promise<PostHog> {
	started ??= createPostHog({
		projectToken: PROJECT_TOKEN,
		apiHost: new URL(API_PATH, window.location.origin).href.replace(/\/$/u, ""),
		consent: "auto",
		// The visitor the server rendered for, else the one the identity cookie names.
		bootstrap: bootstrap?.distinctId
			? bootstrap
			: readIdentityCookie(document.cookie, PROJECT_TOKEN),
		extensions: [
			flags({ bootstrap: bootstrap ?? undefined }),
			// Keeps the visitor in a first-party cookie once they may be kept, so the next page's server knows them.
			identityCookie(),
			errors(),
			sessionReplay(),
		],
	}).then((posthog) => {
		consentBanner(posthog, { privacyUrl: "/privacy" });
		return posthog;
	});
	return started;
}

/**
 * Report that the visitor was shown `key`'s variant, from the record the server decided it with:
 * once it is on screen, after hydration. Counted once a visitor, variant and day, as a read is.
 * Nothing for a page the server decided nothing for: it shows the control, and no one is counted.
 */
export async function reportShown(
	bootstrap: FlagsBootstrap | undefined | null,
	key: string,
): Promise<void> {
	const record = recordOf(bootstrap, key);
	if (!record) return;
	const posthog = await startPlovent(bootstrap);
	posthog.getExtension(FeatureFlagsExtension)?.reportShown(key, record);
}
