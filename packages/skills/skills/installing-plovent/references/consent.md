# Consent: handled by default

Leave it on. With `capture.consent: "auto"`, the default:

- a visitor whose country requires consent (by default the EU, the EEA,
  the UK and Switzerland, and anyone Plovent cannot place, per the project's
  settings) is asked by `<plovent-consent>` and, until they answer, counted
  with nothing stored on their device, as PostHog's cookieless mode counts
  everyone: one visitor for the day, by a hash of their address and
  browser, their events kept whole (the page's address, the referrer,
  campaign tags, the browser's own readings);
- where the site's owner wants each country's regulator's reading followed
  instead, the project's `consent_before_answer: "by_country"`: nothing
  read of their device and only what counting needs kept, by the hash of
  their address (its last part dropped) in France and Switzerland
  (`consent_hash_countries`), by a session cookie's random id,
  `plovent_count_<project token>`, in the UK, Italy, Spain and the
  Netherlands (`consent_cookie_countries`), and elsewhere (Germany,
  `consent_strict_countries`, `none` too) each event on its own. The
  owner's to choose, never set unasked: a site relying on a regulator's
  exemption (CNIL's for audience measurement, say) needs it;
- in the UK, France, the Netherlands and Switzerland
  (`consent_visit_countries`), an experiment keeps such a visitor's variant
  for their visit in a session cookie, `plovent_visit_<project token>`,
  holding only each experiment's id and the variant shown, as the law there
  allows A/B testing's statistics with a notice and an opt-out; elsewhere
  where consent is asked they see each experiment's control until they say
  yes;
- everyone else is captured as before, and may opt out;
- after a no, nothing is sent and the visitor is not asked again;
- Global Privacy Control means nothing kept and never asked, but still
  counted cookieless, as one who has not answered, unless the project sets
  `consent_privacy_signal: "refuse"`: then a no where consent is asked.

Add a way to change the answer, as the law asks it be as easy to change as
to give: a "Privacy choices" button in the footer (`<PrivacyChoices />` from
`@plovent/vite/react`, or `@plovent/astro/components/PrivacyChoices.astro`,
or any element with `data-plovent-consent-open`). Publish the privacy notice
the deployment writes from what the project actually does
(`<PrivacyNotice required />` in Astro, so the page fails rather than ship
without it: prerendered, every build must reach the deployment, so where
builds run offline, render it on demand, `export const prerender = false`,
and it fails as it renders instead; `<PrivacyNotice />` from `@plovent/vite/react`, fed by
`privacyNotice()` from `virtual:plovent/privacy`, which throws where it
cannot be had), and point the banner at that page:
`capture: { consent: { banner: { privacyUrl: "/privacy" } } }`. The notice
names who runs the site and how to reach them once the project's settings
say: ask the site's owner, and set `privacy_controller` (a name) and
`privacy_contact` (an email address or an http(s) URL) with
`PATCH /v0/project/settings`. Never invent them. Until they are set, the
notice says `the site`, and an uploading build warns.

`"required"` asks everyone; `"none"` asks no one; `false` leaves consent to
the app. Say once, plainly, when it matters: whether cookieless counting
needs consent varies by country (API.md §5.46); the default counts as
PostHog's cookieless mode and Plausible do, which several European
regulators read as needing consent, and `by_country` follows their
readings; neither is legal advice, and the site's owner decides.
