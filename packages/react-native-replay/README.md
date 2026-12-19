# @plovent/react-native-replay

Session replay for [`@plovent/react-native`](../react-native): a native
module that takes masked screenshots of an Expo app's screens, for the
client to send to your Plovent deployment, where they play in session
replay beside the person's events.

```sh
npx expo install @plovent/react-native-replay
npx expo prebuild
```

It needs a development build (EAS Build runs the prebuild), Expo SDK 58 or
later and iOS 16.4 or later. Android is not recorded yet. There is nothing
to call: `@plovent/react-native` finds the module and records whenever the
project records, and only once the person may be remembered. Its `replay`
option says what is masked; the
[Expo guide](https://plovent.com/docs/guides/expo#session-replay) has the
rest.

## What it records

The capture is posthog-ios 4.5.10's own, ported (MIT, (c) PostHog Inc.),
with PostHog's mobile defaults:

- **A screenshot of the app's window at most once a second** (`throttleDelayMs`),
  taken when the screen changes and less often while it doesn't, with
  React Native's alerts and the windows under them composed. A WebP of one
  pixel a point, at quality 30; an unchanged frame is not sent again.
- **Masks are painted into the screenshot on the device.** Text fields and
  React Native's text (`maskAllTextInputs`), images other than symbols and
  the app's assets (`maskAllImages`), views another process draws
  (`maskAllSandboxedViews`), web views and SVGs. Views that move are masked
  where they are drawn, over the path they travel between two samples.
  A secure or password field is always masked.
- **Where the person touched the screen**, unless `captureTouches` is false;
  a touch on a `ph-no-capture` view is not recorded.
- `testID="ph-no-mask"` shows a view and its children; `testID="ph-no-capture"`
  hides one the defaults show. `plovent-no-mask` and `plovent-no-capture`
  work too, in `testID` or `accessibilityLabel`.

Left out of the port: posthog-ios's GPU capture mode, its SwiftUI masking
modifiers, and the remote config, sampling, triggers, queue and upload
around the capture, which `@plovent/react-native` does in JavaScript, as
`@plovent/browser`'s replay does them.

## The module

`PloventReplay`, on Expo's global (`globalThis.expo.modules.PloventReplay`):
`start(options)`, `stop()`, `newSession()` (the next frame opens with a
meta record), `setScreenName(name)` (the meta record's `href`), the event
`onRecords` with the records posthog-ios puts in `$snapshot_data`, and the
constant `protocol`, which `@plovent/react-native` checks before it uses
the module.

Screenshots are encoded with libwebp, from the `SDWebImageWebPCoder` pod
that `expo-image` already brings: libwebp's own pod defines no module, which
a Swift pod can't depend on when an app builds static libraries.

## Licence

Apache-2.0. The port of posthog-ios is MIT, (c) PostHog Inc., credited at
the top of each file it touches and in NOTICE.
