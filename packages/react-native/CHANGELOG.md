# @plovent/react-native

## Unreleased

- **Hermes source maps from a release build.** `getPloventExpoConfig` (`@plovent/react-native/metro`)
  is Expo's Metro config with each native release bundle recording its chunk id, Expo's debug
  id, in `_ploventChunkIds`, which a Hermes frame is resolved by. The config plugin
  (`"plugins": ["@plovent/react-native"]`) has Xcode write and compose the iOS bundle's map with
  its chunk id, and both Xcode and Gradle upload the composed map after the bundle is made, with
  `plovent-cli hermes upload` (`@plovent/cli`), the release named from the app's Info.plist or
  its application id, version name and version code. Nothing is uploaded without
  `PLOVENT_API_TOKEN`, and a failed upload never fails the build.
