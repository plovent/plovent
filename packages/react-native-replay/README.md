# @plovent/react-native-replay

Session replay for [`@plovent/react-native`](../react-native): a native
module that takes masked screenshots of an Expo app's screens, and the
JavaScript that decides when and sends them to your Plovent deployment,
where they play in session replay beside the person's events. Both are
here, so an app that doesn't record carries none of it.

```sh
npx expo install @plovent/react-native-replay
npx expo prebuild
```

It needs a development build (EAS Build runs the prebuild), Expo SDK 58 or
later, `@plovent/react-native` 0.4.0 or later, and iOS 16.4 or later or
Android 8.0 (API 26) or later: on an older Android nothing is recorded.
There is nothing to call: `@plovent/react-native` finds the package and
records whenever the project records, and only once the person may be
remembered. Its `replay`
option says what is masked; the
[Expo guide](https://plovent.com/docs/guides/expo#session-replay) has the
rest.

## What it records

The capture is PostHog's own, ported (MIT, (c) PostHog Inc.): posthog-ios
4.5.10's and posthog-android 4.4.0's, with PostHog's mobile defaults:

- **A screenshot of the app's window at most once a second** (`throttleDelayMs`),
  taken when the screen changes and less often while it doesn't, with
  alerts and dialogs and the windows under them composed. A WebP of one
  pixel a point, at quality 30; an unchanged frame is not sent again. On
  Android a frame is kept only when the masks were where the pixels were;
  one that moved while it was taken is dropped.
- **Masks are painted into the screenshot on the device.** Text fields and
  React Native's text (`maskAllTextInputs`), images other than symbols and
  the app's assets (`maskAllImages`), views another process draws
  (`maskAllSandboxedViews`, iOS), web views and SVGs, and on Android what
  Jetpack Compose draws, by its semantics. On iOS views that move are
  masked where they are drawn, over the path they travel between two
  samples. A secure or password field is always masked, and an Android
  window marked secure (`FLAG_SECURE`) is recorded as one black box.
- **The keyboard**, on Android: when it opens and closes, which the player
  draws over the screen.
- **Where the person touched the screen**, unless `captureTouches` is false;
  a touch on a `ph-no-capture` view is not recorded.
- `testID="ph-no-mask"` shows a view and its children; `testID="ph-no-capture"`
  hides one the defaults show. `plovent-no-mask` and `plovent-no-capture`
  work too, in `testID` or `accessibilityLabel`, and on Android in a
  Compose view's test tag.

Left out of the port: posthog-ios's GPU capture mode, its SwiftUI masking
modifiers, posthog-android's Compose masking modifiers and Logcat capture,
and the remote config, sampling, triggers, queue and upload around the
capture, which this package's JavaScript does, from `@plovent/browser`'s
replay: trigger groups included, a group's URLs matching the screen's name.

## The module

`PloventReplay`, on Expo's global (`globalThis.expo.modules.PloventReplay`):
`start(options)`, `stop()`, `newSession()` (the next frame opens with a
meta record), `setScreenName(name)` (the meta record's `href`), the event
`onRecords` with the records posthog-ios puts in `$snapshot_data`, and the
constant `protocol`, which `@plovent/react-native` checks before it uses
the module.

On iOS, screenshots are encoded with libwebp, from the `SDWebImageWebPCoder`
pod that `expo-image` already brings: libwebp's own pod defines no module,
which a Swift pod can't depend on when an app builds static libraries. On
Android, the module depends on Square's Curtains (1.2.5), as posthog-android
does, to watch the app's windows, and reads Jetpack Compose only where the
app has it.

## Licence

Apache-2.0. The ports of posthog-ios and posthog-android are MIT, (c)
PostHog Inc., credited at the top of each file they touch and in NOTICE.
