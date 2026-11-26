/**
 * The header a build's own prerender of a page carries, naming the build
 * (`buildId`): the site's server renders each slot's live variants beside
 * the page for it (Generative Slots' fragments, API.md §5.52), and never for a
 * request without it. `@plovent/vite`'s plugin adds it to the requests of
 * TanStack Start's prerender; Astro's says so itself (`isPrerendered`).
 */
export const PRERENDER_HEADER = "x-plovent-prerender";
