# @plovent/react-native-replay

## 0.1.1

- No change to the recorder: released through the release workflow, so the package's trusted
  publisher on npm is used before it lapses. 0.1.0 was published from a terminal, as npm can't
  name a trusted publisher for a package it doesn't have yet.

## 0.1.0

- **Session replay on iOS and Android.** Ports of posthog-ios 4.5.10's and posthog-android
  4.4.0's screenshot capture as an Expo module, driven by `@plovent/react-native` from 0.3.0:
  masked WebP screenshots of the app's windows at most once a second, with touches, as PostHog's
  mobile SDKs send them. Android 8.0 or later; on an older Android nothing is recorded.
