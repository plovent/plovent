# @plovent/react-native

Plovent for Expo and React Native apps. This first part makes a release
build's errors resolve to their source: the frames Hermes reports, a function
name and a bytecode offset each, become the app's own files, lines and
function names in error tracking.

```sh
pnpm add @plovent/react-native
```

It needs Expo SDK 58 or later, with Hermes, as Expo builds by default.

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

The chunk id is recorded as posthog-react-native's Metro config records it,
through Expo's `unstable_beforeAssetSerializationPlugins`, under Plovent's own
global; the maps are uploaded as posthog-cli uploads them. A bare React Native
app without Expo's Metro config is not covered yet.
