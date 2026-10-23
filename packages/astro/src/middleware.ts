/**
 * Plovent in an Astro site's own server: `@plovent/worker` around every
 * request it renders. `@plovent/astro` adds it for you (`server: false` leaves
 * it out).
 *
 * Each request's span gets the visitor, by random ids only (`user.id`, their
 * anonymous id, and `session.id`; never their distinct id), and the
 * release, for Cloudflare's Issues and traces; a returning visitor's page is
 * rendered with their flags in its head; and each response names its Ray ID
 * in `Server-Timing`. Prerendered pages are left alone: they are built once,
 * for no one. It reads the build's configuration from `virtual:plovent/server`.
 */

import { handle } from "@plovent/worker";
import type { MiddlewareHandler } from "astro";
import config from "virtual:plovent/server";

export const onRequest: MiddlewareHandler = (context, next) =>
	config && !context.isPrerendered ? handle(context.request, () => next(), config) : next();
