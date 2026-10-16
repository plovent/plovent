# @plovent/astro

## 0.1.0

The first release.

- **The integration** (`astro add @plovent/astro`): `@plovent/vite`'s plugin in Astro's build,
  so source maps are uploaded and deleted and the release pinned; the client started from a
  page script in every page.
- **Middleware,** added ahead of the site's own, running `@plovent/worker` for every page
  rendered on demand: the visitor on the request's span, a returning visitor's flags in their
  page, and the Ray ID in `Server-Timing`.
- **Components** for what a site shows of consent: `ConsentBanner`, `PrivacyChoices` and
  `PrivacyNotice`.
