# @plovent/cli

## 0.1.2

- Part of the coordinated site package release.

## 0.1.1

- **No change to the commands.** Released through Plovent's release workflow, so its releases
  publish by npm's trusted publishing, as the other packages' do; 0.1.0 was published from a
  terminal, as npm can't name a trusted publisher for a package it doesn't have yet.

## 0.1.0

- **First release.** `plovent-cli hermes upload` sends a React Native app's composed Hermes
  source maps, every one under `--directory` (as `expo export` and `eas update` leave them) or
  the files named with `--file`, and makes the app's release from `--release-name`,
  `--release-version` and `--build` (or `--info-plist`), which its exceptions are tied to by the
  namespace, version and build its events carry. `plovent-cli hermes clone` copies a chunk's id
  from Metro's map into the composed one. Without `PLOVENT_API_TOKEN` it uploads nothing and
  succeeds.
- **What `@plovent/vite` uploads with:** the release and symbol set calls, the release's name
  and version, the symbol set format and the chunk ids, moved here from the Vite plugin, which
  depends on this package.
