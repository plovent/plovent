# @plovent/openfeature

## 0.1.3

- Report the installed SDK version in capture request headers.

## 0.1.2

- Part of the coordinated site package release.

## 0.1.1

- **Licence:** still Apache-2.0, now licensed by Principle Stash Inc., which the package names as its author and its `LICENSE` and `NOTICE` name as the licensor.
- **Its user agent** and `PostHog-Sdk-Info` say 0.1.1.

## 0.1.0

The first release.

- **Experiments on flags Plovent does not keep:** Cloudflare Flagship, or any OpenFeature
  provider, decides who sees which variant, and each of those decisions reaches Plovent as an
  exposure, a `$feature_flag_called`, for its experiment questions to measure (`external`,
  API.md §5.18). An evaluation is an exposure where a random split chose its variant
  (OpenFeature's reason `SPLIT`), once per person, flag and variant.
- **`withExposures`,** around a Worker's Flagship binding, whose calls OpenFeature's hooks never
  see: the typed `get*Value` and `get*Details` answer as the binding does, and record. It is
  typed by the binding's methods (`FlagshipBinding`), so the package's declarations need none of
  the Workers runtime's types, and gives back the type it was given.
- **`exposureHook`,** for an OpenFeature SDK, the server's or the web's: added to the API, a
  client or a provider.
- **`CaptureClient`,** what sends them: Plovent's Capture V1 over `fetch` alone, in Workers,
  Node and Bun, batched, retried twice for what Plovent asks to have back, and never thrown at
  the caller. A Worker passes its `waitUntil`.
- No dependencies. `@openfeature/core` is a peer, for the hook's types, and the two SDKs
  optional ones.
