# @plovent/react-native

Plovent for Expo and React Native apps: product analytics with the app's
screens and life, and a release build's errors resolved to their source,
the frames Hermes reports becoming the app's own files, lines and function
names in error tracking.

```sh
pnpm add @plovent/react-native
npx expo install expo-application expo-device expo-localization
```

It needs Expo SDK 58 or later, with Hermes, as Expo builds by default. The
three Expo modules are optional: they say which app, version and build an
event came from, and from which device and locale.

## The client

Made once, at the app's start:

```ts
// plovent.ts
import { createPlovent } from "@plovent/react-native";

export const plovent = createPlovent({
	projectToken: "phc_…",
	apiHost: "https://plovent.example.com/posthog",
});
```

And given to the app's components in its root layout:

```tsx
// app/_layout.tsx
import { PloventProvider } from "@plovent/react-native";
import { Stack } from "expo-router";
import { plovent } from "../plovent";

export default function Layout() {
	return (
		<PloventProvider client={plovent}>
			<Stack />
		</PloventProvider>
	);
}
```

Under Expo Router, the provider captures each screen the app shows as
`$screen`, named by its path; `screens={false}` leaves that to the app, with
`plovent.screen(name)`. A component takes the client with `usePlovent()`:

```ts
const plovent = usePlovent();
plovent.capture("Checkout started", { items: 3 });
await plovent.identify(user.id, { email: user.email });
plovent.reset(); // on sign-out
```

`group(type, key, properties)`, `optOut()`, `optIn()` and `hasOptedOut()`
are there too, and `flush()` and `shutdown()`.

Feature flags read through hooks, which render again when the flags load or
change:

```tsx
import { useFeatureFlag, useFeatureFlagEnabled } from "@plovent/react-native";

function Checkout() {
	const variant = useFeatureFlag("new-checkout"); // "test", "control", … or undefined until loaded
	const darkMode = useFeatureFlagEnabled("dark-mode");
	// …
}
```

or through the client: `getFeatureFlag(key)`, `isFeatureEnabled(key)`,
`getFeatureFlagPayload(key)`, `getFeatureFlags()`, `onFeatureFlags(callback)`
and `reloadFeatureFlags()`. Reading a flag reports it as shown
(`$feature_flag_called`), once a value, as experiments count exposures.

Errors are sent as `$exception` events. Those nothing caught (React Native's
global handler) and promises rejected with no handler (on Hermes) are
captured as the project's error tracking settings say, or always with
`errors: { capture: true }`, or each as `capture: { uncaughtExceptions,
unhandledRejections, console }` says; `errors: false` sends none. An error
the app caught it sends itself:

```ts
try {
	await pay(order);
} catch (error) {
	plovent.captureException(error, { order: order.id });
}
```

An error that ends the app is written to the device first, marked
`$exception_level: "fatal"`, and sent when the app next starts. On Hermes,
each frame carries the chunk id its bundle recorded, which the deployment
resolves through the source map uploaded under it (below) to the app's own
files, lines and function names.

The client answers at once. What it keeps is read from the device first,
and what the app asks of it until then waits, in order, each event with the
time it was captured; `await plovent.ready()` says when it is read.

- **What each event says:** `$lib: plovent-react-native` and its version;
  the app's name, id, version and build (`$app_name`, `$app_namespace`,
  `$app_version`, `$app_build`); the device's maker and model, its OS and
  version, locale and time zone; and the screen's size. `appProperties`
  adds to them, or, as a function given what was found, replaces them.
- **The app's life:** `Application Installed` the first time it runs,
  `Application Updated` when its build changes (with `previous_version` and
  `previous_build`), `Application Opened` at launch (`from_background:
  false`, with the `url` it was opened with) and each time it comes back
  (`from_background: true`), and `Application Backgrounded`.
  `captureAppLifecycleEvents: false` captures none of them.
- **What it keeps:** the person, their session and their opt-out, in a
  file in Expo's document directory (`expo-file-system`, which Expo apps
  have), else AsyncStorage, else memory, where nothing outlives the app;
  `storage` chooses one. Events not yet sent are kept too, and sent when the
  app next starts; the app going to the background sends what is queued.
- **Consent:** the app asks before it keeps anything on the device where the
  person must be asked: `consent: "auto"`, the default, asks those the
  deployment says must be, by their country, `"required"` everyone, `"none"`
  no one, and `false` leaves consent to the app (so does `optOutByDefault`
  where `consent` is unset). Until a person who must be asked says yes, each
  launch is counted under an id made for it and held in memory, nothing is
  written to the device, events leave out the device's model, OS version,
  locale, time zone and screen size, and installs and updates wait for the
  yes. `useConsent()` (and `getConsent()`, `onConsent()`) says when to
  `ask`; on `optIn()` what the launch holds is kept, its id among it, and on
  `optOut()` nothing more is captured and the device keeps the answer alone.
  A launch with no answer waits up to three seconds (`consentTimeoutMs`) to
  hear from the deployment; where it can't, it goes by what the deployment
  said last, and a first launch is counted on its own. A device can't be
  counted by the web's daily hash, which every install's identical user
  agent would make one person of everyone behind an address.
- **Flags:** asked for at launch, on `identify` and `reset`, and when the
  app comes back to flags older than `flags.refreshIntervalMs` (5 minutes);
  the last ones are kept, so an app launched offline starts from them.
  They are evaluated with the app's version, build and id, its OS and
  version and the device type as person properties, so a flag can target a
  release (`$app_version`). `flags: { bootstrap: { featureFlags } }` gives
  values to start from, `flagKeys` and `evaluationContexts` ask for fewer,
  and `flags: false` asks for none.
