/**
 * Types for the modules `@plovent/astro` serves, which are `@plovent/vite`'s:
 * `"types": ["@plovent/astro/client"]` in a site's tsconfig.json, or
 * `/// <reference types="@plovent/astro/client" />` in its `src/env.d.ts`.
 * Through this package, which a site has, rather than `@plovent/vite`, which
 * it has only through this one. And `Astro.locals.plovent`, which its
 * middleware sets.
 */

/// <reference types="@plovent/vite/client" />

declare namespace App {
	interface Locals {
		/** The page's view, an experiment's variant in it, and the visitor's snapshot: see `@plovent/astro/middleware`. */
		plovent: import("@plovent/astro/middleware").PloventLocals;
	}
}
