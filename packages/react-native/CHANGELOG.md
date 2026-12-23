# @plovent/react-native

## 0.4.2

- Part of the coordinated site package release.

## 0.4.1

- **Ids in order:** the ids the client makes in one millisecond (events', sessions', the
  anonymous id) count up, as `@plovent/browser` 0.2.2's do, where each was random and two of one
  millisecond fell in either order. A cookieless event is ordered against an identify of the same
  millisecond by them.

## 0.4.0

- **Session replay's JavaScript is in `@plovent/react-native-replay`,** from 0.2.0, with its native
  module: the client loads it where the app has that package, so an app that doesn't record carries
  none of it. The client is 27.1 KB minified smaller (176.7 to 149.6 KB with esbuild, 56.4 to
  48.3 KB gzipped). An app that records needs `@plovent/react-native-replay` 0.2.0 or later, which
  the client names as an optional peer: with 0.1.x it records nothing.
- **An Android release build says what its source map upload did.** The upload's lines went to
  Gradle's daemon, where no one saw them, so a map that wasn't uploaded went unremarked; they are
  now the build's own output, as Xcode's build log has them on iOS.

## 0.3.0

- **Session replay, on iOS and Android.** Where the app has `@plovent/react-native-replay`, the client has its
  native module record whenever the project records, and only once the person may be remembered,
  and sends what it records to `/s/` as PostHog's mobile SDKs send theirs. The project's sample
  rate, minimum duration, linked flag and event triggers apply, as `@plovent/browser`'s replay
  applies them; URL triggers and the blocklist match the screen's name. `replay` in the options sets
  what is masked, or `false` records nothing; `startSessionRecording`, `stopSessionRecording` and
  `isSessionReplayActive` answer as posthog-react-native's do. Without the module nothing of it
  runs, but its JavaScript is in the bundle: about 18.6 KB minified.

## 0.2.0

- **Consent is `"auto"` unless set,** as `@plovent/vite`'s and `@plovent/astro`'s is: a person
  the deployment says must be asked, by their country, is counted a launch at a time until they say
  yes. `consent: false` leaves consent to the app, as before, and so does `optOutByDefault` where
  `consent` is unset, since an app that sets it asks the person itself.
- **A launch that can't reach the deployment counts as it said last.** Where it said the person
  need not be asked, the device keeps that (a store of its own), so a launch offline counts in
  full and keeps its events for later; only a first launch offline is counted on its own. Where it
  says they must be asked, what it said before is taken away, and nothing else on the device is
  touched.
- **The privacy manifest.** The config plugin writes what the client collects into the app's
  privacy manifest (`ios.privacyManifests`, which Expo writes into `PrivacyInfo.xcprivacy` at
  prebuild): Device ID, Product Interaction, Other Usage Data, Crash Data, Other Diagnostic Data and
  Coarse Location, linked, none for tracking. A type the app declares itself is left as it says;
  `privacyManifest: false` in the plugin's options leaves the manifest to the app.
- **`apiHost` is the deployment's URL with `/posthog`,** as the README and the option's
  description now say: they gave the bare address, where nothing answers the client.

## 0.1.0

- **The client.** `createPlovent({ projectToken, apiHost })` is `@plovent/browser`'s core, built
  into this package from its source, on a device: events say `$lib: plovent-react-native`, with
  the app's name, id, version and build, the device and its OS (`expo-application`,
  `expo-device`, `expo-localization` where the app has them), and the screen's size. What it keeps,
  the person, their session and their opt-out, is kept in a file in Expo's document directory,
  else AsyncStorage, else memory; so are the events not yet sent, which go out when the app next
  starts. It answers at once, and what is asked of it before it has read what it keeps waits in
  order. `screen()` captures `$screen` and names the screen on later events; `identify`, `group`,
  `reset`, `optIn` and `optOut` are the browser client's. `Application Installed`, `Updated`,
  `Opened` and `Backgrounded` are captured unless `captureAppLifecycleEvents: false`, and the app
  going to the background sends what is queued. `PloventProvider` gives the client to
  `usePlovent()`, and captures Expo Router's screens by their path.
- **Consent.** `consent: "auto" | "required" | "none"` asks before the app keeps anything on the
  device, where the deployment says by country, everywhere, or nowhere. Until a person who must be
  asked says yes, each launch is counted under an id held in memory for it alone, nothing is written
  to the device, events and flag requests leave out the device's model, OS version, locale, time
  zone and screen size, and `Application Installed` and `Updated` wait for the yes. `optIn()` keeps
  what the launch holds, its id among it, and records `$opt_in`; `optOut()` captures nothing more
  and leaves the device the answer alone. `getConsent()`, `onConsent()` and `useConsent()` say
  whether to ask. On the web, the browser client's `consent`.
- **Feature flags.** The browser client's flags, kept on the device and asked for at launch, on
  `identify` and `reset`, and when the app comes back to flags older than five minutes, with the
  app's version, build, id, OS and device type as person properties a flag can target.
  `useFeatureFlag`, `useFeatureFlagEnabled` and `useFeatureFlagPayload` render again when they
  change; `getFeatureFlag`, `isFeatureEnabled`, `getFeatureFlagPayload`, `getFeatureFlags`,
  `onFeatureFlags` and `reloadFeatureFlags` are on the client. Its requests name it in their
  User-Agent, `plovent-react-native/<version>`, which `/flags` reads as a client's.
- **Errors.** `$exception` events for errors nothing caught (React Native's global handler) and
  promises rejected with no handler (Hermes's tracker), as the project's error tracking settings
  say unless `errors.capture` is set, `console.error` where asked, and `captureException(error)`.
  Each is made by `@plovent/browser`'s coercers and stack parsers, under the project's suppression
  rules and rate limit; on Hermes its frames say `platform: "hermes"` with the chunk id the bundle
  recorded. An error that ends the app is marked fatal and written to the device before React
  Native's handler has it, and sent at the next launch.
- **Expo web.** On the web (the `browser` export) `createPlovent` gives `@plovent/browser`'s
  client, which captures the pages it is shown itself and answers as the device's client does;
  `PloventProvider` leaves Expo Router's paths to it. Where pages are rendered ahead of time and
  in Node (the `node` export) the client sends nothing.
- **Hermes source maps from a release build.** `getPloventExpoConfig` (`@plovent/react-native/metro`)
  is Expo's Metro config with each native release bundle recording its chunk id, Expo's debug
  id, in `_ploventChunkIds`, which a Hermes frame is resolved by. The config plugin
  (`"plugins": ["@plovent/react-native"]`) has Xcode write and compose the iOS bundle's map with
  its chunk id, and both Xcode and Gradle upload the composed map after the bundle is made, with
  `plovent-cli hermes upload` (`@plovent/cli`), the release named from the app's Info.plist or
  its application id, version name and version code. Nothing is uploaded without
  `PLOVENT_API_TOKEN`, and a failed upload never fails the build.
- **What it installs with.** Expo's modules, AsyncStorage, Expo Router and React Native are the
  package's optional peers, so a strict install (pnpm's, Yarn's Plug'n'Play) lets it reach the
  app's copy of each the app has. Its declarations need nothing but React's: the types it takes
  from `@plovent/browser`'s core are built into `dist/core.d.ts`.
