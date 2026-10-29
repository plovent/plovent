# Using it from code

```ts
import { plovent, release } from "virtual:plovent/client";

const client = await plovent; // undefined on a server, and where capture is off
client?.capture("signed_up", { plan: "pro" });
await client?.identify(user.id, { email: user.email });
```

`release` (`{ name, version, commit, branch }`, or null) and
`import.meta.env.PLOVENT_RELEASE` (the version) work on the server too.

Flags, an experiment's variant and errors caught by hand are the client's
extensions, which the plugin installs; `getExtension` finds each by a name
`@plovent/browser` exports, so the site needs it as its own dependency:
`pnpm add @plovent/browser`.

```ts
import { ErrorsExtension } from "@plovent/browser/errors";
import { FeatureFlagsExtension } from "@plovent/browser/flags";

const flags = client?.getExtension(FeatureFlagsExtension);
// At once where flags are loaded (the middleware writes a returning visitor's into the page), and on each change.
flags?.onFeatureFlags(() => {
	flags.isFeatureEnabled("new-pricing"); // true, false, or undefined for no such flag
	flags.getFeatureFlag("signup-cta-test")?.variantKey; // the experiment's variant: "control", "test"
});
client?.getExtension(ErrorsExtension)?.captureException(error, { step: "import" });
```

A read reports the visitor's exposure, `$feature_flag_called`, which an
experiment counts: read a flag where what it decides is shown, not ahead.
Uncaught errors and rejections are captured with no code. A page rendered
on the server has no client there, so React reads flags after hydration,
in an effect:

```ts
import { type FeatureFlagResult, FeatureFlagsExtension } from "@plovent/browser/flags";
import { useEffect, useState } from "react";
import { plovent } from "virtual:plovent/client";

export function useFlag(key: string): FeatureFlagResult | undefined {
	const [flag, setFlag] = useState<FeatureFlagResult>();
	useEffect(() => {
		let live = true;
		let subscription: { dispose(): void } | undefined;
		void plovent?.then((client) => {
			const flags = client.getExtension(FeatureFlagsExtension);
			if (live) subscription = flags?.onFeatureFlags(() => setFlag(flags.getFeatureFlag(key)));
		});
		return () => {
			live = false;
			subscription?.dispose();
		};
	}, [key]);
	return flag;
}
```

In Astro, a page's `<script>` imports `virtual:plovent/client` the same way.

Options, all optional: `capture: false` to start the client yourself;
`capture.options` for `createPostHog`'s own options (`personProfiles`,
`capturePageview`, `debug`); `sourcemaps: false` to leave maps alone;
`sourcemaps.failOnError` to fail a build whose upload fails; `release` to
name the release.