- **Errors:** the project's suppression rules leave out what they match,
  and past ten of one type, one more every ten seconds is sent.
- **Session replay:** where the app has `@plovent/react-native-replay`, a
  package of its own, native module and JavaScript, the client has it record whenever the project
  records, and only once the person may be remembered, and sends what it
  records to `/s/` as PostHog's mobile SDKs send theirs. The project's
  sample rate, minimum duration, linked flag and event triggers apply, and
  its trigger groups from `@plovent/react-native-replay` 0.3.0; its URL
  triggers, a group's URLs and its blocklist match the screen's name. `replay` sets
  what is masked (`maskAllTextInputs`, `maskAllImages`,
  `maskAllSandboxedViews`, each on unless false), `captureTouches` and
  `throttleDelayMs`; `replay: false` records nothing.
  `stopSessionRecording()`, `startSessionRecording(override)` and
  `isSessionReplayActive()` answer as posthog-react-native's do. Without the
  module, nothing of it runs.

### On the web

On Expo web the same `createPlovent` gives `@plovent/browser`'s client (the
package's `browser` export), which answers as the device's does, so the
app's code is the same. It is the browser client of any site: it captures
the pages it is shown and their leaves itself, so `PloventProvider` leaves
Expo Router's paths to it; it keeps what it keeps in the browser's cookie
and local storage; and its events say `$lib: plovent-browser`, with what a
browser says in place of the app and the device. Where Expo renders the
app's pages ahead of time (`web.output: "static"`), and in tests run in
Node (the `node` export), the client sends nothing.

## Metro

In `metro.config.js`:

```js
const { getPloventExpoConfig } = require("@plovent/react-native/metro");

module.exports = getPloventExpoConfig(__dirname);
```

`getPloventExpoConfig(projectRoot, options)` is Expo's `getDefaultConfig`
with one change: each native release bundle records its chunk id, the debug id
Expo gives the bundle and writes into its source map, in `_ploventChunkIds`
as the bundle starts. A frame is resolved through the map uploaded under that
id. Expo's own options pass through; `enabled: false` leaves Metro as Expo
makes it, and `getDefaultConfig` takes another config to wrap. Web bundles and
development ones are left as they are.

## The config plugin

In `app.json`:

```json
{
	"expo": {
		"plugins": ["@plovent/react-native"]
	}
}
```

After `expo prebuild` (which EAS Build runs), each release build uploads its
own map:

- **iOS:** the "Bundle React Native code and images" phase writes a source map
  (`SOURCEMAP_FILE`, in the build's derived files unless set), composes it with
  the Hermes compiler's with the chunk id kept, and uploads it, the release
  named from the app's Info.plist: its bundle identifier, version and build.
- **Android:** `app/build.gradle` applies `tooling/plovent.gradle`, which
  uploads each release bundle's map once the bundle is made, the release named
  from the variant's application id, version name and version code.

The upload is `plovent-cli hermes upload` (`@plovent/cli`), with the
deployment from the environment or the app's `.env` files: `PLOVENT_HOST` and
`PLOVENT_API_TOKEN`, a token holding `error_tracking:write`, which only the
build sees (Expo puts only `EXPO_PUBLIC_` variables in the bundle). On EAS,
set both as environment variables of the build's environment.
`PLOVENT_RELEASE_NAME`, `PLOVENT_RELEASE_VERSION` and `PLOVENT_RELEASE_BUILD`
name another release, where a flavour's or a scheme's differs from what the
build reads.

Without `PLOVENT_API_TOKEN` nothing is uploaded. A map that cannot be uploaded
is said in the build's log, and the build goes on.

The plugin also writes what the client collects into the app's privacy
manifest (`ios.privacyManifests`, which Expo writes into
`PrivacyInfo.xcprivacy`): Device ID, Product Interaction, Other Usage Data,
Crash Data, Other Diagnostic Data and Coarse Location, each linked to the
person and none used for tracking. A type the app declares itself is left as
it says; an app that calls `identify` declares User ID.
`["@plovent/react-native", { "privacyManifest": false }]` leaves the manifest
to the app.

## Updates

`eas update` exports the bundles and their maps to `dist` without a native
build, so upload them after it:

```sh
eas update --platform all --message "Fix checkout"
pnpm exec plovent-cli hermes upload --directory dist \
  --release-name com.example.app --release-version 1.4.0 --build 42
```

An update runs on a build already installed, and its errors are tied to that
build's release, so name the build's version and build number.

## Compatibility

Events are sent over Capture V1, as posthog-react-native 5.x sends them,
with its names for the app, the device and the app's life, which both
capture unless turned off. Where it differs: each event says the
runtime's time zone where `expo-localization` is not installed;
flags older than five minutes are asked for again when the app comes back,
where posthog-react-native asks again only when told to; and errors are
captured as the project's settings say unless set, where
posthog-react-native captures them only when its options turn them on and
the project's settings agree. An error ending the app is written to the
device before React Native's own handler has it, as posthog-react-native
writes it; native crashes, which posthog-react-native reports through its
native SDKs, are not captured.

The chunk id is recorded as posthog-react-native's Metro config records it,
through Expo's `unstable_beforeAssetSerializationPlugins`, under Plovent's own
global; the maps are uploaded as posthog-cli uploads them. A bare React Native
app without Expo's Metro config is not covered yet.
