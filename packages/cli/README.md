# @plovent/cli

`plovent-cli` uploads a React Native app's Hermes source maps to a Plovent
deployment, so the errors the app reports resolve to its own files, lines and
function names, and ties them to the app's release.

```sh
pnpm add -D @plovent/cli
```

An Expo app with `@plovent/react-native` needs no command for its builds: the
config plugin runs it in the Xcode and Gradle builds. The command is for what
the plugin cannot reach, an update sent with `eas update` above all.

## Settings

From the environment, or the app's `.env` files (`.env`, `.env.local`,
`.env.production`, `.env.production.local`, the process's winning):

- `PLOVENT_HOST`: the deployment's address.
- `PLOVENT_API_TOKEN`: a token holding `error_tracking:write`, such as one
  made on the `build` template. It never reaches the app's bundle: Expo puts
  only `EXPO_PUBLIC_` variables there.
- `PLOVENT_PROJECT`: for a deployment serving several projects, which one.

Without `PLOVENT_API_TOKEN` nothing is uploaded and the command succeeds, so a
build with no deployment set passes. With one, a map that cannot be uploaded
fails the command.

## `hermes upload`

```sh
eas update --platform all --message "Fix checkout"
pnpm exec plovent-cli hermes upload --directory dist \
  --release-name com.example.app --release-version 1.4.0 --build 42
```

Every composed Hermes map under `--directory` is uploaded, as `expo export`
and `eas update` leave them, or the maps named with `--file`, once each. A map
names its chunk by `chunk_id`, else by the `debugId` Expo's Metro writes; a
map that names none, or is no Hermes map, is not uploaded, and a run that finds
none fails, as it means the bundle was built without source maps or without
Plovent's Metro config.

The release is the app's own: its bundle identifier or application id, its
version and its build, the `$app_namespace`, `$app_version` and `$app_build`
its events carry. An exception is tied to the release whose name and
`version+build` match them, so pass them as the app has them:
`--release-name`, `--release-version` and `--build`, else
`PLOVENT_RELEASE_NAME`, `PLOVENT_RELEASE_VERSION` and `PLOVENT_RELEASE_BUILD`,
else `--info-plist` with an iOS app's Info.plist, whose `$(SETTING)` values are
read from the build's environment. The maps are not bound to the release, so a
bundle that does not change between releases is one symbol set, kept once.

A map past 16 MB is not uploaded: it is past what Plovent reads.

## `hermes clone`

```sh
pnpm exec plovent-cli hermes clone \
  --minified-map-path index.android.bundle.packager.map \
  --composed-map-path index.android.bundle.map
```

React Native composes Metro's map with the Hermes compiler's into the map that
resolves a bytecode offset, and drops the chunk id on the way. `clone` copies
it from Metro's map into the composed one, as `chunk_id`.

## For `@plovent/vite`

The Vite plugin makes its release and uploads its source maps through this
package's `resolveRelease` and `uploadSymbolSets`; nothing of that needs the
command.

## Compatibility

The calls are posthog-cli's (`hermes clone`, `hermes upload` in its default
`event` release mode), made at Plovent's own paths
(`/v0/error_tracking/releases` and `/v0/error_tracking/symbol_sets`), and a
map is uploaded as posthog-cli uploads it, a `HermesMap` symbol set.
