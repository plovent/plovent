# @plovent/react-native-replay

## 0.3.1

- Part of the coordinated site package release.

## 0.3.0

- **Trigger groups.** A project whose recording settings use trigger groups (remote config's
  version 2) records as its groups say, where 0.2.0 recorded nothing of it: each group's events,
  screens (its URLs, matched against the screen's name), linked flag, property conditions, sample
  rate and minimum duration, as `@plovent/browser` follows them on a page and posthog-react-native
  5.5.0 on a phone. A group's condition on the app or device (`$os_name`, `$app_version` and the
  rest) that a screen's match, or an event without it, can't answer is answered by the app's own;
  posthog-react-native matches a screen with no event properties, so there such a condition never
  holds. Its person conditions read the person's properties as flags evaluate with them. The
  recorder's JavaScript is 9.6 KB minified larger for it (28.2 to 37.8 KB with esbuild, 9.0 to
  11.2 KB gzipped).

## 0.2.0

- **The recorder's JavaScript is here,** where it was in `@plovent/react-native`: what decides when
  the native module records (remote config, sample rate, minimum duration, linked flag and
  triggers) and sends its records to `/s/`. The client loads it where the app has this package, so
  an app that doesn't record carries none of it: 27.1 KB minified less, 8.0 KB gzipped. Needs
  `@plovent/react-native` 0.4.0 or later; 0.3.0 records with this release's native module as it did
  with 0.1.x's.

## 0.1.1

- No change to the recorder: released through the release workflow, so the package's trusted
  publisher on npm is used before it lapses. 0.1.0 was published from a terminal, as npm can't
  name a trusted publisher for a package it doesn't have yet.

## 0.1.0

- **Session replay on iOS and Android.** Ports of posthog-ios 4.5.10's and posthog-android
  4.4.0's screenshot capture as an Expo module, driven by `@plovent/react-native` from 0.3.0:
  masked WebP screenshots of the app's windows at most once a second, with touches, as PostHog's
  mobile SDKs send them. Android 8.0 or later; on an older Android nothing is recorded.
